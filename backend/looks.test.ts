import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {createService} from './service'
import {hash,secret,type Params,type Routes,type Store} from './core'
import {looks,MAX_LOOK_PROFILES} from './looks'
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
  stop=async()=>{db.db.close();Bun.gc(true);await Bun.sleep(25);rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50})}

  db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',ids.alice,'Alice','alice@example.test','pw',ids.aliceProfile.replaceAll('-',''))
  db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',ids.bob,'Bob','bob@example.test','pw')
  db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',ids.carol,'Carol','carol@example.test','pw',ids.carolProfile.replaceAll('-',''))
  db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',ids.dave,'Dave','dave@example.test','pw',ids.daveProfile.replaceAll('-',''))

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
})
