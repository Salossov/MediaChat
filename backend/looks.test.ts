import {afterEach,beforeEach,describe,expect,it,spyOn} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {createService} from './service'
import {hash,secret,type Params,type Routes,type Store} from './core'
import {
  isAllowedOfficialTextureUrl,
  isValidCapeDimensions,
  looks,
  MAX_LOOK_PROFILES,
  parseOfficialTextures,
  resolveOfficialLook,
  stopOfficialLookRefreshes
} from './looks'
import {events,closeEvents} from './events'
import {media} from './files'

const tokens={
  aliceWeb:'alice-web-token',
  aliceGame:'alice-game-token',
  bobWeb:'bob-web-token',
  bobGame:'bob-game-token',
  noJoinGame:'nojoin-game-token'
}
const ids={
  alice:'11111111-1111-4111-8111-111111111111',
  aliceProfile:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  bob:'22222222-2222-4222-8222-222222222222',
  bobProfile:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  carol:'33333333-3333-4333-8333-333333333333',
  carolProfile:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  dave:'44444444-4444-4444-8444-444444444444',
  daveProfile:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  daveBound:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  unknown:'99999999-9999-4999-8999-999999999999'
}

let dir=''
let origin=''
let db:Store
let handlers:Map<string,(req:Request,params:Params)=>unknown>
let stop:(()=>Promise<void>)|null=null

async function makePng(height:number,r:number,g:number,b:number){
  return await sharp({create:{width:64,height,channels:4,background:{r,g,b,alpha:1}}}).png().toBuffer()
}

async function dataUrl(buf:Buffer){
  return 'data:image/png;base64,'+buf.toString('base64')
}

async function call(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'mediachat-looks-'))
  const port=40000+Math.floor(Math.random()*15000)
  origin='http://127.0.0.1:'+port
  const svc=createService({
    dir:join(dir,'db'),
    origin,
    serverKey:secret(),
    mods:join(dir,'mods'),
    exe:join(dir,'unused.exe')
  })
  db=svc.db
  handlers=new Map()
  const route:Routes=(method,path,fn)=>handlers.set(method+' '+path,fn)
  media(db,route)
  looks(db,route)
  events(db,route)
  stop=async()=>{
    stopOfficialLookRefreshes(db)
    closeEvents(db)
    db.db.close()
    Bun.gc(true)
    await Bun.sleep(25)
    rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50})
  }

  db.run('INSERT INTO users(id,name,email,password,minecraft,officialSkinAt) VALUES(?,?,?,?,?,?)',ids.alice,'Alice','alice@example.test','pw',ids.aliceProfile.replaceAll('-',''),Date.now())
  db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',ids.bob,'Bob','bob@example.test','pw')
  db.run('INSERT INTO users(id,name,email,password,minecraft,officialSkinAt) VALUES(?,?,?,?,?,?)',ids.carol,'Carol','carol@example.test','pw',ids.carolProfile.replaceAll('-',''),Date.now())
  db.run('INSERT INTO users(id,name,email,password,minecraft,officialSkinAt) VALUES(?,?,?,?,?,?)',ids.dave,'Dave','dave@example.test','pw',ids.daveProfile.replaceAll('-',''),Date.now())

  db.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',ids.alice,ids.aliceProfile,'licensed',new Date().toISOString())
  db.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',ids.bob,ids.bobProfile,'guest',new Date().toISOString())
  db.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',ids.dave,ids.daveBound,'guest',new Date().toISOString())

  db.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",ids.alice)
  db.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",ids.bob)
  db.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",ids.carol)

  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.aliceWeb),ids.alice,'web',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.aliceGame),ids.alice,'game',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.bobWeb),ids.bob,'web',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.bobGame),ids.bob,'game',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.noJoinGame),ids.dave,'game',Date.now()+60_000)
})

afterEach(async()=>{
  if(stop){const fn=stop;stop=null;await fn()}
})

describe('game looks API',()=>{
  it('requires a valid game session with game.join permission',async()=>{
    await expect(call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({profiles:[]})
    }))).rejects.toMatchObject({status:401})

    await expect(call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},body:JSON.stringify({profiles:[]})
    }))).rejects.toMatchObject({status:403})

    await expect(call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',headers:{Authorization:'Bearer '+tokens.noJoinGame,'Content-Type':'application/json'},body:JSON.stringify({profiles:[]})
    }))).rejects.toMatchObject({status:403})

    await expect(call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.aliceProfile,{
      headers:{Authorization:'Bearer '+tokens.noJoinGame}
    }),{profileId:ids.aliceProfile})).rejects.toMatchObject({status:403})
  })

  it('resolves bound identities and unbound licensed profiles, respects conflicting bindings, and reflects site updates immediately',async()=>{
    const skin=await makePng(64,20,120,220)
    const cape=await makePng(32,200,50,80)
    const wings=await makePng(32,40,200,90)

    const saveRes=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(skin),cape:await dataUrl(cape),wings:await dataUrl(wings),thin:true})
    })) as {look:{skin:string,cape:string,wings:string,thin:boolean}}
    expect(saveRes.look.thin).toBe(true)

    const carolSkin=await makePng(64,180,140,30)
    db.run('UPDATE users SET skin=?,thin=0,revision=revision+1 WHERE id=?',carolSkin,ids.carol)

    const res=await call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',
      headers:{Authorization:'Bearer '+tokens.aliceGame,'Content-Type':'application/json'},
      body:JSON.stringify({profiles:[ids.aliceProfile,ids.bobProfile,ids.bobProfile,ids.carolProfile,ids.daveProfile,ids.unknown]})
    })) as {self:Record<string,unknown>,looks:Record<string,Record<string,unknown>>}

    expect(res.self.userId).toBe(ids.alice)
    expect(res.self.profileId).toBe(ids.aliceProfile)
    expect(res.looks[ids.aliceProfile].userId).toBe(ids.alice)
    expect(res.looks[ids.bobProfile]).toEqual({
      userId:ids.bob,
      profileId:ids.bobProfile,
      revision:1,
      thin:true,
      skin:'/api/looks/'+ids.bob+'/skin?v=1',
      cape:'/api/looks/'+ids.bob+'/cape?v=1',
      wings:'/api/looks/'+ids.bob+'/wings?v=1'
    })
    expect(res.looks[ids.carolProfile]).toEqual({
      userId:ids.carol,
      profileId:ids.carolProfile,
      revision:1,
      thin:false,
      skin:'/api/looks/'+ids.carol+'/skin?v=1',
      cape:null,
      wings:null
    })
    expect(res.looks[ids.daveProfile]).toBeUndefined()
    expect(res.looks[ids.unknown]).toBeUndefined()

    const skinBytes=await call('GET','/api/looks/:id/:part',new Request(origin+String(res.looks[ids.bobProfile].skin),{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{id:ids.bob,part:'skin'}) as Response
    expect(skinBytes.status).toBe(200)
    expect(skinBytes.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await skinBytes.arrayBuffer())).toEqual(new Uint8Array(skin))

    const clearRes=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:null,wings:null,thin:false})
    })) as {look:{skin:string|null,cape:string|null,wings:string|null,thin:boolean}}
    expect(clearRes.look).toEqual({skin:null,cape:null,wings:null,thin:false})

    const updated=await call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.bobProfile,{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{profileId:ids.bobProfile}) as Record<string,unknown>
    expect(updated).toEqual({
      userId:ids.bob,
      profileId:ids.bobProfile,
      revision:2,
      thin:false,
      skin:null,
      cape:null,
      wings:null
    })
  })

  it('validates canonical UUIDs, profile batch limits, and missing profiles',async()=>{
    const tooMany=Array.from({length:MAX_LOOK_PROFILES+1},(_,i)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`)
    await expect(call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',
      headers:{Authorization:'Bearer '+tokens.aliceGame,'Content-Type':'application/json'},
      body:JSON.stringify({profiles:tooMany})
    }))).rejects.toMatchObject({status:400})

    await expect(call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',
      headers:{Authorization:'Bearer '+tokens.aliceGame,'Content-Type':'application/json'},
      body:JSON.stringify({profiles:['not-a-uuid']})
    }))).rejects.toMatchObject({status:400})

    await expect(call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.unknown,{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{profileId:ids.unknown})).rejects.toMatchObject({status:404})

    const single=await call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.aliceProfile,{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{profileId:ids.aliceProfile}) as Record<string,unknown>
    expect(single.userId).toBe(ids.alice)
    expect(single.profileId).toBe(ids.aliceProfile)
  })

  it('serves Mojang-derived official fallback PNGs via same-origin /api/looks, preserves custom overrides, and reverts on clear',async()=>{
    const aliceUndashed=ids.aliceProfile.replaceAll('-','')
    const officialSkinPng=await makePng(64,12,180,240)
    const officialCapePng=await makePng(32,240,140,20)
    const customCapePng=await makePng(32,120,40,220)
    const skinTexUrl='http://textures.minecraft.net/texture/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const skinDownloadUrl=skinTexUrl.replace('http:', 'https:')
    const capeTexUrl='https://textures.minecraft.net/texture/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const encodedValue=Buffer.from(JSON.stringify({
      timestamp:1700000000000,
      profileId:aliceUndashed,
      profileName:'Alice',
      textures:{
        SKIN:{url:skinTexUrl,metadata:{model:'slim'}},
        CAPE:{url:capeTexUrl}
      }
    })).toString('base64')
    const signature=Buffer.from('mock-mojang-signature-bytes').toString('base64')
    const requestedUrls:string[]=[]
    using fetchSpy=spyOn(globalThis,'fetch').mockImplementation(Object.assign(async(input:string|URL|Request,init?:RequestInit)=>{
      const url=typeof input==='string'?input:input instanceof URL?input.href:input.url
      requestedUrls.push(url)
      expect(init?.redirect).toBe('error')
      if(url===`https://sessionserver.mojang.com/session/minecraft/profile/${aliceUndashed}?unsigned=false`){
        return Response.json({id:aliceUndashed,name:'Alice',properties:[{name:'textures',value:encodedValue,signature}]})
      }
      if(url===skinDownloadUrl)return new Response(officialSkinPng,{headers:{'Content-Type':'image/png'}})
      if(url===capeTexUrl)return new Response(officialCapePng,{headers:{'Content-Type':'image/png'}})
      return new Response(null,{status:404})
    },{preconnect:fetch.preconnect}))

    // Force refresh of Alice's official profile
    const official=await resolveOfficialLook(db,ids.alice,true)
    expect(official).toEqual({value:encodedValue,signature})
    expect(requestedUrls).toEqual([
      `https://sessionserver.mojang.com/session/minecraft/profile/${aliceUndashed}?unsigned=false`,
      skinDownloadUrl,
      capeTexUrl
    ])
    expect(fetchSpy).toHaveBeenCalledTimes(3)

    // Wardrobe (s.user) must NOT bake official fallback as explicit custom override
    expect(db.user(ids.alice).look).toEqual({skin:null,cape:null,wings:null,thin:false})
    expect(db.user(ids.alice).officialLook).toEqual({
      skin:'/api/looks/'+ids.alice+'/official/skin?v=1',
      cape:'/api/looks/'+ids.alice+'/official/cape?v=1',
      wings:null,
      thin:true
    })
    expect(db.user(ids.alice).effectiveLook).toEqual({
      skin:'/api/looks/'+ids.alice+'/skin?v=1',
      cape:'/api/looks/'+ids.alice+'/cape?v=1',
      wings:null,
      thin:true
    })

    // GET /api/look returns custom + official + effective metadata for web session and rejects unauth/game tokens
    await expect(call('GET','/api/look',new Request(origin+'/api/look'))).rejects.toMatchObject({status:401})
    await expect(call('GET','/api/look',new Request(origin+'/api/look',{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }))).rejects.toMatchObject({status:403})
    const webLook=await call('GET','/api/look',new Request(origin+'/api/look',{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    })) as {look:Record<string,unknown>,officialLook:Record<string,unknown>,effectiveLook:Record<string,unknown>}
    expect(webLook.look).toEqual({skin:null,cape:null,wings:null,thin:false})
    expect(webLook.officialLook).toEqual(db.user(ids.alice).officialLook!)
    expect(webLook.effectiveLook).toEqual(db.user(ids.alice).effectiveLook!)

    // Game looks API returns same-origin revisioned paths + effective slim model + signed official property
    const lookRes=await call('POST','/api/game/looks',new Request(origin+'/api/game/looks',{
      method:'POST',
      headers:{Authorization:'Bearer '+tokens.aliceGame,'Content-Type':'application/json'},
      body:JSON.stringify({profiles:[ids.aliceProfile]})
    })) as {self:Record<string,unknown>,looks:Record<string,Record<string,unknown>>}
    expect(lookRes.looks[ids.aliceProfile]).toEqual({
      userId:ids.alice,
      profileId:ids.aliceProfile,
      revision:1,
      thin:true,
      skin:'/api/looks/'+ids.alice+'/skin?v=1',
      cape:'/api/looks/'+ids.alice+'/cape?v=1',
      wings:null,
      official:{value:encodedValue,signature}
    })

    // Authenticated game bearer receives official PNGs via same-origin /api/looks with strict headers
    const skinResp=await call('GET','/api/looks/:id/:part',new Request(origin+String(lookRes.looks[ids.aliceProfile].skin),{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{id:ids.alice,part:'skin'}) as Response
    expect(skinResp.status).toBe(200)
    expect(skinResp.headers.get('cache-control')).toBe('private, no-store')
    expect(skinResp.headers.get('x-content-type-options')).toBe('nosniff')
    expect(skinResp.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(new Uint8Array(await skinResp.arrayBuffer())).toEqual(new Uint8Array(officialSkinPng))

    // Unauthenticated and no-game.join game tokens rejected
    await expect(call('GET','/api/looks/:id/:part',new Request(origin+String(lookRes.looks[ids.aliceProfile].skin)),{id:ids.alice,part:'skin'}))
      .rejects.toMatchObject({status:401})
    await expect(call('GET','/api/looks/:id/:part',new Request(origin+String(lookRes.looks[ids.aliceProfile].skin),{
      headers:{Authorization:'Bearer '+tokens.noJoinGame}
    }),{id:ids.alice,part:'skin'})).rejects.toMatchObject({status:403})

    // Custom cape override takes precedence while official skin and slim model remain intact
    const afterCape=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:await dataUrl(customCapePng),wings:null,thin:false})
    })) as {look:Record<string,unknown>,officialLook:Record<string,unknown>,effectiveLook:Record<string,unknown>}
    expect(afterCape.look).toEqual({skin:null,cape:'/api/looks/'+ids.alice+'/cape?v=2',wings:null,thin:false})
    expect(afterCape.officialLook).toEqual({
      skin:'/api/looks/'+ids.alice+'/official/skin?v=2',
      cape:'/api/looks/'+ids.alice+'/official/cape?v=2',
      wings:null,
      thin:true
    })
    expect(afterCape.effectiveLook).toEqual({
      skin:'/api/looks/'+ids.alice+'/skin?v=2',
      cape:'/api/looks/'+ids.alice+'/cape?v=2',
      wings:null,
      thin:true
    })

    // Official-only endpoint still serves the Mojang cape even when custom cape overrides effective /api/looks/:id/cape
    const officialCapeOnly=await call('GET','/api/looks/:id/official/:part',new Request(origin+String(afterCape.officialLook.cape),{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    }),{id:ids.alice,part:'cape'}) as Response
    expect(officialCapeOnly.status).toBe(200)
    expect(new Uint8Array(await officialCapeOnly.arrayBuffer())).toEqual(new Uint8Array(officialCapePng))
    await expect(call('GET','/api/looks/:id/official/:part',new Request(origin+String(afterCape.officialLook.cape)),{id:ids.alice,part:'cape'}))
      .rejects.toMatchObject({status:401})
    await expect(call('GET','/api/looks/:id/official/:part',new Request(origin+String(afterCape.officialLook.cape),{
      headers:{Authorization:'Bearer '+tokens.noJoinGame}
    }),{id:ids.alice,part:'cape'})).rejects.toMatchObject({status:403})
    const overridden=await call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.aliceProfile,{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{profileId:ids.aliceProfile}) as Record<string,unknown>
    expect(overridden).toMatchObject({
      revision:2,
      thin:true,
      skin:'/api/looks/'+ids.alice+'/skin?v=2',
      cape:'/api/looks/'+ids.alice+'/cape?v=2',
      wings:null
    })
    const overriddenCape=await call('GET','/api/looks/:id/:part',new Request(origin+String(overridden.cape),{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{id:ids.alice,part:'cape'}) as Response
    expect(new Uint8Array(await overriddenCape.arrayBuffer())).toEqual(new Uint8Array(customCapePng))
    const preservedSkin=await call('GET','/api/looks/:id/:part',new Request(origin+String(overridden.skin),{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{id:ids.alice,part:'skin'}) as Response
    expect(new Uint8Array(await preservedSkin.arrayBuffer())).toEqual(new Uint8Array(officialSkinPng))

    // Clearing custom cape reverts cleanly to official Mojang cape
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:null,wings:null,thin:false})
    }))
    const reverted=await call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.aliceProfile,{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{profileId:ids.aliceProfile}) as Record<string,unknown>
    expect(reverted.revision).toBe(3)
    const revertedCape=await call('GET','/api/looks/:id/:part',new Request(origin+String(reverted.cape),{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{id:ids.alice,part:'cape'}) as Response
    expect(new Uint8Array(await revertedCape.arrayBuffer())).toEqual(new Uint8Array(officialCapePng))
    expect(db.user(ids.alice).look).toEqual({skin:null,cape:null,wings:null,thin:false})
    expect(db.user(ids.alice).effectiveLook).toEqual({
      skin:'/api/looks/'+ids.alice+'/skin?v=3',
      cape:'/api/looks/'+ids.alice+'/cape?v=3',
      wings:null,
      thin:true
    })

    // Guest accounts never fetch Mojang and never expose official fallback
    expect(await resolveOfficialLook(db,ids.bob,true)).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    db.run('UPDATE users SET officialSkinValue=?,officialSkinSignature=?,officialSkin=? WHERE id=?',
      encodedValue,signature,officialSkinPng,ids.bob)
    expect(db.user(ids.bob).officialLook).toBeUndefined()
    expect(db.user(ids.bob).effectiveLook).toEqual({skin:null,cape:null,wings:null,thin:false})
    await expect(call('GET','/api/looks/:id/official/:part',new Request(origin+'/api/looks/'+ids.bob+'/official/skin?v=0',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    }),{id:ids.bob,part:'skin'})).rejects.toMatchObject({status:404})
    const bobLook=await call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.bobProfile,{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{profileId:ids.bobProfile}) as Record<string,unknown>
    expect(bobLook.skin).toBeNull()
    expect(bobLook.official).toBeUndefined()
    await expect(call('GET','/api/looks/:id/:part',new Request(origin+'/api/looks/'+ids.bob+'/skin?v=0',{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{id:ids.bob,part:'skin'})).rejects.toMatchObject({status:404})
  })

  it('upgrades legacy 64x32 official Mojang skins to 64x64 PNG and rejects invalid signatures or disallowed hosts',async()=>{
    const carolUndashed=ids.carolProfile.replaceAll('-','')
    const legacySkin=await makePng(32,90,210,130)
    const legacyUrl='http://textures.minecraft.net/texture/cccccccccccccccccccccccccccccccc'
    const legacyDownloadUrl=legacyUrl.replace('http:', 'https:')
    const value=Buffer.from(JSON.stringify({
      profileId:carolUndashed,
      textures:{SKIN:{url:legacyUrl}}
    })).toString('base64')
    const signature=Buffer.from('valid-legacy-signature').toString('base64')

    using fetchSpy=spyOn(globalThis,'fetch').mockImplementation(Object.assign(async(input:string|URL|Request)=>{
      const url=typeof input==='string'?input:input instanceof URL?input.href:input.url
      if(url.startsWith('https://sessionserver.mojang.com/')){
        return Response.json({id:carolUndashed,name:'Carol',properties:[{name:'textures',value,signature}]})
      }
      if(url===legacyDownloadUrl)return new Response(legacySkin,{headers:{'Content-Type':'image/png'}})
      return new Response(null,{status:404})
    },{preconnect:fetch.preconnect}))

    await resolveOfficialLook(db,ids.carol,true)
    const carolLook=await call('GET','/api/game/looks/:profileId',new Request(origin+'/api/game/looks/'+ids.carolProfile,{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{profileId:ids.carolProfile}) as Record<string,unknown>
    const resp=await call('GET','/api/looks/:id/:part',new Request(origin+String(carolLook.skin),{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{id:ids.carol,part:'skin'}) as Response
    const meta=await sharp(Buffer.from(await resp.arrayBuffer())).metadata()
    expect(meta.width).toBe(64)
    expect(meta.height).toBe(64)

    // Invalid Mojang response after valid cache keeps previously cached official skin
    fetchSpy.mockImplementationOnce(Object.assign(async()=>Response.json({
      id:carolUndashed,
      name:'Carol',
      properties:[{name:'textures',value}]
    }),{preconnect:fetch.preconnect}))
    const preserved=await resolveOfficialLook(db,ids.carol,true)
    expect(preserved).toEqual({value,signature})

    // URL and signature policy checks
    expect(isAllowedOfficialTextureUrl('http://textures.minecraft.net/texture/0123abcd')).toBe(true)
    expect(isAllowedOfficialTextureUrl('https://textures.minecraft.net/texture/0123ABCD')).toBe(true)
    expect(isAllowedOfficialTextureUrl('https://evil.example/texture/0123abcd')).toBe(false)
    expect(isAllowedOfficialTextureUrl('https://sub.textures.minecraft.net/texture/0123abcd')).toBe(false)
    expect(isAllowedOfficialTextureUrl('https://textures.minecraft.net:8443/texture/0123abcd')).toBe(false)
    expect(isAllowedOfficialTextureUrl('https://textures.minecraft.net/texture/0123abcd?x=1')).toBe(false)
    expect(isAllowedOfficialTextureUrl('https://textures.minecraft.net/texture/not-hex')).toBe(false)
    expect(()=>parseOfficialTextures({id:carolUndashed,properties:[{name:'textures',value}]},carolUndashed)).toThrow()
    expect(()=>parseOfficialTextures({id:ids.aliceProfile.replaceAll('-',''),properties:[{name:'textures',value,signature}]},carolUndashed)).toThrow()
    const badHostValue=Buffer.from(JSON.stringify({
      profileId:carolUndashed,
      textures:{SKIN:{url:'https://evil.example/texture/0123abcd'}}
    })).toString('base64')
    expect(()=>parseOfficialTextures({id:carolUndashed,properties:[{name:'textures',value:badHostValue,signature}]},carolUndashed)).toThrow()
  })

  it('refreshes missing official skin via GET /api/look without relogin',async()=>{
    const carolUndashed=ids.carolProfile.replaceAll('-','')
    const officialSkinPng=await makePng(64,45,160,210)
    const skinTexUrl='https://textures.minecraft.net/texture/dddddddddddddddddddddddddddddddd'
    const value=Buffer.from(JSON.stringify({
      profileId:carolUndashed,
      textures:{SKIN:{url:skinTexUrl,metadata:{model:'slim'}}}
    })).toString('base64')
    const signature=Buffer.from('late-refresh-signature').toString('base64')
    const carolWebToken='carol-web-token'
    db.run('UPDATE users SET officialSkinAt=NULL WHERE id=?',ids.carol)
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(carolWebToken),ids.carol,'web',Date.now()+60_000)
    expect(db.user(ids.carol).officialLook).toBeUndefined()
    expect(db.user(ids.carol).effectiveLook).toEqual({skin:null,cape:null,wings:null,thin:false})

    using fetchSpy=spyOn(globalThis,'fetch').mockImplementation(Object.assign(async(input:string|URL|Request)=>{
      const url=typeof input==='string'?input:input instanceof URL?input.href:input.url
      if(url===`https://sessionserver.mojang.com/session/minecraft/profile/${carolUndashed}?unsigned=false`){
        return Response.json({id:carolUndashed,name:'Carol',properties:[{name:'textures',value,signature}]})
      }
      if(url===skinTexUrl)return new Response(officialSkinPng,{headers:{'Content-Type':'image/png'}})
      return new Response(null,{status:404})
    },{preconnect:fetch.preconnect}))

    const refreshed=await call('GET','/api/look',new Request(origin+'/api/look',{
      headers:{Cookie:'mc_session='+carolWebToken}
    })) as {look:Record<string,unknown>,officialLook:Record<string,unknown>,effectiveLook:Record<string,unknown>}

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(refreshed.look).toEqual({skin:null,cape:null,wings:null,thin:false})
    expect(refreshed.officialLook).toEqual({
      skin:'/api/looks/'+ids.carol+'/official/skin?v=1',
      cape:null,
      wings:null,
      thin:true
    })
    expect(refreshed.effectiveLook).toEqual({
      skin:'/api/looks/'+ids.carol+'/skin?v=1',
      cape:null,
      wings:null,
      thin:true
    })
  })
})

describe('custom skin history API',()=>{
  type HistoryItem={id:string,url:string,thin:boolean,createdAt:string,lastUsedAt:string,active:boolean}
  type HistoryPage={items:HistoryItem[],nextCursor:string|null}

  it('requires web session and isolates history list and textures per user',async()=>{
    await expect(call('GET','/api/look/history',new Request(origin+'/api/look/history'))).rejects.toMatchObject({status:401})
    await expect(call('GET','/api/look/history',new Request(origin+'/api/look/history',{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }))).rejects.toMatchObject({status:403})

    const bobSkin=await makePng(64,15,130,220)
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(bobSkin),cape:null,wings:null,thin:true})
    }))

    const bobHistory=await call('GET','/api/look/history',new Request(origin+'/api/look/history',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(bobHistory.items).toHaveLength(1)
    expect(bobHistory.items[0]!.url).toStartWith('/api/look/history/')
    expect(bobHistory.items[0]!.thin).toBe(true)
    expect(bobHistory.items[0]!.active).toBe(true)
    expect(bobHistory.nextCursor).toBeNull()

    // Bob can fetch his own history PNG with strict headers
    const bobPng=await call('GET','/api/look/history/:id',new Request(origin+bobHistory.items[0]!.url,{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    }),{id:bobHistory.items[0]!.id}) as Response
    expect(bobPng.status).toBe(200)
    expect(bobPng.headers.get('content-type')).toBe('image/png')
    expect(bobPng.headers.get('cache-control')).toBe('private, no-store')
    expect(bobPng.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await bobPng.arrayBuffer())).toEqual(new Uint8Array(bobSkin))

    // Alice cannot see or fetch Bob's history; game token and unauth are rejected
    const aliceHistory=await call('GET','/api/look/history',new Request(origin+'/api/look/history',{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    })) as HistoryPage
    expect(aliceHistory.items).toEqual([])
    await expect(call('GET','/api/look/history/:id',new Request(origin+bobHistory.items[0]!.url,{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    }),{id:bobHistory.items[0]!.id})).rejects.toMatchObject({status:404})
    await expect(call('GET','/api/look/history/:id',new Request(origin+bobHistory.items[0]!.url,{
      headers:{Authorization:'Bearer '+tokens.bobGame}
    }),{id:bobHistory.items[0]!.id})).rejects.toMatchObject({status:403})
    await expect(call('GET','/api/look/history/:id',new Request(origin+bobHistory.items[0]!.url),
      {id:bobHistory.items[0]!.id})).rejects.toMatchObject({status:401})
  })

  it('persists guest history across clear/restore, deduplicates by PNG+arm model, and lazily includes legacy active custom skin',async()=>{
    const legacySkin=await makePng(64,200,80,40)
    const skinB=await makePng(64,40,200,120)
    const skinC=await makePng(64,90,70,220)

    // Simulate an older guest account that already had an active custom skin before skin_history existed
    db.run('UPDATE users SET skin=?,thin=1,revision=5 WHERE id=?',legacySkin,ids.bob)

    // Reading history lazily records the legacy active skin without a table-wide backfill scan
    const initial=await call('GET','/api/look/history',new Request(origin+'/api/look/history',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(initial.items).toHaveLength(1)
    expect(initial.items[0]!.thin).toBe(true)
    expect(initial.items[0]!.active).toBe(true)

    // Switching to skinB (wide) retains legacySkin (slim)
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(skinB),cape:null,wings:null,thin:false})
    }))

    // Same PNG as skinB with thin=true creates a separate arm-model entry
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(skinB),cape:null,wings:null,thin:true})
    }))

    // Re-saving identical skinB + thin=true deduplicates (still 3 total rows)
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(skinB),cape:null,wings:null,thin:true})
    }))

    // Saving skinC then clearing keeps all 4 entries in history
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(skinC),cape:null,wings:null,thin:false})
    }))
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:null,wings:null,thin:false})
    }))

    // Indexed cursor pagination across all 4 rows
    const page1=await call('GET','/api/look/history',new Request(origin+'/api/look/history?limit=2',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(page1.items).toHaveLength(2)
    expect(page1.nextCursor).toBeTruthy()
    expect(page1.items.every(item=>!item.active)).toBe(true)

    const page2=await call('GET','/api/look/history',new Request(origin+'/api/look/history?limit=2&before='+encodeURIComponent(page1.nextCursor!),{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(page2.items).toHaveLength(2)
    expect(page2.nextCursor).toBeNull()

    const all=[...page1.items,...page2.items]
    expect(new Set(all.map(i=>i.id)).size).toBe(4)
    expect(all.map(i=>i.thin)).toEqual([false,true,false,true])

    // Restoring legacySkin (last item) via POST /api/look keeps 4 deduplicated rows and moves it to top as active
    const legacyEntry=all[3]!
    const legacyResp=await call('GET','/api/look/history/:id',new Request(origin+legacyEntry.url,{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    }),{id:legacyEntry.id}) as Response
    const restoredPng=Buffer.from(await legacyResp.arrayBuffer())
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(restoredPng),cape:null,wings:null,thin:legacyEntry.thin})
    }))

    const afterRestore=await call('GET','/api/look/history',new Request(origin+'/api/look/history?limit=10',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(afterRestore.items).toHaveLength(4)
    expect(afterRestore.items[0]!.id).toBe(legacyEntry.id)
    expect(afterRestore.items[0]!.active).toBe(true)
    expect(afterRestore.items[0]!.thin).toBe(true)

    // Invalid limit and cursor return 400
    await expect(call('GET','/api/look/history',new Request(origin+'/api/look/history?limit=0',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    }))).rejects.toMatchObject({status:400})
    await expect(call('GET','/api/look/history',new Request(origin+'/api/look/history?before=bad-cursor',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    }))).rejects.toMatchObject({status:400})
  })

  it('keeps linked Microsoft license intact when saving custom skin, resetting to official, and restoring from history',async()=>{
    const officialPng=await makePng(64,10,160,240)
    const customPng=await makePng(64,230,90,40)
    const sig=Buffer.from('linked-history-sig').toString('base64')
    const val=Buffer.from(JSON.stringify({profileId:ids.aliceProfile.replaceAll('-',''),textures:{}})).toString('base64')
    db.run('UPDATE users SET officialSkinValue=?,officialSkinSignature=?,officialSkin=?,officialThin=0 WHERE id=?',
      val,sig,officialPng,ids.alice)

    // Save custom slim skin on linked Microsoft account
    const saved=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(customPng),cape:null,wings:null,thin:true})
    })) as {linked:boolean,look:{skin:string|null,thin:boolean},officialLook?:{skin:string|null,thin:boolean}}
    expect(saved.linked).toBe(true)
    expect(saved.look.skin).toBeTruthy()
    expect(saved.look.thin).toBe(true)
    expect(saved.officialLook?.skin).toBeTruthy()
    expect(saved.officialLook?.thin).toBe(false)

    // Reset to official ("К лицензии"): clears custom override, preserves license and official skin, retains history
    const reset=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:null,wings:null,thin:false})
    })) as {linked:boolean,look:{skin:string|null},officialLook?:{skin:string|null},effectiveLook?:{skin:string|null,thin:boolean}}
    expect(reset.linked).toBe(true)
    expect(reset.look.skin).toBeNull()
    expect(reset.officialLook?.skin).toBeTruthy()
    expect(reset.effectiveLook?.skin).toBeTruthy()
    expect(reset.effectiveLook?.thin).toBe(false)

    const afterReset=await call('GET','/api/look/history',new Request(origin+'/api/look/history',{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    })) as HistoryPage
    expect(afterReset.items).toHaveLength(1)
    expect(afterReset.items[0]!.active).toBe(false)
    expect(afterReset.items[0]!.thin).toBe(true)

    // Restore from history without touching license or official cache
    const item=afterReset.items[0]!
    const pngResp=await call('GET','/api/look/history/:id',new Request(origin+item.url,{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    }),{id:item.id}) as Response
    const restoredBytes=Buffer.from(await pngResp.arrayBuffer())
    const restored=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(restoredBytes),cape:null,wings:null,thin:item.thin})
    })) as {linked:boolean,look:{skin:string|null,thin:boolean},effectiveLook?:{thin:boolean}}
    expect(restored.linked).toBe(true)
    expect(restored.look.skin).toBeTruthy()
    expect(restored.look.thin).toBe(true)
    expect(restored.effectiveLook?.thin).toBe(true)

    // Official PNG remains intact and separate
    const offResp=await call('GET','/api/looks/:id/official/:part',new Request(origin+'/api/looks/'+ids.alice+'/official/skin?v=0',{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    }),{id:ids.alice,part:'skin'}) as Response
    expect(new Uint8Array(await offResp.arrayBuffer())).toEqual(new Uint8Array(officialPng))
  })

  it('deduplicates repeated saves of the same visible skin across PNG encodings and stale duplicate rows',async()=>{
    // Create a 64x64 skin with transparent corner pixels whose RGB differs across re-encodes
    const makeSkinWithTransparentRgb=async(r:number,g:number,b:number,compressionLevel=6)=>{
      const raw=Buffer.alloc(64*64*4)
      for(let y=0;y<64;y++){
        for(let x=0;x<64;x++){
          const i=(y*64+x)*4
          if(x<8&&y<8){
            raw[i]=r;raw[i+1]=g;raw[i+2]=b;raw[i+3]=0
          }else{
            raw[i]=30;raw[i+1]=160;raw[i+2]=210;raw[i+3]=255
          }
        }
      }
      return await sharp(raw,{raw:{width:64,height:64,channels:4}}).png({compressionLevel}).toBuffer()
    }
    const v1=await makeSkinWithTransparentRgb(0,0,0,1)
    const v2=await makeSkinWithTransparentRgb(255,0,128,6)
    const v3=await makeSkinWithTransparentRgb(12,240,80,9)

    // Save the same visible skin three times with different transparent RGB and compression
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(v1),cape:null,wings:null,thin:false})
    }))
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(v2),cape:null,wings:null,thin:false})
    }))
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:await dataUrl(v3),cape:null,wings:null,thin:false})
    }))

    const afterThree=await call('GET','/api/look/history',new Request(origin+'/api/look/history',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(afterThree.items).toHaveLength(1)
    expect(afterThree.items[0]!.active).toBe(true)
    const rawCount=db.one<{cnt:number}>('SELECT count(*) cnt FROM skin_history WHERE userId=?',ids.bob)!
    expect(Number(rawCount.cnt)).toBe(1)

    // Simulate pre-existing stale duplicate rows in DB (different sha256, identical visible pixels & thin=0)
    const baseTs=Date.now()+10_000
    const dupOldId='dup-old-id'
    const dupMidId='dup-mid-id'
    const dupNewId='dup-new-id'
    db.run('INSERT INTO skin_history(id,userId,sha256,thin,data,createdAt,lastUsedAt) VALUES(?,?,?,?,?,?,?)',
      dupOldId,ids.bob,'stale-sha-1',0,v1,baseTs-2000,baseTs-2000)
    db.run('INSERT INTO skin_history(id,userId,sha256,thin,data,createdAt,lastUsedAt) VALUES(?,?,?,?,?,?,?)',
      dupMidId,ids.bob,'stale-sha-2',0,v2,baseTs-1000,baseTs-1000)
    db.run('INSERT INTO skin_history(id,userId,sha256,thin,data,createdAt,lastUsedAt) VALUES(?,?,?,?,?,?,?)',
      dupNewId,ids.bob,'stale-sha-3',0,v3,baseTs,baseTs)

    // GET /api/look/history must show only ONE entry (the newest) without deleting DB rows destructively
    const deduped=await call('GET','/api/look/history',new Request(origin+'/api/look/history?limit=10',{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    })) as HistoryPage
    expect(deduped.items).toHaveLength(1)
    expect(deduped.items[0]!.id).toBe(dupNewId)
    expect(deduped.items[0]!.active).toBe(true)

    // Restoration endpoint still serves the row
    const pngResp=await call('GET','/api/look/history/:id',new Request(origin+deduped.items[0]!.url,{
      headers:{Cookie:'mc_session='+tokens.bobWeb}
    }),{id:dupNewId}) as Response
    expect(pngResp.status).toBe(200)
  })
})

describe('proportional HD cape validation',()=>{
  it('accepts valid proportional 2:1 capes and rejects non-proportional or oversized textures',async()=>{
    expect(isValidCapeDimensions(64,32)).toBe(true)
    expect(isValidCapeDimensions(128,64)).toBe(true)
    expect(isValidCapeDimensions(256,128)).toBe(true)
    expect(isValidCapeDimensions(512,256)).toBe(true)
    expect(isValidCapeDimensions(1024,512)).toBe(true)
    expect(isValidCapeDimensions(32,16)).toBe(false)
    expect(isValidCapeDimensions(64,64)).toBe(false)
    expect(isValidCapeDimensions(128,32)).toBe(false)
    expect(isValidCapeDimensions(2048,1024)).toBe(false)
    expect(isValidCapeDimensions(100,49)).toBe(false)

    const hdCape=await sharp({create:{width:256,height:128,channels:4,background:{r:180,g:40,b:90,alpha:1}}}).png().toBuffer()
    const saved=await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:await dataUrl(hdCape),wings:null,thin:false})
    })) as {look:{cape:string}}
    expect(saved.look.cape).toBeTruthy()
    const served=await call('GET','/api/looks/:id/:part',new Request(origin+saved.look.cape,{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    }),{id:ids.bob,part:'cape'}) as Response
    const meta=await sharp(Buffer.from(await served.arrayBuffer())).metadata()
    expect(meta.width).toBe(256)
    expect(meta.height).toBe(128)

    const wrongRatio=await sharp({create:{width:128,height:32,channels:4,background:{r:10,g:20,b:30,alpha:1}}}).png().toBuffer()
    await expect(call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:await dataUrl(wrongRatio),wings:null,thin:false})
    }))).rejects.toMatchObject({status:400})

    const tooBig=await sharp({create:{width:2048,height:1024,channels:4,background:{r:10,g:20,b:30,alpha:1}}}).png().toBuffer()
    await expect(call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:await dataUrl(tooBig),wings:null,thin:false})
    }))).rejects.toMatchObject({status:400})
  })
})
