import {unlink} from 'node:fs/promises'
import {statSync} from 'node:fs'
import {join} from 'node:path'
import {randomBytes,randomInt} from 'node:crypto'
import sharp from 'sharp'
import {actor,check,hash,json,now,ok,permit,secret,session,Store,str,uuid,type Routes,type User} from './core'
import {drive,driveAccess,uploadFolder} from './drive'
import {publishLookEvent} from './events'
import {preparePackAnimation} from './chat-media'

type FileRow={id:string,name:string,size:number,mime:string,ownerId:string,ownerName:string,createdAt:string,share:string|null,parentId:string|null,starred:number,trashedAt:string|null}
type Pack={id:string,ownerId:string,name:string,kind:string,official:number,ownerName:string}
const filesQuery='SELECT f.*,u.name ownerName FROM files f JOIN users u ON f.ownerId=u.id'
const blob=(s:Store,id:string)=>join(s.config.dir,'blobs',id)
const oneFile=(s:Store,id:string)=>{
  const row=s.one<FileRow>(filesQuery+' WHERE f.id=?',id)
  check(row,'Файл не найден.',404)
  return row
}
function item(s:Store,{share,shareName,...row}:FileRow&{shareName?:string|null}){
  return {...row,url:'/api/content/'+row.id,shareUrl:row.trashedAt?null:share?s.config.origin+'/f/'+share+'/'+encodeURIComponent(shareName??row.name):null}
}
function classify(head:Buffer){
  if(head.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return head.includes('acTL')?'image/apng':'image/png'
  if(head[0]===255&&head[1]===216&&head[2]===255)return 'image/jpeg'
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
  const size=fileStat?.size||0
  check(size>0,'Содержимое недоступно.',404)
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
  const file=Bun.file(path)
  const ifRangeRejected=!!requestedRange&&!range
  const body=req.method==='HEAD'?null:partial?file.slice(start,end+1):ifRangeRejected?file.stream():file
  if(req.method==='HEAD'){
    const response=new Response(null,{status:partial?206:200,headers})
    response.headers.set('Content-Length',String(end-start+1))
    return response
  }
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
async function upload(s:Store,req:Request,resolveUser?:()=>User,rawName=false,onCommit?:(fileId:string,user:User)=>void){
  const identity=()=>resolveUser?resolveUser():actor(s,req,'files.upload')
  const user=identity()
  permit(user,'files.upload')
  const rawFolder=req.headers.get('x-folder-id')
  const parentId=uploadFolder(s,user,rawFolder?str(rawFolder):null)
  let name:string
  const rawFilename=req.headers.get(rawName?'x-watermedia-filename':'x-file-name')||''
  try{name=rawName?rawFilename:decodeURIComponent(rawFilename)}catch{name=''}
  name=str(name,180)
  check(!/[\\/]/.test(name)&&name!=='.'&&name!=='..','Некорректное имя файла.')
  const size=Number(req.headers.get('content-length'))
  check(Number.isSafeInteger(size)&&size>0&&req.body,'Укажите непустой файл с известным размером.')
  check(size<=user.quota-user.used,'Недостаточно места в хранилище.',413)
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
    return s.atomic(()=>{
      const current=identity()
      permit(current,'files.upload')
      const currentParent=uploadFolder(s,current,parentId)
      check(current.id===user.id,'Аккаунт изменился.',403)
      check(current.used+size<=current.quota,'Недостаточно места в хранилище.',413)
      s.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)',id,user.id,name,size,mime,now(),currentParent)
      onCommit?.(id,current)
      return item(s,oneFile(s,id))
    })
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
function watermediaIdentity(s:Store,req:Request){
  const raw=req.headers.get('x-watermedia-token')||''
  check(raw.length>=20&&raw.length<=128,'Неверный токен WaterMedia.',401)
  const token=s.one<WaterToken>('SELECT t.userId,t.session FROM watermedia_tokens t JOIN sessions g ON g.hash=t.session WHERE t.hash=? AND t.expires>? AND g.expires>? AND g.kind=\'game\'',hash(raw),Date.now(),Date.now())
  check(token,'Токен WaterMedia истек. Откройте чат и повторите попытку.',401)
  const user=s.user(token.userId)
  permit(user,'game.join')
  permit(user,'files.upload')
  permit(user,'files.share')
  return user
}
async function watermediaUpload(s:Store,req:Request){
  const initial=watermediaIdentity(s,req)
  const filename=req.headers.get('x-watermedia-filename')||''
  check(filename.length>0&&filename.length<=180&&!/[\x00-\x1f\x7f/\\:]/.test(filename)&&filename!=='.'&&filename!=='..',
    'Некорректное имя файла.')
  const lengthHeader=req.headers.get('content-length')
  check(lengthHeader!==null,'Укажите Content-Length.',411)
  const size=Number(lengthHeader),limit=8*1024*1024
  check(Number.isSafeInteger(size)&&size>0,'Укажите непустой файл с известным размером.')
  check(size<=limit,'Файл превышает лимит загрузки WaterMedia.',413)
  check(req.body,'Отсутствует тело запроса.')
  let id=''
  await upload(s,req,()=>watermediaIdentity(s,req),true,(fileId,user)=>{
    check(user.id===initial.id,'Аккаунт изменился.',403)
    for(let attempt=0;attempt<8;attempt++){
      const candidate=waterId(true)
      if(!s.one('SELECT 1 FROM watermedia_links WHERE id=?',candidate)){id=candidate;break}
    }
    check(id,'Не удалось создать ссылку WaterMedia.',503)
    s.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?)',id,fileId,user.id,now())
  })
  return new Response(id,{headers:{'Content-Type':'text/plain; charset=utf-8','Content-Length':String(id.length),
    'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'}})
}
function canSee(s:Store,pack:Pack,me:User){
  return !!(pack.official||pack.ownerId===me.id||me.permissions.includes('packs.manage')||
    s.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',me.id,pack.id))
}
function mutable(s:Store,id:string,me:User){
  const pack=s.one<Pack>('SELECT * FROM packs WHERE id=?',id)
  check(pack,'Набор не найден.',404)
  if(pack.ownerId!==me.id||!me.permissions.includes('packs.create'))permit(me,'packs.manage')
  if(pack.official)permit(me,'packs.official')
  return pack
}
async function validImage(path:string,kind:string){
  try{
    const img=sharp(path,{limitInputPixels:16777216,animated:true})
    const meta=await img.metadata()
    const max=kind==='emoji'?128:512
    const frames=meta.pages||1
    const height=meta.pageHeight??meta.height
    check(['png','webp','heif'].includes(meta.format)&&meta.width<=max&&height<=max&&frames<=120&&
      meta.width*height*frames<=16777216)
    await img.stats()
  }catch{check(false,'Проверьте изображение и размер. Используйте конвертер для подготовки стикера или эмодзи.')}
}
async function texture(raw:unknown,height:number){
  if(raw===null)return null
  check(typeof raw==='string'&&raw.startsWith('data:image/png;base64,'),'Нужно изображение PNG.')
  const data=Buffer.from(raw.slice(22),'base64')
  check(data.length<=1048576&&classify(data)==='image/png','Нужен статический PNG до 1 МБ.')
  try{
    const image=sharp(data,{limitInputPixels:4096})
    const meta=await image.metadata()
    check(meta.width===64&&meta.height===height)
    return await image.png().toBuffer()
  }catch{check(false,'Нужен корректный PNG 64 × '+height+'.')}
}
export function media(s:Store,route:Routes){
  for(const method of ['GET','HEAD'] as const)route(method,'/watermedia/',()=>new Response(method==='HEAD'?null:'WaterMedia',{headers:{
    'Content-Type':'text/plain; charset=utf-8','Content-Length':'10','Cache-Control':'no-store',
    'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'
  }}))
  route('POST','/api/game/watermedia/token',req=>{
    const game=session(s,req,'game')
    const user=s.user(game.userId)
    permit(user,'game.join')
    permit(user,'files.upload')
    permit(user,'files.share')
    const token=secret(),expires=Date.now()+10*60*1000
    s.run('DELETE FROM watermedia_tokens WHERE session=?',game.hash)
    s.run('INSERT INTO watermedia_tokens(hash,userId,session,expires) VALUES(?,?,?,?)',hash(token),user.id,game.hash,expires)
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
  route('POST','/api/look',async req=>{
    session(s,req,'web')
    const b=await json(req,4300000)
    check(typeof b.thin==='boolean')
    const skin=await texture(b.skin,64),cape=await texture(b.cape,32),wings=await texture(b.wings,32)
    const {userId}=session(s,req,'web')
    s.run('UPDATE users SET skin=?,cape=?,wings=?,thin=?,revision=revision+1 WHERE id=?',skin,cape,wings,+b.thin,userId)
    publishLookEvent(s,userId)
    return s.user(userId)
  })
  route('GET','/api/looks/:id/:part',(req,{id,part})=>{
    session(s,req)
    check(['skin','cape','wings'].includes(part))
    const row=s.one<{data:Uint8Array<ArrayBuffer>}>('SELECT '+part+' data FROM users WHERE id=?',id)
    check(row?.data,'Нет текстуры.',404)
    return new Response(row.data,{headers:{'Content-Type':'image/png'}})
  })
  route('POST','/api/files',req=>upload(s,req))
  drive(s,route)
  for(const admin of [true,false])route('GET',admin?'/api/admin/files':'/api/files',req=>{
    const me=actor(s,req,admin?'files.manage':undefined)
    if(admin)s.audit(me.id,'files.list','all')
    const rows=s.all<FileRow>(filesQuery+(admin?'':' WHERE f.ownerId=? AND f.trashedAt IS NULL')+' ORDER BY createdAt DESC',...(admin?[]:[me.id]))
    return {files:rows.map(f=>item(s,f)),used:me.used,quota:me.quota}
  })
  route('OPTIONS','/f/:key/:name',(req,{key,name})=>{
    const row=s.one<FileRow&{shareName:string|null}>('SELECT * FROM files WHERE share=?',key)
    check(row&&!row.trashedAt&&(row.shareName??row.name)===name,'Ссылка недоступна.',404)
    return new Response(null,{status:204,headers:publicMediaHeaders()})
  })
  for(const method of ['GET','HEAD'] as const){
    route(method,'/api/content/:id',(req,{id})=>{
      const me=actor(s,req)
      const row=oneFile(s,id)
      check(!row.trashedAt,'Файл недоступен.',404)
      if(me.id!==row.ownerId&&!driveAccess(s,me,row)){permit(me,'files.manage');s.audit(me.id,'file.read',id)}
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
  route('POST','/api/files/:id/share',async(req,{id})=>{
    const {enabled}=await json(req)
    check(typeof enabled==='boolean')
    const me=actor(s,req)
    const row=oneFile(s,id)
    if(row.ownerId!==me.id){permit(me,'files.manage');check(!enabled,'Создать ссылку может только владелец.',403)}
    check(!row.trashedAt,'Нельзя менять ссылку у объекта в корзине.',409)
    if(enabled&&row.ownerId===me.id)permit(me,'files.share')
    s.run('UPDATE files SET shareName=CASE WHEN ? THEN CASE WHEN share IS NULL THEN name ELSE coalesce(shareName,name) END ELSE NULL END,share=? WHERE id=?',+enabled,enabled?row.share||secret():null,id)
    if(!enabled)s.run('DELETE FROM watermedia_links WHERE fileId=?',id)
    s.audit(me.id,enabled?'file.share':'file.revoke',id)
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
    await unlink(blob(s,id)).catch(()=>console.warn('Остался файл без записи',id))
    return ok
  })
  route('GET','/api/packs',req=>{
    const me=actor(s,req,'packs.view')
    const rows=s.all<Pack>('SELECT p.*,u.name ownerName FROM packs p JOIN users u ON p.ownerId=u.id ORDER BY official DESC,p.name')
    return {packs:rows.map(p=>({...p,official:!!p.official,
      added:!!s.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',me.id,p.id),
      items:canSee(s,p,me)?s.all("SELECT id,name,'/api/items/'||id url FROM items WHERE packId=?",p.id):[]
    }))}
  })
  route('GET','/api/items/:id',(req,{id})=>{
    const me=actor(s,req,'packs.view')
    const pack=s.one<Pack&{fileId:string}>('SELECT p.*,i.fileId FROM packs p JOIN items i ON p.id=i.packId WHERE i.id=?',id)
    check(pack&&canSee(s,pack,me),'Элемент недоступен.',404)
    const row=oneFile(s,pack.fileId)
    return stream(req,blob(s,row.id),row.name,row.mime)
  })
  route('POST','/api/packs',async req=>{
    const b=await json(req)
    const me=actor(s,req,'packs.create')
    check((b.kind==='sticker'||b.kind==='emoji')&&typeof b.official==='boolean')
    if(b.official)permit(me,'packs.official')
    const id=uuid()
    s.run('INSERT INTO packs VALUES(?,?,?,?,?)',id,me.id,str(b.name,64),b.kind,+b.official)
    return {ok:true,id}
  })
  route('POST','/api/packs/:id/items',async(req,{id})=>{
    const b=await json(req)
    const me=actor(s,req)
    const p=mutable(s,id,me)
    const f=oneFile(s,str(b.fileId))
    check(f.ownerId===me.id,'Выберите свой файл.',403)
    check(!f.trashedAt,'Сначала восстановите файл из корзины.',409)
    check(f.size<=16777216&&/^image\/(png|apng|webp|avif)$/.test(f.mime),'Поддерживаются PNG, APNG, WebP и AVIF до 16 МиБ.')
    const header=Buffer.from(await Bun.file(blob(s,f.id)).slice(0,64).arrayBuffer())
    const avifSequence=f.mime==='image/avif'&&header.includes('avis')
    if(avifSequence||f.mime==='image/apng'){
      const atlas=await preparePackAnimation(s,f.id,p.kind==='emoji'?'emoji':'sticker',f.mime)
      check(statSync(atlas,{throwIfNoEntry:false})?.size, avifSequence
        ?'Не удалось прочитать AVIF. Проверьте размер, число кадров и наличие FFmpeg и FFprobe на сервере.'
        :'Не удалось прочитать APNG. Проверьте размер и число кадров.',422)
    }else await validImage(blob(s,f.id),p.kind)
    check(!oneFile(s,f.id).trashedAt,'Файл перемещен в корзину.',409)
    mutable(s,id,actor(s,req))
    s.run('INSERT INTO items VALUES(?,?,?,?)',uuid(),id,f.id,str(b.name,64))
    return ok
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
