import {createHash} from 'node:crypto'
import {createReadStream,existsSync,mkdirSync,readdirSync,readFileSync,renameSync,statSync,unlinkSync,writeFileSync,type Dirent} from 'node:fs'
import {open} from 'node:fs/promises'
import {basename,join} from 'node:path'
import {actor,check,json,now,Problem,session,type Routes,type Store} from './core'
import {validatePackDependencies} from './pack-dependencies'
import {outboundFetch} from './outbound-proxy'
import {
  isApprovedPackPrefix,
  isMediaChatJarPath,
  isSafePackFolderName,
  kindForPackPath,
  MEDIA_CHAT_JAR_NAME,
  MEDIA_CHAT_JAR_PATH,
  normalizePackPath,
  parseLooseResourcepackEntry,
  safePackPath,
  stripInstancePrefix,
  type PackKind,
} from './pack-paths'
import {withArchiveFile,writeZipToFile,type ArchiveFile} from './pack-zip'
import {
  applyItemVersion,
  applyPackwizDescriptor,
  extractPackwizDescriptors,
  getEnrichmentStatus,
  listItemVersions,
  registerPlatformStore,
  runPlatformEnrichment,
  sanitizePlatformText,
  schedulePlatformEnrichment,
  type CurseForgeMeta,
  type PackwizDescriptor,
  type PlatformDeps,
  type PlatformIdentity,
  type PlatformProvider,
} from './pack-platform'
import {resizeRemoteModIcon,type ModPresentation} from './pack-presentation'

const MAX_FILE=512*1024*1024
const MAX_ARCHIVE=2*1024**3
const MAX_UNCOMPRESSED=4*1024**3
const MAX_TOTAL_PACK=4*1024**3
const MAX_ITEMS=16384
const MAX_ARCHIVE_ENTRIES=25000
const MAX_RESOURCEPACK_ENTRIES=5000
const MAX_NOTE=240
const MAX_PACK_NAME=80
const MODRINTH_API='https://api.modrinth.com/v2'
const MODRINTH_UA='MediaChat/0.1'
const HASH_BATCH=100
const TARGET_GAME='1.21.1'
const TARGET_LOADER='neoforge'
export const DEFAULT_NEOFORGE_VERSION='21.1.268'
const isNeoForgeVersion=(value:unknown):value is string=>typeof value==='string'&&/^21\.1\.(?:0|[1-9]\d{0,4})(?:-beta)?$/.test(value)
const recommendedNeoForge=(value:unknown)=>isNeoForgeVersion(value)?value:DEFAULT_NEOFORGE_VERSION

async function applyDiskDescriptor(item:Item,descriptor:PackwizDescriptor|undefined,path:string){
  if(!descriptor)return
  let sha1:string|undefined
  if(descriptor.hashFormat==='sha1'||descriptor.curseforge&&descriptor.hashFormat&&descriptor.hashFormat!=='md5'){
    const hash=createHash('sha1')
    for await(const chunk of createReadStream(path))hash.update(chunk)
    sha1=hash.digest('hex')
  }
  applyPackwizDescriptor(item,descriptor,{sha1})
}

type Kind='mod'|'config'|'resourcepack'|'shader'
export type ReleaseChannel='stable'|'test'
type UpdateInfo={versionId:string,version:string,sha512:string,downloadUrl:string}
type GroupLabel={id:string,name:string}
type OptionalGroup=GroupLabel&{modIds:string[]}
type Item={
  id:string
  path:string
  name:string
  filename:string
  title?:string
  version?:string
  iconUrl?:string
  kind:Kind
  source:'upload'|'modrinth'|'manual'
  sourceUrl?:string
  modrinthUrl?:string
  projectId?:string
  versionId?:string
  platform?:PlatformProvider
  platformMatch?:PlatformIdentity
  curseforge?:CurseForgeMeta
  sha256:string
  sha512:string
  size:number
  updatedAt:string
  updateAvailable?:UpdateInfo
  url:string
}
type PublishedItem=Item&{
  optionalGroup?:GroupLabel
  requires?:string[]
}
type State={
  revision:number
  publishedRevision:number
  publishedVersion:string|null
  name?:string
  neoForgeVersion?:string
  items:Item[]
  published:PublishedItem[]
  optionalGroups?:OptionalGroup[]
}
type ModrinthFile={
  hashes?:{sha1?:string,sha512?:string}
  url?:string
  filename?:string
  primary?:boolean
  size?:number
  file_type?:string|null
}
type ModrinthVersion={
  id?:string
  project_id?:string
  version_number?:string
  date_published?:string
  game_versions?:string[]
  loaders?:string[]
  version_type?:string
  status?:string
  files?:ModrinthFile[]
}
type MrpackFile={
  path?:string
  downloads?:string[]
  hashes?:Record<string,string>
  env?:{client?:string,server?:string}
  fileSize?:number
}
type MrpackIndex={
  name?:string
  dependencies?:Record<string,string>
  files?:MrpackFile[]
  game?:string
  formatVersion?:number
}
type ExactMatch={projectId:string,versionId:string,url:string,sha512:string}
type ResolvedUpdate={versionId:string,version:string,sha512:string,downloadUrl:string,projectId?:string}
type ReleaseRow={
  id:string
  channel:ReleaseChannel
  version:string
  packName:string|null
  neoForgeVersion:string|null
  revision:number
  manifest:string
  note:string
  seq:number
  createdAt:string
  createdBy:string|null
}
type ReleaseMetaRow=Omit<ReleaseRow,'manifest'>&{
  itemCount:number
  totalSize:number
}
type ReleaseSummary={
  id:string
  channel:ReleaseChannel
  channels:ReleaseChannel[]
  version:string
  name:string|null
  neoForgeVersion:string
  revision:number
  note:string
  fileCount:number
  totalSize:number
  createdAt:string
  createdBy:string|null
  createdByName:string|null
  active:boolean
  promotedAt:string|null
  promotedByName:string|null
  installedCount:number
}
type ChannelSummary={
  channel:ReleaseChannel
  activeReleaseId:string|null
  version:string|null
  name:string|null
  neoForgeVersion:string|null
  revision:number|null
  fileCount:number
  totalSize:number
  note:string
  updatedAt:string|null
  updatedBy:string|null
  updatedByName:string|null
  isCurrentDraft:boolean
  installedCount:number
}
type ReleaseDiffChange='added'|'removed'|'changed'
type ReleaseDiffEntry={
  path:string
  kind:Kind
  change:ReleaseDiffChange
  title?:string
  version?:string
  oldSha256?:string
  newSha256?:string
  oldSize?:number
  newSize?:number
  oldVersion?:string
  newVersion?:string
  oldTitle?:string
  newTitle?:string
}
type ChannelAccessEntry={
  userId:string
  name:string
  email:string
  linked:boolean
  channel:ReleaseChannel
  updatedAt:string
  updatedBy:string|null
}

const isSha1=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{40}$/i.test(value)
const isSha256=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const isSha512=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{128}$/i.test(value)
const digest=(bytes:Uint8Array,algorithm:'sha1'|'sha256'|'sha512')=>createHash(algorithm).update(bytes).digest('hex')
const base=(s:Store)=>join(s.config.dir,'pack-build')
const filesDir=(s:Store)=>join(base(s),'files')
const statePath=(s:Store)=>join(base(s),'state.json')
const isMediaChatJar=isMediaChatJarPath
const isLegacyMediaChatJar=(path:string)=>normalizePackPath(path).toLowerCase()===MEDIA_CHAT_JAR_PATH.toLowerCase()
const isUuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
const validGroupName=(value:unknown):value is string=>typeof value==='string'&&value.length<=80&&value.trim().length>0&&!/[\x00-\x1f\x7f]/.test(value)
const approvedPrefix=isApprovedPackPrefix

function readState(s:Store):State{
  const file=statePath(s)
  if(!existsSync(file))return {revision:0,publishedRevision:0,publishedVersion:null,items:[],published:[]}
  try{return JSON.parse(readFileSync(file,'utf8')) as State}catch{throw new Problem(503,'Состояние сборки повреждено.')}
}
function saveState(s:Store,state:State){
  mkdirSync(base(s),{recursive:true})
  const tmp=statePath(s)+'.tmp-'+crypto.randomUUID()
  writeFileSync(tmp,JSON.stringify(state),{flag:'wx'})
  renameSync(tmp,statePath(s))
}
const kindFor=(path:string):Kind=>kindForPackPath(path) as PackKind
const safePath=(value:string,kind:Kind)=>safePackPath(value,kind)
function commitBlobFile(s:Store,tmpPath:string,sha256:string){
  const dir=filesDir(s);mkdirSync(dir,{recursive:true})
  const target=join(dir,sha256)
  if(existsSync(target)){
    try{unlinkSync(tmpPath)}catch{}
    return target
  }
  try{renameSync(tmpPath,target)}catch(error){
    try{unlinkSync(tmpPath)}catch{}
    if(!existsSync(target))throw error
  }
  return target
}
function makeItemFromMeta(path:string,meta:{size:number,sha256:string,sha512:string},source:Item['source']='upload',extra:Partial<Item>={}):Item{
  const kind=kindFor(path),filename=basename(path)
  return {id:crypto.randomUUID(),path,name:filename,filename,kind,source,sha256:meta.sha256,sha512:meta.sha512,size:meta.size,updatedAt:now(),url:'/api/pack/files/'+meta.sha256,...extra}
}
async function stageStreamToFile(stream:ReadableStream<Uint8Array>,destPath:string,maxBytes:number,expectedBytes?:number):Promise<number>{
  const handle=await open(destPath,'wx')
  const reader=stream.getReader()
  let written=0
  try{
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(!value||!value.byteLength)continue
      written+=value.byteLength
      if(written>maxBytes||(expectedBytes!==undefined&&written>expectedBytes)){
        await reader.cancel().catch(()=>{})
        throw new Problem(written>maxBytes?413:400,written>maxBytes?'Нужен ZIP или mrpack размером до 2 ГиБ.':'Размер тела запроса не совпадает с Content-Length.')
      }
      let offset=0
      while(offset<value.byteLength){
        const {bytesWritten}=await handle.write(value,offset,value.byteLength-offset)
        check(bytesWritten>0,'Не удалось записать временный файл архива.',500)
        offset+=bytesWritten
      }
    }
    if(expectedBytes!==undefined&&written!==expectedBytes){
      throw new Problem(400,'Размер тела запроса не совпадает с Content-Length.')
    }
    return written
  }finally{
    await handle.close().catch(()=>{})
  }
}
function parseMmcPackNeoForge(text:string):string|undefined{
  let parsed:unknown
  try{parsed=JSON.parse(text)}catch{return undefined}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return undefined
  const components=(parsed as {components?:unknown}).components
  if(!Array.isArray(components))return undefined
  let mcVersion:string|undefined
  let neoForgeVersion:string|undefined
  let otherLoader:string|undefined
  for(const comp of components){
    if(!comp||typeof comp!=='object'||Array.isArray(comp))continue
    const {uid,version}=comp as {uid?:unknown,version?:unknown}
    if(typeof uid!=='string'||typeof version!=='string')continue
    if(uid==='net.minecraft')mcVersion=version.trim()
    else if(uid==='net.neoforged')neoForgeVersion=version.trim()
    else if(uid==='net.fabricmc.fabric-loader'||uid==='org.quiltmc.quilt-loader'||uid==='net.minecraftforge')otherLoader=uid
  }
  if(mcVersion)check(mcVersion===TARGET_GAME,'Сборка должна быть для Minecraft '+TARGET_GAME+'.',422)
  if(otherLoader)throw new Problem(422,'Поддерживается только загрузчик NeoForge.')
  if(mcVersion&&!neoForgeVersion)throw new Problem(422,'В mmc-pack.json не найден NeoForge.')
  return isNeoForgeVersion(neoForgeVersion)?neoForgeVersion:undefined
}
function writeBlob(s:Store,bytes:Uint8Array,sha256:string){
  const dir=filesDir(s);mkdirSync(dir,{recursive:true})
  const target=join(dir,sha256)
  if(!existsSync(target)){
    const tmp=target+'.tmp-'+crypto.randomUUID()
    writeFileSync(tmp,bytes,{flag:'wx'})
    try{renameSync(tmp,target)}catch(error){
      try{unlinkSync(tmp)}catch{}
      if(!existsSync(target))throw error
    }
  }
  return target
}
function makeItem(s:Store,path:string,bytes:Uint8Array,source:Item['source']='upload',extra:Partial<Item>={}):Item{
  const kind=kindFor(path),sha256=digest(bytes,'sha256'),sha512=digest(bytes,'sha512'),filename=basename(path)
  writeBlob(s,bytes,sha256)
  return {id:crypto.randomUUID(),path,name:filename,filename,kind,source,sha256,sha512,size:bytes.byteLength,updatedAt:now(),url:'/api/pack/files/'+sha256,...extra}
}
function put(state:State,item:Item){
  const samePath=(old:Item)=>old.path.toLowerCase()===item.path.toLowerCase()
  const previous=state.items.find(samePath)
  check(state.items.length<MAX_ITEMS||previous,'В сборке слишком много файлов.',413)
  check(!isMediaChatJar(item.path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)
  const kept=state.items.filter(old=>!samePath(old))
  const total=kept.reduce((size,old)=>size+old.size,0)+item.size
  check(total<=MAX_TOTAL_PACK,'Общий размер сборки не должен превышать 4 ГиБ.',413)
  if(previous&&state.optionalGroups?.some(group=>group.modIds.includes(previous.id)))item.id=previous.id
  state.items=[...kept,item];state.revision++
}
function parseOptionalGroups(input:unknown,items:Item[]):OptionalGroup[]{
  check(Array.isArray(input)&&input.length<=MAX_ITEMS,'Некорректный список необязательных групп.')
  const liveMods=new Set(items.filter(item=>item.kind==='mod'&&!isMediaChatJar(item.path)).map(item=>item.id))
  const ids=new Set<string>(),names=new Set<string>(),assigned=new Set<string>()
  return input.map((group:unknown)=>{
    check(group&&typeof group==='object'&&!Array.isArray(group),'Некорректная необязательная группа.')
    const {id:rawId,name:rawName,modIds}=group as Record<string,unknown>
    check(isUuid(rawId)&&validGroupName(rawName)&&Array.isArray(modIds)&&modIds.length<=liveMods.size,'Укажите UUID группы, название до 80 символов и список модов.')
    const id=rawId.toLowerCase(),name=rawName.trim(),nameKey=name.toLowerCase()
    check(!ids.has(id),'UUID необязательной группы должен быть уникальным.')
    check(!names.has(nameKey),'Название необязательной группы должно быть уникальным.')
    ids.add(id);names.add(nameKey)
    const members=modIds.map((modId:unknown)=>{
      check(typeof modId==='string'&&liveMods.has(modId),'В группе «'+name+'» указан недоступный мод черновика.')
      check(!assigned.has(modId),'Мод может быть указан только один раз в необязательных группах.')
      assigned.add(modId)
      return modId
    })
    return {id,name,modIds:members}
  })
}
function modrinthUrl(value:string):URL{
  let url:URL
  try{url=new URL(value)}catch{throw new Problem(400,'Некорректная ссылка Modrinth.')}
  check(
    url.protocol==='https:'&&
    url.hostname==='cdn.modrinth.com'&&
    url.port===''&&
    !url.username&&
    !url.password&&
    !url.search&&
    !url.hash&&
    !url.pathname.includes('\\')&&
    !/%2f|%5c|%2e/i.test(url.pathname)&&
    !url.pathname.split('/').some(part=>part==='..'||part==='.'),
    'Разрешены только канонические HTTPS ссылки cdn.modrinth.com.',
    400,
  )
  return url
}
function tryModrinthUrl(value:unknown):URL|null{
  if(typeof value!=='string'||!value)return null
  try{return modrinthUrl(value)}catch{return null}
}
function urlFilename(url:URL){
  const raw=basename(url.pathname)
  try{return decodeURIComponent(raw)}catch{return raw}
}
async function readResponseBytes(response:Response,maxBytes:number):Promise<Uint8Array>{
  if(!response.body)return new Uint8Array(await response.arrayBuffer())
  const reader=response.body.getReader()
  const chunks:Uint8Array[]=[]
  let total=0
  while(true){
    const {done,value}=await reader.read()
    if(done)break
    total+=value.byteLength
    if(total>maxBytes){
      await reader.cancel().catch(()=>{})
      throw new Problem(413,'Файл Modrinth превышает лимит.')
    }
    chunks.push(value)
  }
  const merged=new Uint8Array(total)
  let offset=0
  for(const chunk of chunks){merged.set(chunk,offset);offset+=chunk.byteLength}
  return merged
}
export function modrinthIconUrl(raw:unknown){
  const parsed=tryModrinthUrl(raw)
  return parsed&&/^\/data\/[a-z\d_-]{1,128}\/[a-z\d_.-]{1,200}\.(?:png|jpe?g|webp|gif|avif)$/i.test(parsed.pathname)?parsed:null
}
export async function fetchModrinthIcon(url:URL){
  const maximum=512*1024
  try{
    const response=await outboundFetch('modrinth',url,{signal:AbortSignal.timeout(7000),headers:{'user-agent':MODRINTH_UA}})
    const declared=Number(response.headers.get('content-length')||0)
    if(!response.ok||declared>maximum){
      await response.body?.cancel()
      return
    }
    return await resizeRemoteModIcon(await readResponseBytes(response,maximum))
  }catch{return undefined}
}
export function packIconResponse(icon:Uint8Array<ArrayBuffer>){
  return new Response(icon,{headers:{'Content-Type':'image/png','Cache-Control':'private, max-age=300','X-Content-Type-Options':'nosniff'}})
}
async function downloadModrinth(url:string,expectedSha512?:string,expectedSha1?:string){
  const parsed=modrinthUrl(url)
  if(expectedSha512!==undefined)check(isSha512(expectedSha512),'Некорректный хеш SHA-512 Modrinth.',422)
  if(expectedSha1!==undefined)check(isSha1(expectedSha1),'Некорректный хеш SHA-1 Modrinth.',422)
  const response=await outboundFetch('modrinth',parsed,{signal:AbortSignal.timeout(30000),headers:{'user-agent':MODRINTH_UA}})
  check(response.ok,'Не удалось скачать файл с Modrinth.',502)
  const declared=Number(response.headers.get('content-length')||0)
  check(!declared||(Number.isSafeInteger(declared)&&declared>0&&declared<=MAX_FILE),'Файл Modrinth превышает лимит.',413)
  const bytes=await readResponseBytes(response,MAX_FILE)
  check(bytes.length>0&&bytes.length<=MAX_FILE,'Файл Modrinth превышает лимит.',413)
  if(expectedSha512!==undefined)check(digest(bytes,'sha512')===expectedSha512.toLowerCase(),'Хеш SHA-512 Modrinth не совпадает.',422)
  if(expectedSha1!==undefined)check(digest(bytes,'sha1')===expectedSha1.toLowerCase(),'Хеш SHA-1 Modrinth не совпадает.',422)
  return {bytes,url:parsed.href}
}
function isCompatibleVersion(version:ModrinthVersion,requireListed=true){
  if(!version||typeof version!=='object')return false
  if(typeof version.id!=='string'||!version.id)return false
  if(typeof version.version_number!=='string'||!version.version_number)return false
  if(!Array.isArray(version.game_versions)||!version.game_versions.includes(TARGET_GAME))return false
  if(!Array.isArray(version.loaders)||!version.loaders.includes(TARGET_LOADER))return false
  if(requireListed&&version.status!==undefined&&version.status!=='listed')return false
  return true
}
function fileNameFor(file:ModrinthFile,parsed:URL){
  return typeof file.filename==='string'&&file.filename?file.filename:urlFilename(parsed)
}
function isSecondaryArtifact(name:string){
  return /-(sources|javadoc|dev|api)\.jar$/i.test(name)
}
function pickPrimaryJar(version:ModrinthVersion):{url:string,sha512:string,filename:string}|null{
  if(!Array.isArray(version.files)||!version.files.length)return null
  const valid:Array<{url:string,sha512:string,filename:string,primary:boolean}>=[]
  for(const file of version.files){
    if(!file||typeof file!=='object')continue
    const parsed=tryModrinthUrl(file.url)
    const sha512=file.hashes?.sha512
    if(!parsed||!isSha512(sha512))continue
    const filename=fileNameFor(file,parsed)
    if(!filename.toLowerCase().endsWith('.jar'))continue
    valid.push({url:parsed.href,sha512:sha512.toLowerCase(),filename,primary:file.primary===true})
  }
  if(!valid.length)return null
  const primary=valid.find(entry=>entry.primary)
  if(primary)return primary
  return valid.find(entry=>!isSecondaryArtifact(entry.filename))||null
}
function matchExactJar(version:ModrinthVersion,expectedSha512:string):ExactMatch|null{
  if(!version||typeof version!=='object')return null
  if(typeof version.project_id!=='string'||!version.project_id)return null
  if(typeof version.id!=='string'||!version.id)return null
  if(!Array.isArray(version.files)||!version.files.length)return null
  const wanted=expectedSha512.toLowerCase()
  for(const file of version.files){
    if(!file||typeof file!=='object')continue
    const sha512=file.hashes?.sha512
    if(!isSha512(sha512)||sha512.toLowerCase()!==wanted)continue
    const parsed=tryModrinthUrl(file.url)
    if(!parsed)continue
    const filename=fileNameFor(file,parsed)
    if(!filename.toLowerCase().endsWith('.jar'))continue
    return {projectId:version.project_id,versionId:version.id,url:parsed.href,sha512:wanted}
  }
  return null
}
function sortVersionsNewest(versions:ModrinthVersion[]){
  return versions
    .map((version,index)=>({version,index,time:typeof version.date_published==='string'?Date.parse(version.date_published)||0:0}))
    .sort((a,b)=>(b.time-a.time)||(a.index-b.index))
    .map(entry=>entry.version)
}
function toUpdateCandidate(version:ModrinthVersion):ResolvedUpdate|null{
  if(!isCompatibleVersion(version,true))return null
  const jar=pickPrimaryJar(version)
  if(!jar)return null
  return {
    versionId:version.id!,
    version:version.version_number!,
    sha512:jar.sha512,
    downloadUrl:jar.url,
    projectId:typeof version.project_id==='string'&&version.project_id?version.project_id:undefined,
  }
}
function isStaleOrInvalidUpdate(item:Item){
  const update=item.updateAvailable
  if(!update)return false
  if(item.versionId&&update.versionId===item.versionId)return true
  if(!isSha512(update.sha512)||update.sha512.toLowerCase()===item.sha512.toLowerCase())return true
  return !tryModrinthUrl(update.downloadUrl)
}
function batchArray<T>(values:T[],size:number):T[][]{
  const batches:T[][]=[]
  for(let i=0;i<values.length;i+=size)batches.push(values.slice(i,i+size))
  return batches
}
async function modrinthPostJson<T>(endpoint:string,payload:unknown):Promise<T|null>{
  try{
    const response=await outboundFetch('modrinth',MODRINTH_API+endpoint,{
      method:'POST',
      signal:AbortSignal.timeout(15000),
      redirect:'error',
      headers:{'content-type':'application/json','user-agent':MODRINTH_UA},
      body:JSON.stringify(payload),
    })
    if(!response.ok)return null
    const data=await response.json()
    return data&&typeof data==='object'&&!Array.isArray(data)?data as T:null
  }catch{
    return null
  }
}
async function fetchProjectVersions(projectId:string):Promise<ModrinthVersion[]|null>{
  try{
    const response=await outboundFetch('modrinth',
      MODRINTH_API+'/project/'+encodeURIComponent(projectId)+'/version?'+
        new URLSearchParams({game_versions:JSON.stringify([TARGET_GAME]),loaders:JSON.stringify([TARGET_LOADER])}),
      {signal:AbortSignal.timeout(10000),redirect:'error',headers:{'user-agent':MODRINTH_UA}},
    )
    if(!response.ok)return null
    const data=await response.json()
    return Array.isArray(data)?data as ModrinthVersion[]:null
  }catch{
    return null
  }
}
const stripUpdate=<T extends Item>({updateAvailable:_u,...item}:T)=>item
const isChannel=(value:unknown):value is ReleaseChannel=>value==='stable'||value==='test'
type SqlParam=string|number|bigint|boolean|null|Uint8Array
function dbOne<T>(s:Store,sql:string,...params:SqlParam[]):T|null{
  if('prepare' in s.db&&typeof s.db.prepare==='function'){
    const stmt=s.db.prepare(sql)
    try{return stmt.get(...params) as T|null}finally{stmt.finalize()}
  }
  return s.one<T>(sql,...params)
}
function dbAll<T>(s:Store,sql:string,...params:SqlParam[]):T[]{
  if('prepare' in s.db&&typeof s.db.prepare==='function'){
    const stmt=s.db.prepare(sql)
    try{return stmt.all(...params) as T[]}finally{stmt.finalize()}
  }
  return s.all<T>(sql,...params)
}
function dbRun(s:Store,sql:string,...params:SqlParam[]){
  if('prepare' in s.db&&typeof s.db.prepare==='function'){
    const stmt=s.db.prepare(sql)
    try{return stmt.run(...params)}finally{stmt.finalize()}
  }
  return s.run(sql,...params)
}
const parseChannel=(value:unknown,fallback?:ReleaseChannel):ReleaseChannel=>{
  if(value===undefined||value===null||value==='')return fallback??'stable'
  check(isChannel(value),'Недопустимый канал сборки. Разрешены stable и test.')
  return value
}
const parseNote=(value:unknown)=>{
  if(value===undefined||value===null)return ''
  check(typeof value==='string'&&!/[\x00-\x1f\x7f]/.test(value)&&value.trim().length<=MAX_NOTE,'Заметка к релизу не должна превышать '+MAX_NOTE+' символов.')
  return value.trim()
}
const parsePackName=(value:unknown):string=>{
  if(value===undefined||value===null)return ''
  check(typeof value==='string'&&!/[\x00-\x1f\x7f]/.test(value)&&value.trim().length<=MAX_PACK_NAME,'Название сборки не должно превышать '+MAX_PACK_NAME+' символов.')
  return value.trim()
}
const initializedStores=new WeakSet<Store>()
function validateOptionalManifest(items:PublishedItem[]){
  if(!items.some(item=>item.optionalGroup!==undefined||item.requires!==undefined))return
  const invalid='Повреждены необязательные группы манифеста релиза.'
  const ids=new Set<string>(),groups=new Map<string,string>(),groupNames=new Set<string>(),optionalIds=new Set<string>()
  for(const item of items){
    check(typeof item.id==='string'&&item.id&&!ids.has(item.id),invalid,503)
    ids.add(item.id)
    if(item.optionalGroup===undefined)continue
    const group=item.optionalGroup
    check(item.kind==='mod'&&!isMediaChatJar(item.path)&&group&&isUuid(group.id)&&group.id===group.id.toLowerCase()&&validGroupName(group.name),invalid,503)
    const name=groups.get(group.id)
    if(name!==undefined){
      check(name===group.name,invalid,503)
    }else{
      const key=group.name.trim().toLowerCase()
      check(!groupNames.has(key),invalid,503)
      groups.set(group.id,group.name);groupNames.add(key)
    }
    optionalIds.add(item.id)
  }
  for(const item of items){
    if(item.requires===undefined)continue
    check(optionalIds.has(item.id)&&Array.isArray(item.requires)&&new Set(item.requires).size===item.requires.length
      &&item.requires.every(id=>id!==item.id&&optionalIds.has(id)),invalid,503)
  }
}
function parseReleaseManifest(raw:string):PublishedItem[]{
  try{
    const parsed=JSON.parse(raw)
    check(Array.isArray(parsed),'Поврежденный манифест релиза.',503)
    const items=parsed as PublishedItem[]
    const aliases=items.filter(item=>item.kind==='mod'&&typeof item.path==='string'&&isMediaChatJar(item.path)&&!isLegacyMediaChatJar(item.path))
    if(!aliases.length){
      validateOptionalManifest(items)
      return items
    }
    const legacy=items.find(item=>item.kind==='mod'&&typeof item.path==='string'&&isLegacyMediaChatJar(item.path))
    const aliasIds=new Set(aliases.map(item=>item.id))
    const normalized=items.flatMap(item=>{
      if(!legacy&&item===aliases[0]){
        const {optionalGroup,requires,...media}=item
        return [{...media,path:MEDIA_CHAT_JAR_PATH,name:MEDIA_CHAT_JAR_NAME,filename:MEDIA_CHAT_JAR_NAME}]
      }
      if(aliasIds.has(item.id))return []
      if(!Array.isArray(item.requires)||!item.requires.some(id=>aliasIds.has(id)))return [item]
      const {requires,...rest}=item
      const remaining=requires.filter(id=>!aliasIds.has(id))
      return [remaining.length?{...rest,requires:remaining}:rest]
    })
    validateOptionalManifest(normalized)
    return normalized
  }catch(error){
    if(error instanceof Problem)throw error
    throw new Problem(503,'Поврежденный манифест релиза.')
  }
}
function verifyReleaseBlobs(s:Store,items:Item[]){
  check(items.length>0&&items.length<=MAX_ITEMS,'В сборке слишком много файлов.',413)
  for(const item of items){
    check(isSha256(item.sha256),'Некорректный хеш файла сборки.',503)
    const blobPath=join(filesDir(s),item.sha256)
    const stat=statSync(blobPath,{throwIfNoEntry:false})
    check(stat?.isFile()&&stat.size>0&&stat.size===item.size,'Файл сборки отсутствует в зеркале: '+item.path,503)
  }
}
function migrateLegacyStable(s:Store){
  const existingChannel=dbOne<{channel:string}>(s,'SELECT channel FROM pack_channels WHERE channel=?','stable')
  const existingRelease=dbOne<{id:string}>(s,'SELECT id FROM pack_releases WHERE channel=? LIMIT 1','stable')
  if(existingChannel||existingRelease)return
  const state=readState(s)
  if(!state.publishedVersion||!Array.isArray(state.published)||!state.published.length)return
  const items=state.published.map(stripUpdate)
  const totalSize=items.reduce((sum,item)=>sum+(Number(item.size)||0),0)
  const releaseId=crypto.randomUUID()
  const timestamp=now()
  s.atomic(()=>{
    if(dbOne<{id:string}>(s,'SELECT id FROM pack_releases WHERE channel=? LIMIT 1','stable'))return
    const seq=(dbOne<{m:number|null}>(s,'SELECT max(seq) AS m FROM pack_releases')?.m??0)+1
    dbRun(
      s,
      'INSERT INTO pack_releases(id,channel,version,revision,manifest,note,seq,itemCount,totalSize,createdAt,createdBy) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      releaseId,'stable',state.publishedVersion!,state.publishedRevision,JSON.stringify(items),'Мигрировано из опубликованной сборки',seq,items.length,totalSize,timestamp,null
    )
    dbRun(s,'DELETE FROM pack_channels WHERE channel=?','stable')
    dbRun(s,'INSERT INTO pack_channels(channel,activeReleaseId,updatedAt,updatedBy) VALUES(?,?,?,?)','stable',releaseId,timestamp,null)
  })
}
function ensureChannelTables(s:Store){
  if(initializedStores.has(s))return
  s.db.exec(`
CREATE TABLE IF NOT EXISTS pack_releases(
  id text PRIMARY KEY,
  channel text NOT NULL CHECK(channel IN ('stable','test')),
  version text NOT NULL,
  packName text,
  neoForgeVersion text,
  revision integer NOT NULL,
  manifest text NOT NULL,
  note text NOT NULL DEFAULT '',
  seq integer NOT NULL DEFAULT 0,
  itemCount integer NOT NULL DEFAULT 0,
  totalSize integer NOT NULL DEFAULT 0,
  createdAt text NOT NULL,
  createdBy text,
  UNIQUE(channel,version)
);
CREATE INDEX IF NOT EXISTS packReleasesChannel ON pack_releases(channel,seq);
CREATE TABLE IF NOT EXISTS pack_channels(
  channel text PRIMARY KEY CHECK(channel IN ('stable','test')),
  activeReleaseId text,
  updatedAt text NOT NULL,
  updatedBy text
);
CREATE TABLE IF NOT EXISTS pack_channel_access(
  userId text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK(channel IN ('stable','test')),
  updatedAt text NOT NULL,
  updatedBy text
);
CREATE TABLE IF NOT EXISTS pack_release_promotions(
  releaseId text NOT NULL REFERENCES pack_releases(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK(channel IN ('stable','test')),
  promotedAt text NOT NULL,
  promotedBy text,
  PRIMARY KEY(releaseId,channel)
);
CREATE TABLE IF NOT EXISTS pack_install_reports(
  releaseId text NOT NULL REFERENCES pack_releases(id) ON DELETE CASCADE,
  userId text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  firstInstalledAt text NOT NULL,
  lastInstalledAt text NOT NULL,
  PRIMARY KEY(releaseId,userId)
);
CREATE INDEX IF NOT EXISTS packInstallReportsRelease ON pack_install_reports(releaseId);`)
  const releaseColumns=dbAll<{name:string}>(s,'PRAGMA table_info(pack_releases)').map(column=>column.name)
  if(!releaseColumns.includes('neoForgeVersion'))
    s.db.exec('ALTER TABLE pack_releases ADD COLUMN neoForgeVersion text')
  if(!releaseColumns.includes('packName'))
    s.db.exec('ALTER TABLE pack_releases ADD COLUMN packName text')
  migrateLegacyStable(s)
  initializedStores.add(s)
}
function activeReleaseFor(s:Store,channel:ReleaseChannel):ReleaseRow|null{
  ensureChannelTables(s)
  return dbOne<ReleaseRow>(
    s,
    'SELECT r.id,r.channel,r.version,r.packName,r.neoForgeVersion,r.revision,r.manifest,r.note,r.seq,r.createdAt,r.createdBy FROM pack_channels c JOIN pack_releases r ON r.id=c.activeReleaseId WHERE c.channel=?',
    channel
  )
}
export function userPackChannel(s:Store,userId?:string):ReleaseChannel{
  ensureChannelTables(s)
  if(!userId)return 'stable'
  const row=dbOne<{channel:string}>(s,'SELECT channel FROM pack_channel_access WHERE userId=?',userId)
  return row?.channel==='test'?'test':'stable'
}
function resolveActiveRelease<T>(s:Store,userId:string|undefined,findRelease:(s:Store,channel:ReleaseChannel)=>T|null):{
  assigned:ReleaseChannel,effective:ReleaseChannel,release:T|null
}{
  const assigned=userPackChannel(s,userId)
  if(assigned==='test'){
    const testRelease=findRelease(s,'test')
    if(testRelease)return {assigned,effective:'test',release:testRelease}
  }
  const stableRelease=findRelease(s,'stable')
  return {assigned,effective:'stable',release:stableRelease}
}
function userNames(s:Store,ids:Array<string|null|undefined>){
  const unique=[...new Set(ids.filter((id):id is string=>typeof id==='string'&&id.length>0))]
  const names=new Map<string,string>()
  for(const id of unique){
    const row=dbOne<{name:string}>(s,'SELECT name FROM users WHERE id=?',id)
    if(row)names.set(id,row.name)
  }
  return names
}
function buildChannelsState(s:Store,state:State){
  ensureChannelTables(s)
  const channelRows=dbAll<{channel:ReleaseChannel,activeReleaseId:string|null,updatedAt:string,updatedBy:string|null}>(
    s,
    'SELECT channel,activeReleaseId,updatedAt,updatedBy FROM pack_channels'
  )
  const releaseRows=dbAll<ReleaseMetaRow>(
    s,
    'SELECT id,channel,version,packName,neoForgeVersion,revision,note,seq,itemCount,totalSize,createdAt,createdBy FROM pack_releases ORDER BY seq DESC,createdAt DESC'
  )
  const promotionRows=dbAll<{releaseId:string,channel:ReleaseChannel,promotedAt:string,promotedBy:string|null}>(
    s,
    'SELECT releaseId,channel,promotedAt,promotedBy FROM pack_release_promotions ORDER BY promotedAt'
  )
  const installRows=dbAll<{releaseId:string,installedCount:number|string}>(
    s,
    'SELECT releaseId,count(*) AS installedCount FROM pack_install_reports GROUP BY releaseId'
  )
  const accessRows=dbAll<{userId:string,name:string,email:string,linked:number,channel:ReleaseChannel,updatedAt:string,updatedBy:string|null}>(
    s,
    "SELECT a.userId,u.name,u.email,u.minecraft IS NOT NULL AS linked,a.channel,a.updatedAt,a.updatedBy FROM pack_channel_access a JOIN users u ON u.id=a.userId WHERE a.channel='test' ORDER BY u.name"
  )
  const activeByChannel=new Map<ReleaseChannel,{activeReleaseId:string|null,updatedAt:string|null,updatedBy:string|null}>()
  for(const row of channelRows)activeByChannel.set(row.channel,{activeReleaseId:row.activeReleaseId,updatedAt:row.updatedAt,updatedBy:row.updatedBy})
  const releaseById=new Map<string,ReleaseMetaRow>()
  for(const row of releaseRows)releaseById.set(row.id,row)
  const channelsByRelease=new Map<string,Set<ReleaseChannel>>()
  for(const row of releaseRows)channelsByRelease.set(row.id,new Set([row.channel]))
  const promotionByRelease=new Map<string,{promotedAt:string,promotedBy:string|null}>()
  for(const row of promotionRows){
    const channels=channelsByRelease.get(row.releaseId)
    if(channels)channels.add(row.channel)
    if(row.channel==='stable'&&!promotionByRelease.has(row.releaseId)){
      promotionByRelease.set(row.releaseId,{promotedAt:row.promotedAt,promotedBy:row.promotedBy})
    }
  }
  const installCounts=new Map<string,number>()
  for(const row of installRows)installCounts.set(row.releaseId,Number(row.installedCount)||0)
  const names=userNames(s,[
    ...channelRows.map(row=>row.updatedBy),
    ...releaseRows.map(row=>row.createdBy),
    ...promotionRows.map(row=>row.promotedBy),
  ])
  const summarize=(channel:ReleaseChannel):ChannelSummary=>{
    const entry=activeByChannel.get(channel)
    const active=entry?.activeReleaseId?releaseById.get(entry.activeReleaseId)??null:null
    return {
      channel,
      activeReleaseId:active?.id??null,
      version:active?.version??null,
      name:active?.packName??null,
      neoForgeVersion:active?recommendedNeoForge(active.neoForgeVersion):null,
      revision:active?.revision??null,
      fileCount:active?.itemCount??0,
      totalSize:active?.totalSize??0,
      note:active?.note??'',
      updatedAt:entry?.updatedAt??active?.createdAt??null,
      updatedBy:entry?.updatedBy??active?.createdBy??null,
      updatedByName:(entry?.updatedBy?names.get(entry.updatedBy):active?.createdBy?names.get(active.createdBy):null)??null,
      isCurrentDraft:Boolean(active&&active.revision===state.revision),
      installedCount:active?installCounts.get(active.id)??0:0,
    }
  }
  const stable=summarize('stable')
  const test=summarize('test')
  const activeIds=new Set([stable.activeReleaseId,test.activeReleaseId].filter((id):id is string=>Boolean(id)))
  const releases:ReleaseSummary[]=releaseRows.map(row=>{
    const promoted=promotionByRelease.get(row.id)
    return {
      id:row.id,
      channel:row.channel,
      channels:[...(channelsByRelease.get(row.id)??new Set([row.channel]))].sort((a,b)=>a==='stable'?-1:b==='stable'?1:0),
      version:row.version,
      name:row.packName??null,
      neoForgeVersion:recommendedNeoForge(row.neoForgeVersion),
      revision:row.revision,
      note:row.note,
      fileCount:row.itemCount,
      totalSize:row.totalSize,
      createdAt:row.createdAt,
      createdBy:row.createdBy,
      createdByName:row.createdBy?names.get(row.createdBy)??null:null,
      active:activeIds.has(row.id),
      promotedAt:promoted?.promotedAt??null,
      promotedByName:promoted?.promotedBy?names.get(promoted.promotedBy)??null:null,
      installedCount:installCounts.get(row.id)??0,
    }
  })
  const testAccess:ChannelAccessEntry[]=accessRows.map(row=>({
    userId:row.userId,
    name:row.name,
    email:row.email,
    linked:Boolean(row.linked),
    channel:row.channel,
    updatedAt:row.updatedAt,
    updatedBy:row.updatedBy,
  }))
  return {channels:{stable,test},releases,testAccess}
}
function releaseChannels(s:Store,release:{id:string,channel:ReleaseChannel}){
  const channels=new Set<ReleaseChannel>([release.channel])
  for(const row of dbAll<{channel:ReleaseChannel}>(s,'SELECT channel FROM pack_release_promotions WHERE releaseId=?',release.id)){
    if(isChannel(row.channel))channels.add(row.channel)
  }
  return [...channels].sort((a,b)=>a==='stable'?-1:b==='stable'?1:0)
}
function releaseInChannel(s:Store,release:{id:string,channel:ReleaseChannel},channel:ReleaseChannel){
  if(release.channel===channel)return true
  return Boolean(dbOne<{ok:number}>(s,'SELECT 1 AS ok FROM pack_release_promotions WHERE releaseId=? AND channel=?',release.id,channel))
}
function buildReleaseDiff(baseItems:PublishedItem[],targetItems:PublishedItem[]){
  const baseByPath=new Map<string,PublishedItem>()
  for(const item of baseItems)baseByPath.set(item.path.toLowerCase(),item)
  const targetByPath=new Map<string,PublishedItem>()
  for(const item of targetItems)targetByPath.set(item.path.toLowerCase(),item)
  const entries:ReleaseDiffEntry[]=[]
  let unchanged=0
  for(const [key,next] of targetByPath){
    const prev=baseByPath.get(key)
    if(!prev){
      entries.push({
        path:next.path,kind:next.kind,change:'added',
        ...(next.title?{title:next.title}:{}),
        ...(next.version?{version:next.version}:{}),
        newSha256:next.sha256,newSize:next.size,
        ...(next.version?{newVersion:next.version}:{}),
        ...(next.title?{newTitle:next.title}:{}),
      })
      continue
    }
    if(prev.sha256===next.sha256&&prev.size===next.size){
      unchanged++
      continue
    }
    entries.push({
      path:next.path,kind:next.kind,change:'changed',
      ...(next.title?{title:next.title}:{}),
      ...(next.version?{version:next.version}:{}),
      oldSha256:prev.sha256,newSha256:next.sha256,
      oldSize:prev.size,newSize:next.size,
      ...(prev.version?{oldVersion:prev.version}:{}),
      ...(next.version?{newVersion:next.version}:{}),
      ...(prev.title?{oldTitle:prev.title}:{}),
      ...(next.title?{newTitle:next.title}:{}),
    })
  }
  for(const [key,prev] of baseByPath){
    if(targetByPath.has(key))continue
    entries.push({
      path:prev.path,kind:prev.kind,change:'removed',
      ...(prev.title?{title:prev.title}:{}),
      ...(prev.version?{version:prev.version}:{}),
      oldSha256:prev.sha256,oldSize:prev.size,
      ...(prev.version?{oldVersion:prev.version}:{}),
      ...(prev.title?{oldTitle:prev.title}:{}),
    })
  }
  entries.sort((a,b)=>a.path.localeCompare(b.path,'ru'))
  const summary={added:0,removed:0,changed:0,unchanged}
  for(const entry of entries)summary[entry.change]++
  return {summary,entries}
}
const snapshot=(s:Store,state:State,items:Item[]=state.items)=>({
  name:state.name??'',version:state.publishedVersion??'',revision:state.revision,neoForgeVersion:recommendedNeoForge(state.neoForgeVersion),
  status:state.publishedVersion&&state.revision===state.publishedRevision?'published':'draft',
  items,issues:[],bundled:!state.items.some(i=>isMediaChatJar(i.path)),
  optionalGroups:state.optionalGroups??[],
  ...buildChannelsState(s,state),
})
async function mapLimit<T,R>(values:T[],limit:number,run:(value:T)=>Promise<R>):Promise<R[]>{
  const result=new Array<R>(values.length);let next=0
  await Promise.all(Array.from({length:Math.min(limit,values.length)},async()=>{
    while(true){const index=next++;if(index>=values.length)return;result[index]=await run(values[index])}
  }))
  return result
}
export function findServerMediaChatJar(s:Store,entries?:Dirent[]){
  const mods=s.config.mods
  const files=entries??(existsSync(mods)?readdirSync(mods,{withFileTypes:true}):[])
  const media=files.filter(entry=>entry.isFile()&&isMediaChatJar('mods/'+entry.name))
  check(media.length<=1,'В папке mods найдено несколько файлов MediaChat.',503)
  if(media.length)return join(mods,media[0].name)
  const bundled=join(import.meta.dir,'..','build','libs','mediachat.jar')
  return existsSync(bundled)?bundled:null
}
const downloadIndexes=new WeakMap<Store,Map<string,Map<string,PublishedItem>>>()

function releaseDownloadIndex(s:Store,id:string){
  let releases=downloadIndexes.get(s)
  if(!releases){
    releases=new Map()
    downloadIndexes.set(s,releases)
  }
  const cached=releases.get(id)
  if(cached){
    releases.delete(id)
    releases.set(id,cached)
    return cached
  }
  const release=dbOne<{manifest:string}>(s,'SELECT manifest FROM pack_releases WHERE id=?',id)
  if(!release)return null
  const files=new Map<string,PublishedItem>()
  for(const entry of parseReleaseManifest(release.manifest)){
    if(!files.has(entry.sha256))files.set(entry.sha256,entry)
  }
  if(releases.size>=4)releases.delete(releases.keys().next().value!)
  releases.set(id,files)
  return files
}
export function publishedPack(s:Store,userId?:string){
  const {assigned,effective,release}=resolveActiveRelease(s,userId,activeReleaseFor)
  if(!release)return null
  return {releaseId:release.id,name:release.packName??null,version:release.version,neoForgeVersion:recommendedNeoForge(release.neoForgeVersion),channel:effective,assignedChannel:assigned,items:parseReleaseManifest(release.manifest).map(stripUpdate)}
}
export function effectivePackRelease(s:Store,userId?:string){
  return resolveActiveRelease(s,userId,(store,channel)=>dbOne<{id:string,version:string,packName:string|null}>(
    store,
    'SELECT r.id,r.version,r.packName FROM pack_channels c JOIN pack_releases r ON r.id=c.activeReleaseId WHERE c.channel=?',
    channel
  )).release
}
export function publishedBlob(s:Store,item:Pick<Item,'sha256'|'size'>){
  if(!isSha256(item.sha256))return null
  const path=join(filesDir(s),item.sha256)
  const stat=statSync(path,{throwIfNoEntry:false})
  return stat?.isFile()&&stat.size>0&&stat.size===item.size?path:null
}
export function modrinthProjectId(item:Pick<Item,'source'|'projectId'|'modrinthUrl'>){
  const path=tryModrinthUrl(item.modrinthUrl)?.pathname
  const fromDownload=path?.match(/^\/data\/([a-z0-9]{1,32})\/versions\//i)?.[1]
  return fromDownload??(item.source==='modrinth'&&typeof item.projectId==='string'&&/^[a-z0-9]{1,32}$/i.test(item.projectId)
    ?item.projectId:undefined)
}
export function registerPackAdmin(
  s:Store,
  route:Routes,
  onReleaseChanged:(userId?:string)=>void,
  readPresentation?:(item:Pick<Item,'sha256'|'size'>)=>Promise<ModPresentation>,
){
  ensureChannelTables(s)
  const requireAdmin=(req:Request)=>{
    const user=actor(s,req)
    check(user.isOwner,'Только владелец сервера может управлять сборкой.',403)
    return user
  }
  const enrichDraftItems=async(items:Item[])=>{
    if(!readPresentation)return items
    return await mapLimit(items,4,async item=>{
      if(item.kind!=='mod'||(item.title&&item.iconUrl&&item.version))return item
      const meta=await readPresentation(item)
      const title=item.title??meta.title
      const version=item.version??item.platformMatch?.version??meta.version
      const iconUrl=item.iconUrl??(meta.icon?'/api/pack/admin/icons/'+item.sha256:undefined)
      if(title===item.title&&version===item.version&&iconUrl===item.iconUrl)return item
      return {
        ...item,
        ...(title?{title}:{}),
        ...(version?{version}:{}),
        ...(iconUrl?{iconUrl}:{}),
      }
    })
  }
  const draft=(state:State,items?:Item[])=>snapshot(s,state,items)
  route('POST','/api/pack/install-report',async req=>{
    const active=session(s,req,'desktop')
    const body=await json(req,16000)
    const releaseId=typeof body.releaseId==='string'?body.releaseId.trim():''
    check(releaseId&&releaseId.length<=64,'Укажите releaseId установленного релиза.')
    ensureChannelTables(s)
    const release=dbOne<{id:string,channel:ReleaseChannel}>(
      s,
      'SELECT id,channel FROM pack_releases WHERE id=?',
      releaseId
    )
    check(release,'Релиз не найден.',404)
    const assigned=userPackChannel(s,active.userId)
    const effective=effectivePackRelease(s,active.userId)
    const promoted=Boolean(dbOne<{ok:number}>(
      s,
      'SELECT 1 AS ok FROM pack_release_promotions WHERE releaseId=? AND channel=?',
      releaseId,'stable'
    ))
    const allowed=effective?.id===releaseId
      ||release.channel==='stable'
      ||(release.channel==='test'&&(assigned==='test'||promoted))
    check(allowed,'Релиз недоступен для этого аккаунта.',403)
    const timestamp=now()
    const inserted=dbRun(
      s,
      'INSERT INTO pack_install_reports(releaseId,userId,firstInstalledAt,lastInstalledAt) VALUES(?,?,?,?) ON CONFLICT(releaseId,userId) DO NOTHING',
      releaseId,active.userId,timestamp,timestamp
    )
    if(inserted.changes){
      s.audit(active.userId,'pack.install.report',releaseId)
    }else{
      dbRun(
        s,
        'UPDATE pack_install_reports SET lastInstalledAt=? WHERE releaseId=? AND userId=?',
        timestamp,releaseId,active.userId
      )
    }
    return {ok:true,releaseId}
  })
  route('GET','/api/pack/admin',async req=>{
    requireAdmin(req);const state=readState(s)
    return draft(state,await enrichDraftItems(state.items))
  })
  route('GET','/api/pack/admin/icons/:digest',async(req,{digest})=>{
    requireAdmin(req)
    check(/^[a-f0-9]{64}$/.test(digest),'Иконка мода не найдена.',404)
    const item=readState(s).items.find(entry=>entry.kind==='mod'&&entry.sha256===digest)
    check(item,'Иконка мода не найдена.',404)
    const remote=modrinthIconUrl(item.iconUrl)
    const icon=(remote?await fetchModrinthIcon(remote):undefined)??(await readPresentation?.(item))?.icon
    check(icon,'Иконка мода не найдена.',404)
    return packIconResponse(icon)
  })
  route('GET','/api/pack/admin/modrinth-icon',async req=>{
    requireAdmin(req)
    const remote=modrinthIconUrl(new URL(req.url).searchParams.get('url'))
    check(remote,'Иконка мода не найдена.',404)
    const icon=await fetchModrinthIcon(remote)
    check(icon,'Иконка мода не найдена.',404)
    return packIconResponse(icon)
  })
  route('POST','/api/pack/admin/name',async req=>{
    const user=requireAdmin(req),body=await json(req),state=readState(s)
    check(body.revision===state.revision,'Черновик изменился. Обновите список файлов.',409)
    const nextName=parsePackName(body.name)
    if((state.name??'')===nextName)return draft(state)
    if(nextName)state.name=nextName
    else delete state.name
    state.revision+=1
    saveState(s,state)
    s.audit(user.id,'pack.name',nextName||'(cleared)')
    return draft(state)
  })
  route('POST','/api/pack/admin/loader',async req=>{
    const user=requireAdmin(req),body=await json(req),state=readState(s)
    check(body.revision===state.revision,'Черновик изменился. Обновите список файлов.',409)
    const version=typeof body.neoForgeVersion==='string'?body.neoForgeVersion.trim():null
    check(isNeoForgeVersion(version),'Укажите версию NeoForge 21.1.x для Minecraft 1.21.1.')
    if(state.neoForgeVersion===version)return draft(state)
    state.neoForgeVersion=version
    state.revision+=1
    saveState(s,state)
    s.audit(user.id,'pack.loader',version)
    return draft(state)
  })
  route('POST','/api/pack/admin/optional-groups',async req=>{
    const user=requireAdmin(req),body=await json(req,2*1024**2),state=readState(s)
    check(typeof body.revision==='number'&&Number.isSafeInteger(body.revision)&&body.revision>=0,'Укажите ревизию черновика.')
    check(body.revision===state.revision,'Черновик изменился. Обновите список модов.',409)
    state.optionalGroups=parseOptionalGroups(body.groups,state.items)
    state.revision++
    saveState(s,state)
    s.audit(user.id,'pack.optional-groups',String(state.optionalGroups.length))
    return draft(state)
  })
  route('POST','/api/pack/admin/item',async req=>{
    const user=requireAdmin(req)
    let path:string,item:Item
    const contentType=req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if(contentType==='application/json'){
      const body=await json(req,16000)
      const url=String(body.url||'')
      const hasSha512=body.sha512!==undefined
      check(!hasSha512||isSha512(body.sha512),'Некорректный хеш SHA-512 Modrinth.',422)
      const expected=hasSha512?(body.sha512 as string):undefined
      const fileName=urlFilename(modrinthUrl(url))
      const kind=String(body.kind||'mod') as Kind
      check(kind==='mod'||kind==='config'||kind==='resourcepack'||kind==='shader','Недопустимый тип файла.')
      path=safePath(String(body.path||((kind==='mod'?'mods/':kind==='resourcepack'?'resourcepacks/':kind==='shader'?'shaderpacks/':'config/')+fileName)),kind)
      check(kindFor(path)===kind,'Тип файла не соответствует пути.')
      check(!isMediaChatJar(path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)
      const {bytes,url:canonicalUrl}=await downloadModrinth(url,expected)
      const safeTitle=sanitizePlatformText(body.title,160)
      const safeVersion=sanitizePlatformText(body.version,100)
      const safeIconUrl=modrinthIconUrl(body.iconUrl)?.href
      const projectId=typeof body.projectId==='string'&&body.projectId?body.projectId:undefined
      const versionId=typeof body.versionId==='string'&&body.versionId?body.versionId:undefined
      item=makeItem(s,path,bytes,'modrinth',{
        sourceUrl:canonicalUrl,
        modrinthUrl:canonicalUrl,
        projectId,
        versionId,
        ...(safeTitle?{title:safeTitle}:{}),
        ...(safeVersion?{version:safeVersion}:{}),
        ...(safeIconUrl?{iconUrl:safeIconUrl}:{}),
        ...(projectId?{
          platform:'modrinth' as const,
          platformMatch:{
            provider:'modrinth' as const,
            projectId,
            ...(versionId?{versionId}:{}),
            ...(safeVersion?{version:safeVersion}:{}),
            url:canonicalUrl,
            method:'hash' as const,
            verified:true,
            matchedAt:now(),
          },
        }:{}),
      })
    }else{
      const form=await req.formData(),file=form.get('file')
      check(file instanceof File,'Нужен файл для загрузки.',400)
      check(file.size>0&&file.size<=MAX_FILE,'Размер файла должен быть до 512 МиБ.',413)
      const rawPath=String(form.get('path')||'')
      path=safePath(rawPath,kindFor(rawPath))
      check(!isMediaChatJar(path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)
      const bytes=new Uint8Array(await file.arrayBuffer())
      item=makeItem(s,path,bytes)
    }
    const state=readState(s);put(state,item);saveState(s,state);s.audit(user.id,'pack.item.add',path)
    if(item.kind==='mod')schedulePlatformEnrichment(s,[item.id])
    return draft(state)
  })
  route('DELETE','/api/pack/admin/item/:id',(req,{id})=>{
    const user=requireAdmin(req),state=readState(s),before=state.items.length
    state.items=state.items.filter(item=>item.id!==id)
    check(state.items.length!==before,'Файл черновика не найден.',404)
    for(const group of state.optionalGroups??[])group.modIds=group.modIds.filter(modId=>modId!==id)
    state.revision++;saveState(s,state);s.audit(user.id,'pack.item.delete',id);return draft(state)
  })
  route('POST','/api/pack/admin/import',async req=>{
    const user=requireAdmin(req)
    const tmpDir=join(base(s),'tmp')
    mkdirSync(tmpDir,{recursive:true})
    const stagingPath=join(tmpDir,'import-'+crypto.randomUUID()+'.archive')
    const contentType=req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()||''
    let mode='merge'
    let stagedSize=0

    try{
      if(contentType==='multipart/form-data'){
        const rawLen=req.headers.get('content-length')
        if(rawLen!==null){
          check(/^\d+$/.test(rawLen.trim()),'Некорректный заголовок Content-Length.',400)
          const declared=Number(rawLen.trim())
          check(Number.isSafeInteger(declared)&&declared>0&&declared<=MAX_ARCHIVE+4*1024*1024,'Нужен ZIP или mrpack размером до 2 ГиБ.',413)
        }
        const form=await req.formData(),file=form.get('file')
        check(file instanceof File&&file.size>0&&file.size<=MAX_ARCHIVE,'Нужен ZIP или mrpack размером до 2 ГиБ.',413)
        mode=String(form.get('mode')||'merge')
        check(mode==='merge'||mode==='replace','Недопустимый режим импорта.')
        stagedSize=await stageStreamToFile(file.stream(),stagingPath,MAX_ARCHIVE,file.size)
      }else if(contentType==='application/zip'||contentType==='application/octet-stream'||contentType==='application/x-modrinth-modpack+zip'){
        const rawLen=req.headers.get('content-length')
        check(rawLen!==null&&/^\d+$/.test(rawLen.trim()),'Укажите заголовок Content-Length для загрузки архива.',411)
        const declared=Number(rawLen.trim())
        check(Number.isSafeInteger(declared)&&declared>0&&declared<=MAX_ARCHIVE,'Нужен ZIP или mrpack размером до 2 ГиБ.',413)
        mode=new URL(req.url).searchParams.get('mode')||'merge'
        check(mode==='merge'||mode==='replace','Недопустимый режим импорта.')
        check(req.body,'Отсутствует тело запроса.',400)
        stagedSize=await stageStreamToFile(req.body,stagingPath,MAX_ARCHIVE,declared)
      }else{
        throw new Problem(415,'Ожидается application/zip, application/octet-stream или multipart/form-data.')
      }
      check(stagedSize>0&&stagedSize<=MAX_ARCHIVE,'Нужен ZIP или mrpack размером до 2 ГиБ.',413)

      const imported=await withArchiveFile(stagingPath,{
        maxArchiveBytes:MAX_ARCHIVE,
        maxFileBytes:MAX_FILE,
        maxUncompressedBytes:MAX_UNCOMPRESSED,
        maxEntries:MAX_ARCHIVE_ENTRIES,
      },async files=>{
        type OverrideCandidate={path:string,file:ArchiveFile}
        const baseOverrides=new Map<string,OverrideCandidate>()
        const clientOverrides=new Map<string,OverrideCandidate>()
        const looseBase=new Map<string,{folder:string,entries:Map<string,{name:string,file:ArchiveFile}>}>()
        const looseClient=new Map<string,{folder:string,entries:Map<string,{name:string,file:ArchiveFile}>}>()
        const mrpack=files.get('modrinth.index.json')
        const mmcPack=!mrpack?files.get('mmc-pack.json'):undefined
        let suggestedNeoForgeVersion:string|undefined
        let suggestedPackName:string|undefined
        let foundMediaChat=false

        const skipMediaChat=(path:string,duplicate=false)=>{
          if(!isMediaChatJar(path))return false
          check(!foundMediaChat&&!duplicate,'В архиве найдено несколько файлов MediaChat.',400)
          foundMediaChat=true
          return true
        }

        if(mmcPack&&mmcPack.size>0&&mmcPack.size<=1024*1024){
          suggestedNeoForgeVersion=parseMmcPackNeoForge(await mmcPack.text())
        }

        const recordLoose=(target:Map<string,{folder:string,entries:Map<string,{name:string,file:ArchiveFile}>}>,folder:string,rel:string,file:ArchiveFile)=>{
          if(!isSafePackFolderName(folder))return
          const key=folder.toLowerCase()
          let group=target.get(key)
          if(!group){group={folder,entries:new Map()};target.set(key,group)}
          check(file.size<=MAX_FILE,'Файл архива превышает лимит.',413)
          group.entries.set(rel.toLowerCase(),{name:rel,file})
        }

        for(const [name,blob] of files){
          const normalized=normalizePackPath(name)
          if(normalized==='modrinth.index.json'||normalized==='mmc-pack.json')continue
          let target=baseOverrides
          let looseTarget=looseBase
          let candidate=normalized
          if(normalized.startsWith('client-overrides/')){
            candidate=normalized.slice('client-overrides/'.length)
            target=clientOverrides
            looseTarget=looseClient
          }else if(normalized.startsWith('overrides/')){
            candidate=normalized.slice('overrides/'.length)
            target=baseOverrides
            looseTarget=looseBase
          }else if(mrpack){
            continue
          }else{
            candidate=stripInstancePrefix(normalized)
          }

          if(!approvedPrefix(candidate))continue
          const loose=parseLooseResourcepackEntry(candidate)
          if(loose){
            recordLoose(looseTarget,loose.folder,loose.rel,blob)
            continue
          }
          let safe:string
          try{safe=safePath(candidate,kindFor(candidate))}catch{continue}
          if(skipMediaChat(safe,blob.duplicate))continue
          check(blob.size<=MAX_FILE,'Файл архива превышает лимит.',413)
          if(blob.size===0)continue
          target.set(safe.toLowerCase(),{path:safe,file:blob})
        }

        const finalItems=new Map<string,Item>()
        const descriptors=await extractPackwizDescriptors(files)
        let totalBytes=0

        if(mrpack){
          let index:MrpackIndex
          try{index=JSON.parse(await mrpack.text()) as MrpackIndex}catch{throw new Problem(400,'Некорректный modrinth.index.json.')}
          check(index.formatVersion===undefined||index.formatVersion===1,'Неподдерживаемая версия формата mrpack.',422)
          check(index.game==='minecraft'&&index.dependencies?.minecraft===TARGET_GAME&&typeof index.dependencies?.neoforge==='string'&&index.dependencies.neoforge.length>0,'mrpack должен быть для Minecraft 1.21.1 и NeoForge.',422)
          const rawNeoForge=index.dependencies.neoforge.trim()
          if(/^[A-Za-z0-9._+-]{1,64}$/.test(rawNeoForge))suggestedNeoForgeVersion=rawNeoForge
          if(typeof index.name==='string'){
            const cleanName=sanitizePlatformText(index.name,MAX_PACK_NAME)
            if(cleanName)suggestedPackName=cleanName
          }
          check(!index.files||Array.isArray(index.files),'Некорректный список файлов в modrinth.index.json.',400)
          const list=index.files||[]
          check(list.length<=MAX_ITEMS,'В mrpack слишком много файлов.',413)

          type PlannedDownload={safe:string,url:string,sha512:string,sha1:string,fileSize?:number}
          const planned:PlannedDownload[]=[]
          let plannedBytes=0
          for(const entry of list){
            if(entry.env?.client==='unsupported')continue
            const raw=normalizePackPath(String(entry.path||''))
            if(!approvedPrefix(raw))continue
            let safe:string
            try{safe=safePath(raw,kindFor(raw))}catch{continue}
            if(skipMediaChat(safe))continue
            check(isSha512(entry.hashes?.sha512),'Для файла mrpack отсутствует корректный хеш SHA-512.',422)
            check(isSha1(entry.hashes?.sha1),'Для файла mrpack отсутствует корректный хеш SHA-1.',422)
            if(entry.fileSize!==undefined){
              check(Number.isSafeInteger(entry.fileSize)&&entry.fileSize>0&&entry.fileSize<=MAX_FILE,'Файл mrpack превышает лимит.',413)
              plannedBytes+=entry.fileSize
              check(plannedBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 4 ГиБ.',413)
            }
            const matchedUrl=entry.downloads?.map(tryModrinthUrl).find((u):u is URL=>u!==null)
            check(matchedUrl,'Для файла mrpack отсутствует разрешенная ссылка Modrinth.',422)
            const key=safe.toLowerCase()
            if(clientOverrides.has(key)||baseOverrides.has(key))continue
            planned.push({safe,url:matchedUrl.href,sha512:entry.hashes.sha512.toLowerCase(),sha1:entry.hashes.sha1.toLowerCase(),fileSize:entry.fileSize})
          }

          const downloaded=await mapLimit(planned,4,async entry=>{
            const {bytes,url}=await downloadModrinth(entry.url,entry.sha512,entry.sha1)
            if(entry.fileSize!==undefined)check(bytes.byteLength===entry.fileSize,'Размер файла mrpack не совпадает.',422)
            return {entry,bytes,url}
          })
          for(const {entry,bytes,url} of downloaded){
            totalBytes+=bytes.byteLength
            check(totalBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 4 ГиБ.',413)
            finalItems.set(entry.safe.toLowerCase(),makeItem(s,entry.safe,bytes,'modrinth',{sourceUrl:url,modrinthUrl:url}))
          }
        }

        const mergedOverrides=new Map<string,OverrideCandidate>()
        for(const [key,candidate] of baseOverrides)mergedOverrides.set(key,candidate)
        for(const [key,candidate] of clientOverrides)mergedOverrides.set(key,candidate)

        for(const [key,candidate] of mergedOverrides){
          check(finalItems.size<MAX_ITEMS||finalItems.has(key),'В сборке слишком много файлов.',413)
          if(candidate.file.extractTo){
            const tmpExtract=join(tmpDir,'entry-'+crypto.randomUUID())
            try{
              const meta=await candidate.file.extractTo(tmpExtract,MAX_FILE)
              if(!meta.size||meta.size>MAX_FILE){
                try{unlinkSync(tmpExtract)}catch{}
                continue
              }
              totalBytes+=meta.size
              check(totalBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 4 ГиБ.',413)
              const blobPath=commitBlobFile(s,tmpExtract,meta.sha256)
              const item=makeItemFromMeta(candidate.path,meta,'upload')
              if(item.kind==='mod')await applyDiskDescriptor(item,descriptors.get(key),blobPath)
              finalItems.set(key,item)
            }catch(error){
              try{unlinkSync(tmpExtract)}catch{}
              throw error
            }
          }else{
            const bytes=await candidate.file.bytes()
            if(!bytes.length||bytes.length>MAX_FILE)continue
            totalBytes+=bytes.byteLength
            check(totalBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 4 ГиБ.',413)
            const item=makeItem(s,candidate.path,bytes,'upload')
            const descriptor=item.kind==='mod'?descriptors.get(key):undefined
            if(descriptor)applyPackwizDescriptor(item,descriptor,bytes)
            finalItems.set(key,item)
          }
        }

        const mergedLoose=new Map<string,{folder:string,entries:Map<string,{name:string,file:ArchiveFile}>}>()
        for(const [key,group] of looseBase){
          mergedLoose.set(key,{folder:group.folder,entries:new Map(group.entries)})
        }
        for(const [key,group] of looseClient){
          const existing=mergedLoose.get(key)
          if(!existing){
            mergedLoose.set(key,{folder:group.folder,entries:new Map(group.entries)})
          }else{
            for(const [ek,ev] of group.entries)existing.entries.set(ek,ev)
          }
        }

        const packedResourcepacks:string[]=[]
        for(const [,group] of mergedLoose){
          if(!group.entries.has('pack.mcmeta'))continue
          const zipPath='resourcepacks/'+group.folder+'.zip'
          const zipKey=zipPath.toLowerCase()
          if(mergedOverrides.has(zipKey)||finalItems.has(zipKey))continue
          let safe:string
          try{safe=safePath(zipPath,'resourcepack')}catch{continue}
          check(finalItems.size<MAX_ITEMS,'В сборке слишком много файлов.',413)
          const tmpZip=join(tmpDir,'rp-'+crypto.randomUUID()+'.zip')
          try{
            const meta=await writeZipToFile([...group.entries.values()],tmpZip,{
              maxEntries:MAX_RESOURCEPACK_ENTRIES,
              maxUncompressedBytes:MAX_FILE,
            })
            check(meta.size>0&&meta.size<=MAX_FILE,'Собранный ресурс-пак превышает лимит.',413)
            totalBytes+=meta.size
            check(totalBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 4 ГиБ.',413)
            commitBlobFile(s,tmpZip,meta.sha256)
            finalItems.set(zipKey,makeItemFromMeta(safe,meta,'upload'))
            packedResourcepacks.push(safe)
          }catch(error){
            try{unlinkSync(tmpZip)}catch{}
            throw error
          }
        }

        const entries=[...finalItems.values()]
        check(entries.length>0,'В архиве нет подходящих файлов сборки.')
        check(entries.length<=MAX_ITEMS,'В сборке слишком много файлов.',413)
        return {entries,suggestedNeoForgeVersion,suggestedPackName,packedResourcepacks}
      })

      const state=readState(s)
      const byPath=new Map<string,Item>()
      if(mode==='replace'){
        for(const group of state.optionalGroups??[])group.modIds=[]
      }else{
        for(const old of state.items)byPath.set(old.path.toLowerCase(),old)
      }
      const optionalModIds=new Set<string>()
      for(const group of state.optionalGroups??[]){
        for(const modId of group.modIds)optionalModIds.add(modId)
      }
      for(const item of imported.entries){
        check(!isMediaChatJar(item.path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)
        const key=item.path.toLowerCase()
        const previous=byPath.get(key)
        if(previous&&optionalModIds.has(previous.id))item.id=previous.id
        byPath.set(key,item)
      }
      check(byPath.size<=MAX_ITEMS,'В сборке слишком много файлов.',413)
      const mergedItems=[...byPath.values()]
      const mergedSize=mergedItems.reduce((sum,item)=>sum+item.size,0)
      check(mergedSize<=MAX_TOTAL_PACK,'Общий размер сборки не должен превышать 4 ГиБ.',413)
      state.items=mergedItems
      state.revision++
      if(isNeoForgeVersion(imported.suggestedNeoForgeVersion)&&!state.neoForgeVersion){
        state.neoForgeVersion=imported.suggestedNeoForgeVersion
      }
      if(imported.suggestedPackName&&!state.name){
        state.name=imported.suggestedPackName
      }
      saveState(s,state)
      s.audit(user.id,'pack.import',String(imported.entries.length))
      const importedModIds=imported.entries.filter(item=>item.kind==='mod').map(item=>item.id)
      if(importedModIds.length)schedulePlatformEnrichment(s,importedModIds)
      return {
        ...draft(state),
        imported:imported.entries.length,
        ...(imported.suggestedNeoForgeVersion?{suggestedNeoForgeVersion:imported.suggestedNeoForgeVersion}:{}),
        ...(imported.packedResourcepacks.length?{packedResourcepacks:imported.packedResourcepacks}:{}),
      }
    }finally{
      try{unlinkSync(stagingPath)}catch{}
    }
  })
  route('POST','/api/pack/admin/publish',async req=>{
    const user=requireAdmin(req),body=await json(req),version=String(body.version||'').trim()
    const channel=parseChannel(body.channel,'stable')
    const note=parseNote(body.note)
    const hasName=body.name!==undefined
    const explicitName=hasName?parsePackName(body.name):undefined
    check(/^[\p{L}\p{Nd}._+-]{1,64}$/u.test(version),'Недопустимая версия сборки.')
    const state=readState(s)
    const effectivePackName=(hasName?(explicitName??''):(state.name??'')).trim()
    const publishedRevision=state.revision
    const source=findServerMediaChatJar(s)
    let media=state.items.find(item=>isLegacyMediaChatJar(item.path))
    if(!media&&source){
      const bytes=new Uint8Array(readFileSync(source))
      media=makeItem(s,MEDIA_CHAT_JAR_PATH,bytes,'manual')
    }
    check(media,'Сначала добавьте MediaChat.jar в сборку.',503)
    const publishedItems:PublishedItem[]=[media,...state.items.filter(item=>item.id!==media.id&&!isMediaChatJar(item.path))].map(stripUpdate)
    verifyReleaseBlobs(s,publishedItems)
    const groupByMod=new Map<string,GroupLabel>()
    for(const {id,name,modIds} of state.optionalGroups??[]){
      for(const modId of modIds)groupByMod.set(modId,{id,name})
    }
    for(const item of publishedItems){
      const group=groupByMod.get(item.id)
      if(group&&item.kind==='mod'&&!isMediaChatJar(item.path))item.optionalGroup=group
    }
    if(publishedItems.some(item=>item.optionalGroup)){
      const requirements=await validatePackDependencies(
        publishedItems.filter(item=>item.kind==='mod'),
        item=>Bun.file(join(filesDir(s),item.sha256)),
      )
      for(const item of publishedItems){
        const requires=requirements.get(item.id)
        if(requires?.length)item.requires=requires
      }
      validateOptionalManifest(publishedItems)
      check(readState(s).revision===publishedRevision,'Черновик изменился во время проверки зависимостей. Повторите публикацию.',409)
    }
    const totalSize=publishedItems.reduce((sum,item)=>sum+item.size,0)
    const releaseId=crypto.randomUUID()
    const timestamp=now()
    const manifestJson=JSON.stringify(publishedItems)
    ensureChannelTables(s)
    s.atomic(()=>{
      const dup=dbOne<{id:string}>(s,'SELECT id FROM pack_releases WHERE channel=? AND version=?',channel,version)
      check(!dup,'Версия '+version+' уже опубликована в канале '+channel+'. Укажите новую версию или выполните откат.',409)
      const seq=(dbOne<{m:number|null}>(s,'SELECT max(seq) AS m FROM pack_releases')?.m??0)+1
      dbRun(
        s,
        'INSERT INTO pack_releases(id,channel,version,packName,neoForgeVersion,revision,manifest,note,seq,itemCount,totalSize,createdAt,createdBy) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        releaseId,channel,version,effectivePackName||null,recommendedNeoForge(state.neoForgeVersion),publishedRevision,manifestJson,note,seq,publishedItems.length,totalSize,timestamp,user.id
      )
      dbRun(s,'DELETE FROM pack_channels WHERE channel=?',channel)
      dbRun(s,'INSERT INTO pack_channels(channel,activeReleaseId,updatedAt,updatedBy) VALUES(?,?,?,?)',channel,releaseId,timestamp,user.id)
    })
    onReleaseChanged()
    let latestState=readState(s)
    if(hasName){
      if(effectivePackName)latestState.name=effectivePackName
      else delete latestState.name
      saveState(s,latestState)
    }
    if(channel==='stable'){
      latestState.published=publishedItems
      latestState.publishedVersion=version
      latestState.publishedRevision=publishedRevision
      saveState(s,latestState)
    }
    s.audit(user.id,'pack.publish',channel+':'+version)
    return draft(latestState)
  })
  route('POST','/api/pack/admin/promote',async req=>{
    const user=requireAdmin(req),body=await json(req)
    const releaseId=typeof body.releaseId==='string'?body.releaseId.trim():''
    check(releaseId&&releaseId.length<=64,'Укажите релиз test для продвижения в stable.')
    ensureChannelTables(s)
    const target=dbOne<ReleaseRow>(
      s,
      'SELECT id,channel,version,packName,neoForgeVersion,revision,manifest,note,seq,createdAt,createdBy FROM pack_releases WHERE id=?',
      releaseId
    )
    check(target,'Релиз не найден.',404)
    check(target.channel==='test','Продвигать в stable можно только релиз из test.',409)
    const activeTest=dbOne<{activeReleaseId:string|null}>(s,'SELECT activeReleaseId FROM pack_channels WHERE channel=?','test')
    check(activeTest?.activeReleaseId===releaseId,'Продвигать можно только активный релиз test.',409)
    const items=parseReleaseManifest(target.manifest)
    verifyReleaseBlobs(s,items)
    const timestamp=now()
    let promoted=false
    s.atomic(()=>{
      const currentTest=dbOne<{activeReleaseId:string|null}>(s,'SELECT activeReleaseId FROM pack_channels WHERE channel=?','test')
      check(currentTest?.activeReleaseId===releaseId,'Активный релиз test изменился. Обновите состояние.',409)
      const currentStable=dbOne<{activeReleaseId:string|null}>(s,'SELECT activeReleaseId FROM pack_channels WHERE channel=?','stable')
      if(currentStable?.activeReleaseId===releaseId)return
      dbRun(
        s,
        'INSERT INTO pack_release_promotions(releaseId,channel,promotedAt,promotedBy) VALUES(?,?,?,?) ON CONFLICT(releaseId,channel) DO UPDATE SET promotedAt=excluded.promotedAt,promotedBy=excluded.promotedBy',
        releaseId,'stable',timestamp,user.id
      )
      dbRun(s,'DELETE FROM pack_channels WHERE channel=?','stable')
      dbRun(s,'INSERT INTO pack_channels(channel,activeReleaseId,updatedAt,updatedBy) VALUES(?,?,?,?)','stable',releaseId,timestamp,user.id)
      promoted=true
    })
    if(promoted){
      onReleaseChanged()
      const latestState=readState(s)
      latestState.published=items
      latestState.publishedVersion=target.version
      latestState.publishedRevision=target.revision
      saveState(s,latestState)
      s.audit(user.id,'pack.promote','stable:'+target.version+'#'+releaseId)
    }
    return draft(readState(s))
  })
  route('GET','/api/pack/admin/releases/:id/diff',(req,{id})=>{
    requireAdmin(req)
    ensureChannelTables(s)
    const target=dbOne<ReleaseRow>(
      s,
      'SELECT id,channel,version,packName,neoForgeVersion,revision,manifest,note,seq,createdAt,createdBy FROM pack_releases WHERE id=?',
      id
    )
    check(target,'Релиз не найден.',404)
    const stable=activeReleaseFor(s,'stable')
    const targetItems=parseReleaseManifest(target.manifest)
    const baseItems=stable?parseReleaseManifest(stable.manifest):[]
    const {summary,entries}=buildReleaseDiff(baseItems,targetItems)
    const names=userNames(s,[target.createdBy,stable?.createdBy])
    return {
      release:{
        id:target.id,
        channel:target.channel,
        channels:releaseChannels(s,target),
        version:target.version,
        name:target.packName??null,
        neoForgeVersion:recommendedNeoForge(target.neoForgeVersion),
        revision:target.revision,
        note:target.note,
        fileCount:targetItems.length,
        totalSize:targetItems.reduce((sum,item)=>sum+item.size,0),
        createdAt:target.createdAt,
        createdByName:target.createdBy?names.get(target.createdBy)??null:null,
      },
      stable:stable?{
        id:stable.id,
        version:stable.version,
        name:stable.packName??null,
        neoForgeVersion:recommendedNeoForge(stable.neoForgeVersion),
        revision:stable.revision,
        createdAt:stable.createdAt,
      }:null,
      summary,
      entries,
    }
  })
  route('POST','/api/pack/admin/rollback',async req=>{
    const user=requireAdmin(req),body=await json(req)
    const channel=parseChannel(body.channel)
    const releaseId=typeof body.releaseId==='string'?body.releaseId.trim():''
    const version=typeof body.version==='string'?body.version.trim():''
    check(releaseId||version,'Укажите релиз или версию для отката.')
    ensureChannelTables(s)
    const releaseSelect='SELECT id,channel,version,packName,neoForgeVersion,revision,manifest,note,seq,createdAt,createdBy FROM pack_releases'
    let target:ReleaseRow|null
    if(releaseId){
      target=dbOne<ReleaseRow>(s,releaseSelect+' WHERE id=?',releaseId)
      check(target,'Релиз не найден в канале '+channel+'.',404)
      check(releaseInChannel(s,target,channel),'Релиз не найден в канале '+channel+'.',404)
    }else{
      target=dbOne<ReleaseRow>(s,releaseSelect+' WHERE channel=? AND version=?',channel,version)
      if(!target){
        target=dbOne<ReleaseRow>(
          s,
          'SELECT r.id,r.channel,r.version,r.packName,r.neoForgeVersion,r.revision,r.manifest,r.note,r.seq,r.createdAt,r.createdBy FROM pack_releases r JOIN pack_release_promotions p ON p.releaseId=r.id AND p.channel=? WHERE r.version=? ORDER BY r.seq DESC,r.createdAt DESC LIMIT 1',
          channel,version
        )
      }
      check(target,'Релиз не найден в канале '+channel+'.',404)
    }
    const items=parseReleaseManifest(target.manifest)
    verifyReleaseBlobs(s,items)
    const timestamp=now()
    s.atomic(()=>{
      dbRun(s,'DELETE FROM pack_channels WHERE channel=?',channel)
      dbRun(s,'INSERT INTO pack_channels(channel,activeReleaseId,updatedAt,updatedBy) VALUES(?,?,?,?)',channel,target.id,timestamp,user.id)
    })
    onReleaseChanged()
    const latestState=readState(s)
    if(channel==='stable'){
      latestState.published=items
      latestState.publishedVersion=target.version
      latestState.publishedRevision=target.revision
      saveState(s,latestState)
    }
    s.audit(user.id,'pack.rollback',channel+':'+target.version)
    return draft(latestState)
  })
  route('GET','/api/pack/admin/players',req=>{
    requireAdmin(req)
    ensureChannelTables(s)
    const q=(new URL(req.url).searchParams.get('q')??'').trim()
    check(q.length<=100,'Слишком длинный запрос поиска.')
    const pattern='%'+q.toLowerCase()+'%'
    const rows=q
      ?dbAll<{id:string,name:string,email:string,linked:number,channel:string|null}>(
        s,
        'SELECT u.id,u.name,u.email,u.minecraft IS NOT NULL AS linked,a.channel FROM users u LEFT JOIN pack_channel_access a ON a.userId=u.id WHERE lower(u.name) LIKE ? OR lower(u.email) LIKE ? ORDER BY u.name LIMIT 20',
        pattern,pattern
      )
      :dbAll<{id:string,name:string,email:string,linked:number,channel:string|null}>(
        s,
        'SELECT u.id,u.name,u.email,u.minecraft IS NOT NULL AS linked,a.channel FROM users u LEFT JOIN pack_channel_access a ON a.userId=u.id ORDER BY u.name LIMIT 20'
      )
    return {
      players:rows.map(row=>({
        id:row.id,
        name:row.name,
        email:row.email,
        linked:Boolean(row.linked),
        channel:row.channel==='test'?'test':'stable',
      }))
    }
  })
  route('POST','/api/pack/admin/access',async req=>{
    const user=requireAdmin(req),body=await json(req)
    const targetId=typeof body.userId==='string'?body.userId.trim():''
    check(targetId,'Укажите игрока.')
    const channel=parseChannel(body.channel)
    const target=dbOne<{id:string,name:string}>(s,'SELECT id,name FROM users WHERE id=?',targetId)
    check(target,'Игрок не найден.',404)
    ensureChannelTables(s)
    const timestamp=now()
    s.atomic(()=>{
      dbRun(s,'DELETE FROM pack_channel_access WHERE userId=?',targetId)
      if(channel==='test'){
        dbRun(s,'INSERT INTO pack_channel_access(userId,channel,updatedAt,updatedBy) VALUES(?,?,?,?)',targetId,'test',timestamp,user.id)
      }
    })
    onReleaseChanged(targetId)
    s.audit(user.id,channel==='test'?'pack.access.grant':'pack.access.revoke',targetId+':'+channel)
    return draft(readState(s))
  })
  route('DELETE','/api/pack/admin/access/:userId',(req,{userId})=>{
    const user=requireAdmin(req)
    ensureChannelTables(s)
    dbRun(s,'DELETE FROM pack_channel_access WHERE userId=?',userId)
    onReleaseChanged(userId)
    s.audit(user.id,'pack.access.revoke',userId+':stable')
    return draft(readState(s))
  })
  route('GET','/api/pack/admin/search',async req=>{
    const user=requireAdmin(req);const q=new URL(req.url).searchParams.get('q')?.trim()||''
    check(q.length>=2&&q.length<=100,'Введите от 2 до 100 символов.')
    const response=await outboundFetch('modrinth',MODRINTH_API+'/search?'+new URLSearchParams({query:q,facets:JSON.stringify([['versions:'+TARGET_GAME],['categories:'+TARGET_LOADER]]),limit:'20'}),{signal:AbortSignal.timeout(10000),headers:{'user-agent':MODRINTH_UA}})
    check(response.ok,'Modrinth временно недоступен.',502)
    const result=await response.json() as {hits?:Array<Record<string,unknown>>}
    const hits=await mapLimit((result.hits||[]),4,async hit=>{
      const projectId=String(hit.project_id||'')
      let versions:Array<{versionId:string,version:string,sha512:string,downloadUrl:string}>=[]
      if(projectId){
        const raw=await fetchProjectVersions(projectId)
        if(raw){
          versions=sortVersionsNewest(raw)
            .filter(version=>isCompatibleVersion(version,true))
            .map(version=>{
              const jar=pickPrimaryJar(version)
              return jar?{versionId:version.id!,version:version.version_number!,sha512:jar.sha512,downloadUrl:jar.url}:null
            })
            .filter((entry):entry is {versionId:string,version:string,sha512:string,downloadUrl:string}=>entry!==null)
            .slice(0,10)
        }
      }
      return {projectId,title:hit.title,description:hit.description,iconUrl:modrinthIconUrl(hit.icon_url)?.href,downloads:hit.downloads,versions}
    })
    s.audit(user.id,'pack.search',q.slice(0,100));return {hits}
  })
  const platformDeps:PlatformDeps={
    readState,
    saveState:(store,next)=>saveState(store,next as State),
    makeItem:(store,path,bytes,source,extra)=>makeItem(store,path,bytes,source,extra as Partial<Item>),
    put:(state,item)=>put(state as State,item as Item),
    readBlobBytes:(store,item)=>{
      if(!isSha256(item.sha256))return null
      const path=join(filesDir(store),item.sha256)
      const stat=statSync(path,{throwIfNoEntry:false})
      if(!stat?.isFile()||stat.size<=0||stat.size!==item.size)return null
      try{return new Uint8Array(readFileSync(path))}catch{return null}
    },
    isMediaChatJar,
  }
  registerPlatformStore(s,platformDeps)
  const optionalItemIds=async(req:Request)=>{
    const contentType=req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if(contentType!=='application/json')return undefined
    const body=await json(req,64000)
    if(body.itemIds===undefined)return undefined
    check(Array.isArray(body.itemIds)&&body.itemIds.length<=MAX_ITEMS&&body.itemIds.every(id=>typeof id==='string'&&id.length>0),'Некорректный список itemIds.')
    return body.itemIds as string[]
  }
  route('GET','/api/pack/admin/platform/status',req=>{
    requireAdmin(req)
    return getEnrichmentStatus(s)
  })
  route('POST','/api/pack/admin/platform/enrich',async req=>{
    const user=requireAdmin(req)
    const itemIds=await optionalItemIds(req)
    const result=schedulePlatformEnrichment(s,itemIds)
    s.audit(user.id,'pack.platform.enrich',itemIds?String(itemIds.length):'all')
    return result
  })
  route('POST','/api/pack/admin/update/check',async req=>{
    requireAdmin(req)
    const itemIds=await optionalItemIds(req)
    return await runPlatformEnrichment(s,platformDeps,{itemIds})
  })
  route('GET','/api/pack/admin/item/:id/versions',async(req,{id})=>{
    requireAdmin(req)
    return await listItemVersions(s,platformDeps,id)
  })
  route('POST','/api/pack/admin/item/:id/version',async(req,{id})=>{
    const user=requireAdmin(req)
    const body=await json(req,16000)
    const result=await applyItemVersion(s,platformDeps,id,body)
    s.audit(user.id,'pack.item.version',result.auditDetail)
    return {...draft(result.state as State),previous:result.previous}
  })
  route('POST','/api/pack/admin/item/:id/update',async(req,{id})=>{
    const user=requireAdmin(req)
    const initial=readState(s)
    const entry=initial.items.find(item=>item.id===id)
    check(entry?.updateAvailable,'Нет готового обновления для этого файла.',404)
    check(!isMediaChatJar(entry.path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)
    const next={...entry.updateAvailable}
    const snap={id:entry.id,path:entry.path,sha256:entry.sha256,sha512:entry.sha512.toLowerCase(),projectId:entry.projectId}
    check(isSha512(next.sha512),'Некорректный хеш SHA-512 обновления.',422)
    const {bytes,url:canonicalUrl}=await downloadModrinth(next.downloadUrl,next.sha512)

    const fresh=readState(s)
    const current=fresh.items.find(item=>item.id===snap.id)
    check(
      current&&
      current.path===snap.path&&
      current.sha256===snap.sha256&&
      current.sha512.toLowerCase()===snap.sha512&&
      current.updateAvailable?.versionId===next.versionId&&
      current.updateAvailable?.sha512.toLowerCase()===next.sha512.toLowerCase(),
      'Файл изменился во время обновления. Повторите проверку.',
      409,
    )
    const projectId=current.projectId||snap.projectId
    const updated=makeItem(s,current.path,bytes,'modrinth',{
      ...(current.title?{title:current.title}:{}),
      ...(current.iconUrl?{iconUrl:current.iconUrl}:{}),
      version:next.version,
      sourceUrl:canonicalUrl,
      modrinthUrl:canonicalUrl,
      projectId,
      versionId:next.versionId,
      ...(projectId?{
        platform:'modrinth' as const,
        platformMatch:{
          provider:'modrinth' as const,
          projectId,
          versionId:next.versionId,
          version:next.version,
          url:canonicalUrl,
          method:'hash' as const,
          verified:true,
          matchedAt:now(),
        },
      }:{}),
    } as Partial<Item>)
    updated.id=current.id
    put(fresh,updated)
    saveState(s,fresh)
    s.audit(user.id,'pack.item.update',current.path)
    return draft(fresh)
  })
}

export async function publishedFile(s:Store,digestValue:string,userId?:string){
  if(!isSha256(digestValue))return null
  const release=effectivePackRelease(s,userId)
  const item=release?releaseDownloadIndex(s,release.id)?.get(digestValue):null
  if(!item)return null
  const path=publishedBlob(s,item)
  return path?{path,name:item.name,kind:item.kind}:null
}
