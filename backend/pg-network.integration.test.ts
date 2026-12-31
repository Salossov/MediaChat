import {afterAll,beforeAll,describe,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {createService} from './service'
import {startHttpTestService} from './fixtures/http-test-service'
import {totp} from './security'
import {closeEvents} from './events'
import {PostgresStoreDb,postgresSql} from './postgres'
import {releaseVersion,Store} from './core'

const testUrl=process.env.MEDIA_CHAT_TEST_DATABASE_URL

type Service=ReturnType<typeof createService>
type ReqOpts={
  method?:string
  cookie?:string
  bearer?:string
  body?:unknown
  rawBody?:Uint8Array|BodyInit
  headers?:Record<string,string>
}

const ORIGIN='http://127.0.0.1:4199'
const HOST='127.0.0.1:4199'
const SERVER_KEY='pg-test-server-key-0123456789abcdef'
const TRUSTED_SERVER='play.test.local:25565'

function extractCookie(res:Response,name:string){
  const list=res.headers.getSetCookie?.()??[]
  for(const header of list){
    const match=header.match(new RegExp(`^${name}=([^;]+)`))
    if(match)return `${name}=${match[1]}`
  }
  const single=res.headers.get('set-cookie')||''
  const match=single.match(new RegExp(`(?:^|,\\s*)${name}=([^;]+)`))
  return match?`${name}=${match[1]}`:undefined
}

async function req(service:Service,path:string,opts:ReqOpts={}){
  const method=opts.method??(opts.body!==undefined||opts.rawBody!==undefined?'POST':'GET')
  const headers=new Headers(opts.headers)
  headers.set('host',HOST)
  if(method==='POST')headers.set('origin',ORIGIN)
  if(opts.cookie)headers.set('cookie',opts.cookie)
  if(opts.bearer)headers.set('authorization','Bearer '+opts.bearer)
  let body:BodyInit|undefined
  if(opts.body!==undefined){
    const encoded=Buffer.from(JSON.stringify(opts.body),'utf8')
    headers.set('content-type','application/json')
    headers.set('content-length',String(encoded.byteLength))
    body=encoded
  }else if(opts.rawBody!==undefined){
    body=opts.rawBody as BodyInit
  }
  return await service.app.handle(new Request(ORIGIN+path,{method,headers,body}))
}

async function makePng(width:number,height:number,r:number,g:number,b:number){
  return await sharp({
    create:{width,height,channels:4,background:{r,g,b,alpha:1}}
  }).png().toBuffer()
}

if(testUrl){
  describe('createService HTTP end-to-end on clean PostgreSQL 19',()=>{
    const prevDriver=process.env.MEDIA_CHAT_DB_DRIVER
    const prevUrl=process.env.MEDIA_CHAT_DATABASE_URL
    const prevTrusted=process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS
    let dataDir=''
    let service:Service
    let aliceCookie=''
    let aliceId=''
    let aliceGameToken=''
    let aliceDesktopToken=''
    let aliceProfileId=''
    let bobCookie=''
    let bobId=''
    let bobGameToken=''
    let bobDesktopToken=''
    let smallPng:Buffer
    let skinPng:Buffer
    let capePng:Buffer

    beforeAll(async()=>{
      const probeDb=new PostgresStoreDb(testUrl,{timeoutMs:15_000})
      try{
        const schemaRow=probeDb.one<{schema:string}>('SELECT current_schema() AS schema')
        const relationCount=probeDb.one<{cnt:number|string|bigint}>(
          "SELECT count(*) AS cnt FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','S','f')"
        )
        if(Number(relationCount?.cnt??0)!==0){
          throw new Error(`Refusing to run pg-network.integration.test.ts against non-empty PostgreSQL database (current_schema=${schemaRow?.schema??'unknown'}, relations=${String(relationCount?.cnt??'unknown')}). Pass an isolated empty database via MEDIA_CHAT_TEST_DATABASE_URL.`)
        }
      }finally{
        probeDb.close()
      }
      dataDir=mkdtempSync(join(tmpdir(),'mc-pg-net-'))
      process.env.MEDIA_CHAT_DB_DRIVER='postgres'
      process.env.MEDIA_CHAT_DATABASE_URL=testUrl
      process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS=TRUSTED_SERVER
      service=createService({
        dir:dataDir,
        origin:ORIGIN,
        serverKey:SERVER_KEY,
        mods:join(dataDir,'mods'),
        exe:join(dataDir,'MediaChat.exe'),
        newWorld:true,
      })
      smallPng=await makePng(64,64,40,160,220)
      skinPng=await makePng(64,64,200,80,40)
      capePng=await makePng(64,32,60,120,240)
    })

    afterAll(()=>{
      try{closeEvents(service?.db)}catch{}
      try{service?.db.db.close()}catch{}
      if(prevDriver===undefined)delete process.env.MEDIA_CHAT_DB_DRIVER
      else process.env.MEDIA_CHAT_DB_DRIVER=prevDriver
      if(prevUrl===undefined)delete process.env.MEDIA_CHAT_DATABASE_URL
      else process.env.MEDIA_CHAT_DATABASE_URL=prevUrl
      if(prevTrusted===undefined)delete process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS
      else process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS=prevTrusted
      if(dataDir)rmSync(dataDir,{recursive:true,force:true})
    })

    test('boots cleanly on empty PostgreSQL 19 and restarts idempotently',async()=>{
      expect(service.db.db).toBeInstanceOf(PostgresStoreDb)
      const health=await req(service,'/api/health')
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ok:true,version:releaseVersion})

      const cfg=await req(service,'/api/config')
      expect(cfg.status).toBe(200)
      expect(await cfg.json()).toMatchObject({microsoft:false,desktop:false})

      const indexes=service.db.all<{indexname:string}>(
        "SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND indexname IN ('users_name_nocase','users_email_nocase','roles_name_nocase') ORDER BY indexname"
      ).map(r=>r.indexname)
      expect(indexes).toEqual(['roles_name_nocase','users_email_nocase','users_name_nocase'])

      const cols=service.db.all<{name:string}>(
        "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='files'"
      ).map(c=>c.name)
      expect(cols).toEqual(expect.arrayContaining(['id','ownerId','parentId','starred','trashedAt','shareName']))

      const second=createService({
        dir:dataDir,
        origin:ORIGIN,
        serverKey:SERVER_KEY,
        mods:join(dataDir,'mods'),
        exe:join(dataDir,'MediaChat.exe'),
        newWorld:true,
      })
      try{
        const h2=await req(second,'/api/health')
        expect(h2.status).toBe(200)
      }finally{
        closeEvents(second.db)
        second.db.db.close()
      }
    })

    test('accounts, login, duplicate conflict (409), profile update, logout, and device tokens',async()=>{
      const rAlice=await req(service,'/api/register',{body:{name:'Alice',email:'alice@example.com',password:'Password123!'}})
      expect(rAlice.status).toBe(200)
      aliceCookie=extractCookie(rAlice,'mc_session')||''
      expect(aliceCookie).toContain('mc_session=')
      const alice=await rAlice.json() as {id:string,name:string,isOwner:boolean,roleIds:string[],permissions:string[],quota:number,used:number}
      aliceId=alice.id
      expect(alice.name).toBe('Alice')
      expect(alice.roleIds).toEqual(['everyone'])
      expect(alice.isOwner).toBe(true)
      expect(alice.quota).toBe(1073741824)
      expect(alice.used).toBe(0)

      const dupNick=await req(service,'/api/register',{body:{name:'aLiCe',email:'other@example.com',password:'Password123!'}})
      expect(dupNick.status).toBe(409)
      const dupEmail=await req(service,'/api/register',{body:{name:'Other',email:'ALICE@EXAMPLE.COM',password:'Password123!'}})
      expect(dupEmail.status).toBe(409)

      const rBob=await req(service,'/api/register',{body:{name:'Bob',email:'bob@example.com',password:'Password123!'}})
      expect(rBob.status).toBe(200)
      bobCookie=extractCookie(rBob,'mc_session')||''
      const bob=await rBob.json() as {id:string,roleIds:string[]}
      bobId=bob.id
      expect(bob.roleIds).toEqual(['everyone'])

      const meRes=await req(service,'/api/me',{cookie:aliceCookie})
      expect(meRes.status).toBe(200)
      expect((await meRes.json() as {id:string}).id).toBe(aliceId)

      const badLogin=await req(service,'/api/login',{body:{email:'bob@example.com',password:'WrongPass!'}})
      expect(badLogin.status).toBe(401)
      const goodLogin=await req(service,'/api/login',{body:{email:'BOB@EXAMPLE.COM',password:'Password123!'}})
      expect(goodLogin.status).toBe(200)
      const bobLoginCookie=extractCookie(goodLogin,'mc_session')||''
      expect(bobLoginCookie).toContain('mc_session=')

      const profConflict=await req(service,'/api/profile',{cookie:bobLoginCookie,body:{name:'aLiCe'}})
      expect(profConflict.status).toBe(409)
      const profOk=await req(service,'/api/profile',{cookie:bobLoginCookie,body:{name:'BobRenamed'}})
      expect(profOk.status).toBe(200)
      expect((await profOk.json() as {name:string}).name).toBe('BobRenamed')
      expect((await req(service,'/api/profile',{cookie:bobLoginCookie,body:{name:'Bob'}})).status).toBe(429)
      service.db.run('UPDATE users SET displayNameChangedAt=NULL WHERE id=?',bobId)
      const profRestore=await req(service,'/api/profile',{cookie:bobLoginCookie,body:{name:'Bob'}})
      expect(profRestore.status).toBe(200)

      const out=await req(service,'/api/logout',{cookie:bobLoginCookie,method:'POST'})
      expect(out.status).toBe(200)
      const afterOut=await req(service,'/api/me',{cookie:bobLoginCookie})
      expect(afterOut.status).toBe(401)

      async function issueToken(cookie:string,kind:'game'|'desktop'){
        const start=await req(service,'/api/device/start',{body:{kind}})
        expect(start.status).toBe(200)
        const {code,secret}=await start.json() as {code:string,secret:string}
        const pollPending=await req(service,'/api/device/poll',{body:{secret}})
        expect(pollPending.status).toBe(200)
        expect(await pollPending.json()).toEqual({pending:true})
        const info=await req(service,'/api/device/'+code,{cookie})
        expect(info.status).toBe(200)
        const approve=await req(service,'/api/device/'+code+'/approve',{cookie,method:'POST'})
        expect(approve.status).toBe(200)
        const pollDone=await req(service,'/api/device/poll',{body:{secret}})
        expect(pollDone.status).toBe(200)
        const data=await pollDone.json() as {token:string}
        expect(typeof data.token).toBe('string')
        return data.token
      }
      aliceGameToken=await issueToken(aliceCookie,'game')
      aliceDesktopToken=await issueToken(aliceCookie,'desktop')
      bobGameToken=await issueToken(bobCookie,'game')
      bobDesktopToken=await issueToken(bobCookie,'desktop')

      const secBefore=await req(service,'/api/security',{cookie:aliceCookie})
      expect(secBefore.status).toBe(200)
      const secData=await secBefore.json() as {enabled:boolean,sessions:Array<{id:string,kind:string,createdAt:number|null}>}
      expect(secData.enabled).toBe(false)
      expect(secData.sessions.length).toBeGreaterThanOrEqual(3)
      expect(secData.sessions.every(s=>typeof s.createdAt==='number')).toBe(true)

      const setup=await req(service,'/api/security/totp/setup',{cookie:aliceCookie,method:'POST'})
      expect(setup.status).toBe(200)
      const {secret:totpSecret}=await setup.json() as {secret:string}
      const enable=await req(service,'/api/security/totp/enable',{cookie:aliceCookie,body:{code:totp(totpSecret)}})
      expect(enable.status).toBe(200)
      const {recoveryCodes}=await enable.json() as {recoveryCodes:string[]}
      expect(recoveryCodes.length).toBe(10)

      const mfaLogin=await req(service,'/api/login',{body:{email:'alice@example.com',password:'Password123!'}})
      expect(mfaLogin.status).toBe(200)
      expect(await mfaLogin.json()).toEqual({mfa:true})
      const mfaCookie=extractCookie(mfaLogin,'mc_mfa')||''
      const mfaVerify=await req(service,'/api/mfa/verify',{cookie:mfaCookie,body:{code:totp(totpSecret)}})
      expect(mfaVerify.status).toBe(200)
      const extraAliceCookie=extractCookie(mfaVerify,'mc_session')||''
      expect(extraAliceCookie).toContain('mc_session=')
      await req(service,'/api/logout',{cookie:extraAliceCookie,method:'POST'})

      const rot=await req(service,'/api/security/recovery/rotate',{cookie:aliceCookie,body:{code:totp(totpSecret)}})
      expect(rot.status).toBe(200)
      const dis=await req(service,'/api/security/totp/disable',{cookie:aliceCookie,body:{code:totp(totpSecret)}})
      expect(dis.status).toBe(200)
    })

    test('game auth (admissions upsert), broker flow, roles, reports, community, moderation, and looks',async()=>{
      const begin=await req(service,'/api/game/begin',{method:'POST',bearer:SERVER_KEY})
      expect(begin.status).toBe(200)
      const {nonce}=await begin.json() as {nonce:string}
      const claim=await req(service,'/api/game/claim',{bearer:aliceGameToken,body:{nonce}})
      expect(claim.status).toBe(200)
      const resolve1=await req(service,'/api/game/resolve',{bearer:SERVER_KEY,body:{nonce}})
      expect(resolve1.status).toBe(200)
      const resolved1=await resolve1.json() as {id:string,profileId:string}
      aliceProfileId=resolved1.profileId
      expect(resolved1.id).toBe(aliceId)

      const begin2=await req(service,'/api/game/begin',{method:'POST',bearer:SERVER_KEY})
      const nonce2=(await begin2.json() as {nonce:string}).nonce
      await req(service,'/api/game/claim',{bearer:aliceGameToken,body:{nonce:nonce2}})
      const resolve2=await req(service,'/api/game/resolve',{bearer:SERVER_KEY,body:{nonce:nonce2}})
      expect(resolve2.status).toBe(200)

      const ticketRes=await req(service,'/api/game/ticket',{bearer:aliceGameToken,body:{nonce:nonce2}})
      expect(ticketRes.status).toBe(200)
      const {ticket}=await ticketRes.json() as {ticket:string}
      const verify=await req(service,'/api/game/verify',{bearer:SERVER_KEY,body:{ticket,nonce:nonce2,profileId:aliceProfileId,onlineMode:false}})
      expect(verify.status).toBe(200)
      expect((await verify.json() as {profileId:string}).profileId).toBe(aliceProfileId)

      const checkPerm=await req(service,'/api/game/check',{bearer:SERVER_KEY,body:{id:aliceId,permission:'game.join'}})
      expect(checkPerm.status).toBe(200)
      expect(await checkPerm.json()).toEqual({allowed:true})

      const gUser=await req(service,'/api/game/users/'+aliceId,{bearer:SERVER_KEY})
      expect(gUser.status).toBe(200)

      const gMsg=await req(service,'/api/game/messages',{bearer:SERVER_KEY,body:{id:aliceId,messageId:'srv-msg-1',text:'hello from server'}})
      expect(gMsg.status).toBe(200)
      const gMsgDup=await req(service,'/api/game/messages',{bearer:SERVER_KEY,body:{id:aliceId,messageId:'srv-msg-1',text:'hello from server'}})
      expect(gMsgDup.status).toBe(200)

      const bCfg=await req(service,'/api/broker/config')
      expect(bCfg.status).toBe(200)
      const bNonce='a'.repeat(32)
      const bCode=await req(service,'/api/broker/code',{bearer:aliceDesktopToken,body:{server:TRUSTED_SERVER,nonce:bNonce}})
      expect(bCode.status).toBe(200)
      const {code}=await bCode.json() as {code:string}
      const bRedeem=await req(service,'/api/broker/redeem',{body:{code,server:TRUSTED_SERVER,nonce:bNonce}})
      expect(bRedeem.status).toBe(200)
      expect(typeof (await bRedeem.json() as {token:string}).token).toBe('string')
      const bRevoke=await req(service,'/api/broker/revoke',{method:'POST',bearer:aliceDesktopToken})
      expect(bRevoke.status).toBe(200)

      const adminRes=await req(service,'/api/admin',{cookie:aliceCookie})
      expect(adminRes.status).toBe(200)
      const adminData=await adminRes.json() as {roles:Array<{id:string}>,users:Array<{id:string}>}
      expect(adminData.roles.map(role=>role.id)).toEqual(['everyone'])
      expect(adminData.users.length).toBe(2)

      const roleCreate=await req(service,'/api/admin/roles',{cookie:aliceCookie,body:{name:'Helper',color:'#33aa77',position:10,allow:['reports.view'],deny:[]}})
      expect(roleCreate.status).toBe(200)
      const {id:roleId}=await roleCreate.json() as {id:string}
      const roleDup=await req(service,'/api/admin/roles',{cookie:aliceCookie,body:{name:'helper',color:'#33aa77',position:11,allow:[],deny:[]}})
      expect(roleDup.status).toBe(409)
      const assign=await req(service,'/api/admin/users/'+bobId,{cookie:aliceCookie,body:{roleIds:['everyone',roleId],quota:2*1024*1024*1024}})
      expect(assign.status).toBe(200)
      const roleDel=await req(service,'/api/admin/roles/'+roleId+'/delete',{cookie:aliceCookie,method:'POST'})
      expect(roleDel.status).toBe(200)

      const rep=await req(service,'/api/reports',{bearer:bobDesktopToken,body:{text:'Test crash report; ? OK'}})
      expect(rep.status).toBe(200)
      const reps=await req(service,'/api/admin/reports',{cookie:aliceCookie})
      expect(reps.status).toBe(200)
      expect((await reps.json() as {reports:Array<{ownerName:string}>}).reports[0]?.ownerName).toBe('Bob')

      const freq=await req(service,'/api/community/request',{cookie:aliceCookie,body:{nickname:'bOb'}})
      expect(freq.status).toBe(200)
      const facc=await req(service,'/api/community/accept',{cookie:bobCookie,body:{userId:aliceId}})
      expect(facc.status).toBe(200)
      const comm=await req(service,'/api/community',{cookie:aliceCookie})
      expect(comm.status).toBe(200)
      expect((await comm.json() as {friends:Array<{name:string}>}).friends.map(f=>f.name)).toEqual(['Bob'])
      const ann=await req(service,'/api/community/announce',{cookie:aliceCookie,body:{text:'Welcome!'}})
      expect(ann.status).toBe(200)
      const notifs=await req(service,'/api/notifications',{cookie:bobCookie})
      expect(notifs.status).toBe(200)
      const notifData=await notifs.json() as {notifications:Array<{id:string}>,unread:number}
      expect(notifData.unread).toBeGreaterThanOrEqual(2)
      const readAll=await req(service,'/api/notifications/read-all',{cookie:bobCookie,method:'POST'})
      expect(readAll.status).toBe(200)

      const comp=await req(service,'/api/complaints',{cookie:bobCookie,body:{name:'Alice',reason:'Test complaint reason'}})
      expect(comp.status).toBe(200)
      const {id:compId}=await comp.json() as {id:string}
      const modList=await req(service,'/api/admin/moderation',{cookie:aliceCookie})
      expect(modList.status).toBe(200)
      expect((await modList.json() as {complaints:Array<{id:string}>}).complaints.some(c=>c.id===compId)).toBe(true)
      const warn=await req(service,'/api/admin/moderation',{cookie:aliceCookie,body:{name:'Bob',kind:'warning',reason:'Friendly warning'}})
      expect(warn.status).toBe(200)
      const mute=await req(service,'/api/admin/moderation',{cookie:aliceCookie,body:{name:'Bob',kind:'mute',reason:'Temp mute',minutes:5}})
      expect(mute.status).toBe(200)
      const {id:muteId}=await mute.json() as {id:string}
      const revMute=await req(service,'/api/admin/moderation/'+muteId+'/revoke',{cookie:aliceCookie,method:'POST'})
      expect(revMute.status).toBe(200)

      const lookRes=await req(service,'/api/look',{cookie:aliceCookie,body:{
        thin:true,
        skin:'data:image/png;base64,'+skinPng.toString('base64'),
        cape:'data:image/png;base64,'+capePng.toString('base64'),
        wings:null,
      }})
      expect(lookRes.status).toBe(200)
      const lookUser=await lookRes.json() as {look:{skin:string,cape:string,thin:boolean}}
      expect(lookUser.look.thin).toBe(true)
      const skinBytesRes=await req(service,lookUser.look.skin,{cookie:aliceCookie})
      expect(skinBytesRes.status).toBe(200)
      expect(Buffer.from(await skinBytesRes.arrayBuffer()).length).toBeGreaterThan(0)
      const gameLooks=await req(service,'/api/game/looks',{bearer:bobGameToken,body:{profiles:[aliceProfileId]}})
      expect(gameLooks.status).toBe(200)
      expect((await gameLooks.json() as {looks:Record<string,{thin:boolean}>}).looks[aliceProfileId]?.thin).toBe(true)
      const oneLook=await req(service,'/api/game/looks/'+aliceProfileId,{bearer:bobGameToken})
      expect(oneLook.status).toBe(200)
    })

    test('files, sharing, byte equality, ranges, drive, packs, and watermedia',async()=>{
      const up=await req(service,'/api/files',{
        cookie:aliceCookie,
        rawBody:smallPng,
        headers:{
          'x-file-name':encodeURIComponent('test pic.png'),
          'content-length':String(smallPng.byteLength),
        }
      })
      expect(up.status).toBe(200)
      const file=await up.json() as {id:string,name:string,size:number,url:string}
      expect(file.size).toBe(smallPng.byteLength)

      const list=await req(service,'/api/files',{cookie:aliceCookie})
      expect(list.status).toBe(200)
      const listData=await list.json() as {files:Array<{id:string}>,used:number}
      expect(listData.files.some(f=>f.id===file.id)).toBe(true)
      expect(listData.used).toBe(smallPng.byteLength)
      const aList=await req(service,'/api/admin/files',{cookie:aliceCookie})
      expect(aList.status).toBe(200)

      const dl=await req(service,'/api/content/'+file.id,{cookie:aliceCookie})
      expect(dl.status).toBe(200)
      expect(Buffer.from(await dl.arrayBuffer()).equals(smallPng)).toBe(true)
      const head=await req(service,'/api/content/'+file.id,{method:'HEAD',cookie:aliceCookie})
      expect(head.status).toBe(200)
      expect(head.headers.get('accept-ranges')).toBe('bytes')
      expect(head.headers.get('content-type')).toBe('image/png')
      expect(head.headers.get('content-length')).toBe(String(smallPng.byteLength))
      const partial=await req(service,'/api/content/'+file.id,{cookie:aliceCookie,headers:{range:'bytes=0-15'}})
      expect(partial.status).toBe(206)
      expect(Buffer.from(await partial.arrayBuffer()).equals(smallPng.subarray(0,16))).toBe(true)

      const shOn=await req(service,'/api/files/'+file.id+'/share',{cookie:aliceCookie,body:{enabled:true}})
      expect(shOn.status).toBe(200)
      const shUrl=(await shOn.json() as {shareUrl:string}).shareUrl
      expect(shUrl).toContain('/f/')
      const shPath=new URL(shUrl).pathname
      const pubOpt=await req(service,shPath,{method:'OPTIONS'})
      expect(pubOpt.status).toBe(204)
      const pubGet=await req(service,shPath)
      expect(pubGet.status).toBe(200)
      expect(Buffer.from(await pubGet.arrayBuffer()).equals(smallPng)).toBe(true)

      const shOff=await req(service,'/api/files/'+file.id+'/share',{cookie:aliceCookie,body:{enabled:false}})
      expect(shOff.status).toBe(200)
      expect((await shOff.json() as {shareUrl:string|null}).shareUrl).toBeNull()

      const wmPub=await req(service,'/api/files/'+file.id+'/watermedia',{cookie:aliceCookie,method:'POST'})
      expect(wmPub.status).toBe(200)
      const wmData=await wmPub.json() as {waterUrl:string}
      const wmPath=new URL(wmData.waterUrl).pathname
      const wmOpt=await req(service,wmPath,{method:'OPTIONS'})
      expect(wmOpt.status).toBe(204)
      const wmGet=await req(service,wmPath)
      expect(wmGet.status).toBe(200)
      expect(Buffer.from(await wmGet.arrayBuffer()).equals(smallPng)).toBe(true)
      const wmDel=await req(service,'/api/files/'+file.id+'/watermedia',{cookie:aliceCookie,method:'DELETE'})
      expect(wmDel.status).toBe(200)

      const wmTok=await req(service,'/api/game/watermedia/token',{bearer:aliceGameToken,method:'POST'})
      expect(wmTok.status).toBe(200)
      const {token:wmToken}=await wmTok.json() as {token:string}
      const wmUp=await req(service,'/watermedia/upload',{
        method:'POST',
        rawBody:smallPng,
        headers:{
          'x-watermedia-token':wmToken,
          'x-watermedia-filename':'clip.png',
          'content-length':String(smallPng.byteLength),
        }
      })
      expect(wmUp.status).toBe(200)
      const wmShortId=await wmUp.text()
      const wmShortGet=await req(service,'/watermedia/'+wmShortId)
      expect(wmShortGet.status).toBe(200)
      expect(Buffer.from(await wmShortGet.arrayBuffer()).equals(smallPng)).toBe(true)

      const f1Res=await req(service,'/api/drive/folders',{cookie:aliceCookie,body:{name:'Root',parentId:null}})
      expect(f1Res.status).toBe(200)
      const rootFolder=await f1Res.json() as {id:string}
      const f2Res=await req(service,'/api/drive/folders',{cookie:aliceCookie,body:{name:'Child',parentId:rootFolder.id}})
      expect(f2Res.status).toBe(200)
      const childFolder=await f2Res.json() as {id:string}
      const move=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'move',ids:[file.id],parentId:childFolder.id}})
      expect(move.status).toBe(200)
      const star=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'star',ids:[file.id],starred:true}})
      expect(star.status).toBe(200)
      const grant=await req(service,'/api/drive/access',{cookie:aliceCookie,body:{id:rootFolder.id,name:'bOb',role:'viewer'}})
      expect(grant.status).toBe(200)
      const bobDrive=await req(service,'/api/drive',{cookie:bobCookie})
      expect(bobDrive.status).toBe(200)
      expect((await bobDrive.json() as {files:Array<{id:string}>}).files.some(f=>f.id===file.id)).toBe(true)
      const aliceDrive=await req(service,'/api/drive',{cookie:aliceCookie})
      expect(aliceDrive.status).toBe(200)
      const drivePath='/api/admin/users/'+aliceId+'/drive'
      expect((await req(service,drivePath,{cookie:bobCookie})).status).toBe(403)
      const staff=(await (await req(service,'/api/admin/roles',{cookie:aliceCookie,body:{name:'File Staff',color:'#abcdef',position:10,allow:['files.manage'],deny:[]}})).json()) as {id:string}
      const bobRoles=service.db.user(bobId).roleIds
      expect((await req(service,'/api/admin/users/'+bobId,{cookie:aliceCookie,body:{roleIds:[...bobRoles,staff.id]}})).status).toBe(200)
      try{
        const players=await req(service,'/api/admin/drive/users',{cookie:bobCookie})
        expect(players.status).toBe(200)
        const aliceUser=service.db.user(aliceId)
        const alice={id:aliceId,name:aliceUser.name}
        expect((await players.json() as {users:Array<{id:string,name:string,avatarUrl:string|null}>}).users)
          .toContainEqual({...alice,avatarUrl:aliceUser.look.skin})
        const browse=await req(service,drivePath,{cookie:bobCookie})
        expect(browse.status).toBe(200)
        const snapshot=await browse.json() as {user:typeof alice,files:Array<{id:string,parentId:string|null,url:string}>,folders:Array<{id:string}>}
        expect(snapshot.user).toEqual(alice)
        expect(snapshot.folders).toContainEqual(expect.objectContaining({id:childFolder.id,parentId:rootFolder.id}))
        expect(snapshot.files).toContainEqual(expect.objectContaining({id:file.id,parentId:childFolder.id,url:file.url}))
        expect(snapshot.files.find(row=>row.id===file.id)).not.toHaveProperty('shareUrl')
        expect(snapshot.folders.find(row=>row.id===rootFolder.id)).not.toHaveProperty('grants')
        expect(service.db.one("SELECT actor,target FROM audit WHERE operation='drive.read' AND actor=?",bobId)).toEqual({actor:bobId,target:aliceId})
      }finally{
        expect((await req(service,'/api/admin/users/'+bobId,{cookie:aliceCookie,body:{roleIds:bobRoles}})).status).toBe(200)
        expect((await req(service,'/api/admin/roles/'+staff.id+'/delete',{cookie:aliceCookie,method:'POST'})).status).toBe(200)
      }
      const trash=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'trash',ids:[rootFolder.id]}})
      expect(trash.status).toBe(200)
      const restore=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'restore',ids:[rootFolder.id]}})
      expect(restore.status).toBe(200)
      const moveBack=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'move',ids:[file.id],parentId:null}})
      expect(moveBack.status).toBe(200)
      const trashDir=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'trash',ids:[rootFolder.id]}})
      expect(trashDir.status).toBe(200)
      const purgeDir=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'purge',ids:[rootFolder.id]}})
      expect(purgeDir.status).toBe(200)

      const packRes=await req(service,'/api/packs',{cookie:aliceCookie,body:{name:'TestPack',kind:'sticker',official:true}})
      expect(packRes.status).toBe(200)
      const {id:packId}=await packRes.json() as {id:string}
      const addItem=await req(service,'/api/packs/'+packId+'/items',{cookie:aliceCookie,body:{fileId:file.id,name:'wave'}})
      expect(addItem.status).toBe(200)
      const dupItem=await req(service,'/api/packs/'+packId+'/items',{cookie:aliceCookie,body:{fileId:file.id,name:'wave2'}})
      expect(dupItem.status).toBe(409)
      const collect=await req(service,'/api/packs/'+packId+'/collect',{cookie:bobCookie,body:{added:true}})
      expect(collect.status).toBe(200)
      const collectDup=await req(service,'/api/packs/'+packId+'/collect',{cookie:bobCookie,body:{added:true}})
      expect(collectDup.status).toBe(200)
      const packsList=await req(service,'/api/packs',{cookie:bobCookie})
      expect(packsList.status).toBe(200)
      const packsData=await packsList.json() as {packs:Array<{id:string,items:Array<{id:string,url:string}>}>}
      const itemEntry=packsData.packs.find(p=>p.id===packId)?.items[0]
      expect(itemEntry).toBeDefined()
      const itemBytes=await req(service,itemEntry!.url,{cookie:bobCookie})
      expect(itemBytes.status).toBe(200)
      expect(Buffer.from(await itemBytes.arrayBuffer()).equals(smallPng)).toBe(true)

      const blockedDel=await req(service,'/api/files/'+file.id+'/delete',{cookie:aliceCookie,method:'POST'})
      expect(blockedDel.status).toBe(409)

      const shKeep1=await req(service,'/api/files/'+file.id+'/share',{cookie:aliceCookie,body:{enabled:true}})
      expect(shKeep1.status).toBe(200)
      const shKeepUrl1=(await shKeep1.json() as {shareUrl:string}).shareUrl
      const ren=await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'rename',ids:[file.id],name:'renamed-pic.png'}})
      expect(ren.status).toBe(200)
      const shKeep2=await req(service,'/api/files/'+file.id+'/share',{cookie:aliceCookie,body:{enabled:true}})
      expect(shKeep2.status).toBe(200)
      expect((await shKeep2.json() as {shareUrl:string}).shareUrl).toBe(shKeepUrl1)
      await req(service,'/api/files/'+file.id+'/share',{cookie:aliceCookie,body:{enabled:false}})

      const bobUp=await req(service,'/api/files',{
        cookie:bobCookie,
        rawBody:smallPng,
        headers:{'x-file-name':'bob-shared.png','content-length':String(smallPng.byteLength)},
      })
      expect(bobUp.status).toBe(200)
      const bobFileId=(await bobUp.json() as {id:string}).id
      const shareRoot=(await (await req(service,'/api/drive/folders',{cookie:aliceCookie,body:{name:'SharedRoot',parentId:null}})).json() as {id:string}).id
      const shareLeaf=(await (await req(service,'/api/drive/folders',{cookie:aliceCookie,body:{name:'SharedLeaf',parentId:shareRoot}})).json() as {id:string}).id
      expect((await req(service,'/api/drive/access',{cookie:aliceCookie,body:{id:shareRoot,name:'Bob',role:'editor'}})).status).toBe(200)
      expect((await req(service,'/api/drive/action',{cookie:bobCookie,body:{action:'move',ids:[bobFileId],parentId:shareLeaf}})).status).toBe(200)
      expect((await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'trash',ids:[shareRoot]}})).status).toBe(200)
      const bobDriveAfter=await (await req(service,'/api/drive',{cookie:bobCookie})).json() as {files:Array<{id:string,parentId:string|null}>}
      expect(bobDriveAfter.files.find(f=>f.id===bobFileId)?.parentId).toBeNull()
      expect((await req(service,'/api/drive/action',{cookie:aliceCookie,body:{action:'purge',ids:[shareRoot]}})).status).toBe(200)
      expect((await req(service,'/api/files/'+bobFileId+'/delete',{cookie:bobCookie,method:'POST'})).status).toBe(200)
    })

    test('chat (send, history, reactions, groups, DM, media, pack items)',async()=>{
      const snap=await req(service,'/api/chat',{bearer:aliceGameToken})
      expect(snap.status).toBe(200)
      const snap2=await req(service,'/api/chat/snapshot',{bearer:aliceGameToken,method:'POST'})
      expect(snap2.status).toBe(200)
      const players=await req(service,'/api/chat/players',{bearer:aliceGameToken})
      expect(players.status).toBe(200)

      const s1=await req(service,'/api/chat/send',{bearer:aliceGameToken,body:{channelId:'global',clientId:'msg-1',text:'hello @Bob'}})
      expect(s1.status).toBe(200)
      const m1=(await s1.json() as {message:{id:string}}).message
      const s1Dup=await req(service,'/api/chat/send',{bearer:aliceGameToken,body:{channelId:'global',clientId:'msg-1',text:'hello @Bob'}})
      expect(s1Dup.status).toBe(200)
      expect((await s1Dup.json() as {message:{id:string}}).message.id).toBe(m1.id)
      const s1Conflict=await req(service,'/api/chat/send',{bearer:aliceGameToken,body:{channelId:'server',clientId:'msg-1',text:'wrong channel'}})
      expect(s1Conflict.status).toBe(409)

      const s2=await req(service,'/api/chat/send',{bearer:bobGameToken,body:{channelId:'global',clientId:'msg-2',text:'hi Alice',replyToId:m1.id}})
      expect(s2.status).toBe(200)
      const m2=(await s2.json() as {message:{id:string}}).message
      expect(m2).toMatchObject({replyToId:m1.id,reply:{id:m1.id,text:'hello @Bob'}})

      const stylePath='/api/chat/name-preference'
      const styleWrite=await req(service,stylePath,{cookie:aliceCookie,body:{nameStyle:'display'}})
      expect(styleWrite.status).toBe(200)
      const styleRead=await req(service,stylePath,{bearer:aliceDesktopToken})
      expect(await styleRead.json()).toEqual({nameStyle:'display'})
      const restoredStyle=await req(service,stylePath,{bearer:aliceGameToken,body:{nameStyle:'minecraft'}})
      expect(await restoredStyle.json()).toEqual({nameStyle:'minecraft'})

      const read=await req(service,'/api/chat/read',{cookie:aliceCookie,body:{channelId:'global',messageId:m2.id}})
      expect(read.status).toBe(200)
      expect(await read.json()).toMatchObject({lastReadId:m2.id,firstUnreadId:null})
      const staleRead=await req(service,'/api/chat/read',{bearer:aliceGameToken,body:{channelId:'global',messageId:m1.id}})
      expect(staleRead.status).toBe(200)
      expect(await staleRead.json()).toMatchObject({lastReadId:m2.id})

      const around=await req(service,'/api/chat/history',{bearer:aliceGameToken,body:{channelId:'global',around:m2.id}})
      expect(around.status).toBe(200)
      expect(await around.json()).toMatchObject({messages:[{id:m1.id},{id:m2.id,replyToId:m1.id}],hasNewer:false})

      const hist=await req(service,'/api/chat/history',{bearer:aliceGameToken,body:{channelId:'global',before:m2.id}})
      expect(hist.status).toBe(200)
      expect((await hist.json() as {messages:Array<{id:string}>}).messages.map(m=>m.id)).toContain(m1.id)

      const rOn=await req(service,'/api/chat/react',{bearer:aliceGameToken,body:{messageId:m2.id,emoji:':like:'}})
      expect(rOn.status).toBe(200)
      expect(await rOn.json()).toEqual({reactions:[{emoji:':like:',count:1,me:1}]})
      const rOff=await req(service,'/api/chat/react',{bearer:aliceGameToken,body:{messageId:m2.id,emoji:':like:'}})
      expect(rOff.status).toBe(200)
      expect(await rOff.json()).toEqual({reactions:[]})

      const mediaUp=await req(service,'/api/chat/media/upload',{
        bearer:aliceGameToken,
        rawBody:smallPng,
        headers:{'x-chat-channel':'global','x-file-name':'chat.png','content-length':String(smallPng.byteLength)},
      })
      expect(mediaUp.status).toBe(200)
      const mediaId=(await mediaUp.json() as {media:{id:string}}).media.id
      const mediaSend=await req(service,'/api/chat/send',{bearer:aliceGameToken,body:{channelId:'global',clientId:'msg-img-1',text:'look',media:{kind:'image',mediaId}}})
      expect(mediaSend.status).toBe(200)
      const mediaGet=await req(service,'/api/chat/media/'+mediaId,{bearer:bobGameToken})
      expect(mediaGet.status).toBe(200)
      expect(Buffer.from(await mediaGet.arrayBuffer()).length).toBeGreaterThan(0)

      const cPacks=await req(service,'/api/chat/packs',{bearer:bobGameToken})
      expect(cPacks.status).toBe(200)
      const cPacksData=await cPacks.json() as {packs:Array<{id:string,items:Array<{id:string,url:string}>}>}
      const pItem=cPacksData.packs[0]?.items[0]
      expect(pItem).toBeDefined()
      const pItemGet=await req(service,pItem!.url,{bearer:bobGameToken})
      expect(pItemGet.status).toBe(200)
      expect(pItemGet.headers.get('content-type')).toBe('image/png')
      const stickerSend=await req(service,'/api/chat/send',{bearer:bobGameToken,body:{
        channelId:'global',clientId:'msg-pack-stk-1',text:'',
        media:{kind:'pack_sticker',packId:cPacksData.packs[0]!.id,itemId:pItem!.id}
      }})
      expect(stickerSend.status).toBe(200)

      const tmpMediaUp=await req(service,'/api/chat/media/upload',{
        bearer:aliceGameToken,rawBody:smallPng,
        headers:{'x-chat-channel':'global','x-file-name':'tmp.png','content-length':String(smallPng.byteLength)},
      })
      expect(tmpMediaUp.status).toBe(200)
      const tmpMediaId=(await tmpMediaUp.json() as {media:{id:string}}).media.id
      expect((await req(service,'/api/chat/media/'+tmpMediaId+'/delete',{bearer:aliceGameToken,method:'POST'})).status).toBe(200)

      const grp=await req(service,'/api/chat/group',{bearer:aliceGameToken,body:{title:'PG Group',access:'request',members:[],fullHistory:false}})
      expect(grp.status).toBe(200)
      const grpId=(await grp.json() as {channel:{id:string}}).channel.id
      const grps=await req(service,'/api/chat/groups',{bearer:bobGameToken})
      expect(grps.status).toBe(200)
      const joinReq=await req(service,'/api/chat/join',{bearer:bobGameToken,body:{channelId:grpId}})
      expect(joinReq.status).toBe(200)
      expect((await joinReq.json() as {requested:boolean}).requested).toBe(true)
      const reqList=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId)+'/requests',{bearer:aliceGameToken})
      expect(reqList.status).toBe(200)
      const approve=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId)+'/requests/'+encodeURIComponent(bobId)+'/approve',{bearer:aliceGameToken,method:'POST'})
      expect(approve.status).toBe(200)
      const grpDetail=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId),{bearer:aliceGameToken})
      expect(grpDetail.status).toBe(200)
      const grpUpd=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId)+'/update',{bearer:aliceGameToken,body:{title:'PG Group v2',access:'open',fullHistory:true}})
      expect(grpUpd.status).toBe(200)
      const grpRm=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId)+'/members/'+encodeURIComponent(bobId)+'/remove',{bearer:aliceGameToken,method:'POST'})
      expect(grpRm.status).toBe(200)
      const grpInv=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId)+'/invite',{bearer:aliceGameToken,body:{userId:bobId}})
      expect(grpInv.status).toBe(200)
      const leave=await req(service,'/api/chat/groups/'+encodeURIComponent(grpId)+'/leave',{bearer:bobGameToken,method:'POST'})
      expect(leave.status).toBe(200)

      const grp2=await req(service,'/api/chat/group',{bearer:aliceGameToken,body:{title:'PG Group 2',access:'request',members:[],fullHistory:false}})
      expect(grp2.status).toBe(200)
      const grp2Id=(await grp2.json() as {channel:{id:string}}).channel.id
      expect((await req(service,'/api/chat/join',{bearer:bobGameToken,body:{channelId:grp2Id}})).status).toBe(200)
      expect((await req(service,'/api/chat/groups/'+encodeURIComponent(grp2Id)+'/requests/'+encodeURIComponent(bobId)+'/reject',{bearer:aliceGameToken,method:'POST'})).status).toBe(200)
      expect((await req(service,'/api/chat/groups/'+encodeURIComponent(grp2Id)+'/update',{bearer:aliceGameToken,body:{access:'open'}})).status).toBe(200)
      const beforeBobJoin=await req(service,'/api/chat/send',{bearer:aliceGameToken,body:{channelId:grp2Id,clientId:'grp2-before',text:'before bob'}})
      expect(beforeBobJoin.status).toBe(200)
      const openJoin=await req(service,'/api/chat/join',{bearer:bobGameToken,body:{channelId:grp2Id}})
      expect(openJoin.status).toBe(200)
      expect(await openJoin.json()).toMatchObject({ok:true,requested:false})
      const bobHist=await req(service,'/api/chat/history',{bearer:bobGameToken,body:{channelId:grp2Id}})
      expect(bobHist.status).toBe(200)
      expect((await bobHist.json() as {messages:Array<{text:string}>}).messages.some(m=>m.text==='before bob')).toBe(false)
      const aliceLeave=await req(service,'/api/chat/groups/'+encodeURIComponent(grp2Id)+'/leave',{bearer:aliceGameToken,method:'POST'})
      expect(aliceLeave.status).toBe(200)
      expect(await aliceLeave.json()).toEqual({ok:true,deleted:false})
      const bobDetail=await req(service,'/api/chat/groups/'+encodeURIComponent(grp2Id),{bearer:bobGameToken})
      expect(bobDetail.status).toBe(200)
      expect((await bobDetail.json() as {isOwner:boolean}).isOwner).toBe(true)
      const bobLeave=await req(service,'/api/chat/groups/'+encodeURIComponent(grp2Id)+'/leave',{bearer:bobGameToken,method:'POST'})
      expect(bobLeave.status).toBe(200)
      expect(await bobLeave.json()).toEqual({ok:true,deleted:true})

      const dm=await req(service,'/api/chat/dm',{bearer:aliceGameToken,body:{userId:bobId}})
      expect(dm.status).toBe(200)
      const dmId=(await dm.json() as {channel:{id:string}}).channel.id
      const dmSend=await req(service,'/api/chat/send',{bearer:aliceGameToken,body:{channelId:dmId,clientId:'dm-1',text:'secret dm'}})
      expect(dmSend.status).toBe(200)
    })

    test('metrics policy, config, sample ingestion, rate limit, and aggregation',async()=>{
      const bobPol=await req(service,'/api/metrics/policy',{cookie:bobCookie})
      expect(bobPol.status).toBe(403)
      const pol0=await req(service,'/api/metrics/policy',{cookie:aliceCookie})
      expect(pol0.status).toBe(200)
      expect((await pol0.json() as {enabled:boolean}).enabled).toBe(false)

      const polSet=await req(service,'/api/metrics/policy',{cookie:aliceCookie,body:{enabled:true,intervalSeconds:15,retentionDays:30,alertThresholdSessions:2,alertWindowMinutes:60,alertCooldownMinutes:5}})
      expect(polSet.status).toBe(200)
      const cfg=await req(service,'/api/metrics/config',{bearer:aliceGameToken})
      expect(cfg.status).toBe(200)
      expect(await cfg.json()).toEqual({enabled:true,intervalSeconds:15})

      const sessionId=crypto.randomUUID()
      const sample=await req(service,'/api/metrics/sample',{bearer:aliceGameToken,body:{
        version:'1.0.0-pg',
        session:sessionId,
        at:new Date().toISOString(),
        values:{fps:60.5,frameMs:16.5,pingMs:42,jvmUsedMb:1024,jvmMaxMb:4096},
        errors:['network'],
      }})
      expect(sample.status).toBe(200)
      const tooSoon=await req(service,'/api/metrics/sample',{bearer:aliceGameToken,body:{
        version:'1.0.0-pg',
        session:sessionId,
        at:new Date().toISOString(),
        values:{fps:55},
      }})
      expect(tooSoon.status).toBe(429)

      const sessionId2=crypto.randomUUID()
      const sample2=await req(service,'/api/metrics/sample',{bearer:bobGameToken,body:{
        version:'1.0.0-pg',
        session:sessionId2,
        at:new Date().toISOString(),
        values:{fps:58.5},
        errors:['network'],
      }})
      expect(sample2.status).toBe(200)

      const agg=await req(service,'/api/admin/metrics',{cookie:aliceCookie})
      expect(agg.status).toBe(200)
      const aggData=await agg.json() as {
        alerts:Array<{version:string,category:string,affectedSessions:number}>
        versions:Array<{version:string,samples:number,crashes:number,fps:number,alert:boolean,alertCategories:string[]}>
      }
      expect(aggData.versions[0]).toMatchObject({version:'1.0.0-pg',samples:2,crashes:2,fps:59.5,alert:true,alertCategories:['network']})
      expect(aggData.alerts.some(a=>a.version==='1.0.0-pg'&&a.category==='network'&&a.affectedSessions===2)).toBe(true)
    })

    test('pack releases, channels, player access, rollback, and download byte equality',async()=>{
      const jarBytes=Buffer.from('PK\x03\x04mediachat-jar-test-payload-v1')
      const extraBytes=Buffer.from('PK\x03\x04extra-mod-payload-v1')
      mkdirSync(join(dataDir,'mods'),{recursive:true})
      writeFileSync(join(dataDir,'mods','MediaChat.jar'),jarBytes)

      async function uploadPackItem(path:string,bytes:Buffer){
        const form=new FormData()
        form.append('path',path)
        form.append('file',new File([Uint8Array.from(bytes)],path.split('/').pop()!))
        const res=await req(service,'/api/pack/admin/item',{cookie:aliceCookie,rawBody:form})
        expect(res.status).toBe(200)
        return res
      }
      await uploadPackItem('mods/ExtraMod.jar',extraBytes)

      const draft=await req(service,'/api/pack/admin',{cookie:aliceCookie})
      expect(draft.status).toBe(200)

      const pub1=await req(service,'/api/pack/admin/publish',{cookie:aliceCookie,body:{channel:'stable',version:'1.0.0',note:'Initial stable'}})
      expect(pub1.status).toBe(200)
      const pubDup=await req(service,'/api/pack/admin/publish',{cookie:aliceCookie,body:{channel:'stable',version:'1.0.0'}})
      expect(pubDup.status).toBe(409)

      const extraV2=Buffer.from('PK\x03\x04extra-mod-payload-v2-test')
      await uploadPackItem('mods/ExtraMod.jar',extraV2)
      const pubTest=await req(service,'/api/pack/admin/publish',{cookie:aliceCookie,body:{channel:'test',version:'1.1.0-test',note:'Test build'}})
      expect(pubTest.status).toBe(200)

      const allPlayers=await req(service,'/api/pack/admin/players',{cookie:aliceCookie})
      expect(allPlayers.status).toBe(200)
      expect((await allPlayers.json() as {players:Array<{id:string}>}).players.length).toBeGreaterThanOrEqual(2)
      const players=await req(service,'/api/pack/admin/players?q=bob',{cookie:aliceCookie})
      expect(players.status).toBe(200)
      const playersData=await players.json() as {players:Array<{id:string,name:string,linked:boolean,channel:string}>}
      expect(playersData.players[0]).toMatchObject({id:bobId,name:'Bob',linked:false,channel:'stable'})
      const grantTest=await req(service,'/api/pack/admin/access',{cookie:aliceCookie,body:{userId:bobId,channel:'test'}})
      expect(grantTest.status).toBe(200)

      const alicePack=await req(service,'/api/pack',{bearer:aliceDesktopToken})
      expect(alicePack.status).toBe(200)
      const alicePackJson=await alicePack.json() as {version:string,mods:Array<{name:string,url:string}>}
      expect(alicePackJson.version).toBe('1.0.0')
      const bobPack=await req(service,'/api/pack',{bearer:bobDesktopToken})
      expect(bobPack.status).toBe(200)
      const bobPackJson=await bobPack.json() as {version:string,mods:Array<{name:string,url:string}>}
      expect(bobPackJson.version).toBe('1.1.0-test')

      const aliceExtra=alicePackJson.mods.find(m=>m.name==='ExtraMod.jar')!
      const bobExtra=bobPackJson.mods.find(m=>m.name==='ExtraMod.jar')!
      const dlAlice=await req(service,aliceExtra.url,{bearer:aliceDesktopToken})
      expect(dlAlice.status).toBe(200)
      expect(Buffer.from(await dlAlice.arrayBuffer()).equals(extraBytes)).toBe(true)
      const dlBob=await req(service,bobExtra.url,{bearer:bobDesktopToken})
      expect(dlBob.status).toBe(200)
      expect(Buffer.from(await dlBob.arrayBuffer()).equals(extraV2)).toBe(true)

      const testedResponse=await req(service,'/api/pack?optional=1',{bearer:bobDesktopToken})
      expect(testedResponse.status).toBe(200)
      const tested=await testedResponse.json() as {releaseId:string}
      const report=await req(service,'/api/pack/install-report',{bearer:bobDesktopToken,body:{releaseId:tested.releaseId}})
      expect(report.status).toBe(200)
      const promote=await req(service,'/api/pack/admin/promote',{cookie:aliceCookie,body:{releaseId:tested.releaseId}})
      expect(promote.status).toBe(200)
      expect(await promote.json()).toMatchObject({channels:{stable:{activeReleaseId:tested.releaseId,installedCount:1}}})
      const promoted=await req(service,'/api/pack?optional=1',{bearer:aliceDesktopToken})
      expect(await promoted.json()).toEqual(tested)

      const pub2=await req(service,'/api/pack/admin/publish',{cookie:aliceCookie,body:{channel:'stable',version:'1.2.0'}})
      expect(pub2.status).toBe(200)
      const rb=await req(service,'/api/pack/admin/rollback',{cookie:aliceCookie,body:{channel:'stable',version:'1.0.0'}})
      expect(rb.status).toBe(200)
      const afterRb=await req(service,'/api/pack',{bearer:aliceDesktopToken})
      expect((await afterRb.json() as {version:string}).version).toBe('1.0.0')

      const revoke=await req(service,'/api/pack/admin/access/'+bobId,{cookie:aliceCookie,method:'DELETE'})
      expect(revoke.status).toBe(200)
      const bobAfter=await req(service,'/api/pack',{bearer:bobDesktopToken})
      expect((await bobAfter.json() as {version:string}).version).toBe('1.0.0')
    })

    test('servers, heartbeat, stats ingestion, achievements, and /api/stats/me',async()=>{
      const create=await req(service,'/api/admin/servers',{cookie:aliceCookie,body:{
        id:'main',name:'Main PG',address:TRUSTED_SERVER,description:'PG test server',
        enabled:true,maxPlayers:50,heartbeatIntervalSec:15,
      }})
      expect(create.status).toBe(200)
      const adminList=await req(service,'/api/admin/servers',{cookie:aliceCookie})
      expect(adminList.status).toBe(200)
      expect((await adminList.json() as {servers:Array<{id:string}>}).servers.map(s=>s.id)).toEqual(['main'])

      const settingsUpd=await req(service,'/api/admin/servers/main/settings',{cookie:aliceCookie,body:{motd:'Hello PG19'}})
      expect(settingsUpd.status).toBe(200)
      const pubList=await req(service,'/api/servers',{cookie:bobCookie})
      expect(pubList.status).toBe(200)
      const srvCfg=await req(service,'/api/game/servers/main/settings',{bearer:SERVER_KEY})
      expect(srvCfg.status).toBe(200)

      const t0=Date.now()
      const hb1=await req(service,'/api/game/servers/heartbeat',{bearer:SERVER_KEY,body:{
        serverId:'main',sentAt:t0,version:'1.21.1',tps:19.95,mspt:12.4,profileIds:[aliceProfileId],onlineCount:1,
      }})
      expect(hb1.status).toBe(200)
      expect(await hb1.json()).toMatchObject({trackedCount:1,unmappedCount:0})

      const statsBody={
        serverId:'main',eventId:'evt-1',
        players:[{
          profileId:aliceProfileId,messagesCount:5,blocksBroken:120,blocksPlaced:45,
          mobsKilled:7,deaths:1,distanceCm:50000,itemsCrafted:12,
          achievements:[{key:'minecraft:story/mine_stone',title:'Stone Age',category:'story'}],
        }],
      }
      const st1=await req(service,'/api/game/servers/stats',{bearer:SERVER_KEY,body:statsBody})
      expect(st1.status).toBe(200)
      expect(await st1.json()).toMatchObject({duplicate:false,appliedPlayers:1,achievementsAdded:1})
      const stDup=await req(service,'/api/game/servers/stats',{bearer:SERVER_KEY,body:statsBody})
      expect(stDup.status).toBe(200)
      expect(await stDup.json()).toMatchObject({duplicate:true,appliedPlayers:0})

      const meStats=await req(service,'/api/stats/me',{cookie:aliceCookie})
      expect(meStats.status).toBe(200)
      const ms=await meStats.json() as {online:boolean,totals:{messagesCount:number,blocksBroken:number,achievementsCount:number},recentSessions:Array<{active:boolean}>,achievements:Array<{key:string}>}
      expect(ms.online).toBe(true)
      expect(ms.totals).toMatchObject({messagesCount:5,blocksBroken:120,achievementsCount:1})
      expect(ms.recentSessions[0]?.active).toBe(true)
      expect(ms.achievements[0]?.key).toBe('minecraft:story/mine_stone')

      const hbStop=await req(service,'/api/game/servers/heartbeat',{bearer:SERVER_KEY,body:{
        serverId:'main',sentAt:t0+1000,stopping:true,profileIds:[],onlineCount:0,
      }})
      expect(hbStop.status).toBe(200)
      const meStatsAfter=await req(service,'/api/stats/me',{cookie:aliceCookie})
      expect((await meStatsAfter.json() as {online:boolean}).online).toBe(false)

      const del=await req(service,'/api/admin/servers/main',{cookie:aliceCookie,method:'DELETE'})
      expect(del.status).toBe(200)
    })

    test('documents files.ts watermedia_links unique-error check gap on PostgreSQL',async()=>{
      const up=await req(service,'/api/files',{
        cookie:aliceCookie,
        rawBody:smallPng,
        headers:{'x-file-name':'wm-dup.png','content-length':String(smallPng.byteLength)},
      })
      expect(up.status).toBe(200)
      const fileId=(await up.json() as {id:string}).id
      service.db.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?)','wmdup123',fileId,aliceId,new Date().toISOString())
      let caught:(Error&{errno?:string})|undefined
      try{
        service.db.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?)','wmdup123',fileId,aliceId,new Date().toISOString())
      }catch(e){caught=e as Error&{errno?:string}}
      expect(caught?.errno).toBe('23505')
      expect(caught?.message.includes('UNIQUE constraint failed')).toBe(false)
    })

    test('real TCP HTTP server (Bun.serve) serves health, downloads, ranges, HEAD, and SSE events',async()=>{
      const live=startHttpTestService({
        dir:dataDir,
        serverKey:SERVER_KEY,
        mods:join(dataDir,'mods'),
        exe:join(dataDir,'MediaChat.exe'),
        newWorld:true,
      })
      const {server,origin:tcpOrigin}=live
      try{
        const h=await fetch(tcpOrigin+'/api/health')
        expect(h.status).toBe(200)
        expect(await h.json()).toEqual({ok:true,version:releaseVersion})

        const up=await fetch(tcpOrigin+'/api/files',{
          method:'POST',
          headers:{
            cookie:aliceCookie,
            origin:tcpOrigin,
            'x-file-name':'tcp-test.png',
            'content-length':String(smallPng.byteLength),
          },
          body:Uint8Array.from(smallPng),
        })
        expect(up.status).toBe(200)
        const uploaded=await up.json() as {id:string,size:number}
        const dl=await fetch(tcpOrigin+'/api/content/'+uploaded.id,{headers:{cookie:aliceCookie}})
        expect(dl.status).toBe(200)
        expect(Buffer.from(await dl.arrayBuffer()).equals(smallPng)).toBe(true)

        const part=await fetch(tcpOrigin+'/api/content/'+uploaded.id,{headers:{cookie:aliceCookie,range:'bytes=0-31'}})
        expect(part.status).toBe(206)
        expect(Buffer.from(await part.arrayBuffer()).equals(smallPng.subarray(0,32))).toBe(true)

        const head=await fetch(tcpOrigin+'/api/content/'+uploaded.id,{method:'HEAD',headers:{cookie:aliceCookie}})
        expect(head.status).toBe(200)
        expect(head.headers.get('content-length')).toBe(String(smallPng.byteLength))

        const ac=new AbortController()
        const sse=await fetch(tcpOrigin+'/api/game/events',{
          headers:{authorization:'Bearer '+bobGameToken},
          signal:ac.signal,
        })
        expect(sse.status).toBe(200)
        expect(sse.headers.get('content-type')).toContain('text/event-stream')
        const reader=sse.body!.getReader()
        const dec=new TextDecoder()
        const firstChunk=await reader.read()
        expect(dec.decode(firstChunk.value)).toContain('event: ready')
        expect(dec.decode(firstChunk.value)).toContain('"resync":true')
        const sendRes=await fetch(tcpOrigin+'/api/chat/send',{
          method:'POST',
          headers:{authorization:'Bearer '+aliceGameToken,origin:tcpOrigin,'content-type':'application/json'},
          body:JSON.stringify({channelId:'global',clientId:'sse-live-1',text:'live event ping'}),
        })
        expect(sendRes.status).toBe(200)
        const secondChunk=await reader.read()
        expect(dec.decode(secondChunk.value)).toContain('event: chat')
        ac.abort()
        await reader.cancel().catch(()=>{})
      }finally{
        await server.stop(true)
        closeEvents(live.db)
        live.db.db.close()
      }
    })

    test('moderation resolve/ban/filter, community block/unblock, and role update',async()=>{
      const rc=await req(service,'/api/admin/roles',{cookie:aliceCookie,body:{name:'ModRole',color:'#4488cc',position:20,allow:['chat.moderate'],deny:[]}})
      expect(rc.status).toBe(200)
      const modRoleId=(await rc.json() as {id:string}).id
      const ru=await req(service,'/api/admin/roles',{cookie:aliceCookie,body:{id:modRoleId,name:'ModRole2',color:'#5599dd',position:25,allow:['chat.moderate','reports.view'],deny:[]}})
      expect(ru.status).toBe(200)
      const sysGuard=await req(service,'/api/admin/roles',{cookie:aliceCookie,body:{id:'owner',name:'Hacked',color:'#000000',position:1,allow:[],deny:[]}})
      expect(sysGuard.status).toBe(403)
      expect((await req(service,'/api/admin/roles/'+modRoleId+'/delete',{cookie:aliceCookie,method:'POST'})).status).toBe(200)

      const rCharlie=await req(service,'/api/register',{body:{name:'Charlie',email:'charlie@example.com',password:'Password123!'}})
      expect(rCharlie.status).toBe(200)
      const compCharlie=await req(service,'/api/complaints',{cookie:bobCookie,body:{name:'Charlie',reason:'Complaint for resolve test'}})
      expect(compCharlie.status).toBe(200)
      const compCharlieId=(await compCharlie.json() as {id:string}).id
      const selfResolve=await req(service,'/api/admin/complaints/'+(await (await req(service,'/api/admin/moderation?name=Alice',{cookie:aliceCookie})).json() as {complaints:Array<{id:string,resolved:string|null}>}).complaints.find(c=>!c.resolved)!.id+'/resolve',{cookie:aliceCookie,body:{resolution:'Should fail'}})
      expect(selfResolve.status).toBe(403)
      const modFiltered=await req(service,'/api/admin/moderation?name=Charlie',{cookie:aliceCookie})
      expect(modFiltered.status).toBe(200)
      const mfData=await modFiltered.json() as {complaints:Array<{id:string,resolved:string|null}>}
      expect(mfData.complaints.some(c=>c.id===compCharlieId&&!c.resolved)).toBe(true)
      expect((await req(service,'/api/admin/complaints/'+compCharlieId+'/resolve',{cookie:aliceCookie,body:{resolution:'Reviewed and closed'}})).status).toBe(200)

      const ban=await req(service,'/api/admin/moderation',{cookie:aliceCookie,body:{name:'Bob',kind:'ban',reason:'Temp ban',minutes:5}})
      expect(ban.status).toBe(200)
      const banId=(await ban.json() as {id:string}).id
      const bobBanned=await (await req(service,'/api/me',{cookie:bobCookie})).json() as {permissions:string[]}
      expect(bobBanned.permissions).not.toContain('game.join')
      expect(bobBanned.permissions).not.toContain('chat.send')
      expect((await req(service,'/api/admin/moderation/'+banId+'/revoke',{cookie:aliceCookie,method:'POST'})).status).toBe(200)
      const bobUnbanned=await (await req(service,'/api/me',{cookie:bobCookie})).json() as {permissions:string[]}
      expect(bobUnbanned.permissions).toContain('game.join')

      expect((await req(service,'/api/community/block',{cookie:aliceCookie,body:{userId:bobId}})).status).toBe(200)
      const commAfterBlock=await (await req(service,'/api/community',{cookie:aliceCookie})).json() as {friends:unknown[],blocks:Array<{id:string}>}
      expect(commAfterBlock.friends.length).toBe(0)
      expect(commAfterBlock.blocks.map(b=>b.id)).toEqual([bobId])
      expect((await req(service,'/api/community/unblock',{cookie:aliceCookie,body:{userId:bobId}})).status).toBe(200)
    })

    test('migrates PostgreSQL legacy owners and respects database revocation across restart',()=>{
      const aliceRoles=service.db.user(aliceId).roleIds
      const bobRoles=service.db.user(bobId).roleIds
      service.db.atomic(()=>{
        service.db.run('DELETE FROM instance_owner_bootstrap WHERE id=1')
        service.db.run('DELETE FROM instance_owners WHERE userId=?',aliceId)
        service.db.run("INSERT INTO roles VALUES('owner','Old owner','#abcdef',1000000,'[]','[]',1)")
        service.db.run("INSERT INTO membership VALUES(?,'owner'),(?,'owner')",aliceId,bobId)
      })
      const migrated=new Store(service.db.config)
      try{
        expect(migrated.user(aliceId)).toMatchObject({isOwner:true,roleIds:aliceRoles})
        expect(migrated.user(bobId)).toMatchObject({isOwner:true,roleIds:bobRoles})
        expect(migrated.one("SELECT id FROM roles WHERE id='owner'")).toBeNull()
        migrated.run('DELETE FROM instance_owners WHERE userId=?',bobId)
      }finally{migrated.db.close()}
      const restarted=new Store(service.db.config)
      try{
        expect(restarted.user(aliceId).isOwner).toBe(true)
        expect(restarted.user(bobId)).toMatchObject({isOwner:false,roleIds:bobRoles})
      }finally{restarted.db.close()}
    })

    test('findTopLevelKeyword ignores parenthesized keywords when rewriting INSERT OR IGNORE',()=>{
      expect(postgresSql("INSERT OR IGNORE INTO t VALUES('a', (SELECT x FROM u WHERE CONFLICT='y'))"))
        .toBe("INSERT INTO t VALUES('a', (SELECT x FROM u WHERE CONFLICT='y')) ON CONFLICT DO NOTHING")
    })
  })
}
