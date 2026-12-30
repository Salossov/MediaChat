import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,readdirSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {hash,Problem,Store,type Params,type Routes} from './core'
import {administration} from './roles'
import {chat} from './chat'
import {chatMediaDir} from './chat-media'
import {media} from './files'
import {
  DEFAULT_CHAT_MEDIA_MAX_BYTES,
  DEFAULT_SHARED_DRIVE_QUOTA_BYTES,
  MAX_CHAT_IMAGE_OUTPUT_BYTES,
  MAX_CHAT_MEDIA_INPUT_BYTES,
  MAX_REQUEST_BODY_BYTES,
  WATERMEDIA_UPLOAD_MAX_BYTES,
} from './upload-settings'

type Handler=(req:Request,params:Params)=>unknown

let directory:string
let store:Store
let handlers:Map<string,Handler>
const tokens={
  owner:'owner-web-token',
  ownerGame:'owner-game-token',
  manager:'manager-web-token',
  player:'player-web-token',
  playerGame:'player-game-token',
}

function registerRoutes(target:Store){
  const map=new Map<string,Handler>()
  const route=((method:string,path:string,handler:Handler)=>map.set(method+' '+path,handler)) as Routes
  administration(target,route)
  media(target,route)
  chat(target,route)
  return map
}

function webReq(user:keyof typeof tokens,path:string,body?:unknown,headers:Record<string,string>={}){
  return new Request('http://localhost'+path,{
    method:body===undefined?'GET':'POST',
    headers:{
      cookie:'mc_session='+tokens[user],
      ...(body===undefined?{}:{'content-type':'application/json'}),
      ...headers,
    },
    body:body===undefined?undefined:JSON.stringify(body),
  })
}

function gameReq(user:keyof typeof tokens,path:string,body?:unknown){
  return new Request('http://localhost'+path,{
    method:body===undefined?'GET':'POST',
    headers:{
      authorization:'Bearer '+tokens[user],
      ...(body===undefined?{}:{'content-type':'application/json'}),
    },
    body:body===undefined?undefined:JSON.stringify(body),
  })
}

function chatUploadReq(
  user:keyof typeof tokens,
  bytes:Uint8Array|ReadableStream<Uint8Array>,
  options:{channelId?:string,fileName?:string,game?:boolean,omitLength?:boolean,contentLength?:number}={}
){
  const headers:Record<string,string>={
    ...(options.game?{authorization:'Bearer '+tokens[user]}:{cookie:'mc_session='+tokens[user]}),
    'x-chat-channel':options.channelId??'global',
    'x-file-name':encodeURIComponent(options.fileName??'sample.png'),
    'content-type':'application/octet-stream',
  }
  if(!options.omitLength){
    const len=options.contentLength??(bytes instanceof Uint8Array?bytes.byteLength:undefined)
    if(len!==undefined)headers['content-length']=String(len)
  }
  return new Request('http://localhost/api/chat/media/upload',{
    method:'POST',
    headers,
    body:bytes instanceof Uint8Array?Buffer.from(bytes):bytes,
  })
}

function diskUploadReq(
  user:keyof typeof tokens,
  path:'/api/files'|'/api/shared-drive/files',
  bytes:Uint8Array|ReadableStream<Uint8Array>,
  size:number,
  fileName='sample.bin'
){
  return new Request('http://localhost'+path,{
    method:'POST',
    headers:{
      cookie:'mc_session='+tokens[user],
      'x-file-name':encodeURIComponent(fileName),
      'content-length':String(size),
      'content-type':'application/octet-stream',
    },
    body:bytes instanceof Uint8Array?Buffer.from(bytes):bytes,
  })
}

async function call(method:string,path:string,req:Request,params:Params={},map=handlers){
  const handler=map.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}

async function expectProblem(run:()=>unknown,status:number){
  try{
    await run()
    throw new Error('Expected request to fail with '+status)
  }catch(error){
    expect(error).toBeInstanceOf(Problem)
    expect((error as Problem).status).toBe(status)
  }
}

async function makePng(width=16,height=16){
  return await sharp({create:{width,height,channels:4,background:{r:100,g:180,b:220,alpha:1}}}).png().toBuffer()
}

beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-upload-limits-test-'))
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
  for(const [id,name] of [['owner','Owner'],['manager','Manager'],['player','Player']] as const){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",id)
  }
  store.run("INSERT INTO instance_owners(userId) VALUES('owner')")
  store.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('quota-mgr','Quota Mgr','#82dfbf',10,'[\"quota.manage\"]','[]',0)")
  store.run("INSERT INTO membership(userId,roleId) VALUES('manager','quota-mgr')")

  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.owner),'owner','web',Date.now()+60_000)
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.ownerGame),'owner','game',Date.now()+60_000)
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.manager),'manager','web',Date.now()+60_000)
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.player),'player','web',Date.now()+60_000)
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.playerGame),'player','game',Date.now()+60_000)

  handlers=registerRoutes(store)
})

afterEach(async()=>{
  handlers.clear()
  store.db.close()
  for(let i=0;;i++){
    await Bun.sleep(20*(i+1))
    Bun.gc(true)
    try{await rm(directory,{recursive:true,force:true});break}
    catch(error){if(i>=5||(error as NodeJS.ErrnoException).code!=='EBUSY')throw error}
  }
})

describe('upload limits settings and enforcement',()=>{
  it('returns default limits and enforces quota.manage authorization',async()=>{
    const unauth=new Request('http://localhost/api/admin/upload-limits')
    await expectProblem(()=>call('GET','/api/admin/upload-limits',unauth),401)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',new Request('http://localhost/api/admin/upload-limits',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chatMediaMaxBytes:1024})
    })),401)

    await expectProblem(()=>call('GET','/api/admin/upload-limits',webReq('player','/api/admin/upload-limits')),403)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('player','/api/admin/upload-limits',{chatMediaMaxBytes:1024})),403)
    await expectProblem(()=>call('POST','/api/shared-drive/quota',webReq('player','/api/shared-drive/quota',{quota:1024})),403)

    const defaults=await call('GET','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits')) as {
      chatMediaMaxBytes:number,diskFileMaxBytes:number|null,maxRequestBodyBytes:number,
      chatMediaInputMaxBytes:number,chatMediaOutputMaxBytes:number,watermediaMaxBytes:number,sharedDrive:{quota:number,used:number}
    }
    expect(defaults).toEqual({
      chatMediaMaxBytes:DEFAULT_CHAT_MEDIA_MAX_BYTES,
      diskFileMaxBytes:null,
      maxRequestBodyBytes:MAX_REQUEST_BODY_BYTES,
      chatMediaInputMaxBytes:MAX_CHAT_MEDIA_INPUT_BYTES,
      chatMediaOutputMaxBytes:MAX_CHAT_IMAGE_OUTPUT_BYTES,
      watermediaMaxBytes:WATERMEDIA_UPLOAD_MAX_BYTES,
      sharedDrive:{quota:DEFAULT_SHARED_DRIVE_QUOTA_BYTES,used:0},
    })
    expect(defaults.chatMediaMaxBytes).toBe(20*1024*1024)

    const webSnap=await call('GET','/api/chat',webReq('player','/api/chat')) as {chatMediaMaxBytes:number}
    const gameSnap=await call('POST','/api/chat/snapshot',gameReq('playerGame','/api/chat/snapshot',{})) as {chatMediaMaxBytes:number}
    expect(webSnap.chatMediaMaxBytes).toBe(20*1024*1024)
    expect(gameSnap.chatMediaMaxBytes).toBe(20*1024*1024)
  })

  it('validates bounds and persists changes across Store restarts independently',async()=>{
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:0})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:-1})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:1.5})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:null})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:MAX_CHAT_MEDIA_INPUT_BYTES+1})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:0})),400)
    await expectProblem(()=>call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:MAX_REQUEST_BODY_BYTES+1})),400)

    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:12*1024*1024}))
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:50*1024*1024}))
    await call('POST','/api/shared-drive/quota',webReq('manager','/api/shared-drive/quota',{quota:256*1024*1024}))

    // Close and reopen Store to verify persistence
    store.db.close()
    store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
    handlers=registerRoutes(store)

    const loaded=await call('GET','/api/admin/upload-limits',webReq('owner','/api/admin/upload-limits')) as {
      chatMediaMaxBytes:number,diskFileMaxBytes:number|null,sharedDrive:{quota:number,used:number}
    }
    expect(loaded.chatMediaMaxBytes).toBe(12*1024*1024)
    expect(loaded.diskFileMaxBytes).toBe(50*1024*1024)
    expect(loaded.sharedDrive.quota).toBe(256*1024*1024)

    // Clearing diskFileMaxBytes to null does not touch chatMediaMaxBytes or sharedDrive quota
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:null}))
    const afterClear=await call('GET','/api/admin/upload-limits',webReq('owner','/api/admin/upload-limits')) as {
      chatMediaMaxBytes:number,diskFileMaxBytes:number|null,sharedDrive:{quota:number,used:number}
    }
    expect(afterClear.chatMediaMaxBytes).toBe(12*1024*1024)
    expect(afterClear.diskFileMaxBytes).toBeNull()
    expect(afterClear.sharedDrive.quota).toBe(256*1024*1024)
  })

  it('enforces chat media byte boundaries on web and game uploads and keeps sent media readable',async()=>{
    const png=await makePng()
    // Default 20 MiB boundary
    await expectProblem(()=>call('POST','/api/chat/media/upload',chatUploadReq('player',new Uint8Array(DEFAULT_CHAT_MEDIA_MAX_BYTES+1))),413)

    // Lower to exact png.byteLength
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:png.byteLength}))

    const webSnap=await call('GET','/api/chat',webReq('player','/api/chat')) as {chatMediaMaxBytes:number}
    const gameSnap=await call('POST','/api/chat/snapshot',gameReq('playerGame','/api/chat/snapshot',{})) as {chatMediaMaxBytes:number}
    expect(webSnap.chatMediaMaxBytes).toBe(png.byteLength)
    expect(gameSnap.chatMediaMaxBytes).toBe(png.byteLength)

    // Exact boundary succeeds on both web and game
    const webUp=await call('POST','/api/chat/media/upload',chatUploadReq('player',png)) as {media:{id:string}}
    const gameUp=await call('POST','/api/chat/media/upload',chatUploadReq('playerGame',png,{game:true})) as {media:{id:string}}
    expect(webUp.media.id).toBeTruthy()
    expect(gameUp.media.id).toBeTruthy()

    // One byte over fails with 413 (declared Content-Length AND chunked without Content-Length)
    const plusOne=new Uint8Array(png.byteLength+1)
    plusOne.set(png,0)
    await expectProblem(()=>call('POST','/api/chat/media/upload',chatUploadReq('player',plusOne)),413)
    await expectProblem(()=>call('POST','/api/chat/media/upload',chatUploadReq('playerGame',plusOne,{game:true})),413)
    const chunkedOver=new ReadableStream<Uint8Array>({
      start(controller){
        controller.enqueue(png)
        controller.enqueue(new Uint8Array([0]))
        controller.close()
      }
    })
    await expectProblem(()=>call('POST','/api/chat/media/upload',chatUploadReq('player',chunkedOver,{omitLength:true})),413)

    // Send the web upload, then lower the limit far below it
    await call('POST','/api/chat/send',webReq('player','/api/chat/send',{
      channelId:'global',clientId:'sent-before-lower',text:'keep me',media:{kind:'image',mediaId:webUp.media.id}
    }))
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:16}))

    // Already-sent media stays readable (GET & HEAD)
    const readRes=await call('GET','/api/chat/media/:id',webReq('owner','/api/chat/media/'+webUp.media.id),{id:webUp.media.id}) as Response
    expect(readRes.status).toBe(200)
    await readRes.arrayBuffer()
    const headRes=await call('HEAD','/api/chat/media/:id',gameReq('ownerGame','/api/chat/media/'+webUp.media.id),{id:webUp.media.id}) as Response
    expect(headRes.status).toBe(200)

    // Mid-upload lowering rejects before DB commit and cleans up file
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{chatMediaMaxBytes:png.byteLength+100}))
    const beforeFiles=readdirSync(chatMediaDir(store)).filter(f=>f!=='pack-cache').length
    const midStream=new ReadableStream<Uint8Array>({
      start(controller){
        controller.enqueue(png.subarray(0,16))
        store.run('UPDATE upload_settings SET chatMediaMaxBytes=16 WHERE id=1')
        controller.enqueue(png.subarray(16))
        controller.close()
      }
    })
    await expectProblem(()=>call('POST','/api/chat/media/upload',chatUploadReq('player',midStream,{contentLength:png.byteLength})),413)
    const afterFiles=readdirSync(chatMediaDir(store)).filter(f=>f!=='pack-cache').length
    expect(afterFiles).toBe(beforeFiles)
  })

  it('enforces disk per-file limit, shared-drive quota, and WaterMedia cap independently',async()=>{
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:10}))
    await call('POST','/api/shared-drive/quota',webReq('manager','/api/shared-drive/quota',{quota:15}))

    const ten=new Uint8Array(10).fill(0x41)
    const eleven=new Uint8Array(11).fill(0x42)

    // Personal disk boundary
    const p1=await call('POST','/api/files',diskUploadReq('player','/api/files',ten,10,'p1.bin')) as {id:string}
    expect(p1.id).toBeTruthy()
    await expectProblem(()=>call('POST','/api/files',diskUploadReq('player','/api/files',eleven,11,'p2.bin')),413)

    // Shared disk per-file boundary (quota still has 15 bytes free!)
    const s1=await call('POST','/api/shared-drive/files',diskUploadReq('player','/api/shared-drive/files',ten,10,'s1.bin')) as {id:string}
    expect(s1.id).toBeTruthy()
    await expectProblem(()=>call('POST','/api/shared-drive/files',diskUploadReq('player','/api/shared-drive/files',eleven,11,'s2.bin')),413)

    // Shared disk aggregate quota boundary (only 5 bytes left, even though per-file limit is 10!)
    const six=new Uint8Array(6).fill(0x43)
    await expectProblem(()=>call('POST','/api/shared-drive/files',diskUploadReq('player','/api/shared-drive/files',six,6,'s3.bin')),413)
    // Cannot lower shared-drive quota below used (10)
    await expectProblem(()=>call('POST','/api/shared-drive/quota',webReq('manager','/api/shared-drive/quota',{quota:9})),409)

    // Existing files remain readable after lowering diskFileMaxBytes below their size
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:4}))
    const readPersonal=await call('GET','/api/content/:id',webReq('player','/api/content/'+p1.id),{id:p1.id}) as Response
    expect(readPersonal.status).toBe(200)
    expect((await readPersonal.arrayBuffer()).byteLength).toBe(10)
    const readShared=await call('GET','/api/shared-drive/files/:id',webReq('player','/api/shared-drive/files/'+s1.id),{id:s1.id}) as Response
    expect(readShared.status).toBe(200)
    expect((await readShared.arrayBuffer()).byteLength).toBe(10)

    // Mid-upload lowering of diskFileMaxBytes rejects at commit and removes temp blob
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:20}))
    const blobsBefore=readdirSync(join(store.config.dir,'blobs')).length
    const midDiskStream=new ReadableStream<Uint8Array>({
      start(controller){
        controller.enqueue(ten.subarray(0,5))
        store.run('UPDATE upload_settings SET diskFileMaxBytes=4 WHERE id=1')
        controller.enqueue(ten.subarray(5))
        controller.close()
      }
    })
    await expectProblem(()=>call('POST','/api/files',diskUploadReq('player','/api/files',midDiskStream,10,'mid.bin')),413)
    expect(readdirSync(join(store.config.dir,'blobs')).length).toBe(blobsBefore)
    expect(store.one('SELECT 1 FROM files WHERE name=?','mid.bin')).toBeNull()

    // WaterMedia respects diskFileMaxBytes when smaller than 8 MiB
    const minted=await call('POST','/api/game/watermedia/token',gameReq('playerGame','/api/game/watermedia/token',{})) as {token:string}
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:8}))
    const wmNine=Buffer.alloc(9,0x58)
    await expectProblem(()=>call('POST','/watermedia/upload',new Request('http://localhost/watermedia/upload',{
      method:'POST',
      headers:{'x-watermedia-token':minted.token,'x-watermedia-filename':'wm-nine.bin','content-length':'9'},
      body:wmNine,
    })),413)

    // WaterMedia independent 8 MiB protocol cap still blocks when diskFileMaxBytes is larger or null
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:20*1024*1024}))
    const wmTooLarge=Buffer.alloc(WATERMEDIA_UPLOAD_MAX_BYTES+1)
    await expectProblem(()=>call('POST','/watermedia/upload',new Request('http://localhost/watermedia/upload',{
      method:'POST',
      headers:{'x-watermedia-token':minted.token,'x-watermedia-filename':'wm-big.mp4','content-length':String(wmTooLarge.length)},
      body:wmTooLarge,
    })),413)

    // Clearing diskFileMaxBytes back to null still respects personal account quota
    await call('POST','/api/admin/upload-limits',webReq('manager','/api/admin/upload-limits',{diskFileMaxBytes:null}))
    store.run('UPDATE users SET quota=15 WHERE id=?','player') // 10 already used, 5 left
    await expectProblem(()=>call('POST','/api/files',diskUploadReq('player','/api/files',six,6,'over-personal.bin')),413)
    const five=new Uint8Array(5).fill(0x44)
    const pExact=await call('POST','/api/files',diskUploadReq('player','/api/files',five,5,'exact-personal.bin')) as {id:string}
    expect(pExact.id).toBeTruthy()
  })
})
