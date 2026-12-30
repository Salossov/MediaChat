import {afterEach,beforeEach,describe,expect,it,spyOn} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {createService} from './service'
import {hash,secret,type Params,type Routes,type Store} from './core'
import {
  isAllowedOfficialTextureUrl,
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
      if(url===skinTexUrl)return new Response(officialSkinPng,{headers:{'Content-Type':'image/png'}})
      if(url===capeTexUrl)return new Response(officialCapePng,{headers:{'Content-Type':'image/png'}})
      return new Response(null,{status:404})
    },{preconnect:fetch.preconnect}))

    // Force refresh of Alice's official profile
    const official=await resolveOfficialLook(db,ids.alice,true)
    expect(official).toEqual({value:encodedValue,signature})
    expect(requestedUrls).toEqual([
      `https://sessionserver.mojang.com/session/minecraft/profile/${aliceUndashed}?unsigned=false`,
      skinTexUrl,
      capeTexUrl
    ])
    expect(fetchSpy).toHaveBeenCalledTimes(3)

    // Wardrobe (s.user) must NOT bake official fallback as explicit custom override
    expect(db.user(ids.alice).look).toEqual({skin:null,cape:null,wings:null,thin:false})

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
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.aliceWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:await dataUrl(customCapePng),wings:null,thin:false})
    }))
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

    // Guest accounts never fetch Mojang and never expose official fallback
    expect(await resolveOfficialLook(db,ids.bob,true)).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    db.run('UPDATE users SET officialSkinValue=?,officialSkinSignature=?,officialSkin=? WHERE id=?',
      encodedValue,signature,officialSkinPng,ids.bob)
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
      if(url===legacyUrl)return new Response(legacySkin,{headers:{'Content-Type':'image/png'}})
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
})
