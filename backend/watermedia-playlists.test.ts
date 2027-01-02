import {afterEach,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,secret} from './core'
import {startHttpTestService} from './fixtures/http-test-service'

const ffmpeg=process.env.MEDIA_CHAT_HLS_FFMPEG||Bun.which('ffmpeg')
const ffprobe=process.env.MEDIA_CHAT_HLS_FFPROBE||Bun.which('ffprobe')
const hlsTest=ffmpeg&&ffprobe?it:it.skip
const endpoint='/api/drive/watermedia-playlists'
type Playlist={id:string,files:{id:string,name:string}[],state:string,url:string|null,error:string|null}
let cleanup:(()=>Promise<void>)|undefined

afterEach(async()=>{
  if(cleanup){await cleanup();cleanup=undefined}
})

hlsTest('packages ordered standalone videos as one revocable HLS stream over HTTP',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mediachat-hls-test-'))
  const {db,server,origin}=startHttpTestService({dir,serverKey:secret(),mods:join(dir,'mods'),exe:join(dir,'unused.exe')})
  cleanup=async()=>{
    await server.stop(true)
    db.db.close()
    Bun.gc(true)
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
  for(const id of ['owner','another']){
    db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,id,id+'@example.test','pw')
    db.run('INSERT INTO membership(userId,roleId) VALUES(?,?)',id,'everyone')
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(id),id,'web',Date.now()+60_000)
  }
  for(const [id,owner,mime] of [['blue','owner','video/mp4'],['red','owner','video/mp4'],['other','another','video/mp4']]){
    const render=Bun.spawnSync([ffmpeg!,'-nostdin','-v','error','-f','lavfi','-i',`color=${id==='red'?'red':'blue'}:size=160x90:rate=15`,
      ...(id==='red'?['-f','lavfi','-i','anullsrc=r=44100:cl=mono','-c:a','aac']:[]),
      '-t',id==='red'?'7':'1','-c:v','libx264','-threads','1','-f','mp4',join(dir,'blobs',id)])
    expect(render.exitCode).toBe(0)
    db.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES(?,?,?,?,?,?)',
      id,owner,id+'.mp4',Bun.file(join(dir,'blobs',id)).size,mime,new Date().toISOString())
  }
  const api=(path:string,body?:unknown,user='owner')=>fetch(origin+path,{
    method:body===undefined?'GET':'POST',headers:{Cookie:'mc_session='+user,'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  })
  expect((await api(endpoint,{fileIds:['red','red']})).status).toBe(400)
  expect((await api(endpoint,{fileIds:['red','other']})).status).toBe(403)
  const result=await api(endpoint,{fileIds:['red','blue']})
  expect(result.status).toBe(200)
  let {playlist}=await result.json() as {playlist:Playlist}
  expect(playlist.files.map(item=>item.id)).toEqual(['red','blue'])
  for(let i=0;i<200&&['queued','processing'].includes(playlist.state);i++){
    await Bun.sleep(50)
    const list=await (await api(endpoint)).json() as {playlists:Playlist[]}
    playlist=list.playlists[0]
  }
  expect(playlist).toMatchObject({state:'ready',error:null})
  const url=playlist.url!
  const manifest=await fetch(url)
  expect(manifest.headers.get('content-type')).toContain('application/vnd.apple.mpegurl')
  expect(await manifest.text()).toMatch(/part-00000\.ts\n#EXTINF:[\d.]+,\npart-00001\.ts/)
  const segment=new URL('part-00000.ts',url).href
  const segmentHead=await fetch(segment,{method:'HEAD'})
  expect(segmentHead.status).toBe(200)
  expect(Number(segmentHead.headers.get('content-length'))).toBeGreaterThan(0)
  expect(segmentHead.headers.get('content-type')).toBe('video/mp2t')
  expect(segmentHead.headers.get('access-control-allow-origin')).toBe('*')
  const consumed=Bun.spawn([ffmpeg!,'-nostdin','-v','error','-xerror','-i',url,'-map','0:v:0','-map','0:a:0',
    '-progress','pipe:1','-f','null','-'],{
    stdout:'pipe',stderr:'pipe',timeout:20_000,
  })
  const [code,stderr,progress]=await Promise.all([consumed.exited,new Response(consumed.stderr).text(),new Response(consumed.stdout).text()])
  expect({code,stderr}).toEqual({code:0,stderr:''})
  const frames=[...progress.matchAll(/^frame=(\d+)$/gm)].map(match=>Number(match[1]))
  expect(frames.at(-1)).toBe(240)
  const seek=Bun.spawn([ffmpeg!,'-nostdin','-v','error','-ss','7.25','-i',url,'-map','0:v:0','-frames:v','1',
    '-vf','scale=2:2','-pix_fmt','rgb24','-f','rawvideo','-'],{stdout:'pipe',stderr:'ignore',timeout:10_000})
  const [frame,seekCode]=await Promise.all([new Response(seek.stdout).bytes(),seek.exited])
  expect(seekCode).toBe(0)
  expect(frame.length).toBe(12)
  expect(frame[2]).toBeGreaterThan(200)
  expect(frame[0]).toBeLessThan(30)
  expect((await fetch(origin+'/api/content/red')).status).toBe(401)
  expect((await api(endpoint+'/'+playlist.id+'/revoke',{},'another')).status).toBe(404)
  expect((await api('/api/drive/action',{action:'trash',ids:['blue']})).status).toBe(200)
  expect((await fetch(url)).status).toBe(404)
  expect((await fetch(segment,{method:'HEAD'})).status).toBe(404)
  expect((await api('/api/drive/action',{action:'restore',ids:['blue']})).status).toBe(200)
  expect((await fetch(url)).status).toBe(404)
  expect((await api(endpoint+'/'+playlist.id+'/revoke',{})).status).toBe(200)
  expect(await (await api(endpoint)).json()).toEqual({playlists:[]})
},30_000)
