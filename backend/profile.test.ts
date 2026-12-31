import {afterEach,beforeAll,afterAll,describe,expect,it} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import sharp from 'sharp'
import {createService} from './service'
import {DISPLAY_NAME_COOLDOWN_MS,hash,MINECRAFT_NAME_COOLDOWN_MS,secret,Store} from './core'
import {postgresSql,splitSqlStatements} from './postgres'

let dir=''
let origin=''
let listener:ReturnType<typeof Bun.serve>|undefined
let serverKey=''
let service:ReturnType<typeof createService>

async function api(path:string,auth='',data?:unknown,status=200,extra:Record<string,string>={}){
  const headers:Record<string,string>={...extra}
  if(auth.startsWith('Bearer '))headers.Authorization=auth
  else if(auth)headers.Cookie=auth
  const init:RequestInit={headers,redirect:'manual'}
  if(data!==undefined){
    init.method='POST'
    headers['Content-Type']='application/json'
    init.body=JSON.stringify(data)
  }
  const response=await fetch(origin+path,init)
  const contentType=response.headers.get('content-type')||''
  const body=contentType.includes('application/json')?await response.json():Buffer.from(await response.arrayBuffer())
  if(response.status!==status){
    const text=Buffer.isBuffer(body)?body.toString('utf8'):JSON.stringify(body)
    throw new Error(`${path} expected ${status} got ${response.status}: ${text.slice(0,300)}`)
  }
  return {body:body as any,headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]||''}
}

async function makeImage(width:number,height:number,format:'png'|'jpeg'|'webp',background={r:40,g:140,b:220,alpha:1}){
  const img=sharp({create:{width,height,channels:4,background}})
  if(format==='png')return await img.png().toBuffer()
  if(format==='jpeg')return await img.jpeg().toBuffer()
  return await img.webp().toBuffer()
}

function dataUrl(buf:Buffer,mime:string){
  return `data:${mime};base64,${buf.toString('base64')}`
}

async function issueSession(cookie:string,kind:'game'|'desktop'){
  const {code,secret:proof}=(await api('/api/device/start','',{kind})).body
  await api('/api/device/'+code+'/approve',cookie,{})
  const polled=(await api('/api/device/poll','',{secret:proof})).body
  return {token:'Bearer '+polled.token,user:polled.user}
}

describe('legacy user/profile schema migrations',()=>{
  const dirs:string[]=[]
  afterEach(()=>{
    while(dirs.length){
      const d=dirs.pop()!
      Bun.gc(true)
      rmSync(d,{recursive:true,force:true,maxRetries:4,retryDelay:50})
    }
  })

  it('migrates legacy users and registrations tables without losing rows, handles, or links',()=>{
    const temp=mkdtempSync(join(tmpdir(),'mc-profile-mig-'))
    dirs.push(temp)
    const legacy=new Database(join(temp,'mediachat.sqlite'),{create:true,strict:true})
    legacy.exec(`
      CREATE TABLE users(
        id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL, email TEXT UNIQUE COLLATE NOCASE NOT NULL,
        password TEXT NOT NULL, minecraft TEXT UNIQUE, quota INTEGER NOT NULL DEFAULT 1073741824 CHECK(quota>=0),
        skin BLOB, cape BLOB, wings BLOB, thin INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE registrations(hash TEXT PRIMARY KEY, minecraft TEXT NOT NULL, expires INTEGER NOT NULL);
      INSERT INTO users(id,name,email,password,minecraft,revision)
        VALUES('u-old','OldNick','old@example.test','pw-hash','00112233445566778899aabbccddeeff',3);
      INSERT INTO users(id,name,email,password)
        VALUES('u-off','OfflineOld','off@example.test','pw-hash-2');
      INSERT INTO registrations(hash,minecraft,expires)
        VALUES('reg-hash','ffeeddccbbaa99887766554433221100',${Date.now()+60_000});
    `)
    legacy.close()

    const store=new Store({
      dir:temp,
      origin:'http://127.0.0.1:39999',
      serverKey:secret(),
      mods:join(temp,'mods'),
      exe:join(temp,'missing.exe')
    })
    try{
      const linked=store.user('u-old')
      expect(linked.name).toBe('OldNick')
      expect(linked.handle).toBe('oldnick')
      expect(linked.minecraftName).toBe('OldNick')
      expect(linked.linked).toBe(true)
      expect(linked.minecraftNameLocked).toBe(true)
      expect(linked.minecraftNameNextAt).toBeNull()
      expect(linked.displayNameNextAt).toBeNull()
      expect(linked.chatNameStyle).toBe('minecraft')
      expect(linked.avatarUrl).toBeNull()

      const offline=store.user('u-off')
      expect(offline.name).toBe('OfflineOld')
      expect(offline.handle).toBe('offlineold')
      expect(offline.minecraftName).toBe('OfflineOld')
      expect(offline.linked).toBe(false)
      expect(offline.minecraftNameLocked).toBe(false)
      expect(offline.chatNameStyle).toBe('minecraft')
      expect(offline.avatarUrl).toBeNull()

      const reg=store.one<{minecraft:string,minecraftName:string|null}>(
        'SELECT minecraft,minecraftName FROM registrations WHERE hash=?','reg-hash'
      )
      expect(reg).toEqual({minecraft:'ffeeddccbbaa99887766554433221100',minecraftName:null})
    }finally{
      store.db.close()
    }
  })

  it('translates the updated schema.sql cleanly to PostgreSQL DDL',()=>{
    const ddl=splitSqlStatements(readFileSync(join(import.meta.dir,'schema.sql'),'utf8'))
      .map(postgresSql)
      .filter(Boolean)
      .join(';\n')
    expect(ddl).toContain('"minecraftName" TEXT')
    expect(ddl).toContain('"minecraftNameChangedAt" TEXT')
    expect(ddl).toContain('"displayNameChangedAt" TEXT')
    expect(ddl).toContain('avatar BYTEA')
    expect(ddl).toContain('"avatarRevision" BIGINT NOT NULL DEFAULT 0')
    expect(ddl).toContain(`"chatNameStyle" TEXT NOT NULL DEFAULT 'minecraft' CHECK("chatNameStyle" IN ('minecraft','display'))`)
  })
})

describe('identity profile and custom avatar API',()=>{
  beforeAll(()=>{
    dir=mkdtempSync(join(tmpdir(),'mc-profile-api-'))
    listener=Bun.serve({hostname:'127.0.0.1',port:0,fetch:req=>service.app.fetch(req)})
    origin=listener.url.origin
    serverKey=secret()
    service=createService({
      dir,
      origin,
      serverKey,
      mods:join(dir,'mods'),
      exe:join(dir,'missing.exe'),
      newWorld:true
    })
  })

  afterAll(async()=>{
    await listener?.stop(true)
    service.db.db.close()
    Bun.gc(true)
    await Bun.sleep(40)
    rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:80})
  })

  it('separates display name, immutable handle, and offline minecraftName with 15m/7d rate limits',async()=>{
    const reg=await api('/api/register','',{name:'AliceMC',email:'alice@example.test',password:secret()})
    const cookie=reg.cookie
    const userId=reg.body.id as string
    expect(reg.body).toMatchObject({
      name:'AliceMC',
      handle:'alicemc',
      minecraftName:'AliceMC',
      linked:false,
      minecraftNameLocked:false,
      minecraftNameNextAt:null,
      displayNameNextAt:null,
      avatarUrl:null
    })

    const bob=await api('/api/register','',{name:'BobMC',email:'bob@example.test',password:secret()})

    // Bind identity UUID via mixed login resolve before renaming
    const aliceGame=await issueSession(cookie,'game')
    const begin=(await api('/api/game/begin','Bearer '+serverKey,{})).body
    await api('/api/game/claim',aliceGame.token,begin)
    const initialResolved=(await api('/api/game/resolve','Bearer '+serverKey,begin)).body
    expect(initialResolved.profileId).toBe(userId)

    // No-op update does not trigger cooldowns
    const noop=(await api('/api/profile',cookie,{name:'AliceMC',minecraftName:'AliceMC'})).body
    expect(noop.displayNameNextAt).toBeNull()
    expect(noop.minecraftNameNextAt).toBeNull()

    // Invalid display names rejected
    await api('/api/profile',cookie,{name:'@Alice'},400)
    await api('/api/profile',cookie,{name:'Al\u00a7ice'},400)
    await api('/api/profile',cookie,{name:'Al'},400)

    // Update display name to Cyrillic with spaces — handle, minecraftName, and profileId stay unchanged
    const renamed=(await api('/api/profile',cookie,{name:'Алиса Котова'})).body
    expect(renamed.name).toBe('Алиса Котова')
    expect(renamed.handle).toBe('alicemc')
    expect(renamed.minecraftName).toBe('AliceMC')
    expect(renamed.minecraftNameNextAt).toBeNull()
    expect(typeof renamed.displayNameNextAt).toBe('string')
    expect(Date.parse(renamed.displayNameNextAt)).toBeGreaterThan(Date.now())

    // Display name rate limit blocks second change within 15 minutes
    await api('/api/profile',cookie,{name:'Другой Ник'},429)

    // Game resolve exposes display name AND valid ASCII minecraftName independently
    const begin2=(await api('/api/game/begin','Bearer '+serverKey,{})).body
    await api('/api/game/claim',aliceGame.token,begin2)
    const afterDisplay=(await api('/api/game/resolve','Bearer '+serverKey,begin2)).body
    expect(afterDisplay).toMatchObject({
      id:userId,
      profileId:userId,
      name:'Алиса Котова',
      handle:'alicemc',
      minecraftName:'AliceMC',
      minecraftNameLocked:false,
      avatarUrl:null
    })

    // Invalid minecraftName and collision rejected
    await api('/api/profile',cookie,{minecraftName:'Алиса'},400)
    await api('/api/profile',cookie,{minecraftName:'a b'},400)
    await api('/api/profile',cookie,{minecraftName:'bobmc'},409)

    // Offline minecraftName change succeeds without touching display name or handle
    const mcChanged=(await api('/api/profile',cookie,{minecraftName:'Alice_Play'})).body
    expect(mcChanged.name).toBe('Алиса Котова')
    expect(mcChanged.handle).toBe('alicemc')
    expect(mcChanged.minecraftName).toBe('Alice_Play')
    expect(typeof mcChanged.minecraftNameNextAt).toBe('string')
    expect(Date.parse(mcChanged.minecraftNameNextAt)-Date.now()).toBeGreaterThan(MINECRAFT_NAME_COOLDOWN_MS-60_000)

    // 7-day cooldown blocks immediate second minecraftName change
    await api('/api/profile',cookie,{minecraftName:'Alice_Two'},429)

    // Roll back displayNameChangedAt past 15m and verify display change works without resetting minecraftName cooldown
    service.db.run('UPDATE users SET displayNameChangedAt=? WHERE id=?',new Date(Date.now()-DISPLAY_NAME_COOLDOWN_MS-1000).toISOString(),userId)
    // Atomic failure when minecraftName is on cooldown: display name must NOT change either
    await api('/api/profile',cookie,{name:'Atomic Check',minecraftName:'Alice_Three'},429)
    expect((await api('/api/me',cookie)).body.name).toBe('Алиса Котова')

    const renamedAgain=(await api('/api/profile',cookie,{name:'Алиса Новая'})).body
    expect(renamedAgain.name).toBe('Алиса Новая')
    expect(renamedAgain.handle).toBe('alicemc')
    expect(renamedAgain.minecraftName).toBe('Alice_Play')

    // After 7 days, offline minecraftName change succeeds again
    service.db.run('UPDATE users SET minecraftNameChangedAt=? WHERE id=?',new Date(Date.now()-MINECRAFT_NAME_COOLDOWN_MS-1000).toISOString(),userId)
    const mcChangedAgain=(await api('/api/profile',cookie,{minecraftName:'Alice_Final'})).body
    expect(mcChangedAgain.minecraftName).toBe('Alice_Final')
    expect(mcChangedAgain.handle).toBe('alicemc')

    // Desktop and game /api/me expose contract fields; game omits private fields
    const desktop=await issueSession(cookie,'desktop')
    const desktopMe=(await api('/api/me',desktop.token)).body
    expect(desktopMe).toMatchObject({name:'Алиса Новая',handle:'alicemc',minecraftName:'Alice_Final',minecraftNameLocked:false,avatarUrl:null})

    const gameMe=(await api('/api/me',aliceGame.token)).body
    expect(gameMe).toMatchObject({name:'Алиса Новая',handle:'alicemc',minecraftName:'Alice_Final',minecraftNameLocked:false,chatNameStyle:'minecraft',avatarUrl:null})
    expect(gameMe.isOwner).toBeUndefined()

    const gamePublic=(await api('/api/game/users/'+userId,'Bearer '+serverKey)).body
    expect(gamePublic).toMatchObject({
      id:userId,name:'Алиса Новая',handle:'alicemc',minecraftName:'Alice_Final',minecraftNameLocked:false,chatNameStyle:'minecraft',avatarUrl:null
    })
    expect(gamePublic.isOwner).toBeUndefined()
    expect(gamePublic.email).toBeUndefined()
    expect(gamePublic.quota).toBeUndefined()
    expect(gamePublic.used).toBeUndefined()

    // Bob's legacy/unchanged display name stays separate
    expect(bob.body.minecraftName).toBe('BobMC')
  })

  it('locks minecraftName for licensed accounts while allowing display name updates',async()=>{
    const reg=await api('/api/register','',{name:'LicUser',email:'lic@example.test',password:secret()})
    const cookie=reg.cookie
    const userId=reg.body.id as string
    const mcUuid=crypto.randomUUID().replaceAll('-','')
    service.db.run('UPDATE users SET minecraft=?,minecraftName=? WHERE id=?',mcUuid,'OfficialMojang',userId)

    const me=(await api('/api/me',cookie)).body
    expect(me).toMatchObject({
      name:'LicUser',
      handle:'licuser',
      minecraftName:'OfficialMojang',
      linked:true,
      minecraftNameLocked:true,
      minecraftNameNextAt:null
    })

    // Cannot edit minecraftName when licensed
    await api('/api/profile',cookie,{minecraftName:'FakeName'},403)

    // Passing the same official minecraftName alongside a display name change succeeds
    const updated=(await api('/api/profile',cookie,{name:'Лицензия Имя',minecraftName:'OfficialMojang'})).body
    expect(updated).toMatchObject({
      name:'Лицензия Имя',
      handle:'licuser',
      minecraftName:'OfficialMojang',
      linked:true,
      minecraftNameLocked:true
    })
  })

  it('validates, normalizes, serves (web+game), and clears custom avatars safely',async()=>{
    const reg=await api('/api/register','',{name:'AvaUser',email:'ava@example.test',password:secret()})
    const cookie=reg.cookie
    const userId=reg.body.id as string
    const game=await issueSession(cookie,'game')

    const bannedReg=await api('/api/register','',{name:'NoJoinAva',email:'nojoin@example.test',password:secret()})
    const bannedGame=await issueSession(bannedReg.cookie,'game')
    service.db.run('INSERT INTO sanctions(id,subject,issuedBy,kind,reason,createdAt) VALUES(?,?,?,?,?,?)',
      crypto.randomUUID(),bannedReg.body.id,userId,'ban','test',new Date().toISOString())

    // Auth & CSRF guards on POST /api/profile/avatar
    const smallPng=await makeImage(64,64,'png')
    await api('/api/profile/avatar','',{data:dataUrl(smallPng,'image/png')},401)
    await api('/api/profile/avatar',game.token,{data:dataUrl(smallPng,'image/png')},403)
    await api('/api/profile/avatar',cookie,{data:dataUrl(smallPng,'image/png')},403,{Origin:'https://evil.example'})

    // Reject active/non-image/spoofed payloads
    const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    await api('/api/profile/avatar',cookie,{data:dataUrl(svg,'image/svg+xml')},400)
    await api('/api/profile/avatar',cookie,{data:dataUrl(Buffer.from('<html><script>x</script></html>'),'text/html')},400)
    await api('/api/profile/avatar',cookie,{data:dataUrl(Buffer.from('not a real png'),'image/png')},400)
    await api('/api/profile/avatar',cookie,{data:dataUrl(smallPng,'image/jpeg')},400)
    await api('/api/profile/avatar',cookie,{data:'not-a-data-url'},400)

    // Large image resized down to 256×128 PNG and trailing script bytes stripped
    const wideWebp=await makeImage(800,400,'webp',{r:200,g:60,b:90,alpha:1})
    const uploaded=(await api('/api/profile/avatar',cookie,{data:dataUrl(wideWebp,'image/webp')})).body
    expect(uploaded.avatarUrl).toBe(`/api/looks/${userId}/avatar?v=1`)

    // GET /api/looks/:id/avatar requires auth and checks game.join for game tokens
    await api(uploaded.avatarUrl,'',undefined,401)
    await api(uploaded.avatarUrl,bannedGame.token,undefined,403)

    // Web cookie and valid game bearer both receive normalized PNG with strict headers
    const webResp=await api(uploaded.avatarUrl,cookie)
    expect(webResp.headers.get('content-type')).toBe('image/png')
    expect(webResp.headers.get('x-content-type-options')).toBe('nosniff')
    expect(webResp.headers.get('content-security-policy')).toContain("default-src 'none'")
    const meta=await sharp(webResp.body).metadata()
    expect(meta.format).toBe('png')
    expect(meta.width).toBe(256)
    expect(meta.height).toBe(128)

    const gameResp=await api(uploaded.avatarUrl,game.token)
    expect(gameResp.headers.get('content-type')).toBe('image/png')
    expect(gameResp.body.equals(webResp.body)).toBe(true)

    // Existing /api/looks/:id/skin route still works alongside /avatar
    const skin=await makeImage(64,64,'png',{r:10,g:200,b:100,alpha:1})
    service.db.run('UPDATE users SET skin=?,revision=revision+1 WHERE id=?',skin,userId)
    const skinResp=await api(`/api/looks/${userId}/skin?v=1`,game.token)
    expect(skinResp.headers.get('content-type')).toBe('image/png')
    expect(skinResp.body.equals(skin)).toBe(true)

    // PNG with trailing script junk is re-encoded cleanly without payload
    const polyglot=Buffer.concat([smallPng,Buffer.from('<script>alert(1)</script>')])
    const jpeg=await makeImage(120,120,'jpeg')
    const afterJpeg=(await api('/api/profile/avatar',cookie,{data:dataUrl(jpeg,'image/jpeg')})).body
    expect(afterJpeg.avatarUrl).toBe(`/api/looks/${userId}/avatar?v=2`)
    const afterPoly=(await api('/api/profile/avatar',cookie,{data:dataUrl(polyglot,'image/png')})).body
    expect(afterPoly.avatarUrl).toBe(`/api/looks/${userId}/avatar?v=3`)
    const polyResp=await api(afterPoly.avatarUrl,cookie)
    expect(polyResp.body.includes(Buffer.from('<script>'))).toBe(false)
    const polyMeta=await sharp(polyResp.body).metadata()
    expect(polyMeta.width).toBe(64)
    expect(polyMeta.height).toBe(64)

    // Clearing avatar increments revision and removes image
    const cleared=(await api('/api/profile/avatar',cookie,{data:null})).body
    expect(cleared.avatarUrl).toBeNull()
    await api(`/api/looks/${userId}/avatar?v=3`,cookie,undefined,404)
    await api(`/api/looks/${userId}/avatar?v=4`,cookie,undefined,404)
  })

  it('publishes profile SSE invalidations after persisted name, minecraftName, and avatar changes',async()=>{
    const reg=await api('/api/register','',{name:'EvtUser',email:'evt@example.test',password:secret()})
    const cookie=reg.cookie
    const userId=reg.body.id as string
    const abort=new AbortController()
    const streamRes=await fetch(origin+'/api/profile/events',{
      headers:{Cookie:cookie,Origin:origin},
      signal:abort.signal
    })
    expect(streamRes.status).toBe(200)
    const reader=streamRes.body!.getReader()
    const decoder=new TextDecoder()
    let buffer=''
    const nextEvent=async()=>{
      while(true){
        const idx=buffer.indexOf('\n\n')
        if(idx>=0){
          const block=buffer.slice(0,idx)
          buffer=buffer.slice(idx+2)
          let event='message',data=''
          for(const line of block.split('\n')){
            if(line.startsWith('event:'))event=line.slice(6).trim()
            else if(line.startsWith('data:'))data+=line.slice(5).trim()
          }
          if(data)return {event,data:JSON.parse(data) as Record<string,unknown>}
          continue
        }
        const chunk=await reader.read()
        if(chunk.done)throw new Error('SSE closed early')
        buffer+=decoder.decode(chunk.value,{stream:true})
      }
    }
    try{
      expect((await nextEvent()).event).toBe('ready')
      // No-op profile update does not emit profile event
      await api('/api/profile',cookie,{name:'EvtUser',minecraftName:'EvtUser'})
      // Display name change emits profile event
      await api('/api/profile',cookie,{name:'Evt Display'})
      expect(await nextEvent()).toMatchObject({event:'profile',data:{type:'profile',userId}})
      // Minecraft name change emits profile event
      await api('/api/profile',cookie,{minecraftName:'EvtMcNew'})
      expect(await nextEvent()).toMatchObject({event:'profile',data:{type:'profile',userId}})
      // Avatar change emits profile event
      const png=await makeImage(32,32,'png')
      await api('/api/profile/avatar',cookie,{data:dataUrl(png,'image/png')})
      expect(await nextEvent()).toMatchObject({event:'profile',data:{type:'profile',userId}})
    }finally{
      abort.abort()
      await reader.cancel().catch(()=>{})
    }
  })
})
