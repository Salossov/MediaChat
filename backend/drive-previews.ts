import {mkdtemp,readFile,rmdir,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'

const SIZE=320
const PIXEL_LIMIT=16_777_216
const MAX_ACTIVE=2
const MAX_PENDING=96
const MAX_CACHE_BYTES=12*1024**2

type Preview={bytes:Buffer,mime:string}
const cache=new Map<string,Preview|null>()
const pending=new Map<string,Promise<Preview|null>>()
const queue:Array<()=>void>=[]
let cacheBytes=0,active=0

async function generate(path:string,mime:string):Promise<Preview|null>{
  if(mime.startsWith('image/')){
    const bytes=await sharp(path,{limitInputPixels:PIXEL_LIMIT})
      .rotate().resize(SIZE,SIZE,{fit:'inside',withoutEnlargement:true})
      .timeout({seconds:5}).webp({quality:78}).toBuffer()
    return {bytes,mime:'image/webp'}
  }
  const ffmpeg=Bun.which('ffmpeg')
  if(!ffmpeg)return null
  const dir=await mkdtemp(join(tmpdir(),'mediachat-preview-'))
  const target=join(dir,'frame.jpg')
  try{
    const process=Bun.spawn([
      ffmpeg,'-v','error','-nostdin','-threads','1','-filter_threads','1',
      '-protocol_whitelist','file','-format_whitelist','mov,matroska,avi',
      '-max_pixels',String(PIXEL_LIMIT),'-i',path,'-map','0:v:0','-an','-sn',
      '-vf',`scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease`,
      '-frames:v','1','-c:v','mjpeg','-q:v','5','-f','image2pipe',target
    ],{stdout:'ignore',stderr:'ignore'})
    const timeout=setTimeout(()=>process.kill('SIGKILL'),7000)
    const exitCode=await process.exited.finally(()=>clearTimeout(timeout))
    if(exitCode!==0)return null
    const bytes=await readFile(target)
    return bytes.length?{bytes,mime:'image/jpeg'}:null
  }finally{
    await unlink(target).catch(()=>{})
    await rmdir(dir).catch(()=>{})
  }
}

function drain(){
  while(active<MAX_ACTIVE&&queue.length)queue.shift()!()
}

function thumbnail(path:string,mime:string){
  const key=path+':'+mime
  if(cache.has(key)){
    const hit=cache.get(key)!
    cache.delete(key)
    cache.set(key,hit)
    return Promise.resolve(hit)
  }
  const existing=pending.get(key)
  if(existing)return existing
  if(pending.size>=MAX_PENDING)return Promise.resolve(null)
  const task=new Promise<Preview|null>(resolve=>queue.push(()=>{
    active++
    void generate(path,mime).catch(()=>null).then(result=>{
      cache.set(key,result)
      cacheBytes+=result?.bytes.byteLength??0
      while(cache.size>512||cacheBytes>MAX_CACHE_BYTES){
        const oldest=cache.keys().next().value!
        cacheBytes-=cache.get(oldest)?.bytes.byteLength??0
        cache.delete(oldest)
      }
      pending.delete(key)
      active--
      resolve(result)
      drain()
    })
  }))
  pending.set(key,task)
  drain()
  return task
}

export async function drivePreview(req:Request,path:string,file:{mime:string,name:string}){
  let mime=file.mime
  if(mime==='application/octet-stream'&&/\.gif$/i.test(file.name)){
    const header=await Bun.file(path).slice(0,6).text().catch(()=>'')
    if(/^GIF8[79]a$/.test(header))mime='image/gif'
  }
  const result=/^(image|video)\//.test(mime)?await thumbnail(path,mime):null
  const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}
  if(!result)return new Response(null,{status:404,headers})
  return new Response(req.method==='HEAD'?null:new Uint8Array(result.bytes),{
    headers:{...headers,'Content-Type':result.mime,'Content-Length':String(result.bytes.byteLength)}
  })
}
