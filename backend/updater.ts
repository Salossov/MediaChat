import {createHash,createPublicKey,randomUUID,verify,type KeyObject} from 'node:crypto'
import {createReadStream,existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs'
import {join,resolve,sep} from 'node:path'
import {check,releaseVersion,Store,type Routes} from './core'
import {stream} from './files'

export const updaterFormat='mediachat-desktop-update-v1'
export const updaterAlgorithm='ECDSA-P256-SHA256'
export const updaterFileName='MediaChat.exe'
const maxManifestBytes=64*1024
const maxArtifactBytes=256*1024*1024
const maxNotesBytes=4000
const maxClockSkewMs=5*60_000
const maxValidityMs=180*24*60*60_000
const channelPattern=/^[a-z0-9-]{1,32}$/
const hex64Pattern=/^[a-f0-9]{64}$/
const versionPattern=/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\.\d{1,5})?$/
const utcIsoPattern=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/
const base64urlPattern=/^[A-Za-z0-9_-]+$/

export type UpdaterMetadata={
  channel:string
  version:string
  minVersion?:string
  fileName:string
  size:number
  sha256:string
  url:string
  publishedAt:string
  expiresAt:string
  notes?:string
}

export type UpdaterEnvelope={
  format:string
  keyId:string
  algorithm:string
  signature:string
  metadata:UpdaterMetadata
}

type PinnedKey={
  keyId:string
  publicKey:KeyObject
}

function decodeBase64Url(value:unknown,expectedLength?:number):Buffer{
  check(typeof value==='string'&&base64urlPattern.test(value)&&value.length%4!==1,'Некорректный base64url в метаданных обновления.',503)
  const buf=Buffer.from(value,'base64url')
  check(buf.toString('base64url')===value,'Неканоничный base64url в метаданных обновления.',503)
  check(expectedLength===undefined||buf.length===expectedLength,'Некорректная длина подписи или ключа.',503)
  return buf
}

export function computeUpdaterKeyId(x:string,y:string){
  decodeBase64Url(x,32)
  decodeBase64Url(y,32)
  return createHash('sha256').update('ecdsa-p256:'+x+':'+y,'utf8').digest('hex')
}

export function canonicalUpdaterPayload(metadata:UpdaterMetadata,keyId:string){
  const notesEncoded=Buffer.from(metadata.notes??'','utf8').toString('base64url')
  const text=[
    updaterFormat,
    'channel='+metadata.channel,
    'version='+metadata.version,
    'minVersion='+(metadata.minVersion??''),
    'keyId='+keyId,
    'fileName='+metadata.fileName,
    'size='+String(metadata.size),
    'sha256='+metadata.sha256,
    'url='+metadata.url,
    'publishedAt='+metadata.publishedAt,
    'expiresAt='+metadata.expiresAt,
    'notes='+notesEncoded
  ].join('\n')
  return Buffer.from(text,'utf8')
}

export function loadPinnedKey(raw:string|undefined):PinnedKey|null{
  if(!raw||!raw.trim())return null
  try{
    const trimmed=raw.trim()
    let publicKey:KeyObject
    if(trimmed.startsWith('{')){
      const parsed=JSON.parse(trimmed) as {kty?:string,crv?:string,x?:string,y?:string,d?:string}
      if(parsed.kty!=='EC'||parsed.crv!=='P-256'||typeof parsed.x!=='string'||typeof parsed.y!=='string'||parsed.d!==undefined)
        return null
      publicKey=createPublicKey({key:{kty:'EC',crv:'P-256',x:parsed.x,y:parsed.y},format:'jwk'})
    }else{
      publicKey=createPublicKey(trimmed)
      if(publicKey.asymmetricKeyType!=='ec'||publicKey.asymmetricKeyDetails?.namedCurve!=='prime256v1')
        return null
    }
    const jwk=publicKey.export({format:'jwk'}) as {x?:string,y?:string}
    if(typeof jwk.x!=='string'||typeof jwk.y!=='string')return null
    return {keyId:computeUpdaterKeyId(jwk.x,jwk.y),publicKey}
  }catch{
    return null
  }
}

function parseUtcIso(value:unknown){
  check(typeof value==='string'&&utcIsoPattern.test(value),'Некорректная дата в метаданных обновления.',503)
  const time=Date.parse(value)
  check(Number.isFinite(time),'Не удалось разобрать дату в метаданных обновления.',503)
  const date=value.slice(0,10)
  check(new Date(time).toISOString().slice(0,10)===date,'Недопустимая календарная дата в метаданных обновления.',503)
  return time
}

export function verifyEnvelope(raw:Buffer,pinned:PinnedKey,expectedChannel:string,nowMs:number):UpdaterEnvelope{
  check(raw.length>0&&raw.length<=maxManifestBytes,'Некорректный размер файла метаданных обновления.',503)
  let envelope:UpdaterEnvelope
  try{envelope=JSON.parse(raw.toString('utf8')) as UpdaterEnvelope}
  catch{check(false,'Некорректный JSON метаданных обновления.',503)}
  check(envelope&&typeof envelope==='object'&&envelope.metadata&&typeof envelope.metadata==='object',
    'Пустые метаданные обновления.',503)
  check(envelope.format===updaterFormat,'Неподдерживаемый формат метаданных обновления.',503)
  check(envelope.algorithm===updaterAlgorithm,'Неподдерживаемый алгоритм подписи обновления.',503)
  check(typeof envelope.keyId==='string'&&hex64Pattern.test(envelope.keyId)&&envelope.keyId===pinned.keyId,
    'Ключ подписи обновления не совпадает с доверенным.',503)
  const sig=decodeBase64Url(envelope.signature,64)
  const meta=envelope.metadata
  check(meta.channel===expectedChannel,'Канал в метаданных обновления не совпадает с настроенным.',503)
  check(typeof meta.version==='string'&&versionPattern.test(meta.version),'Некорректная версия обновления.',503)
  check(meta.minVersion===undefined||meta.minVersion===''||(typeof meta.minVersion==='string'&&versionPattern.test(meta.minVersion)),
    'Некорректная минимальная версия обновления.',503)
  check(meta.fileName===updaterFileName,'Недопустимое имя файла обновления.',503)
  check(typeof meta.size==='number'&&Number.isSafeInteger(meta.size)&&meta.size>0&&meta.size<=maxArtifactBytes,
    'Некорректный размер файла обновления.',503)
  check(typeof meta.sha256==='string'&&hex64Pattern.test(meta.sha256),'Некорректный SHA-256 обновления.',503)
  check(meta.url==='/api/updater/files/'+meta.sha256,'Некорректная ссылка загрузки обновления.',503)
  if(meta.notes!==undefined){
    check(typeof meta.notes==='string'&&Buffer.byteLength(meta.notes,'utf8')<=maxNotesBytes&&
      !/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(meta.notes),'Некорректное описание изменений.',503)
  }
  const published=parseUtcIso(meta.publishedAt)
  const expires=parseUtcIso(meta.expiresAt)
  check(expires>published&&expires-published<=maxValidityMs,'Некорректный срок действия метаданных обновления.',503)
  check(published<=nowMs+maxClockSkewMs,'Дата публикации обновления находится в будущем.',503)
  check(expires>nowMs,'Срок действия метаданных обновления истек.',503)
  const payload=canonicalUpdaterPayload(meta,envelope.keyId)
  const valid=verify('sha256',payload,{key:pinned.publicKey,dsaEncoding:'ieee-p1363'},sig)
  check(valid,'Подпись метаданных обновления не прошла проверку.',503)
  return envelope
}

export function readRegularFile(path:string,maxBytes:number){
  const info=lstatSync(path,{throwIfNoEntry:false})
  check(info&&info.isFile()&&!info.isSymbolicLink()&&info.size>0&&info.size<=maxBytes,
    'Обновление приложения еще не опубликовано.',503)
  return readFileSync(path)
}

function compareVersion(a:string,b:string){
  const left=a.split('.').map(Number),right=b.split('.').map(Number)
  for(let i=0;i<4;i++){
    const diff=(left[i]||0)-(right[i]||0)
    if(diff)return diff
  }
  return 0
}

function install(file:string,content:Buffer){
  const tmp=file+'.'+randomUUID()+'.tmp'
  try{
    writeFileSync(tmp,content,{flag:'wx'})
    renameSync(tmp,file)
  }finally{if(existsSync(tmp))unlinkSync(tmp)}
}

export function installUpdate(dir:string,key:PinnedKey,channel:string,raw:Buffer,bytes:Buffer){
  const {metadata:meta}=verifyEnvelope(raw,key,channel,Date.now())
  check(bytes.length===meta.size&&createHash('sha256').update(bytes).digest('hex')===meta.sha256,
    'Release EXE does not match signed manifest',503)
  const files=join(dir,'files'),manifest=join(dir,'manifest.json')
  mkdirSync(files,{recursive:true})
  check(lstatSync(files).isDirectory()&&lstatSync(dir).isDirectory(),'Invalid update directory',503)
  if(existsSync(manifest)){
    const old=JSON.parse(readRegularFile(manifest,maxManifestBytes).toString('utf8')).metadata
    const diff=compareVersion(meta.version,old.version)
    check(diff>=0&&(diff!==0||old.sha256===meta.sha256)&&Date.parse(meta.publishedAt)>=Date.parse(old.publishedAt),
      'Refusing an older or conflicting release',503)
  }
  install(join(files,meta.sha256+'.exe'),bytes)
  install(manifest,raw)
}

type Download=(url:string,limit:number)=>Promise<Buffer>
async function download(url:string,limit:number){
  const response=await fetch(url,{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'MediaChat/'+releaseVersion}})
  if(!response.ok||!response.body||Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel()
    throw Error('Release download failed: '+response.status)
  }
  const chunks:Uint8Array[]=[]
  let total=0
  for await(const chunk of response.body){
    total+=chunk.byteLength
    check(total<=limit,'Release download exceeds size limit',503)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,total)
}

export function updater(s:Store,route:Routes,fetchAsset:Download=download){
  const baseDir=resolve(process.env.MEDIA_CHAT_UPDATER_DIR||join(s.config.dir,'updater'))
  const channel=(process.env.MEDIA_CHAT_UPDATER_CHANNEL||'stable').trim()
  const rawPublicKey=process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY
  const hashCache=new Map<string,{key:string,sha256:string}>()
  const github=channel==='stable'&&!process.env.MEDIA_CHAT_UPDATER_DIR&&process.env.MEDIA_CHAT_UPDATER_SOURCE!=='local'
  let pending:Promise<void>|undefined,nextCheck=0

  async function sync(){
    const pinned=loadPinnedKey(rawPublicKey)
    check(pinned,'Доверенный ключ обновлений не настроен.',503)
    const releases='https://github.com/Salossov/MediaChat/releases/'
    const raw=await fetchAsset(releases+'latest/download/manifest.json',maxManifestBytes)
    const {metadata:meta}=verifyEnvelope(raw,pinned,channel,Date.now())
    check(compareVersion(meta.version,releaseVersion)>=0,'Release predates this server',503)
    const manifest=join(baseDir,'manifest.json')
    if(existsSync(manifest)&&readRegularFile(manifest,maxManifestBytes).equals(raw)){
      const path=join(baseDir,'files',meta.sha256+'.exe')
      if(existsSync(path)&&createHash('sha256').update(readRegularFile(path,meta.size)).digest('hex')===meta.sha256)return
    }
    const bytes=await fetchAsset(releases+'download/v'+meta.version+'/'+updaterFileName,meta.size)
    installUpdate(baseDir,pinned,channel,raw,bytes)
  }

  function refresh(){
    if(pending)return pending
    if(!github||Date.now()<nextCheck)return
    pending=sync().then(()=>{nextCheck=Date.now()+5*60_000},error=>{
      nextCheck=Date.now()+60_000
      console.warn('MediaChat release sync:',error instanceof Error?error.message:'failed')
    }).finally(()=>{pending=undefined})
    return pending
  }

  function loadVerified():UpdaterEnvelope{
    const pinned=loadPinnedKey(rawPublicKey)
    check(pinned,'Доверенный ключ обновлений не настроен.',503)
    check(channelPattern.test(channel),'Некорректный канал обновлений.',503)
    const manifestPath=join(baseDir,'manifest.json')
    const raw=readRegularFile(manifestPath,maxManifestBytes)
    return verifyEnvelope(raw,pinned,channel,Date.now())
  }

  route('GET','/api/updater/manifest',()=>refresh()?.then(loadVerified)??loadVerified())

  async function serve(req:Request,digest:string){
    check(hex64Pattern.test(digest),'Некорректный идентификатор файла обновления.',400)
    const envelope=loadVerified()
    check(envelope.metadata.sha256===digest,'Файл обновления недоступен или заменен.',404)
    const filesRoot=join(baseDir,'files')
    const filePath=join(filesRoot,digest+'.exe')
    const info=lstatSync(filePath,{throwIfNoEntry:false})
    check(info&&info.isFile()&&!info.isSymbolicLink(),'Файл обновления недоступен.',404)
    const realRoot=realpathSync(filesRoot)
    const realFile=realpathSync(filePath)
    const prefix=realRoot.endsWith(sep)?realRoot:realRoot+sep
    check(realFile.startsWith(prefix),'Недопустимый путь файла обновления.',403)
    const current=statSync(realFile)
    check(current.size===envelope.metadata.size,'Размер файла обновления не совпадает с метаданными.',503)
    const cacheKey=[current.mtimeMs,current.ctimeMs,current.size].join('/')
    const cached=hashCache.get(realFile)
    let sha256=cached?.key===cacheKey?cached.sha256:undefined
    if(!sha256){
      const hasher=createHash('sha256')
      for await(const chunk of createReadStream(realFile))hasher.update(chunk)
      sha256=hasher.digest('hex')
      hashCache.set(realFile,{key:cacheKey,sha256})
    }
    check(sha256===envelope.metadata.sha256,'SHA-256 файла обновления не совпадает с метаданными.',503)
    return stream(req,realFile,updaterFileName,'application/octet-stream')
  }
  route('GET','/api/updater/files/:digest',(req,{digest})=>serve(req,digest))
  route('GET','/download/MediaChat.exe',async req=>{
    await refresh()
    if(existsSync(join(baseDir,'manifest.json'))){
      const {metadata}=loadVerified()
      if(compareVersion(metadata.version,releaseVersion)>=0)return serve(req,metadata.sha256)
    }
    return stream(req,s.config.exe,updaterFileName,'application/octet-stream')
  })
}
