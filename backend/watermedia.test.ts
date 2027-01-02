import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startHttpTestService} from './fixtures/http-test-service'
import {hash,secret,type Store} from './core'
import {media} from './files'
import type {Params,Routes} from './core'

const payload=Uint8Array.from({length:70},(_,i)=>(i*7+3)&0xff)
const tokens={owner:'owner-web-token',viewer:'viewer-web-token',game:'owner-game-token'}

let dir=''
let origin=''
let db:Store
let stop:(()=>Promise<void>)|null=null

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'mediachat-wm-http-'))
  const svc=startHttpTestService({
    dir:join(dir,'db'),
    serverKey:secret(),
    mods:join(dir,'mods'),
    exe:join(dir,'unused.exe')
  })
  db=svc.db
  origin=svc.origin
  stop=async()=>{await svc.server.stop(true);db.db.close();Bun.gc(true);await Bun.sleep(25);rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50})}

  for(const [id,name,token] of [['owner','Owner',tokens.owner],['viewer','Viewer',tokens.viewer]] as const){
    db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','pw')
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(token),id,'web',Date.now()+60_000)
  }
  db.run("INSERT INTO membership(userId,roleId) VALUES('owner','everyone')")
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.game),'owner','game',Date.now()+60_000)
})

afterEach(async()=>{
  if(stop){const fn=stop;stop=null;await fn()}
})

async function assertRangeBehavior(path:string,headers:Record<string,string>={}){
  const full=await fetch(origin+path,{headers})
  expect(full.status).toBe(200)
  expect(full.headers.get('content-length')).toBe(String(payload.length))
  expect(full.headers.get('transfer-encoding')).toBeNull()
  expect(full.headers.get('accept-ranges')).toBe('bytes')
  expect(new Uint8Array(await full.arrayBuffer())).toEqual(payload)
  const etag=full.headers.get('etag')!
  expect(etag).toBeTruthy()

  for(const [range,start,end] of [
    ['bytes=0-7',0,7],
    ['bytes=4-11',4,11],
    ['bytes=60-',60,payload.length-1],
    ['bytes=-5',payload.length-5,payload.length-1],
    ['bytes=0-69',0,69]
  ] as const){
    const expected=payload.slice(start,end+1)
    const getRes=await fetch(origin+path,{headers:{...headers,Range:range}})
    expect(getRes.status).toBe(206)
    expect(getRes.headers.get('content-range')).toBe(`bytes ${start}-${end}/${payload.length}`)
    expect(getRes.headers.get('content-length')).toBe(String(expected.length))
    expect(getRes.headers.get('transfer-encoding')).toBeNull()
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(expected)

    if(path.startsWith('/watermedia/')||path.startsWith('/f/')||path.startsWith('/api/content/')){
      const headRes=await fetch(origin+path,{method:'HEAD',headers:{...headers,Range:range}})
      expect(headRes.status).toBe(206)
      expect(headRes.headers.get('content-range')).toBe(`bytes ${start}-${end}/${payload.length}`)
      expect(headRes.headers.get('content-length')).toBe(String(expected.length))
      expect(headRes.headers.get('transfer-encoding')).toBeNull()
      expect((await headRes.arrayBuffer()).byteLength).toBe(0)
    }
  }

  const ifMatch=await fetch(origin+path,{headers:{...headers,Range:'bytes=2-9','If-Range':etag}})
  expect(ifMatch.status).toBe(206)
  expect(ifMatch.headers.get('content-length')).toBe('8')
  expect(new Uint8Array(await ifMatch.arrayBuffer())).toEqual(payload.slice(2,10))

  const ifStale=await fetch(origin+path,{headers:{...headers,Range:'bytes=2-9','If-Range':'"stale"'}})
  expect(ifStale.status).toBe(200)
  expect(ifStale.headers.get('content-range')).toBeNull()
  expect(new Uint8Array(await ifStale.arrayBuffer())).toEqual(payload)

  const multi=await fetch(origin+path,{headers:{...headers,Range:'bytes=0-1,4-5'}})
  expect(multi.status).toBe(200)
  expect(multi.headers.get('content-length')).toBe(String(payload.length))
  expect(new Uint8Array(await multi.arrayBuffer())).toEqual(payload)

  const oob=await fetch(origin+path,{headers:{...headers,Range:'bytes=100-200'}})
  expect(oob.status).toBe(416)
  expect(oob.headers.get('content-range')).toBe(`bytes */${payload.length}`)
  await oob.body?.cancel()
}

describe('live HTTP WaterMedia and stream range behavior',()=>{
  it('answers the WaterMedia probe with exact "WaterMedia" identity on GET and HEAD',async()=>{
    const getRes=await fetch(origin+'/watermedia/')
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(getRes.headers.get('content-length')).toBe('10')
    expect(getRes.headers.get('cache-control')).toBe('no-store')
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await getRes.text()).toBe('WaterMedia')

    const headRes=await fetch(origin+'/watermedia/',{method:'HEAD'})
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('content-length')).toBe('10')
    expect((await headRes.arrayBuffer()).byteLength).toBe(0)
    expect(await (await fetch(origin+'/watermedia')).text()).toBe('WaterMedia')
    expect((await fetch(origin+'/watermedia',{method:'HEAD'})).headers.get('content-length')).toBe('10')
  })

  it('serves exact GET/HEAD 206 byte ranges and CORS over live Bun/Elysia for /watermedia, /f, /api/content and /api/items',async()=>{
    const tokenRes=await fetch(origin+'/api/game/watermedia/token',{
      method:'POST',headers:{Authorization:'Bearer '+tokens.game}
    })
    expect(tokenRes.status).toBe(200)
    const {token}=await tokenRes.json() as {token:string}

    const upRes=await fetch(origin+'/watermedia/upload',{
      method:'POST',
      headers:{'X-WaterMedia-Token':token,'X-WaterMedia-Filename':'clip.bin','Content-Length':String(payload.length)},
      body:payload
    })
    expect(upRes.status).toBe(200)
    const wm8=(await upRes.text()).trim()
    expect(wm8).toMatch(/^[a-z0-9]{8}$/)

    const uploadedRow=db.one<{id:string}>('SELECT fileId id FROM watermedia_links WHERE id=?',wm8)!
    expect(uploadedRow).toBeTruthy()

    const shareRes=await fetch(origin+'/api/files/'+uploadedRow.id+'/share',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.owner,'Content-Type':'application/json'},
      body:JSON.stringify({enabled:true})
    })
    expect(shareRes.status).toBe(200)
    const shared=await shareRes.json() as {shareUrl:string}
    const sharePath=new URL(shared.shareUrl).pathname

    const pubFileId='published-media-id'
    writeFileSync(join(db.config.dir,'blobs',pubFileId),payload)
    db.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES(?,?,?,?,?,?)',
      pubFileId,'owner','sample.mp4',payload.length,'video/mp4',new Date().toISOString())
    const pubRes=await fetch(origin+'/api/files/'+pubFileId+'/watermedia',{
      method:'POST',headers:{Cookie:'mc_session='+tokens.owner}
    })
    expect(pubRes.status).toBe(200)
    const {waterUri}=await pubRes.json() as {waterUri:string}
    const wm64=waterUri.slice('water://remote/'.length)
    expect(wm64).toMatch(/^[a-f0-9]{64}$/)

    db.run("INSERT INTO packs(id,ownerId,name,kind,official) VALUES('p1','owner','Pack','sticker',1)")
    db.run("INSERT INTO items(id,packId,fileId,name) VALUES('item1','p1',?,'Item')",pubFileId)

    await assertRangeBehavior('/watermedia/'+wm8)
    await assertRangeBehavior('/watermedia/'+wm64)
    await assertRangeBehavior(sharePath)
    await assertRangeBehavior('/api/content/'+uploadedRow.id,{Cookie:'mc_session='+tokens.owner})
    await assertRangeBehavior('/api/items/item1',{Cookie:'mc_session='+tokens.owner})

    for(const publicPath of ['/watermedia/'+wm8,'/watermedia/'+wm64,sharePath]){
      const preflight=await fetch(origin+publicPath,{
        method:'OPTIONS',
        headers:{Origin:'https://player.example','Access-Control-Request-Method':'GET','Access-Control-Request-Headers':'Range, If-Range'}
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
      expect(preflight.headers.get('access-control-allow-methods')).toContain('GET')
      expect(preflight.headers.get('access-control-allow-methods')).toContain('HEAD')
      expect(preflight.headers.get('access-control-allow-headers')).toContain('Range')
      expect(preflight.headers.get('access-control-expose-headers')).toContain('Content-Range')
      expect(preflight.headers.get('access-control-expose-headers')).toContain('Content-Length')

      const partial=await fetch(origin+publicPath,{headers:{Origin:'https://player.example',Range:'bytes=0-7'}})
      expect(partial.status).toBe(206)
      expect(partial.headers.get('access-control-allow-origin')).toBe('*')
      expect(partial.headers.get('access-control-expose-headers')).toContain('Content-Range')
      expect(partial.headers.get('content-length')).toBe('8')
      expect(new Uint8Array(await partial.arrayBuffer())).toEqual(payload.slice(0,8))
    }

    db.run("DELETE FROM membership WHERE userId='owner' AND roleId='everyone'")
    const republish=await fetch(origin+'/api/files/'+pubFileId+'/watermedia',{
      method:'POST',headers:{Cookie:'mc_session='+tokens.owner}
    })
    expect(republish.status).toBe(403)

    const viewerRevoke=await fetch(origin+'/api/files/'+pubFileId+'/watermedia',{
      method:'DELETE',headers:{Cookie:'mc_session='+tokens.viewer}
    })
    expect(viewerRevoke.status).toBe(403)

    const ownerRevoke=await fetch(origin+'/api/files/'+pubFileId+'/watermedia',{
      method:'DELETE',headers:{Cookie:'mc_session='+tokens.owner}
    })
    expect(ownerRevoke.status).toBe(200)
    expect((await fetch(origin+'/watermedia/'+wm64)).status).toBe(404)
    expect((await fetch(origin+'/watermedia/'+wm64,{method:'HEAD'})).status).toBe(404)
    expect((await fetch(origin+'/watermedia/'+wm64,{method:'OPTIONS'})).status).toBe(404)

    const shareRevoke=await fetch(origin+'/api/files/'+uploadedRow.id+'/share',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.owner,'Content-Type':'application/json'},
      body:JSON.stringify({enabled:false})
    })
    expect(shareRevoke.status).toBe(200)
    expect((await fetch(origin+sharePath)).status).toBe(404)
    expect((await fetch(origin+sharePath,{method:'OPTIONS'})).status).toBe(404)
    expect((await fetch(origin+'/watermedia/'+wm8)).status).toBe(404)
  })

  it('rejects /api/files and /watermedia/upload without committing when session or permission is revoked mid-stream',async()=>{
    const handlers=new Map<string,(req:Request,params:Params)=>unknown>()
    media(db,((method,path,fn)=>handlers.set(method+' '+path,fn)) as Routes)

    const mint=await handlers.get('POST /api/game/watermedia/token')!(
      new Request(origin+'/api/game/watermedia/token',{method:'POST',headers:{Authorization:'Bearer '+tokens.game}}),{}
    ) as {token:string}

    const streamingBody=(onFirstChunk:()=>void)=>new ReadableStream<Uint8Array>({
      start(controller){
        controller.enqueue(payload.slice(0,16))
        onFirstChunk()
        controller.enqueue(payload.slice(16))
        controller.close()
      }
    })

    await expect(handlers.get('POST /watermedia/upload')!(new Request(origin+'/watermedia/upload',{
      method:'POST',
      headers:{'X-WaterMedia-Token':mint.token,'X-WaterMedia-Filename':'revoked-share.bin','Content-Length':String(payload.length)},
      body:streamingBody(()=>{
        db.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('deny-share','No share','#000000',10,'[]','[\"files.share\"]',0)")
        db.run("INSERT INTO membership(userId,roleId) VALUES('owner','deny-share')")
      })
    }),{})).rejects.toMatchObject({status:403})
    expect(db.one('SELECT 1 FROM files WHERE name=?','revoked-share.bin')).toBeNull()
    expect(db.one('SELECT 1 FROM watermedia_links')).toBeNull()
    expect(readdirSync(join(db.config.dir,'blobs'))).toHaveLength(0)

    db.run("DELETE FROM membership WHERE roleId='deny-share'")
    db.run("DELETE FROM roles WHERE id='deny-share'")

    await expect(handlers.get('POST /watermedia/upload')!(new Request(origin+'/watermedia/upload',{
      method:'POST',
      headers:{'X-WaterMedia-Token':mint.token,'X-WaterMedia-Filename':'revoked-game.bin','Content-Length':String(payload.length)},
      body:streamingBody(()=>{
        db.run('DELETE FROM sessions WHERE hash=?',hash(tokens.game))
      })
    }),{})).rejects.toMatchObject({status:401})
    expect(db.one('SELECT 1 FROM files WHERE name=?','revoked-game.bin')).toBeNull()
    expect(db.one('SELECT 1 FROM watermedia_links')).toBeNull()
    expect(readdirSync(join(db.config.dir,'blobs'))).toHaveLength(0)

    await expect(handlers.get('POST /api/files')!(new Request(origin+'/api/files',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.owner,'X-File-Name':'revoked-web.bin','Content-Length':String(payload.length)},
      body:streamingBody(()=>{
        db.run('DELETE FROM sessions WHERE hash=?',hash(tokens.owner))
      })
    }),{})).rejects.toMatchObject({status:401})
    expect(db.one('SELECT 1 FROM files WHERE name=?','revoked-web.bin')).toBeNull()
    expect(readdirSync(join(db.config.dir,'blobs'))).toHaveLength(0)
  })

  it('lets an authenticated transfer finish after rotating its upload credential',async()=>{
    const handlers=new Map<string,(req:Request,params:Params)=>unknown>()
    media(db,((method,path,fn)=>handlers.set(method+' '+path,fn)) as Routes)
    const mint=()=>handlers.get('POST /api/game/watermedia/token')!(
      new Request(origin+'/api/game/watermedia/token',{method:'POST',headers:{Authorization:'Bearer '+tokens.game}}),{}
    ) as {token:string}
    const {token}=mint()
    let controller!:ReadableStreamDefaultController<Uint8Array>
    const body=new ReadableStream<Uint8Array>({start(value){controller=value}})
    const upload=handlers.get('POST /watermedia/upload')!
    const headers={'X-WaterMedia-Token':token,'X-WaterMedia-Filename':'transfer.bin','Content-Length':String(payload.length)}
    const active=upload(new Request(origin+'/watermedia/upload',{method:'POST',headers,body}),{}) as Promise<Response>
    controller.enqueue(payload.slice(0,16))
    expect(mint().token).not.toBe(token)
    controller.enqueue(payload.slice(16))
    controller.close()
    expect(await (await active).text()).toMatch(/^[a-z0-9]{8}$/)
    await expect(upload(new Request(origin+'/watermedia/upload',{method:'POST',headers,body:payload}),{})).rejects.toMatchObject({status:401})
    expect(db.one('SELECT count(*) count FROM files')).toEqual({count:1})
  })

  it('lets a moderator revoke playlist-only access and invalidates a playlist on file deletion',async()=>{
    db.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('moderator','Moderator','#000000',10,'[\"files.manage\"]','[]',0)")
    db.run("INSERT INTO membership(userId,roleId) VALUES('viewer','moderator')")
    const fileId='playlist-source'
    const playlistId=secret()
    const stamp=new Date().toISOString()
    writeFileSync(join(db.config.dir,'blobs',fileId),payload)
    db.run("INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES(?,'owner','source.mp4',?,'video/mp4',?)",fileId,payload.length,stamp)
    db.run("INSERT INTO watermedia_playlists(id,ownerId,state,createdAt) VALUES(?,'owner','ready',?)",playlistId,stamp)
    db.run("INSERT INTO watermedia_playlist_files(playlistId,fileId,name,position) VALUES(?,?,'source.mp4',0)",playlistId,fileId)
    const status=()=>db.one<{state:string}>('SELECT state FROM watermedia_playlists WHERE id=?',playlistId)?.state
    const request=(path:string,token:string,body?:Record<string,boolean>)=>fetch(origin+path,{
      method:'POST',headers:{Cookie:'mc_session='+token,...(body?{'Content-Type':'application/json'}:{})},
      body:body?JSON.stringify(body):undefined,
    })
    const sharePath='/api/files/'+fileId+'/share'
    const listed=await fetch(origin+'/api/admin/files',{headers:{Cookie:'mc_session='+tokens.viewer}})
    expect(await listed.json()).toMatchObject({files:[{id:fileId,linkActive:true}]})

    expect((await request(sharePath,tokens.owner,{enabled:false})).status).toBe(200)
    expect(status()).toBe('ready')
    expect((await request(sharePath,tokens.owner,{enabled:false,revokePlaylists:true})).status).toBe(403)
    expect((await request(sharePath,tokens.viewer,{enabled:false,revokePlaylists:true})).status).toBe(200)
    expect(status()).toBe('error')

    db.run("UPDATE watermedia_playlists SET state='ready',error=NULL WHERE id=?",playlistId)
    expect((await request('/api/files/'+fileId+'/delete',tokens.owner)).status).toBe(200)
    expect(status()).toBe('error')
  })
})
