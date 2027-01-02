import {open,unlink} from 'node:fs/promises'
import {statSync} from 'node:fs'
import {join} from 'node:path'
import {createHash,randomBytes,randomInt} from 'node:crypto'
import sharp from 'sharp'
import {actor,check,hash,json,now,ok,permit,secret,session,Store,str,uuid,validParent,type Routes,type User} from './core'
import {drive,driveAccess,uploadFolder} from './drive'
import {drivePreview,drivePreviewSourceMime,readDrivePreview,saveDrivePreview} from './drive-previews'
import {invalidateWaterMediaPlaylists,waterMediaPlaylistLinkActive} from './watermedia-playlists'
import {diskUploads} from './disk-uploads'
import {publishLookEvent} from './events'
import {isValidCapeDimensions,MAX_CAPE_PIXELS,resolveOfficialLook} from './looks'
import {preparePackAnimation} from './chat-media'
import {
  DEFAULT_SHARED_DRIVE_QUOTA_BYTES,
  WATERMEDIA_UPLOAD_MAX_BYTES,
  formatBytesLimit,
  getDiskFileMaxBytes,
} from './upload-settings'
import {
  PACK_BUDGET_LIMIT,assertMutablePack,assertPackBudget,canEditPack,classifyPackFilePoints,
  itemPointsSync,listPackItemsWithMeta,lockPacks,normalizePackOrder,packUsedPoints,
  performPackItemAction,upsertPackItemMeta,validatePackFile,type PackPoints
} from './pack-items'

type FileRow={id:string,name:string,size:number,mime:string,ownerId:string,ownerName:string,createdAt:string,share:string|null,parentId:string|null,starred:number,trashedAt:string|null}
type SharedFile=Pick<FileRow,'id'|'name'|'size'|'mime'|'ownerId'|'ownerName'|'createdAt'|'share'>
type Pack={id:string,ownerId:string,name:string,kind:string,official:number,ownerName:string,limitOverride:number|null}
const filesSource='FROM files f JOIN users u ON f.ownerId=u.id'
const filesQuery='SELECT f.*,u.name ownerName '+filesSource
const blob=(s:Store,id:string)=>join(s.config.dir,'blobs',id)
const oneFile=(s:Store,id:string)=>{
  const row=s.one<FileRow>(filesQuery+' WHERE f.id=?',id)
  check(row,'Файл не найден.',404)
  return row
}
function item(s:Store,{share,shareName,...row}:FileRow&{shareName?:string|null}){
  return {...row,url:'/api/content/'+row.id,shareUrl:row.trashedAt?null:share?s.config.origin+'/f/'+share+'/'+encodeURIComponent(shareName??row.name):null}
}
const sharedFilesQuery='SELECT f.*,u.name ownerName FROM shared_drive_files f JOIN users u ON f.ownerId=u.id'
function sharedFile(s:Store,id:string){
  const row=s.one<SharedFile>(sharedFilesQuery+' WHERE f.id=?',id)
  check(row,'Файл не найден.',404)
  return row
}
function sharedItem(s:Store,{share,...row}:SharedFile){
  return {...row,url:'/api/shared-drive/files/'+row.id,
    shareUrl:share?s.config.origin+'/shared-drive/f/'+share+'/'+encodeURIComponent(row.name):null}
}
function sharedCapacity(s:Store){
  const quota=s.one<{quota:number}>('SELECT quota FROM shared_drive_settings WHERE id=1')?.quota??DEFAULT_SHARED_DRIVE_QUOTA_BYTES
  const used=Number(s.one<{used:number}>('SELECT coalesce(sum(size),0) used FROM shared_drive_files')!.used)
  return {quota,used}
}
function lockSharedCapacity(s:Store){
  s.run('INSERT INTO shared_drive_settings(id,quota) VALUES(1,?) ON CONFLICT(id) DO NOTHING',DEFAULT_SHARED_DRIVE_QUOTA_BYTES)
  s.run('UPDATE shared_drive_settings SET quota=quota WHERE id=1')
}
function classify(head:Buffer){
  if(head.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return head.includes('acTL')?'image/apng':'image/png'
  if(head[0]===255&&head[1]===216&&head[2]===255)return 'image/jpeg'
  if(/^GIF8[79]a$/.test(head.toString('ascii',0,6)))return 'image/gif'
  if(head.toString('ascii',0,4)==='RIFF'){
    const tag=head.toString('ascii',8,12)
    if(tag==='WEBP')return 'image/webp'
    if(tag==='AVI ')return 'video/x-msvideo'
    if(tag==='WAVE')return 'audio/wav'
  }
  if(head.toString('ascii',4,8)==='ftyp'){
    if(/avi[fs]/.test(head.toString('ascii',8,40)))return 'image/avif'
    return 'video/mp4'
  }
  if(head.subarray(0,4).toString('hex')==='1a45dfa3')return head.includes('webm')?'video/webm':'video/x-matroska'
  if(head.toString('ascii',0,3)==='ID3')return 'audio/mpeg'
  if(head.toString('ascii',0,4)==='OggS')return 'audio/ogg'
  return 'application/octet-stream'
}
function encoded(name:string){return encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))}
export function stream(req:Request,path:string,name:string,mime:string){
  const fileStat=statSync(path,{throwIfNoEntry:false})
  check(fileStat?.isFile(),'Содержимое недоступно.',404)
  const size=fileStat!.size
  const inline=/^(image|audio|video)\//.test(mime)
  const modified=fileStat!.mtime
  const etag='"'+size.toString(16)+'-'+Math.trunc(modified.getTime()).toString(16)+'"'
  const headers=new Headers({
    'Content-Type':mime,'Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff',
    'Content-Disposition':(inline?'inline':'attachment')+"; filename*=UTF-8''"+encoded(name),
    'Content-Security-Policy':"default-src 'none'; media-src 'self'; img-src 'self'; sandbox",
    'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
    'ETag':etag,'Last-Modified':modified.toUTCString()
  })
  const requestedRange=req.headers.get('range')
  const ifRange=req.headers.get('if-range')
  const range=requestedRange&&(!ifRange||ifRange===etag||new Date(ifRange).getTime()>=Math.floor(modified.getTime()/1000)*1000)
    ?requestedRange:null
  let start=0,end=size-1
  let partial=false
  if(range){
    if(/^bytes=/i.test(range)&&!range.includes(',')&&range.indexOf('-',6)>=0){
      const spec=range.slice(6),dash=spec.indexOf('-'),suffix=dash===0
      const firstText=suffix?'0':spec.slice(0,dash),lastText=spec.slice(dash+1)
      const first=firstText===''?NaN:Number(firstText)
      const last=lastText===''?(suffix?NaN:Number.MAX_SAFE_INTEGER):Number(lastText)
      if(Number.isSafeInteger(first)&&Number.isSafeInteger(last)&&first>=0&&last>=0&&first<=last){
        if(suffix?last===0||size===0:first>=size){
          headers.set('Content-Range','bytes */'+size)
          return new Response(null,{status:416,headers})
        }
        start=suffix?Math.max(0,size-last):first
        end=suffix?size-1:Math.min(size-1,last)
        partial=true
      }
    }
    if(partial)headers.set('Content-Range','bytes '+start+'-'+end+'/'+size)
  }
  headers.set('Content-Length',String(end-start+1))
  if(req.method==='HEAD'||size===0){
    const response=new Response(null,{status:partial?206:200,headers})
    response.headers.set('Content-Length',String(end-start+1))
    return response
  }
  const file=Bun.file(path)
  const ifRangeRejected=!!requestedRange&&!range
  const body=partial?file.slice(start,end+1):ifRangeRejected?file.stream():file
  return new Response(body,{status:partial?206:200,headers})
}
function publicMediaHeaders(){
  return {
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Methods':'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers':'Range, If-Range',
    'Access-Control-Expose-Headers':'Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified',
    'Access-Control-Max-Age':'600',
    'Vary':'Origin'
  }
}
type UploadOptions={resolveUser?:()=>User,rawName?:boolean,onCommit?:(fileId:string,user:User)=>void,shared?:boolean}
function fileName(value:unknown){
  const name=str(value,180)
  check(!/[\\/]/.test(name)&&name!=='.'&&name!=='..','Некорректное имя файла.')
  return name
}
function checkDiskLimit(s:Store,size:number){
  const max=getDiskFileMaxBytes(s)
  if(max!==null)check(size<=max,`Файл превышает лимит ${formatBytesLimit(max)}.`,413)
}
function commitUpload(s:Store,identity:()=>User,userId:string,id:string,name:string,size:number,mime:string,parentId:string|null,shared:boolean,onCommit?:UploadOptions['onCommit']){
  return s.atomic(()=>{
    const current=identity()
    permit(current,'files.upload')
    check(current.id===userId,'Аккаунт изменился.',403)
    checkDiskLimit(s,size)
    if(shared){
      lockSharedCapacity(s)
      const {quota,used}=sharedCapacity(s)
      check(used+size<=quota,'Недостаточно места на общем диске.',413)
      s.run('INSERT INTO shared_drive_files(id,ownerId,name,size,mime,createdAt) VALUES(?,?,?,?,?,?)',id,userId,name,size,mime,now())
      s.audit(userId,'shared-drive.upload',id)
      return sharedItem(s,sharedFile(s,id))
    }
    const currentParent=uploadFolder(s,current,parentId)
    check(current.used+size<=current.quota,'Недостаточно места в хранилище.',413)
    s.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)',id,userId,name,size,mime,now(),currentParent)
    onCommit?.(id,current)
    return item(s,oneFile(s,id))
  })
}
async function upload(s:Store,req:Request,{resolveUser,rawName,onCommit,shared}:UploadOptions={}){
  const identity=()=>resolveUser?resolveUser():actor(s,req,'files.upload')
  const user=identity()
  permit(user,'files.upload')
  const rawFolder=req.headers.get('x-folder-id')
  const parentId=shared?null:uploadFolder(s,user,rawFolder?str(rawFolder):null)
  let name:string
  const rawFilename=req.headers.get(rawName?'x-watermedia-filename':'x-file-name')||''
  try{name=rawName?rawFilename:decodeURIComponent(rawFilename)}catch{name=''}
  name=fileName(name)
  const size=Number(req.headers.get('content-length'))
  check(Number.isSafeInteger(size)&&size>0&&req.body,'Укажите непустой файл с известным размером.')
  checkDiskLimit(s,size)
  const capacity=shared?sharedCapacity(s):user
  check(size<=capacity.quota-capacity.used,'Недостаточно места в хранилище.',413)
  const id=uuid(),path=blob(s,id),writer=Bun.file(path).writer()
  let received=0,ended=false
  try{
    for await(const chunk of req.body){
      received+=chunk.length
      check(received<=size,'Размер не совпадает.',413)
      writer.write(chunk)
      await writer.flush()
    }
    await writer.end()
    ended=true
    check(size===received&&Bun.file(path).size===size,'Загрузка прервана.')
    const mime=classify(Buffer.from(await Bun.file(path).slice(0,512).arrayBuffer()))
    return commitUpload(s,identity,user.id,id,name,size,mime,parentId,!!shared,onCommit)
  }catch(error){
    if(!ended)await Promise.resolve(writer.end()).catch(()=>{})
    await unlink(path).catch(()=>{})
    throw error
  }
}
const waterId=(short=false)=>short
  ?Array.from({length:8},()=>'abcdefghijklmnopqrstuvwxyz0123456789'[randomInt(36)]).join('')
  :randomBytes(32).toString('hex')
type WaterToken={userId:string,session:string}
function watermediaCredential(s:Store,req:Request){
  const raw=req.headers.get('x-watermedia-token')||''
  check(raw.length>=20&&raw.length<=128,'Неверный токен WaterMedia.',401)
  const token=s.one<WaterToken>('SELECT userId,session FROM watermedia_tokens WHERE hash=? AND expires>?',hash(raw),Date.now())
  check(token,'Токен WaterMedia истек. Откройте чат и повторите попытку.',401)
  return token
}
function watermediaIdentity(s:Store,token:WaterToken){
  check(s.one("SELECT 1 FROM sessions WHERE hash=? AND userId=? AND expires>? AND kind='game'",token.session,token.userId,Date.now())
    &&validParent(s,token.session),'Игровой сеанс завершен.',401)
  const user=s.gameUser(token.userId)
  permit(user,'game.join')
  permit(user,'files.upload')
  permit(user,'files.share')
  return user
}
async function watermediaUpload(s:Store,req:Request){
  const credential=watermediaCredential(s,req)
  const filename=req.headers.get('x-watermedia-filename')||''
  check(filename.length>0&&filename.length<=180&&!/[\x00-\x1f\x7f/\\:]/.test(filename)&&filename!=='.'&&filename!=='..',
    'Некорректное имя файла.')
  const lengthHeader=req.headers.get('content-length')
  check(lengthHeader!==null,'Укажите Content-Length.',411)
  const size=Number(lengthHeader),limit=WATERMEDIA_UPLOAD_MAX_BYTES
  check(Number.isSafeInteger(size)&&size>0,'Укажите непустой файл с известным размером.')
  check(size<=limit,'Файл превышает лимит загрузки WaterMedia.',413)
  check(req.body,'Отсутствует тело запроса.')
  let id=''
  await upload(s,req,{resolveUser:()=>watermediaIdentity(s,credential),rawName:true,onCommit:(fileId,user)=>{
    for(let attempt=0;attempt<8;attempt++){
      const candidate=waterId(true)
      if(!s.one('SELECT 1 FROM watermedia_links WHERE id=?',candidate)){id=candidate;break}
    }
    check(id,'Не удалось создать ссылку WaterMedia.',503)
    s.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?)',id,fileId,user.id,now())
  }})
  return new Response(id,{headers:{'Content-Type':'text/plain; charset=utf-8','Content-Length':String(id.length),
    'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'}})
}
function canSee(s:Store,pack:Pick<Pack,'id'|'ownerId'|'official'>,me:User){
  return !!(pack.official||pack.ownerId===me.id||me.permissions.includes('packs.manage')||
    s.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',me.id,pack.id))
}
function mutable(s:Store,id:string,me:User){
  return assertMutablePack(s,id,me)
}
function setPackLimit(s:Store,me:User,id:string,limit:unknown){
  permit(me,'packs.limit.manage')
  if(limit===null){
    s.run('DELETE FROM pack_limits WHERE packId=?',id)
  }else{
    check(typeof limit==='number'&&Number.isInteger(limit)&&limit>=0&&limit<=2147483647,'Укажите допустимый лимит набора.')
    s.run(`INSERT INTO pack_limits(packId,points) VALUES(?,?)
      ON CONFLICT(packId) DO UPDATE SET points=excluded.points`,id,limit)
  }
  s.audit(me.id,'pack.limit',id)
  return limit
}
function packSource(s:Store,id:string,ownerId:string){
  const file=oneFile(s,id)
  check(file.ownerId===ownerId,'Выберите свой файл.',403)
  check(!file.trashedAt,'Сначала восстановите файл из корзины.',409)
  return file
}
async function validatePackSource(s:Store,file:FileRow,kind:'emoji'|'sticker'){
  return validatePackFile(s,file,kind,preparePackAnimation)
}
async function texture(raw:unknown,height:number,allowProportionalCape=false){
  if(raw===null)return null
  check(typeof raw==='string'&&raw.startsWith('data:image/png;base64,'),'Нужно изображение PNG.')
  const data=Buffer.from(raw.slice(22),'base64')
  check(data.length<=1048576&&classify(data)==='image/png','Нужен статический PNG до 1 МБ.')
  try{
    const limit=allowProportionalCape?MAX_CAPE_PIXELS:4096
    const image=sharp(data,{limitInputPixels:limit,animated:true,failOn:'error'})
    const meta=await image.metadata()
    check(meta.format==='png'&&(meta.pages??1)===1)
    if(allowProportionalCape){
      check(isValidCapeDimensions(meta.width,meta.height))
    }else{
      check(meta.width===64&&meta.height===height)
    }
    return await sharp(data,{limitInputPixels:limit,pages:1,failOn:'error'}).png().toBuffer()
  }catch{
    check(false,allowProportionalCape?'Нужен корректный PNG 2:1 (от 64×32 до 1024×512).':'Нужен корректный PNG 64 × '+height+'.')
  }
}
const MAX_SKIN_HISTORY_LIMIT=48
const DEFAULT_SKIN_HISTORY_LIMIT=12
const MAX_SKIN_HISTORY_SCAN=500
const SKIN_HISTORY_CURSOR_RE=/^(\d{1,16}):([0-9a-f-]{1,64})$/i
const sha256Bytes=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex')
const SKIN_PIXEL_KEY_CACHE_MAX=512
const skinPixelKeyCache=new Map<string,string>()
function cacheSkinPixelKey(rawSha:string,pixelKey:string){
  if(skinPixelKeyCache.has(rawSha))skinPixelKeyCache.delete(rawSha)
  skinPixelKeyCache.set(rawSha,pixelKey)
  while(skinPixelKeyCache.size>SKIN_PIXEL_KEY_CACHE_MAX){
    const oldest=skinPixelKeyCache.keys().next().value
    if(oldest===undefined)break
    skinPixelKeyCache.delete(oldest)
  }
}
async function canonicalSkinPixelKey(data:Uint8Array):Promise<string>{
  const rawSha=sha256Bytes(data)
  const cached=skinPixelKeyCache.get(rawSha)
  if(cached)return cached
  try{
    const {data:raw,info}=await sharp(data,{limitInputPixels:4096,pages:1,failOn:'error'})
      .ensureAlpha()
      .raw()
      .toBuffer({resolveWithObject:true})
    if(info.width!==64||info.height!==64||info.channels!==4){
      cacheSkinPixelKey(rawSha,rawSha)
      return rawSha
    }
    // Zero RGB where alpha is 0 so encoders/canvas premultiplication differences match
    for(let i=0;i<raw.length;i+=4){
      if(raw[i+3]===0){
        raw[i]=0;raw[i+1]=0;raw[i+2]=0
      }
    }
    const key='px:'+createHash('sha256').update(raw).digest('hex')
    cacheSkinPixelKey(rawSha,key)
    return key
  }catch{
    cacheSkinPixelKey(rawSha,rawSha)
    return rawSha
  }
}
function parseSkinHistoryCursor(raw:string|null){
  if(!raw)return null
  const match=SKIN_HISTORY_CURSOR_RE.exec(raw.trim())
  check(match,'Некорректный курсор истории скинов.')
  const ts=Number(match[1])
  check(Number.isSafeInteger(ts)&&ts>=0,'Некорректный курсор истории скинов.')
  return {ts,id:match[2]!}
}
type ExistingSkinHistoryRow={id:string,sha256:string,data:Uint8Array<ArrayBuffer>,lastUsedAt:number|string|bigint}
async function findMatchingHistoryRow(s:Store,userId:string,thin:boolean,rawSha:string,pixelKey:string):Promise<ExistingSkinHistoryRow|null>{
  const thinInt=thin?1:0
  const exact=s.one<ExistingSkinHistoryRow>(
    'SELECT id,sha256,data,lastUsedAt FROM skin_history WHERE userId=? AND sha256=? AND thin=?',
    userId,rawSha,thinInt
  )
  if(exact)return exact
  const candidates=s.all<ExistingSkinHistoryRow>(
    'SELECT id,sha256,data,lastUsedAt FROM skin_history WHERE userId=? AND thin=? ORDER BY lastUsedAt DESC,id DESC LIMIT ?',
    userId,thinInt,MAX_SKIN_HISTORY_SCAN
  )
  for(const row of candidates){
    if(await canonicalSkinPixelKey(row.data)===pixelKey)return row
  }
  return null
}
function recordSkinHistoryResolved(
  s:Store,userId:string,data:Uint8Array,rawSha:string,thin:boolean,atMs:number,
  bumpExisting:boolean,existing:ExistingSkinHistoryRow|null
){
  const thinInt=thin?1:0
  if(existing){
    if(bumpExisting&&Number(existing.lastUsedAt)<atMs){
      s.run('UPDATE skin_history SET lastUsedAt=? WHERE id=? AND userId=?',atMs,existing.id,userId)
    }
    return existing.id
  }
  const id=uuid()
  s.run(
    'INSERT INTO skin_history(id,userId,sha256,thin,data,createdAt,lastUsedAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(userId,sha256,thin) DO NOTHING',
    id,userId,rawSha,thinInt,data,atMs,atMs
  )
  if(bumpExisting){
    s.run(
      'UPDATE skin_history SET lastUsedAt=? WHERE userId=? AND sha256=? AND thin=? AND lastUsedAt<?',
      atMs,userId,rawSha,thinInt,atMs
    )
  }
  return id
}
async function ensureActiveSkinHistory(s:Store,userId:string){
  const active=s.one<{skin:Uint8Array<ArrayBuffer>|null,thin:boolean|number}>(
    'SELECT skin,thin FROM users WHERE id=?',
    userId
  )
  if(!active?.skin)return {pixelKey:null as string|null,rawSha:null as string|null,thin:0}
  const thin=Boolean(active.thin)
  const rawSha=sha256Bytes(active.skin)
  const pixelKey=await canonicalSkinPixelKey(active.skin)
  const existing=await findMatchingHistoryRow(s,userId,thin,rawSha,pixelKey)
  if(!existing){
    recordSkinHistoryResolved(s,userId,active.skin,rawSha,thin,Date.now(),false,null)
  }
  return {pixelKey,rawSha,thin:thin?1:0}
}
function latestSkinHistoryTs(s:Store,userId:string){
  const row=s.one<{ts:number|string|bigint|null}>('SELECT max(lastUsedAt) ts FROM skin_history WHERE userId=?',userId)
  return Number(row?.ts??0)
}
export function media(s:Store,route:Routes){
  for(const method of ['GET','HEAD'] as const)for(const path of ['/watermedia/','/watermedia'])route(method,path,()=>new Response(method==='HEAD'?null:'WaterMedia',{headers:{
    'Content-Type':'text/plain; charset=utf-8','Content-Length':'10','Cache-Control':'no-store',
    'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'
  }}))
  route('POST','/api/game/watermedia/token',req=>{
    const game=session(s,req,'game')
    const user=s.gameUser(game.userId)
    permit(user,'game.join')
    permit(user,'files.upload')
    permit(user,'files.share')
    const token=secret(),expires=Date.now()+10*60*1000
    s.atomic(()=>{
      s.run('DELETE FROM watermedia_tokens WHERE session=?',game.hash)
      s.run('INSERT INTO watermedia_tokens(hash,userId,session,expires) VALUES(?,?,?,?)',hash(token),user.id,game.hash,expires)
    })
    return {token,expiresIn:Math.floor((expires-Date.now())/1000)}
  })
  route('POST','/watermedia/upload',req=>watermediaUpload(s,req))
  route('OPTIONS','/watermedia/:id',(req,{id})=>{
    check(/^[A-Za-z0-9]{1,64}$/.test(id),'Некорректный ID WaterMedia.')
    check(s.one('SELECT 1 FROM watermedia_links l JOIN files f ON f.id=l.fileId WHERE l.id=? AND f.trashedAt IS NULL',id),
      'Файл недоступен.',404)
    return new Response(null,{status:204,headers:publicMediaHeaders()})
  })
  for(const method of ['GET','HEAD'] as const)route(method,'/watermedia/:id',(req,{id})=>{
    check(/^[A-Za-z0-9]{1,64}$/.test(id),'Некорректный ID WaterMedia.')
    const row=s.one<FileRow>('SELECT f.*,u.name ownerName FROM watermedia_links l JOIN files f ON f.id=l.fileId JOIN users u ON u.id=f.ownerId WHERE l.id=? AND f.trashedAt IS NULL',id)
    check(row,'Файл недоступен.',404)
    const response=stream(req,blob(s,row.id),row.name,row.mime)
    for(const [header,value] of Object.entries(publicMediaHeaders()))response.headers.set(header,value)
    return response
  })
  for(const method of ['POST','DELETE'] as const)route(method,'/api/files/:id/watermedia',async(req,{id})=>{
    const me=actor(s,req,method==='POST'?'files.share':undefined),row=oneFile(s,id)
    check(row.ownerId===me.id,method==='POST'?'Публиковать медиа может только владелец.':'Отзывать ссылку WaterMedia может только владелец.',403)
    if(method==='DELETE'){
      s.run('DELETE FROM watermedia_links WHERE fileId=? AND ownerId=?',id,me.id)
      return ok
    }
    check(!row.trashedAt,'Нельзя публиковать файл из корзины.',409)
    let link=s.one<{id:string}>('SELECT id FROM watermedia_links WHERE fileId=? AND ownerId=?',id,me.id)
    if(!link){
      for(let attempt=0;attempt<4&&!link;attempt++){
        s.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',waterId(),id,me.id,now())
        link=s.one<{id:string}>('SELECT id FROM watermedia_links WHERE fileId=? AND ownerId=?',id,me.id)
      }
    }
    check(link,'Не удалось опубликовать медиа.',503)
    return {ok:true,waterUri:'water://remote/'+link.id,waterUrl:s.config.origin+'/watermedia/'+link.id}
  })
  const serveLookPng=(data:Uint8Array<ArrayBuffer>|null)=>{
    check(data,'Нет текстуры.',404)
    return new Response(data,{
      headers:{
        'Content-Type':'image/png',
        'Content-Length':String(data.byteLength),
        'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; sandbox",
        'Referrer-Policy':'no-referrer',
        'X-Frame-Options':'DENY'
      }
    })
  }
  route('GET','/api/look',async req=>{
    const {userId}=session(s,req,'web')
    await resolveOfficialLook(s,userId,false)
    return s.user(userId)
  })
  route('GET','/api/look/history',async req=>{
    const {userId}=session(s,req,'web')
    const url=new URL(req.url)
    const rawLimit=url.searchParams.get('limit')
    const limit=rawLimit===null?DEFAULT_SKIN_HISTORY_LIMIT:Number(rawLimit)
    check(Number.isSafeInteger(limit)&&limit>=1&&limit<=MAX_SKIN_HISTORY_LIMIT,'Укажите лимит от 1 до '+MAX_SKIN_HISTORY_LIMIT+'.')
    const cursor=parseSkinHistoryCursor(url.searchParams.get('before'))
    const active=await ensureActiveSkinHistory(s,userId)
    type HistoryRow={id:string,sha256:string,thin:boolean|number,data:Uint8Array<ArrayBuffer>,createdAt:number|string|bigint,lastUsedAt:number|string|bigint}
    // Deduplicate non-destructively by canonical decoded skin pixels + arm model, keeping newest entry.
    // First collect keys already seen strictly newer than cursor so pages never repeat the same skin.
    const seenKeys=new Set<string>()
    if(cursor){
      const newerRows=s.all<{sha256:string,thin:boolean|number,data:Uint8Array<ArrayBuffer>}>(
        `SELECT sha256,thin,data FROM skin_history
         WHERE userId=? AND (lastUsedAt>? OR (lastUsedAt=? AND id>?))
         ORDER BY lastUsedAt DESC,id DESC LIMIT ?`,
        userId,cursor.ts,cursor.ts,cursor.id,MAX_SKIN_HISTORY_SCAN
      )
      for(const row of newerRows){
        const pixelKey=await canonicalSkinPixelKey(row.data)
        seenKeys.add(`${pixelKey}:${Number(row.thin)}`)
      }
    }
    const candidates=cursor
      ?s.all<HistoryRow>(
        `SELECT id,sha256,thin,data,createdAt,lastUsedAt FROM skin_history
         WHERE userId=? AND (lastUsedAt<? OR (lastUsedAt=? AND id<?))
         ORDER BY lastUsedAt DESC,id DESC LIMIT ?`,
        userId,cursor.ts,cursor.ts,cursor.id,MAX_SKIN_HISTORY_SCAN
      )
      :s.all<HistoryRow>(
        `SELECT id,sha256,thin,data,createdAt,lastUsedAt FROM skin_history
         WHERE userId=? ORDER BY lastUsedAt DESC,id DESC LIMIT ?`,
        userId,MAX_SKIN_HISTORY_SCAN
      )
    const distinct:Array<{row:HistoryRow,pixelKey:string}>=[]
    let hasMore=false
    for(const row of candidates){
      const pixelKey=await canonicalSkinPixelKey(row.data)
      const dedupKey=`${pixelKey}:${Number(row.thin)}`
      if(seenKeys.has(dedupKey))continue
      seenKeys.add(dedupKey)
      if(distinct.length>=limit){
        hasMore=true
        break
      }
      distinct.push({row,pixelKey})
    }
    const last=hasMore?distinct[distinct.length-1]?.row:null
    return {
      items:distinct.map(({row,pixelKey})=>({
        id:row.id,
        url:'/api/look/history/'+encodeURIComponent(row.id),
        thin:Boolean(row.thin),
        createdAt:new Date(Number(row.createdAt)).toISOString(),
        lastUsedAt:new Date(Number(row.lastUsedAt)).toISOString(),
        active:active.pixelKey!==null&&pixelKey===active.pixelKey&&Number(row.thin)===active.thin
      })),
      nextCursor:last?`${Number(last.lastUsedAt)}:${last.id}`:null
    }
  })
  route('GET','/api/look/history/:id',(req,{id})=>{
    const {userId}=session(s,req,'web')
    const row=s.one<{data:Uint8Array<ArrayBuffer>|null}>(
      'SELECT data FROM skin_history WHERE id=? AND userId=?',
      id,userId
    )
    return serveLookPng(row?.data??null)
  })
  route('POST','/api/look',async req=>{
    const initial=session(s,req,'web')
    const b=await json(req,4300000)
    check(typeof b.thin==='boolean')
    const thin=b.thin
    const skin=await texture(b.skin,64,false),cape=await texture(b.cape,32,true),wings=await texture(b.wings,32,false)
    const newSha=skin?sha256Bytes(skin):null
    const newPixelKey=skin?await canonicalSkinPixelKey(skin):null
    const prevSnapshot=s.one<{skin:Uint8Array<ArrayBuffer>|null,thin:boolean|number}>(
      'SELECT skin,thin FROM users WHERE id=?',
      initial.userId
    )
    const prevSha=prevSnapshot?.skin?sha256Bytes(prevSnapshot.skin):null
    const prevPixelKey=prevSnapshot?.skin?await canonicalSkinPixelKey(prevSnapshot.skin):null
    const prevThinSnapshot=Boolean(prevSnapshot?.thin)
    const existingPrev=prevSnapshot?.skin&&prevSha&&prevPixelKey
      ?await findMatchingHistoryRow(s,initial.userId,prevThinSnapshot,prevSha,prevPixelKey)
      :null
    const existingNew=skin&&newSha&&newPixelKey
      ?await findMatchingHistoryRow(s,initial.userId,thin,newSha,newPixelKey)
      :null
    const userId=s.atomic(()=>{
      const current=session(s,req,'web')
      const prev=s.one<{skin:Uint8Array<ArrayBuffer>|null,thin:boolean|number}>(
        'SELECT skin,thin FROM users WHERE id=?',
        current.userId
      )
      const nowMs=Date.now()
      const prevThin=Boolean(prev?.thin)
      if(prev?.skin&&prevSha&&prevThin===prevThinSnapshot&&sha256Bytes(prev.skin)===prevSha){
        recordSkinHistoryResolved(s,current.userId,prev.skin,prevSha,prevThin,nowMs,false,existingPrev)
      }
      s.run('UPDATE users SET skin=?,cape=?,wings=?,thin=?,revision=revision+1 WHERE id=?',skin,cape,wings,+thin,current.userId)
      if(skin&&newSha){
        const changed=prevPixelKey!==newPixelKey||prevThin!==thin
        const ts=changed?Math.max(nowMs,latestSkinHistoryTs(s,current.userId)+1):nowMs
        recordSkinHistoryResolved(s,current.userId,skin,newSha,thin,ts,changed,existingNew)
      }
      return current.userId
    })
    publishLookEvent(s,userId)
    return s.user(userId)
  })
  route('GET','/api/looks/:id/official/:part',(req,{id,part})=>{
    const current=session(s,req)
    if(current.kind==='game')permit(s.gameUser(current.userId),'game.join')
    check(['skin','cape','wings'].includes(part))
    const officialCol=part==='skin'?'officialSkin':part==='cape'?'officialCape':'officialWings'
    const row=s.one<{
      official:Uint8Array<ArrayBuffer>|null
      minecraft:string|null
      identityKind:string|null
    }>(
      `SELECT u.${officialCol} official,u.minecraft,i.kind identityKind
       FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,
      id
    )
    return serveLookPng(row?.minecraft&&row.identityKind!=='guest'?row.official:null)
  })
  route('GET','/api/looks/:id/:part',(req,{id,part})=>{
    const current=session(s,req)
    if(current.kind==='game')permit(s.gameUser(current.userId),'game.join')
    check(['skin','cape','wings'].includes(part))
    const officialCol=part==='skin'?'officialSkin':part==='cape'?'officialCape':'officialWings'
    const row=s.one<{
      custom:Uint8Array<ArrayBuffer>|null
      official:Uint8Array<ArrayBuffer>|null
      minecraft:string|null
      identityKind:string|null
    }>(
      `SELECT u.${part} custom,u.${officialCol} official,u.minecraft,i.kind identityKind
       FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,
      id
    )
    const data=row?.custom??(row?.minecraft&&row.identityKind!=='guest'?row.official:null)
    return serveLookPng(data)
  })
  route('POST','/api/files',req=>upload(s,req))
  route('POST','/api/drive/text-files',async req=>{
    const identity=()=>actor(s,req,'files.upload')
    const user=identity(),b=await json(req,2*1024**2)
    const name=fileName(b.name)
    check(typeof b.content==='string','Укажите содержимое текстового файла.')
    check(typeof b.shared==='boolean','Укажите диск для сохранения.')
    const parentId=b.parentId==null?null:str(b.parentId)
    check(!b.shared||parentId===null,'Общий диск не поддерживает папки.')
    uploadFolder(s,user,parentId)
    const content=Buffer.from(b.content,'utf8')
    check(content.byteLength<=256*1024,'Текстовый файл больше 256 КиБ.',413)
    checkDiskLimit(s,content.byteLength)
    const {quota,used}=b.shared?sharedCapacity(s):user
    check(used+content.byteLength<=quota,'Недостаточно места в хранилище.',413)
    const id=uuid(),path=blob(s,id)
    const handle=await open(path,'wx')
    try{
      try{await handle.writeFile(content)}finally{await handle.close()}
      return commitUpload(s,identity,user.id,id,name,content.byteLength,'text/plain',parentId,b.shared)
    }catch(error){
      await unlink(path).catch(()=>{})
      throw error
    }
  })
  drive(s,route)
  diskUploads(s,route,{
    validate:(user,upload)=>{
      fileName(upload.name)
      checkDiskLimit(s,upload.size)
      if(!upload.shared)uploadFolder(s,user,upload.parentId)
      const {quota,used}=upload.shared?sharedCapacity(s):user
      check(upload.size<=quota-used,'Недостаточно места в хранилище.',413)
      return quota-used
    },
    completed:({id,userId,shared})=>{
      if(shared){
        const row=s.one<SharedFile>(sharedFilesQuery+' WHERE f.id=? AND f.ownerId=?',id,userId)
        if(row)return sharedItem(s,row)
      }else{
        const row=s.one<FileRow>(filesQuery+' WHERE f.id=? AND f.ownerId=?',id,userId)
        if(row)return item(s,row)
      }
    },
    commit:(identity,{id,userId,name,size,parentId,shared},head)=>
      commitUpload(s,identity,userId,id,fileName(name),size,classify(head),parentId,shared),
  })
  route('GET','/api/shared-drive',req=>{
    actor(s,req)
    return {...sharedCapacity(s),files:s.all<SharedFile>(sharedFilesQuery+' ORDER BY f.createdAt DESC').map(row=>sharedItem(s,row))}
  })
  route('POST','/api/shared-drive/files',req=>upload(s,req,{shared:true}))
  route('POST','/api/shared-drive/quota',async req=>{
    const {quota}=await json(req)
    const me=actor(s,req,'quota.manage')
    check(typeof quota==='number'&&Number.isSafeInteger(quota)&&quota>=0,'Укажите допустимую квоту.')
    return s.atomic(()=>{
      lockSharedCapacity(s)
      check(quota>=sharedCapacity(s).used,'Квота меньше занятого места.',409)
      s.run('UPDATE shared_drive_settings SET quota=? WHERE id=1',quota)
      s.audit(me.id,'shared-drive.quota',String(quota))
      return sharedCapacity(s)
    })
  })
  route('POST','/api/shared-drive/files/:id/share',async(req,{id})=>{
    const {enabled}=await json(req)
    check(typeof enabled==='boolean')
    const me=actor(s,req)
    return s.atomic(()=>{
      const row=sharedFile(s,id)
      if(enabled)permit(me,'files.share')
      else if(row.ownerId!==me.id)permit(me,'files.manage')
      s.run('UPDATE shared_drive_files SET share=CASE WHEN ?=1 THEN coalesce(share,?) ELSE NULL END WHERE id=?',+enabled,secret(),id)
      s.audit(me.id,enabled?'shared-drive.share':'shared-drive.revoke',id)
      return sharedItem(s,sharedFile(s,id))
    })
  })
  route('POST','/api/shared-drive/files/:id/delete',async(req,{id})=>{
    const me=actor(s,req)
    s.atomic(()=>{
      const row=sharedFile(s,id)
      if(row.ownerId!==me.id)permit(me,'files.manage')
      s.run('DELETE FROM shared_drive_files WHERE id=?',id)
      s.audit(me.id,'shared-drive.delete',id)
    })
    await unlink(blob(s,id)).catch(()=>console.warn('Остался файл без записи',id))
    return ok
  })
  for(const admin of [true,false])route('GET',admin?'/api/admin/files':'/api/files',req=>{
    const me=actor(s,req,admin?'files.manage':undefined)
    if(admin){
      s.audit(me.id,'files.list','all')
      const rows=s.all<FileRow&{linkActive:number}>(`SELECT f.*,u.name ownerName,
        (f.trashedAt IS NULL AND (f.share IS NOT NULL OR EXISTS(SELECT 1 FROM watermedia_links w WHERE w.fileId=f.id) OR ${waterMediaPlaylistLinkActive})) linkActive
        ${filesSource} ORDER BY createdAt DESC`)
      return {files:rows.map(({linkActive,...file})=>({...item(s,file),linkActive:!!linkActive})),used:me.used,quota:me.quota}
    }
    const rows=s.all<FileRow>(filesQuery+' WHERE f.ownerId=? AND f.trashedAt IS NULL ORDER BY createdAt DESC',me.id)
    return {files:rows.map(f=>item(s,f)),used:me.used,quota:me.quota}
  })
  route('OPTIONS','/f/:key/:name',(req,{key,name})=>{
    const row=s.one<FileRow&{shareName:string|null}>('SELECT * FROM files WHERE share=?',key)
    check(row&&!row.trashedAt&&(row.shareName??row.name)===name,'Ссылка недоступна.',404)
    return new Response(null,{status:204,headers:publicMediaHeaders()})
  })
  for(const method of ['GET','HEAD'] as const){
    route(method,'/api/shared-drive/files/:id',(req,{id})=>{
      actor(s,req)
      const row=sharedFile(s,id)
      if(new URL(req.url).searchParams.get('preview')==='1')return drivePreview(s,req,blob(s,id),row,true)
      return stream(req,blob(s,id),row.name,row.mime)
    })
    route(method,'/shared-drive/f/:key/:name',(req,{key,name})=>{
      const row=s.one<SharedFile>('SELECT id,name,mime FROM shared_drive_files WHERE share=?',key)
      check(row&&row.name===name,'Ссылка недоступна.',404)
      return stream(req,blob(s,row.id),row.name,row.mime)
    })
    route(method,'/api/content/:id',(req,{id})=>{
      const me=actor(s,req)
      const row=oneFile(s,id)
      check(!row.trashedAt,'Файл недоступен.',404)
      if(me.id!==row.ownerId&&!driveAccess(s,me,row)){permit(me,'files.manage');s.audit(me.id,'file.read',id)}
      if(new URL(req.url).searchParams.get('preview')==='1')return drivePreview(s,req,blob(s,id),row)
      return stream(req,blob(s,id),row.name,row.mime)
    })
    route(method,'/f/:key/:name',(req,{key,name})=>{
      const row=s.one<FileRow&{shareName:string|null}>('SELECT * FROM files WHERE share=?',key)
      check(row&&!row.trashedAt&&(row.shareName??row.name)===name,'Ссылка недоступна.',404)
      const response=stream(req,blob(s,row.id),row.name,row.mime)
      for(const [header,value] of Object.entries(publicMediaHeaders()))response.headers.set(header,value)
      return response
    })
  }
  route('POST','/api/files/:id/preview',async(req,{id})=>{
    const authorize=()=>{
      const me=actor(s,req)
      const personal=s.one<FileRow>(filesQuery+' WHERE f.id=?',id)
      const row=personal??sharedFile(s,id)
      check(!personal?.trashedAt,'Файл недоступен.',404)
      const manages=me.permissions.includes('files.manage')
      if(!manages){
        check(me.id===row.ownerId,'Недостаточно прав для этого действия.',403)
        permit(me,'files.upload')
      }
      return {row,shared:!personal,managerId:manages?me.id:null}
    }
    const {row}=authorize()
    const path=blob(s,row.id)
    check(statSync(path,{throwIfNoEntry:false})?.isFile(),'Содержимое недоступно.',404)
    const mime=await drivePreviewSourceMime(path,row)
    check(/^(image|video)\//.test(mime),'Миниатюры доступны для изображений и видео.',415)
    const bytes=await readDrivePreview(req)
    return s.atomic(()=>{
      const {shared,managerId}=authorize()
      saveDrivePreview(s,id,bytes,shared)
      if(managerId)s.audit(managerId,'file.preview',id)
      return ok
    })
  })
  route('POST','/api/files/:id/share',async(req,{id})=>{
    const {enabled,revokePlaylists}=await json(req)
    check(typeof enabled==='boolean')
    const me=actor(s,req)
    const row=oneFile(s,id)
    if(row.ownerId!==me.id){permit(me,'files.manage');check(!enabled,'Создать ссылку может только владелец.',403)}
    if(revokePlaylists!==undefined){
      check(revokePlaylists===true&&!enabled,'Некорректный отзыв ссылок.')
      permit(me,'files.manage')
    }
    check(!row.trashedAt,'Нельзя менять ссылку у объекта в корзине.',409)
    if(enabled&&row.ownerId===me.id)permit(me,'files.share')
    s.run('UPDATE files SET shareName=CASE WHEN ? THEN CASE WHEN share IS NULL THEN name ELSE coalesce(shareName,name) END ELSE NULL END,share=? WHERE id=?',+enabled,enabled?row.share||secret():null,id)
    if(!enabled)s.run('DELETE FROM watermedia_links WHERE fileId=?',id)
    s.audit(me.id,enabled?'file.share':'file.revoke',id)
    if(!enabled&&(revokePlaylists||row.ownerId!==me.id))invalidateWaterMediaPlaylists(s,row.ownerId,id)
    return item(s,oneFile(s,id))
  })
  route('POST','/api/files/:id/delete',async(req,{id})=>{
    const me=actor(s,req)
    const row=oneFile(s,id)
    if(row.ownerId!==me.id)permit(me,'files.manage')
    check(!s.one('SELECT 1 FROM items WHERE fileId=?',id),'Файл используется в наборе. Сначала удалите набор.',409)
    s.atomic(()=>{
      s.run("DELETE FROM drive_grants WHERE targetType='file' AND targetId=?",id)
      s.run("DELETE FROM drive_stars WHERE targetType='file' AND targetId=?",id)
      s.run('DELETE FROM files WHERE id=?',id)
      s.audit(me.id,'file.delete',id)
    })
    invalidateWaterMediaPlaylists(s,row.ownerId)
    await unlink(blob(s,id)).catch(()=>console.warn('Остался файл без записи',id))
    return ok
  })
  route('GET','/api/packs',req=>{
    const me=actor(s,req,'packs.view')
    const rows=s.all<Pack>(`SELECT p.*,u.name ownerName,l.points limitOverride FROM packs p
      JOIN users u ON p.ownerId=u.id LEFT JOIN pack_limits l ON l.packId=p.id ORDER BY p.official DESC,p.name`)
    return {packs:rows.map(({limitOverride,...p})=>{
      const editable=canEditPack(p,me)
      const visible=canSee(s,p,me)
      const allItems=visible?s.all<{id:string,name:string,mime:string,fileName:string,url:string,hidden:number,points:number|null,fileId:string}>(`
        SELECT i.id,i.name,f.mime,f.name fileName,'/api/items/'||i.id||'?v='||f.id url,
          coalesce(m.hidden,0) hidden,m.points,i.fileId
        FROM items i JOIN files f ON f.id=i.fileId
        LEFT JOIN pack_item_meta m ON m.itemId=i.id
        WHERE i.packId=?
        ORDER BY coalesce(m.sortOrder,2147483647),i.name,i.id`,p.id):[]
      const used=editable?allItems.reduce((sum,row)=>sum+itemPointsSync(s,row),0):undefined
      const items=allItems
        .filter(row=>editable||!row.hidden)
        .map(({id,name,mime,fileName,url,hidden})=>editable?{id,name,mime,fileName,url,hidden:!!hidden}:{id,name,mime,fileName,url})
      return {...p,official:!!p.official,
        added:!!s.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',me.id,p.id),
        canEdit:editable,
        ...(editable?{used,limit:limitOverride??PACK_BUDGET_LIMIT,limitOverride}:{}),
        items
      }
    })}
  })
  route('GET','/api/items/:id',(req,{id})=>{
    const me=actor(s,req,'packs.view')
    const pack=s.one<Pack&{fileId:string,hidden:number}>(`
      SELECT p.*,i.fileId,coalesce(m.hidden,0) hidden
      FROM packs p JOIN items i ON p.id=i.packId
      LEFT JOIN pack_item_meta m ON m.itemId=i.id
      WHERE i.id=?`,id)
    const editor=!!pack&&canEditPack(pack,me)
    check(pack&&(editor||(!pack.hidden&&canSee(s,pack,me))),'Элемент недоступен.',404)
    const row=oneFile(s,pack.fileId)
    return stream(req,blob(s,row.id),row.name,row.mime)
  })
  route('POST','/api/packs',async req=>{
    const b=await json(req)
    const me=actor(s,req,'packs.create')
    check((b.kind==='sticker'||b.kind==='emoji')&&typeof b.official==='boolean')
    if(b.official)permit(me,'packs.official')
    const id=uuid()
    const name=str(b.name,64),kind=b.kind,official=+b.official
    s.atomic(()=>{
      s.run('INSERT INTO packs VALUES(?,?,?,?,?)',id,me.id,name,kind,official)
      if(b.limit!==undefined)setPackLimit(s,me,id,b.limit)
    })
    return {ok:true,id}
  })
  route('POST','/api/packs/:id',async(req,{id})=>{
    const b=await json(req)
    const me=actor(s,req)
    const hasName=b.name!==undefined
    const hasOfficial=b.official!==undefined
    const hasLimit=b.limit!==undefined
    check(hasName||hasOfficial||hasLimit,'Укажите данные для обновления.')
    return s.atomic(()=>{
      lockPacks(s,[id])
      const pack=mutable(s,id,me)
      const name=hasName?str(b.name,64):pack.name
      let official=pack.official
      if(hasOfficial){
        check(typeof b.official==='boolean')
        if(b.official!==!!pack.official)permit(me,'packs.official')
        official=+b.official
      }
      if(hasName||hasOfficial){
        s.run('UPDATE packs SET name=?,official=? WHERE id=?',name,official,id)
        s.audit(me.id,'pack.update',id)
      }
      const limitOverride=hasLimit?setPackLimit(s,me,id,b.limit):pack.limitOverride
      return {ok:true,id,name,official:!!official,limit:limitOverride??PACK_BUDGET_LIMIT,limitOverride}
    })
  })
  route('POST','/api/packs/:id/items',async(req,{id})=>{
    const b=await json(req)
    const me=actor(s,req)
    const p=mutable(s,id,me)
    const f=packSource(s,str(b.fileId),me.id)
    const name=str(b.name,64)
    const kind=p.kind==='emoji'?'emoji':'sticker'
    await validatePackSource(s,f,kind)
    const points=await classifyPackFilePoints(blob(s,f.id),f.mime)
    s.atomic(()=>{
      const current=actor(s,req)
      lockPacks(s,[id])
      const pack=mutable(s,id,current)
      packSource(s,f.id,current.id)
      const rows=normalizePackOrder(s,id)
      const used=packUsedPoints(s,id,rows)
      assertPackBudget(used+points,pack,current)
      const itemId=uuid()
      s.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',itemId,id,f.id,name)
      upsertPackItemMeta(s,itemId,rows.length,0,points)
    })
    return ok
  })
  route('POST','/api/packs/:id/items/:itemId/action',async(req,{id,itemId})=>{
    const b=await json(req)
    return performPackItemAction(
      s,id,itemId,b,
      ()=>actor(s,req),
      (file,kind)=>validatePackFile(s,file,kind,preparePackAnimation)
    )
  })
  route('POST','/api/packs/:id/items/:itemId',async(req,{id,itemId})=>{
    const b=await json(req),me=actor(s,req),pack=mutable(s,id,me)
    const item=s.one<{name:string,fileId:string}>('SELECT name,fileId FROM items WHERE id=? AND packId=?',itemId,id)
    check(item,'Элемент набора не найден.',404)
    check(b.name!==undefined||b.fileId!==undefined,'Укажите название или новый файл.')
    const name=b.name===undefined?item.name:str(b.name,64)
    const replacement=b.fileId===undefined?null:packSource(s,str(b.fileId),me.id)
    let replacementPoints:PackPoints|null=null
    if(replacement){
      await validatePackSource(s,replacement,pack.kind==='emoji'?'emoji':'sticker')
      replacementPoints=await classifyPackFilePoints(blob(s,replacement.id),replacement.mime)
    }
    return s.atomic(()=>{
      const current=actor(s,req)
      lockPacks(s,[id])
      const currentPack=mutable(s,id,current)
      const rows=listPackItemsWithMeta(s,id)
      const existing=rows.find(r=>r.id===itemId)
      check(existing,'Элемент набора не найден.',404)
      if(replacement){
        packSource(s,replacement.id,current.id)
        const oldPoints=itemPointsSync(s,existing)
        const newPoints=replacementPoints!
        const used=packUsedPoints(s,id,rows)
        assertPackBudget(used-oldPoints+newPoints,currentPack,current,used)
      }
      const updated=s.run('UPDATE items SET name=?,fileId=? WHERE id=? AND packId=? AND name=? AND fileId=?',
        name,replacement?.id??item.fileId,itemId,id,item.name,item.fileId)
      check(updated.changes,'Элемент уже изменился. Откройте его заново.',409)
      if(replacement){
        const normalized=normalizePackOrder(s,id,rows)
        const target=normalized.find(r=>r.id===itemId)!
        upsertPackItemMeta(s,itemId,target.sortOrder??0,target.hidden,replacementPoints!)
      }
      s.audit(current.id,'pack.item.update',itemId)
      return ok
    })
  })
  route('POST','/api/packs/:id/collect',async(req,{id})=>{
    const {added}=await json(req)
    check(typeof added==='boolean')
    const user=actor(s,req,'packs.add')
    check(s.one('SELECT 1 FROM packs WHERE id=?',id),'Набор не найден.',404)
    s.run(added?'INSERT OR IGNORE INTO collection VALUES(?,?)':'DELETE FROM collection WHERE userId=? AND packId=?',user.id,id)
    return ok
  })
  route('POST','/api/packs/:id/delete',(req,{id})=>{
    const user=actor(s,req)
    mutable(s,id,user)
    s.run('DELETE FROM packs WHERE id=?',id)
    s.audit(user.id,'pack.delete',id)
    return ok
  })
}
