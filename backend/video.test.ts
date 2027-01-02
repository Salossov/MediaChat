import {afterAll,beforeAll,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import sharp from 'sharp'
import {createService} from './service'
import {secret} from './core'

const dir=mkdtempSync(join(tmpdir(),'mc-video-'))
const origin='http://127.0.0.1:'.concat(String(38000+Math.floor(Math.random()*15000)))
const service=createService({origin,dir,exe:join(dir,'test.exe'),mods:join(dir,'mods'),serverKey:secret()})
const {app,db}=service
const ffmpeg=Bun.which('ffmpeg'),ffprobe=Bun.which('ffprobe')
const canRun=(path:string|null|undefined)=>{
  if(!path)return false
  try{return Bun.spawnSync([path,'-version']).exitCode===0}catch{return false}
}
const mediaToolsAvailable=canRun(ffmpeg)&&canRun(ffprobe)
const filename='Тест видео #100% (клип).mp4'
let cookie=''

async function api(url:string,auth='',data?:unknown,expected=200,extra:Record<string,string>={}){
  const headers:Record<string,string>={...extra}
  if(auth)headers.Cookie=auth
  const init:RequestInit={headers,redirect:'manual'}
  if(data!==undefined){
    headers['Content-Type']='application/json'
    init.method='POST'
    init.body=JSON.stringify(data)
  }
  const response=await fetch(origin+url,init)
  const body=await response.text()
  if(response.status!==expected)throw Error(url+' expected '+expected+' got '+response.status+' '+body.slice(0,200))
  return {response,body}
}

beforeAll(async()=>{
  app.listen({hostname:'127.0.0.1',port:Number(new URL(origin).port)})
  const response=await fetch(origin+'/api/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'VideoTester',email:'video@example.org',password:secret()})})
  expect(response.status).toBe(200)
  cookie=response.headers.get('set-cookie')?.split(';')[0]||''
  expect(cookie).toStartWith('mc_session=')
})

afterAll(async()=>{
  await app.stop()
  db.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
})

test.skipIf(!mediaToolsAvailable)('shared MP4 links support media playback, seeking, metadata and revocation',async()=>{
  const video=join(dir,filename)
  const made=Bun.spawnSync([ffmpeg!,'-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=blue:s=160x90:r=12','-t','1','-an','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',video])
  expect(made.exitCode).toBe(0)
  const bytes=await Bun.file(video).arrayBuffer()
  const uploaded=await fetch(origin+'/api/files',{method:'POST',headers:{Cookie:cookie,'X-File-Name':encodeURIComponent(filename),'Content-Type':'application/octet-stream'},body:bytes})
  expect(uploaded.status).toBe(200)
  const file=await uploaded.json() as {id:string;mime:string}
  expect(file.mime).toBe('video/mp4')

  const previewUrl=origin+'/api/content/'+file.id+'?preview=1'
  expect((await fetch(previewUrl,{headers:{Cookie:cookie}})).status).toBe(404)
  const thumbnail=await sharp({create:{width:160,height:90,channels:3,background:'blue'}}).png().toBuffer()
  const saved=await fetch(origin+'/api/files/'+file.id+'/preview',{method:'POST',
    headers:{Cookie:cookie,'Content-Type':'image/png'},body:thumbnail})
  expect(saved.status).toBe(200)
  expect(await saved.json()).toEqual({ok:true})
  const preview=await fetch(previewUrl,{headers:{Cookie:cookie}})
  expect(preview.headers.get('content-type')).toBe('image/webp')
  expect(await sharp(Buffer.from(await preview.arrayBuffer())).metadata()).toMatchObject({width:160,height:90})

  const shared=await api('/api/files/'+file.id+'/share',cookie,{enabled:true})
  const shareUrl=(JSON.parse(shared.body) as {shareUrl:string}).shareUrl
  const path=shareUrl.slice(origin.length)
  expect(path).toContain(encodeURIComponent(filename))

  const full=await fetch(shareUrl)
  expect(full.status).toBe(200)
  expect(full.headers.get('content-type')).toStartWith('video/mp4')
  expect(Number(full.headers.get('content-length'))).toBe(bytes.byteLength)
  expect((await full.arrayBuffer()).byteLength).toBe(bytes.byteLength)

  const head=await fetch(shareUrl,{method:'HEAD'})
  expect(head.status).toBe(200)
  expect(head.headers.get('content-length')).toBe(String(bytes.byteLength))
  expect(head.headers.get('accept-ranges')).toBe('bytes')

  const initial=await fetch(shareUrl,{headers:{Range:'bytes=0-31'}})
  expect(initial.status).toBe(206)
  expect(initial.headers.get('content-range')).toBe('bytes 0-31/'+bytes.byteLength)
  expect((await initial.arrayBuffer()).byteLength).toBe(32)

  const seekStart=Math.floor(bytes.byteLength/2)
  const seek=await fetch(shareUrl,{headers:{Range:'bytes='+seekStart+'-'}})
  expect(seek.status).toBe(206)
  expect(seek.headers.get('content-range')).toBe('bytes '+seekStart+'-'+(bytes.byteLength-1)+'/'+bytes.byteLength)
  expect((await seek.arrayBuffer()).byteLength).toBe(bytes.byteLength-seekStart)

  const probed=Bun.spawn([ffprobe!,'-v','error','-rw_timeout','3000000','-select_streams','v:0','-show_entries','stream=codec_type,width,height','-of','json',shareUrl],{stdout:'pipe'})
  const result=await new Response(probed.stdout).text()
  expect(await probed.exited).toBe(0)
  const metadata=JSON.parse(result) as {streams:{codec_type:string;width:number;height:number}[]}
  expect(metadata.streams[0]).toMatchObject({codec_type:'video',width:160,height:90})

  await api('/api/files/'+file.id+'/share',cookie,{enabled:false})
  await api(path,'',undefined,404)
  await api('/api/files/'+file.id+'/delete',cookie,{})
})
