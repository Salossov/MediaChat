import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,readdirSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import sharp from 'sharp'
import {packFrames} from './pack-frames'
import {STICKER_MAX_BYTES} from './sticker-limits'
import {stickerPage} from './sticker-page-cache'
import {avifFrames} from './avif-frames'
import {AVIF_VIDEO_VARIANT_VERSION,MAX_AVIF_VIDEO_OUTPUT_BYTES,hasIsoBmffAlphaMarker,inspectAvifContainer,transcodeAvifToWebmVideo,type AvifVideoResult} from './avif-video'
import {check,json,now,ok,permit,Problem,Store,str,uuid,type Routes,type User} from './core'
import {PACK_BUDGET_LIMIT,canEditPack,canExceedPackBudget,packUsedPoints,performPackItemAction,validatePackFile,isAnimatedBlobSync} from './pack-items'
import {
  DEFAULT_CHAT_MEDIA_MAX_BYTES,
  MAX_CHAT_IMAGE_OUTPUT_BYTES,
  formatBytesLimit,
  getChatMediaMaxBytes,
} from './upload-settings'

export type ChatChannelRow={
  id:string
  kind:'server'|'global'|'group'|'dm'
  title:string
  ownerId:string|null
  access:string
  fullHistory:number
  createdAt:string
}
export type ChatMediaRow={
  id:string
  channelId:string
  uploaderId:string
  name:string
  mime:string
  size:number
  width:number
  height:number
  sha256:string
  messageId:string|null
  createdAt:string
  expiresAt:number|null
}
type PackRow={
  id:string
  ownerId:string
  ownerName:string
  name:string
  kind:'sticker'|'emoji'
  official:number
}
type PackItemFileRow={
  itemId:string
  itemName:string
  packId:string
  packName:string
  packKind:'sticker'|'emoji'
  ownerId:string
  ownerName:string
  official:number
  fileId:string
  fileName:string
  fileMime:string
  fileSize:number
  trashedAt:string|null
  hidden:number
}
export type ChatMediaDeps={
  current:(req:Request)=>User
  getChannel:(userId:string,channelId:string)=>ChatChannelRow
  messageScope?:(channelId:string)=>{where:string,params:string[]}
  visibleChannel?:(channelId:string)=>string
}

export const MAX_CHAT_IMAGE_BYTES=DEFAULT_CHAT_MEDIA_MAX_BYTES
export {DEFAULT_CHAT_MEDIA_MAX_BYTES,MAX_CHAT_IMAGE_OUTPUT_BYTES}
export const MAX_PACK_SOURCE_BYTES=STICKER_MAX_BYTES
export const MAX_CHAT_IMAGE_DIM=2048
export const MAX_CHAT_INPUT_DIM=4096
export const MAX_CHAT_INPUT_PIXELS=16_777_216
export const MAX_CHAT_INPUT_FRAMES=120
export const MAX_PENDING_PER_USER=20
export const PENDING_MEDIA_TTL_MS=30*60*1000
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEIF_BRANDS=new Set(['heic','heix','hevc','hevx','heim','heis','hevm','hevs','mif1','msf1'])
const UNSUPPORTED_CHAT_IMAGE='Неподдерживаемый формат изображения.'
let activeAvifPosters=0

export function chatMediaDir(s:Store){return join(s.config.dir,'chat-media')}
function packCacheDir(s:Store){return join(chatMediaDir(s),'pack-cache')}
function mediaPath(s:Store,id:string){
  check(UUID_RE.test(id),'Некорректный идентификатор медиа.')
  const base=resolve(chatMediaDir(s))
  const target=resolve(base,id)
  check(target.startsWith(base+join('/','x').slice(0,1))||resolve(target,'..')===base,'Некорректный путь медиа.')
  return target
}
function fileBlobPath(s:Store,fileId:string){
  return join(s.config.dir,'blobs',fileId)
}
function encodedName(name:string){
  return encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))
}
function safeFileName(raw:string|null){
  let decoded='image.png'
  if(raw){
    try{decoded=decodeURIComponent(raw)}catch{decoded='image.png'}
  }
  const cleaned=decoded.replace(/[\x00-\x1f\x7f/\\:<>|"?*]/g,'_').replace(/\.{2,}/g,'_').replace(/^[.\s]+/,'').trim().slice(0,120)
  if(!cleaned||cleaned==='.'||cleaned==='..')return 'image.png'
  return cleaned
}
function detectImageMagic(bytes:Uint8Array):'png'|'jpeg'|'webp'|'gif'|null{
  if(bytes.length<12)return null
  if(bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47
    &&bytes[4]===0x0d&&bytes[5]===0x0a&&bytes[6]===0x1a&&bytes[7]===0x0a)return 'png'
  if(bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return 'jpeg'
  if(bytes[0]===0x52&&bytes[1]===0x49&&bytes[2]===0x46&&bytes[3]===0x46
    &&bytes[8]===0x57&&bytes[9]===0x45&&bytes[10]===0x42&&bytes[11]===0x50)return 'webp'
  if(bytes[0]===0x47&&bytes[1]===0x49&&bytes[2]===0x46&&bytes[3]===0x38
    &&(bytes[4]===0x37||bytes[4]===0x39)&&bytes[5]===0x61)return 'gif'
  return null
}
function detectOriginalPackFormat(bytes:Uint8Array):{format:'png'|'jpeg'|'webp'|'gif'|'avif',mime:string,ext:string}|null{
  const magic=detectImageMagic(bytes)
  if(magic==='png')return {format:'png',mime:'image/png',ext:'.png'}
  if(magic==='jpeg')return {format:'jpeg',mime:'image/jpeg',ext:'.jpg'}
  if(magic==='webp')return {format:'webp',mime:'image/webp',ext:'.webp'}
  if(magic==='gif')return {format:'gif',mime:'image/gif',ext:'.gif'}
  if(bytes.length>=12&&bytes[4]===0x66&&bytes[5]===0x74&&bytes[6]===0x79&&bytes[7]===0x70){
    const boxSize=(bytes[0]<<24|bytes[1]<<16|bytes[2]<<8|bytes[3])>>>0
    const limit=boxSize>=16?Math.min(bytes.length,boxSize,128):Math.min(bytes.length,32)
    const brand=(offset:number)=>offset+4<=bytes.length
      ?String.fromCharCode(bytes[offset],bytes[offset+1],bytes[offset+2],bytes[offset+3]).toLowerCase()
      :''
    const major=brand(8)
    if(major==='avif'||major==='avis')return {format:'avif',mime:'image/avif',ext:'.avif'}
    for(let offset=16;offset+4<=limit;offset+=4){
      const compat=brand(offset)
      if(compat==='avif'||compat==='avis')return {format:'avif',mime:'image/avif',ext:'.avif'}
    }
  }
  return null
}
async function readBoundedStream(stream:ReadableStream<Uint8Array>,limit:number,kill:()=>void){
  const reader=stream.getReader(),parts:Uint8Array[]=[]
  let total=0
  try{
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(total+value.byteLength>limit){kill();return null}
      parts.push(value);total+=value.byteLength
    }
  }finally{reader.releaseLock()}
  const merged=new Uint8Array(total)
  let offset=0
  for(const part of parts){merged.set(part,offset);offset+=part.byteLength}
  return merged
}
async function validateAvifSequence(bytes:Uint8Array){
  const ffprobe=Bun.which('ffprobe')
  check(ffprobe,'Не удалось проверить изображение AVIF.',422)
  const child=Bun.spawn([
    ffprobe,'-v','error','-protocol_whitelist','pipe','-f','mov','-select_streams','v',
    '-show_entries','stream=codec_name,width,height,nb_frames','-of','json','pipe:0',
  ],{stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  const timeout=setTimeout(()=>child.kill(),8_000)
  try{
    const stdout=readBoundedStream(child.stdout,1024*1024,()=>child.kill())
    const stderr=readBoundedStream(child.stderr,64*1024,()=>child.kill())
    try{child.stdin.write(bytes);child.stdin.end()}catch{child.kill()}
    const code=await child.exited
    const [out]=await Promise.all([stdout,stderr])
    check(code===0&&out!==null,'Не удалось проверить изображение AVIF.',422)
    const parsed=JSON.parse(new TextDecoder().decode(out)) as {
      streams?:Array<{codec_name?:string,width?:number,height?:number,nb_frames?:string}>
    }
    const streams=parsed.streams?.filter(st=>st.codec_name==='av1')??[]
    check(streams.length>0,'Неподдерживаемый формат изображения набора.',415)
    for(const st of streams){
      const width=Number(st.width??0)
      const height=Number(st.height??0)
      const frames=Number(st.nb_frames??1)
      check(Number.isInteger(width)&&Number.isInteger(height)&&width>0&&height>0
        &&width<=MAX_CHAT_INPUT_DIM&&height<=MAX_CHAT_INPUT_DIM,'Размер изображения не должен превышать 4096×4096.',422)
      check(Number.isInteger(frames)&&frames>=1&&frames<=MAX_CHAT_INPUT_FRAMES
        &&width*height*frames<=MAX_CHAT_INPUT_PIXELS,'Слишком тяжелое изображение.',422)
    }
  }finally{clearTimeout(timeout)}
}
function privateImageHeaders(mime:string,name:string,size:number){
  return new Headers({
    'Content-Type':mime,
    'Content-Length':String(size),
    'Content-Disposition':"inline; filename*=UTF-8''"+encodedName(name),
    'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; sandbox",
    'Cache-Control':'private, no-store',
    'Referrer-Policy':'no-referrer',
    'X-Frame-Options':'DENY',
  })
}
function writeAtomic(target:string,bytes:Uint8Array){
  const tmp=target+'.tmp-'+uuid()
  try{
    writeFileSync(tmp,bytes,{flag:'wx'})
    renameSync(tmp,target)
  }catch(error){
    try{if(existsSync(tmp))unlinkSync(tmp)}catch{}
    throw error
  }
}
function removeFileQuiet(path:string){
  try{if(existsSync(path))unlinkSync(path)}catch{}
}
async function readBodyLimited(req:Request,maxBytes:number):Promise<Uint8Array>{
  const limitLabel=formatBytesLimit(maxBytes)
  const rawLength=req.headers.get('content-length')
  if(rawLength!==null){
    const declared=Number(rawLength)
    check(Number.isSafeInteger(declared)&&declared>0,'Укажите непустой файл изображения.')
    check(declared<=maxBytes,`Файл превышает лимит ${limitLabel}.`,413)
  }
  const reader=req.body?.getReader()
  check(reader,'Отсутствует тело запроса.')
  const chunks:Uint8Array[]=[]
  let total=0
  while(true){
    const {done,value}=await reader.read()
    if(done)break
    total+=value.byteLength
    if(total>maxBytes){
      await reader.cancel().catch(()=>{})
      throw new Problem(413,`Файл превышает лимит ${limitLabel}.`)
    }
    chunks.push(value)
  }
  check(total>0,'Файл изображения пуст.')
  if(rawLength!==null){
    const declared=Number(rawLength)
    check(total===declared,'Размер загрузки не совпадает.')
  }
  const merged=new Uint8Array(total)
  let offset=0
  for(const chunk of chunks){merged.set(chunk,offset);offset+=chunk.byteLength}
  return merged
}
async function sanitizeChatImage(raw:Uint8Array):Promise<{bytes:Buffer,mime:'image/png'|'image/jpeg',width:number,height:number}>{
  const nativeFormat=detectImageMagic(raw)
  const avif=inspectAvifContainer(raw)
  let expectedFormat:string|null=nativeFormat
  if(!expectedFormat&&raw.length>=12){
    const tiff=(raw[0]===0x49&&raw[1]===0x49&&(raw[2]===42||raw[2]===43)&&raw[3]===0)
      ||(raw[0]===0x4d&&raw[1]===0x4d&&raw[2]===0&&(raw[3]===42||raw[3]===43))
    const ftyp=raw[4]===0x66&&raw[5]===0x74&&raw[6]===0x79&&raw[7]===0x70
    if(tiff)expectedFormat='tiff'
    else if(avif.isAvif||(ftyp&&HEIF_BRANDS.has(String.fromCharCode(...raw.subarray(8,12)))))expectedFormat='heif'
  }
  check(expectedFormat,UNSUPPORTED_CHAT_IMAGE,415)
  try{
    let input=raw
    let probe=sharp(input,{limitInputPixels:MAX_CHAT_INPUT_PIXELS,animated:true})
    const meta=await probe.metadata().catch(async error=>{
      if(!avif.isAvis)throw error
      check(activeAvifPosters<2,'Очередь обработки занята.',503)
      activeAvifPosters++
      try{
        const poster=await avifFrames(raw,'poster')
        check(poster,UNSUPPORTED_CHAT_IMAGE,415)
        input=poster
        expectedFormat='png'
        probe=sharp(input,{limitInputPixels:MAX_CHAT_INPUT_PIXELS,animated:false})
        return await probe.metadata()
      }finally{activeAvifPosters--}
    })
    const format=meta.format??''
    const width=meta.width??0
    const height=meta.pageHeight??meta.height??0
    const frames=meta.pages??1
    check(format===expectedFormat,UNSUPPORTED_CHAT_IMAGE,415)
    check(width>0&&height>0&&width<=MAX_CHAT_INPUT_DIM&&height<=MAX_CHAT_INPUT_DIM,'Размер изображения не должен превышать 4096×4096.',400)
    check(frames>=1&&frames<=MAX_CHAT_INPUT_FRAMES&&width*height*frames<=MAX_CHAT_INPUT_PIXELS,'Слишком тяжелое изображение.',400)
    await probe.stats()
    const transformer=sharp(input,{limitInputPixels:MAX_CHAT_INPUT_PIXELS,animated:false})
      .rotate()
      .resize({width:MAX_CHAT_IMAGE_DIM,height:MAX_CHAT_IMAGE_DIM,fit:'inside',withoutEnlargement:true})
    if(format==='jpeg'){
      const out=await transformer.jpeg({quality:90}).toBuffer({resolveWithObject:true})
      check(out.data.byteLength>0&&out.data.byteLength<=MAX_CHAT_IMAGE_OUTPUT_BYTES,`Сжатое изображение превышает лимит ${formatBytesLimit(MAX_CHAT_IMAGE_OUTPUT_BYTES)}.`,413)
      return {bytes:out.data,mime:'image/jpeg',width:out.info.width,height:out.info.height}
    }
    const out=await transformer.png({compressionLevel:6}).toBuffer({resolveWithObject:true})
    check(out.data.byteLength>0&&out.data.byteLength<=MAX_CHAT_IMAGE_OUTPUT_BYTES,`Сжатое изображение превышает лимит ${formatBytesLimit(MAX_CHAT_IMAGE_OUTPUT_BYTES)}.`,413)
    return {bytes:out.data,mime:'image/png',width:out.info.width,height:out.info.height}
  }catch(error){
    if(error instanceof Problem)throw error
    if(!nativeFormat)throw new Problem(415,UNSUPPORTED_CHAT_IMAGE)
    throw new Problem(400,'Не удалось прочитать изображение. Проверьте файл и повторите попытку.')
  }
}
function canSeePack(s:Store,pack:{official:number,ownerId:string,id:string},me:User){
  return !!(pack.official||pack.ownerId===me.id||me.permissions.includes('packs.manage')
    ||s.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',me.id,pack.id))
}
function normalizeExt(name:string,mime:string){
  const base=name.replace(/\.[a-z0-9]{1,8}$/i,'')||'image'
  const ext=mime==='image/jpeg'?'.jpg':'.png'
  return (base.slice(0,115)+ext)
}

export function pruneOrphanChatMedia(s:Store,timestamp=Date.now()):number{
  const dir=chatMediaDir(s)
  if(!existsSync(dir))return 0
  const expired=s.all<{id:string}>('SELECT id FROM chat_media WHERE messageId IS NULL AND expiresAt IS NOT NULL AND expiresAt<=?',timestamp)
  let removed=0
  for(const row of expired){
    s.run('DELETE FROM chat_media WHERE id=? AND messageId IS NULL',row.id)
    removeFileQuiet(join(dir,row.id))
    removed++
  }
  const activeIds=new Set(s.all<{id:string}>('SELECT id FROM chat_media').map(row=>row.id))
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    if(!entry.isFile())continue
    if(UUID_RE.test(entry.name)&&!activeIds.has(entry.name)){
      try{
        const full=join(dir,entry.name)
        if(timestamp-statSync(full).mtimeMs>60_000){removeFileQuiet(full);removed++}
      }catch{}
    }else if(entry.name.includes('.tmp-')){
      try{
        const full=join(dir,entry.name)
        if(timestamp-statSync(full).mtimeMs>PENDING_MEDIA_TTL_MS){removeFileQuiet(full);removed++}
      }catch{}
    }
  }
  return removed
}

function serializeMedia(row:ChatMediaRow){
  return {
    id:row.id,
    channelId:row.channelId,
    name:row.name,
    mime:row.mime,
    size:row.size,
    width:row.width,
    height:row.height,
    url:'/api/chat/media/'+row.id,
    expiresAt:row.expiresAt,
  }
}

const converting=new Map<string,Promise<void>>()
const jobs=new Set<Promise<void>>()
const convertingVideo=new Map<string,Promise<AvifVideoResult>>()
const videoJobs=new Set<Promise<AvifVideoResult>>()
const VIDEO_REFUSAL_MESSAGES:Record<'unsupported'|'static'|'alpha',string>={
  unsupported:'Видео-вариант доступен только для анимированных AVIF/AVIS.',
  static:'Видео-вариант доступен только для анимированных AVIF/AVIS.',
  alpha:'Видео-вариант отключен для AVIF с прозрачностью; используйте MCAN.',
}
async function prepareFrames(source:string,target:string,kind:'sticker'|'emoji',avif:boolean){
  while(jobs.size>=2)await Promise.race(jobs).catch(()=>{})
  const job=(async()=>{
    const file=Bun.file(source)
    check(file.size<=MAX_PACK_SOURCE_BYTES,'Файл элемента слишком большой.',413)
    const bytes=new Uint8Array(await file.arrayBuffer())
    const frames=avif?await avifFrames(bytes,kind):await packFrames(bytes,kind)
    if(avif&&frames){
      const offset=12+frames.readUInt16BE(10)*2
      const poster=await sharp(frames.subarray(offset))
        .extract({left:0,top:0,width:frames.readUInt16BE(4),height:frames.readUInt16BE(6)}).png().toBuffer()
      writeAtomic(target.slice(0,-'.v2.mcan'.length),poster)
    }
    if(frames||!avif)writeAtomic(target,frames??Buffer.alloc(0))
  })()
  jobs.add(job)
  try{await job}finally{jobs.delete(job)}
}

export async function preparePackAnimation(s:Store,fileId:string,kind:'sticker'|'emoji',mime:string){
  const maxDim=kind==='emoji'?128:256
  const atlas=join(packCacheDir(s),fileId+'-'+maxDim+'.png.v2.mcan')
  if(!existsSync(atlas)){
    let conversion=converting.get(atlas)
    if(!conversion){
      check(converting.size<64,'Очередь обработки занята.',503)
      conversion=prepareFrames(fileBlobPath(s,fileId),atlas,kind,mime==='image/avif')
        .finally(()=>converting.delete(atlas))
      converting.set(atlas,conversion)
    }
    await conversion
  }
  return atlas
}

async function prepareVideoJob(source:string,target:string,kind:'sticker'|'emoji'):Promise<AvifVideoResult>{
  while(videoJobs.size>=2)await Promise.race(videoJobs).catch(()=>{})
  if(existsSync(target))return {status:'ok'}
  const job=transcodeAvifToWebmVideo(source,target,kind)
  videoJobs.add(job)
  try{return await job}finally{videoJobs.delete(job)}
}

export async function preparePackVideo(s:Store,fileId:string,kind:'sticker'|'emoji'):Promise<{path:string;result:AvifVideoResult}>{
  const base=resolve(packCacheDir(s))
  const maxDim=kind==='emoji'?128:256
  const target=resolve(base,`${fileId}-${maxDim}.${AVIF_VIDEO_VARIANT_VERSION}.webm`)
  check(resolve(target,'..')===base,'Некорректный путь кэша видео.')
  const existing=statSync(target,{throwIfNoEntry:false})
  if(existing&&existing.isFile()&&existing.size>0&&existing.size<=MAX_AVIF_VIDEO_OUTPUT_BYTES){
    return {path:target,result:{status:'ok'}}
  }
  let conversion=convertingVideo.get(target)
  if(!conversion){
    check(convertingVideo.size<64,'Очередь обработки занята.',503)
    conversion=prepareVideoJob(fileBlobPath(s,fileId),target,kind)
      .finally(()=>convertingVideo.delete(target))
    convertingVideo.set(target,conversion)
  }
  return {path:target,result:await conversion}
}

export function chatMedia(s:Store,route:Routes,deps:ChatMediaDeps){
  mkdirSync(chatMediaDir(s),{recursive:true})
  mkdirSync(packCacheDir(s),{recursive:true})
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS chat_media(
      id TEXT PRIMARY KEY,
      channelId TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      uploaderId TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      messageId TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      createdAt TEXT NOT NULL,
      expiresAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS chat_media_channel ON chat_media(channelId,createdAt);
    CREATE INDEX IF NOT EXISTS chat_media_message ON chat_media(messageId);
    CREATE INDEX IF NOT EXISTS chat_media_pending ON chat_media(messageId,expiresAt);
  `)

  let lastPrune=0
  const maybePrune=()=>{
    const ts=Date.now()
    if(ts-lastPrune>60_000){
      lastPrune=ts
      pruneOrphanChatMedia(s,ts)
    }
  }

  function loadPackItem(itemId:string){
    const row=s.one<PackItemFileRow>(`
      SELECT i.id AS itemId,i.name AS itemName,p.id AS packId,p.name AS packName,p.kind AS packKind,
        p.ownerId,u.name AS ownerName,p.official,f.id AS fileId,f.name AS fileName,
        f.mime AS fileMime,f.size AS fileSize,f.trashedAt,coalesce(m.hidden,0) AS hidden
      FROM items i
      JOIN packs p ON p.id=i.packId
      JOIN users u ON u.id=p.ownerId
      JOIN files f ON f.id=i.fileId
      LEFT JOIN pack_item_meta m ON m.itemId=i.id
      WHERE i.id=?`,itemId)
    check(row,'Элемент набора не найден.',404)
    check(!row.trashedAt,'Файл элемента удален или находится в корзине.',404)
    return row
  }

  function messageReferencesPackItem(channelId:string,messageId:string,itemId:string){
    const scope=deps.messageScope?.(channelId)??{where:'m.channelId=?',params:[channelId]}
    const message=s.one<{media:string|null}>(`SELECT m.media FROM chat_messages m WHERE m.id=? AND ${scope.where}`,messageId,...scope.params)
    if(!message?.media)return false
    try{
      const parsed=JSON.parse(message.media) as Record<string,unknown>
      return ((parsed.kind==='pack_sticker'||parsed.kind==='pack_emoji')&&parsed.itemId===itemId)
        ||(Array.isArray(parsed.inline)&&parsed.inline.some(entry=>entry.itemId===itemId))
    }catch{
      return false
    }
  }

  function checkMessageHistoryAccess(userId:string,channel:ChatChannelRow,messageId:string|null){
    if(!messageId||channel.kind!=='group'||channel.fullHistory)return
    const joined=s.one<{joinedAt:string}>('SELECT joinedAt FROM chat_members WHERE channelId=? AND userId=?',channel.id,userId)?.joinedAt
    const message=s.one<{createdAt:string}>('SELECT createdAt FROM chat_messages WHERE id=? AND channelId=?',messageId,channel.id)
    check(joined&&message&&message.createdAt>=joined,'Медиа недоступно.',403)
  }

  route('POST','/api/chat/media/upload',async req=>{
    const me=deps.current(req)
    permit(me,'game.join')
    permit(me,'chat.send')
    const rawChannel=req.headers.get('x-chat-channel')
    check(rawChannel,'Не указан чат для вложения.')
    const channelId=str(rawChannel,100)
    deps.getChannel(me.id,channelId)
    pruneOrphanChatMedia(s)
    const pendingCount=s.one<{count:number}>('SELECT count(*) count FROM chat_media WHERE uploaderId=? AND messageId IS NULL',me.id)?.count??0
    check(pendingCount<MAX_PENDING_PER_USER,'Слишком много неотправленных вложений. Подождите немного.',429)
    const uploadLimit=getChatMediaMaxBytes(s)
    const rawBytes=await readBodyLimited(req,uploadLimit)
    const sanitized=await sanitizeChatImage(rawBytes)
    const id=uuid()
    const name=normalizeExt(safeFileName(req.headers.get('x-file-name')),sanitized.mime)
    const sha256=createHash('sha256').update(sanitized.bytes).digest('hex')
    const target=mediaPath(s,id)
    const expiresAt=Date.now()+PENDING_MEDIA_TTL_MS
    mkdirSync(chatMediaDir(s),{recursive:true})
    try{
      writeAtomic(target,sanitized.bytes)
      s.atomic(()=>{
        const currentUser=deps.current(req)
        permit(currentUser,'game.join')
        permit(currentUser,'chat.send')
        check(currentUser.id===me.id,'Аккаунт изменился.',403)
        deps.getChannel(currentUser.id,channelId)
        const currentLimit=getChatMediaMaxBytes(s)
        check(rawBytes.byteLength<=currentLimit,`Файл превышает лимит ${formatBytesLimit(currentLimit)}.`,413)
        s.run(`INSERT INTO chat_media(id,channelId,uploaderId,name,mime,size,width,height,sha256,messageId,createdAt,expiresAt)
          VALUES(?,?,?,?,?,?,?,?,?,NULL,?,?)`,
          id,channelId,me.id,name,sanitized.mime,sanitized.bytes.byteLength,sanitized.width,sanitized.height,sha256,now(),expiresAt)
      })
    }catch(error){
      removeFileQuiet(target)
      throw error
    }
    const row=s.one<ChatMediaRow>('SELECT * FROM chat_media WHERE id=?',id)!
    return {media:serializeMedia(row)}
  })

  route('POST','/api/chat/media/:id/delete',(req,{id})=>{
    const me=deps.current(req)
    permit(me,'game.join')
    check(UUID_RE.test(id),'Некорректный идентификатор медиа.')
    const row=s.one<ChatMediaRow>('SELECT * FROM chat_media WHERE id=?',id)
    if(!row)return ok
    check(row.uploaderId===me.id,'Нельзя удалить чужое вложение.',403)
    check(row.messageId===null,'Вложение уже отправлено в сообщении.',409)
    s.run('DELETE FROM chat_media WHERE id=? AND uploaderId=? AND messageId IS NULL',id,me.id)
    removeFileQuiet(mediaPath(s,id))
    return ok
  })

  for(const method of ['GET','HEAD'] as const){
    route(method,'/api/chat/media/:id',(req,{id})=>{
      maybePrune()
      const me=deps.current(req)
      permit(me,'game.join')
      check(UUID_RE.test(id),'Некорректный идентификатор медиа.')
      const row=s.one<ChatMediaRow>('SELECT * FROM chat_media WHERE id=?',id)
      check(row,'Изображение не найдено.',404)
      if(row.messageId===null){
        if(row.expiresAt!==null&&row.expiresAt<=Date.now()){
          s.run('DELETE FROM chat_media WHERE id=? AND messageId IS NULL',id)
          removeFileQuiet(mediaPath(s,id))
          throw new Problem(404,'Изображение истекло.')
        }
        check(row.uploaderId===me.id,'Изображение недоступно.',403)
      }
      const channel=deps.getChannel(me.id,row.messageId?deps.visibleChannel?.(row.channelId)??row.channelId:row.channelId)
      checkMessageHistoryAccess(me.id,channel,row.messageId)
      const path=mediaPath(s,row.id)
      const fileStat=statSync(path,{throwIfNoEntry:false})
      check(fileStat&&fileStat.isFile()&&fileStat.size>0,'Файл изображения недоступен.',404)
      const headers=privateImageHeaders(row.mime,row.name,fileStat.size)
      return new Response(method==='HEAD'?null:Bun.file(path),{status:200,headers})
    })
  }

  const listPacks=(req:Request)=>{
    const me=deps.current(req)
    permit(me,'game.join')
    const canViewPacks=me.permissions.includes('packs.view')
    const canAddPacks=me.permissions.includes('packs.add')
    if(!canViewPacks){
      return {canViewPacks:false,canAddPacks:false,packs:[]}
    }
    const rows=s.all<PackRow>(`
      SELECT p.id,p.ownerId,u.name AS ownerName,p.name,p.kind,p.official
      FROM packs p JOIN users u ON u.id=p.ownerId
      ORDER BY p.official DESC,p.name`)
    const packs=rows.map(pack=>{
      const visible=canSeePack(s,pack,me)
      const editable=canEditPack(pack,me)
      const added=!!s.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',me.id,pack.id)
      const count=s.one<{count:number}>(
        'SELECT count(*) count FROM items i JOIN files f ON f.id=i.fileId LEFT JOIN pack_item_meta m ON m.itemId=i.id WHERE i.packId=? AND f.trashedAt IS NULL AND coalesce(m.hidden,0)=0',
        pack.id)?.count??0
      const rawItems=visible?s.all<{id:string,name:string,revision:string,hidden:number}>(
        `SELECT i.id,i.name,i.fileId revision,coalesce(m.hidden,0) hidden
         FROM items i JOIN files f ON f.id=i.fileId LEFT JOIN pack_item_meta m ON m.itemId=i.id
         WHERE i.packId=? AND f.trashedAt IS NULL
         ORDER BY coalesce(m.sortOrder,2147483647),i.name,i.id`,
        pack.id):[]
      const items=rawItems
        .filter(item=>editable||!item.hidden)
        .map(({id,name,revision,hidden})=>editable
          ?{id,name,revision,packId:pack.id,url:'/api/chat/pack-items/'+id,hidden:!!hidden}
          :{id,name,revision,packId:pack.id,url:'/api/chat/pack-items/'+id})
      const used=editable?packUsedPoints(s,pack.id):undefined
      return {
        id:pack.id,
        name:pack.name,
        kind:pack.kind,
        official:!!pack.official,
        ownerId:pack.ownerId,
        ownerName:pack.ownerName,
        added,
        visible,
        trusted:!!pack.official||pack.ownerId===me.id||added,
        canEdit:editable,
        ...(editable?{used,limit:PACK_BUDGET_LIMIT,canExceed:canExceedPackBudget(pack,me)}:{}),
        itemCount:count,
        items,
      }
    })
    return {canViewPacks:true,canAddPacks,packs}
  }
  route('GET','/api/chat/packs',req=>listPacks(req))
  route('POST','/api/chat/packs',req=>listPacks(req))

  route('POST','/api/chat/packs/:id/items/:itemId/action',async(req,{id,itemId})=>{
    const b=await json(req)
    return performPackItemAction(
      s,id,itemId,b,
      ()=>{
        const user=deps.current(req)
        permit(user,'game.join')
        return user
      },
      (file,kind)=>validatePackFile(s,file,kind,preparePackAnimation)
    )
  })

  route('POST','/api/chat/packs/:id/collect',async(req,{id})=>{
    const me=deps.current(req)
    permit(me,'game.join')
    permit(me,'packs.add')
    const b=await json(req)
    check(typeof b.added==='boolean','Некорректный параметр.')
    const pack=s.one<{id:string}>('SELECT id FROM packs WHERE id=?',id)
    check(pack,'Набор не найден.',404)
    s.run(b.added?'INSERT OR IGNORE INTO collection(userId,packId) VALUES(?,?)':'DELETE FROM collection WHERE userId=? AND packId=?',me.id,id)
    return ok
  })

  route('GET','/api/chat/pack-items/:id',async(req,{id})=>{
    const me=deps.current(req)
    permit(me,'game.join')
    permit(me,'packs.view')
    const row=loadPackItem(id)
    const isEditor=canEditPack({ownerId:row.ownerId,official:row.official},me)
    let allowed=isEditor||(!row.hidden&&canSeePack(s,{id:row.packId,ownerId:row.ownerId,official:row.official},me))
    if(!allowed){
      const url=new URL(req.url)
      const chId=url.searchParams.get('channelId')
      const msgId=url.searchParams.get('messageId')
      if(chId&&msgId){
        const channel=deps.getChannel(me.id,chId)
        checkMessageHistoryAccess(me.id,channel,msgId)
        allowed=messageReferencesPackItem(chId,msgId,row.itemId)
      }
    }
    check(allowed,'Нет доступа к этому элементу набора.',403)
    const source=fileBlobPath(s,row.fileId)
    check(existsSync(source),'Файл элемента недоступен.',404)
    const framesMode=req.headers.get('x-mediachat-frames')?.trim().toLowerCase()??''
    const withVary=(headers:Headers)=>{
      headers.set('Vary','X-MediaChat-Frames')
      return headers
    }
    const part=new URL(req.url).searchParams.get('stickerPart')
    if(part!==null&&(framesMode==='1'||framesMode==='original')&&row.packKind==='sticker'){
      const requestSource=part==='source'||part==='raster'
      check(requestSource||/^(0|[1-9]\d{0,3})$/.test(part)&&Number(part)<1800)
      const etag='"sticker-v1-'+row.fileId+'-'+part+'"'
      const headers=withVary(privateImageHeaders('application/octet-stream','sticker.bin',0))
      headers.set('Cache-Control','private, max-age=300, must-revalidate')
      headers.set('ETag',etag)
      if(req.headers.get('if-none-match')===etag){
        headers.delete('Content-Length')
        return new Response(null,{status:304,headers})
      }
      const file=Bun.file(source)
      check(file.size>0&&file.size<=MAX_PACK_SOURCE_BYTES,'Файл элемента слишком большой.',413)
      let body:Blob|Uint8Array<ArrayBuffer>
      if(!isAnimatedBlobSync(source,row.fileMime)){
        check(requestSource||part==='0','Часть анимации не найдена.',404)
        body=new Uint8Array(await sharp(source,{limitInputPixels:512*512}).png().toBuffer())
        headers.set('Content-Type','image/png')
      }else if(requestSource&&(part==='source'||row.fileMime!=='image/avif')&&file.size<=10*1024**2-4096){
        const original=await file.bytes()
        if(row.fileMime==='image/avif'&&hasIsoBmffAlphaMarker(original)){
          // The local AV1 decoder supports one color stream only.
          body=await stickerPage(source,row.fileMime,0)
        }else{
          // The small timing table avoids codec-specific rounding drift on the client.
          const atlas=Bun.file(await preparePackAnimation(s,row.fileId,'sticker',row.fileMime))
          const head=await atlas.slice(0,12+1800*2).bytes()
          check(head.length>=16,'Не удалось прочитать стикер.',422)
          const count=Buffer.from(head).readUInt16BE(10)
          check(count>=2&&count<=1800&&head.length>=12+count*2,'Неверное число кадров.',422)
          body=new Blob(['MCS1',head.subarray(10,12+count*2),original])
        }
      }else{
        body=await stickerPage(source,row.fileMime,requestSource?0:Number(part))
      }
      headers.set('Content-Length',String(body instanceof Blob?body.size:body.byteLength))
      return new Response(body,{headers})
    }
    if(framesMode==='video'){
      const {path:videoFile,result}=await preparePackVideo(s,row.fileId,row.packKind)
      if(result.status==='refused'){
        const headers=withVary(new Headers({
          'Content-Type':'application/json; charset=utf-8',
          'X-MediaChat-Video-Unavailable':result.reason,
          'X-Content-Type-Options':'nosniff',
          'Content-Security-Policy':"default-src 'none'; sandbox",
          'Cache-Control':'private, no-store',
          'Referrer-Policy':'no-referrer',
          'X-Frame-Options':'DENY',
        }))
        return new Response(JSON.stringify({error:VIDEO_REFUSAL_MESSAGES[result.reason],reason:result.reason}),{status:415,headers})
      }
      if(result.status==='error'){
        throw new Problem(result.code,result.message)
      }
      const stat=statSync(videoFile,{throwIfNoEntry:false})
      check(stat&&stat.isFile()&&stat.size>0&&stat.size<=MAX_AVIF_VIDEO_OUTPUT_BYTES,'Видео элемента недоступно.',404)
      const baseName=row.itemName.replace(/\.[a-z0-9]{1,8}$/i,'')||'item'
      const headers=withVary(privateImageHeaders('video/webm',baseName.slice(0,115)+'.webm',stat.size))
      return new Response(Bun.file(videoFile),{status:200,headers})
    }
    // The game can decode a compact MCAN response even when WaterMedia asks for
    // the original. Avoid handing large animations to its in-memory decoder.
    if(framesMode==='1'||(framesMode==='original'&&row.packKind==='sticker'&&isAnimatedBlobSync(source,row.fileMime))){
      const atlas=await preparePackAnimation(s,row.fileId,row.packKind,row.fileMime)
      const size=statSync(atlas,{throwIfNoEntry:false})?.size
      if(size){
        const useAtlas=framesMode==='1'||Bun.file(source).size>9*1024*1024||
          Buffer.from(await Bun.file(atlas).slice(0,12).arrayBuffer()).readUInt16BE(10)>MAX_CHAT_INPUT_PIXELS/(512*512)
        if(useAtlas){
          const headers=withVary(privateImageHeaders('application/octet-stream','animation.mcan',size))
          return new Response(Bun.file(atlas),{headers})
        }
      }
    }
    if(framesMode==='original'){
      const sourceStat=statSync(source,{throwIfNoEntry:false})
      check(sourceStat&&sourceStat.isFile()&&sourceStat.size>0,'Файл элемента недоступен.',404)
      check(sourceStat.size<=MAX_PACK_SOURCE_BYTES,'Файл элемента слишком большой.',413)
      const bytes=new Uint8Array(await Bun.file(source).arrayBuffer())
      check(bytes.byteLength>0&&bytes.byteLength<=MAX_PACK_SOURCE_BYTES,'Файл элемента слишком большой.',413)
      const detected=detectOriginalPackFormat(bytes)
      check(detected!==null,'Неподдерживаемый формат изображения набора.',415)
      try{
        const meta=await sharp(bytes,{limitInputPixels:MAX_CHAT_INPUT_PIXELS,animated:true}).metadata()
        const format=meta.format??''
        const expectedSharp=detected.format==='avif'?'heif':detected.format
        check(format===expectedSharp,'Неподдерживаемый формат изображения набора.',415)
        const width=meta.width??0
        const height=meta.pageHeight??meta.height??0
        const frames=meta.pages??1
        check(width>0&&height>0&&width<=MAX_CHAT_INPUT_DIM&&height<=MAX_CHAT_INPUT_DIM,'Размер изображения не должен превышать 4096×4096.',422)
        check(frames>=1&&frames<=MAX_CHAT_INPUT_FRAMES&&width*height*frames<=MAX_CHAT_INPUT_PIXELS,'Слишком тяжелое изображение.',422)
      }catch(error){
        if(error instanceof Problem)throw error
        if(detected.format==='avif'){
          await validateAvifSequence(bytes)
        }else{
          throw new Problem(422,'Не удалось проверить изображение набора.')
        }
      }
      const baseName=row.itemName.replace(/\.[a-z0-9]{1,8}$/i,'')||'item'
      const headers=withVary(privateImageHeaders(detected.mime,baseName.slice(0,115)+detected.ext,bytes.byteLength))
      return new Response(bytes,{status:200,headers})
    }
    const maxDim=row.packKind==='emoji'?128:256
    const cacheFile=join(packCacheDir(s),row.fileId+'-'+maxDim+'.png')
    if(!existsSync(cacheFile)){
      try{
        const input=Bun.file(source)
        check(input.size<=MAX_PACK_SOURCE_BYTES,'Файл элемента слишком большой.',413)
        const out=await sharp(await input.arrayBuffer(),{limitInputPixels:MAX_CHAT_INPUT_PIXELS,animated:false})
          .resize({width:maxDim,height:maxDim,fit:'inside',withoutEnlargement:true})
          .png({compressionLevel:6})
          .toBuffer()
        mkdirSync(packCacheDir(s),{recursive:true})
        writeAtomic(cacheFile,out)
      }catch{
        throw new Problem(422,'Не удалось подготовить изображение набора.')
      }
    }
    const stat=statSync(cacheFile,{throwIfNoEntry:false})
    check(stat&&stat.isFile()&&stat.size>0,'Файл элемента недоступен.',404)
    return new Response(Bun.file(cacheFile),{
      status:200,
      headers:withVary(privateImageHeaders('image/png',row.itemName+'.png',stat.size)),
    })
  })

  function resolveAttachment(me:User,channelId:string,value:unknown,text:string){
    const media=value as Record<string,unknown>|null
    if(media?.inline===undefined)return resolveBase(me,channelId,value)
    permit(me,'packs.view')
    const spans=media.inline
    check(Array.isArray(spans)&&spans.length>0&&spans.length<=24,'В сообщении разрешено до 24 эмодзи из наборов.')
    check(media.kind==='inline_emoji'||media.kind==='image','Неверное вложение для эмодзи.')
    const base=media.kind==='image'?resolveBase(me,channelId,media):{json:null,mediaId:null,label:'Эмодзи'}
    const attachment=base.json?JSON.parse(base.json):{kind:'inline_emoji'}
    let cursor=0
    const items=new Map<string,PackItemFileRow>()
    attachment.inline=spans.map(span=>{
      check(span&&typeof span==='object','Некорректный эмодзи.')
      const {start,end}=span
      check(Number.isInteger(start)&&Number.isInteger(end)&&start>=cursor&&end<=text.length&&end>start
        &&/^:[\p{L}\p{N}_-]{1,48}:$/u.test(text.slice(start,end)),'Некорректная позиция эмодзи.')
      cursor=end
      const id=str(span.itemId,80)
      let row=items.get(id)
      if(!row){
        row=loadPackItem(id)
        check(!row.hidden,'Этот элемент скрыт и недоступен для отправки.',409)
        check(row.packKind==='emoji','Нужен элемент набора эмодзи.')
        check(canSeePack(s,{id:row.packId,ownerId:row.ownerId,official:row.official},me),'Нет доступа к этому набору.',403)
        items.set(id,row)
      }
      check(span.packId===row.packId,'Элемент не принадлежит указанному набору.')
      return {start,end,packId:row.packId,packName:row.packName,itemId:id,itemName:row.itemName,
        ownerName:row.ownerName,official:!!row.official}
    })
    return {...base,json:JSON.stringify(attachment)}
  }

  function resolveBase(me:User,channelId:string,value:unknown):{json:string|null,mediaId:string|null,label:string}{
    if(value===undefined||value===null)return {json:null,mediaId:null,label:''}
    check(value&&typeof value==='object'&&!Array.isArray(value),'Некорректное вложение.')
    const b=value as Record<string,unknown>
    if(b.kind==='sticker'){
      check(typeof b.code==='string'&&/^sticker\/(?:[0-9]|[12][0-9]|3[01])$/.test(b.code),'Неизвестный стикер.')
      return {json:JSON.stringify({kind:'sticker',code:b.code}),mediaId:null,label:'Стикер'}
    }
    if(b.kind==='link'){
      const url=str(b.url,2048)
      let parsed:URL|undefined
      try{parsed=new URL(url)}catch{}
      check(parsed&&parsed.protocol==='https:'&&parsed.username===''&&parsed.password==='','Для медиа нужна HTTPS-ссылка.')
      const name=typeof b.name==='string'?str(b.name,120):'Медиа'
      return {json:JSON.stringify({kind:'link',url:parsed.toString(),name}),mediaId:null,label:'Медиа'}
    }
    if(b.kind==='image'){
      const id=str(b.mediaId,40)
      check(UUID_RE.test(id),'Некорректный идентификатор изображения.')
      const row=s.one<ChatMediaRow>('SELECT * FROM chat_media WHERE id=?',id)
      check(row,'Изображение не найдено.',404)
      check(row.uploaderId===me.id,'Нельзя прикрепить чужое изображение.',403)
      check(row.channelId===channelId,'Изображение загружено для другого чата.',409)
      if(row.messageId===null&&row.expiresAt!==null&&row.expiresAt<=Date.now()){
        s.run('DELETE FROM chat_media WHERE id=? AND messageId IS NULL',id)
        removeFileQuiet(mediaPath(s,id))
        throw new Problem(410,'Срок хранения загруженного изображения истек.')
      }
      return {
        json:JSON.stringify({
          kind:'image',
          mediaId:row.id,
          name:row.name,
          mime:row.mime,
          size:row.size,
          width:row.width,
          height:row.height,
        }),
        mediaId:row.id,
        label:'Изображение',
      }
    }
    if(b.kind==='pack_sticker'||b.kind==='pack_emoji'){
      permit(me,'packs.view')
      const packId=str(b.packId,80)
      const itemId=str(b.itemId,80)
      const row=loadPackItem(itemId)
      check(!row.hidden,'Этот элемент скрыт и недоступен для отправки.',409)
      check(row.packId===packId,'Элемент не принадлежит указанному набору.',400)
      const expectedKind=b.kind==='pack_sticker'?'sticker':'emoji'
      check(row.packKind===expectedKind,'Тип элемента не соответствует вложению.',400)
      check(canSeePack(s,{id:row.packId,ownerId:row.ownerId,official:row.official},me),'Нет доступа к этому набору.',403)
      return {
        json:JSON.stringify({
          kind:b.kind,
          packId:row.packId,
          packName:row.packName,
          official:!!row.official,
          itemId:row.itemId,
          itemName:row.itemName,
          ownerName:row.ownerName,
        }),
        mediaId:null,
        label:b.kind==='pack_sticker'?'Стикер':'Эмодзи',
      }
    }
    check(false,'Неизвестный тип вложения.')
  }

  function bindAttachment(mediaId:string,messageId:string,uploaderId:string,channelId:string){
    const row=s.one<ChatMediaRow>('SELECT * FROM chat_media WHERE id=?',mediaId)
    check(row&&row.uploaderId===uploaderId&&row.channelId===channelId,'Вложение недоступно.',409)
    if(row.messageId===messageId)return
    check(row.messageId===null,'Изображение уже использовано в другом сообщении.',409)
    s.run('UPDATE chat_media SET messageId=?,expiresAt=NULL WHERE id=? AND messageId IS NULL',messageId,mediaId)
  }

  return {resolveAttachment,bindAttachment,prune:()=>pruneOrphanChatMedia(s)}
}
