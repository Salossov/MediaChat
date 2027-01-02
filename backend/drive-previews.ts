import sharp from 'sharp'
import {check,Problem,type Store} from './core'

const SIZE=320
const MAX_UPLOAD_BYTES=512*1024
const PIXEL_LIMIT=16_777_216
const MAX_ACTIVE=2
const MAX_PENDING=96
const MAX_CACHE_BYTES=12*1024**2

type PreviewFile={id:string,mime:string,name:string}
const cache=new Map<string,Buffer|null>()
const pending=new Map<string,Promise<Buffer|null>>()
const queue:Array<()=>void>=[]
let cacheBytes=0,active=0

async function generate(path:string){
  return sharp(path,{limitInputPixels:PIXEL_LIMIT})
    .rotate().resize(SIZE,SIZE,{fit:'inside',withoutEnlargement:true})
    .timeout({seconds:5}).webp({quality:78}).toBuffer()
}

function staticPng(bytes:Buffer){
  if(bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')return false
  for(let offset=8;offset+12<=bytes.length;){
    const length=bytes.readUInt32BE(offset)
    const chunk=bytes.toString('latin1',offset+4,offset+8)
    offset+=length+12
    if(offset>bytes.length||chunk==='acTL'||chunk==='fcTL'||chunk==='fdAT')return false
    if(chunk==='IEND')return length===0&&offset===bytes.length
  }
  return false
}

function staticWebp(bytes:Buffer){
  if(bytes.length<12||bytes.toString('latin1',0,4)!=='RIFF'||bytes.toString('latin1',8,12)!=='WEBP'||
    bytes.readUInt32LE(4)!==bytes.length-8)return false
  let frames=0,offset=12
  for(;offset+8<=bytes.length;){
    const chunk=bytes.toString('latin1',offset,offset+4),length=bytes.readUInt32LE(offset+4)
    const payload=offset+8
    offset=payload+length+(length%2)
    if(offset>bytes.length||chunk==='ANIM'||chunk==='ANMF')return false
    if(chunk==='VP8X'&&(length!==10||(bytes[payload]!&2)!==0))return false
    if(chunk==='VP8 '||chunk==='VP8L')frames++
  }
  return frames===1&&offset===bytes.length
}

function staticJpeg(bytes:Buffer){
  if(bytes[0]!==0xff||bytes[1]!==0xd8)return false
  let offset=2,inScan=false,hasScan=false
  while(offset<bytes.length){
    if(inScan)offset=bytes.indexOf(0xff,offset)
    if(offset<0||bytes[offset++]!==0xff)return false
    while(bytes[offset]===0xff)offset++
    const marker=bytes[offset++]??0
    if(inScan&&(marker===0||(marker>=0xd0&&marker<=0xd7)))continue
    if(marker===0xd9)return hasScan&&offset===bytes.length
    if(!marker||marker===0xd8||offset+2>bytes.length)return false
    const length=bytes.readUInt16BE(offset)
    if(length<2||offset+length>bytes.length)return false
    if(marker===0xe2&&length>=6&&bytes.toString('latin1',offset+2,offset+6)==='MPF\0')return false
    offset+=length
    inScan=marker===0xda
    hasScan||=inScan
  }
  return false
}

const previewFormats={
  'image/webp':{name:'webp',isStatic:staticWebp},
  'image/png':{name:'png',isStatic:staticPng},
  'image/jpeg':{name:'jpeg',isStatic:staticJpeg},
} as const

export async function readDrivePreview(req:Request){
  const mime=req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  check(mime&&Object.hasOwn(previewFormats,mime),'Ожидается миниатюра WebP, PNG или JPEG.',415)
  const format=previewFormats[mime as keyof typeof previewFormats]
  check(Number(req.headers.get('content-length'))<=MAX_UPLOAD_BYTES,'Миниатюра больше 512 КиБ.',413)
  const reader=req.body?.getReader()
  check(reader,'Отсутствует миниатюра.')
  const bytes=Buffer.allocUnsafe(MAX_UPLOAD_BYTES)
  let size=0
  try{
    while(true){
      const {value,done}=await reader.read()
      if(done)break
      if(size+value.byteLength>MAX_UPLOAD_BYTES){
        void reader.cancel().catch(()=>{})
        throw new Problem(413,'Миниатюра больше 512 КиБ.')
      }
      bytes.set(value,size)
      size+=value.byteLength
    }
  }finally{reader.releaseLock()}
  const input=bytes.subarray(0,size)
  check(format.isStatic(input),'Ожидается корректная миниатюра без анимации.')
  const image=sharp(input,{limitInputPixels:SIZE*SIZE,failOn:'warning'})
  try{
    const info=await image.metadata()
    check(info.format===format.name&&(info.pages??1)===1,'Ожидается корректная миниатюра без анимации.')
    check(info.width>0&&info.height>0&&info.width<=SIZE&&info.height<=SIZE,'Размер миниатюры должен быть не больше 320 × 320 пикселей.')
    return await image.rotate().timeout({seconds:5}).webp({quality:78}).toBuffer()
  }catch(error){
    if(error instanceof Problem)throw error
    throw new Problem(400,'Не удалось обработать миниатюру.')
  }
}

const previewTable=(shared:boolean)=>shared?'shared_drive_previews':'drive_previews'

export function saveDrivePreview(s:Store,id:string,bytes:Buffer,shared:boolean){
  const source=shared?'shared_drive_files':'files'
  const active=shared?'':' AND trashedAt IS NULL'
  const result=s.run(`INSERT INTO ${previewTable(shared)}(fileId,data)
    SELECT id,? FROM ${source} WHERE id=?${active} ON CONFLICT(fileId) DO UPDATE SET data=excluded.data`,bytes,id)
  check(result.changes,'Файл недоступен.',404)
}

function drain(){
  while(active<MAX_ACTIVE&&queue.length)queue.shift()!()
}

function thumbnail(path:string){
  const key=path
  if(cache.has(key)){
    const hit=cache.get(key)!
    cache.delete(key)
    cache.set(key,hit)
    return Promise.resolve(hit)
  }
  const existing=pending.get(key)
  if(existing)return existing
  if(pending.size>=MAX_PENDING)return Promise.resolve(null)
  const task=new Promise<Buffer|null>(resolve=>queue.push(()=>{
    active++
    void generate(path).catch(()=>null).then(result=>{
      cache.set(key,result)
      cacheBytes+=result?.byteLength??0
      while(cache.size>512||cacheBytes>MAX_CACHE_BYTES){
        const oldest=cache.keys().next().value!
        cacheBytes-=cache.get(oldest)?.byteLength??0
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

export async function drivePreviewSourceMime(path:string,file:Pick<PreviewFile,'mime'|'name'>){
  if(file.mime==='application/octet-stream'&&/\.gif$/i.test(file.name)){
    const header=await Bun.file(path).slice(0,6).text().catch(()=>'')
    if(/^GIF8[79]a$/.test(header))return 'image/gif'
  }
  return file.mime
}

export async function drivePreview(s:Store,req:Request,path:string,file:PreviewFile,shared=false){
  const stored=s.one<{data:Uint8Array}>(`SELECT data FROM ${previewTable(shared)} WHERE fileId=?`,file.id)
  const bytes=stored?.data??((await drivePreviewSourceMime(path,file)).startsWith('image/')?await thumbnail(path):null)
  const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}
  if(!bytes)return new Response(null,{status:404,headers})
  return new Response(req.method==='HEAD'?null:new Uint8Array(bytes),{
    headers:{...headers,'Content-Type':'image/webp','Content-Length':String(bytes.byteLength)}
  })
}
