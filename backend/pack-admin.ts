import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,readdirSync,readFileSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs'
import {basename,join} from 'node:path'
import {actor,check,json,now,Problem,type Routes,type Store} from './core'
import {validatePackDependencies} from './pack-dependencies'
import {readArchiveFiles} from './pack-zip'

const MAX_FILE=512*1024*1024
const MAX_ARCHIVE=512*1024*1024
const MAX_UNCOMPRESSED=1024**3
const MAX_TOTAL_PACK=4*1024**3
const MAX_ITEMS=2048
const MAX_NOTE=240
const MODRINTH_API='https://api.modrinth.com/v2'
const MODRINTH_UA='MediaChat/0.1'
const HASH_BATCH=100
const TARGET_GAME='1.21.1'
const TARGET_LOADER='neoforge'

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
  kind:Kind
  source:'upload'|'modrinth'|'manual'
  sourceUrl?:string
  modrinthUrl?:string
  projectId?:string
  versionId?:string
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
  version:string
  revision:number
  note:string
  fileCount:number
  totalSize:number
  createdAt:string
  createdBy:string|null
  createdByName:string|null
  active:boolean
}
type ChannelSummary={
  channel:ReleaseChannel
  activeReleaseId:string|null
  version:string|null
  revision:number|null
  fileCount:number
  totalSize:number
  note:string
  updatedAt:string|null
  updatedBy:string|null
  updatedByName:string|null
  isCurrentDraft:boolean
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
const isMediaChatJar=(path:string)=>path.replaceAll('\\','/').toLowerCase()==='mods/mediachat.jar'
const isUuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
const validGroupName=(value:unknown):value is string=>typeof value==='string'&&value.length<=80&&value.trim().length>0&&!/[\x00-\x1f\x7f]/.test(value)
const approvedPrefix=(path:string)=>
  path.startsWith('mods/')||
  path.startsWith('config/')||
  path.startsWith('defaultconfigs/')||
  path.startsWith('resourcepacks/')||
  path.startsWith('shaderpacks/')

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
function kindFor(path:string):Kind{
  const normalized=path.replaceAll('\\','/')
  return normalized.startsWith('mods/')?'mod':normalized.startsWith('resourcepacks/')?'resourcepack':normalized.startsWith('shaderpacks/')?'shader':'config'
}
function safePath(value:string,kind:Kind){
  const path=value.replaceAll('\\','/')
  check(path.length<=240&&!path.startsWith('/')&&!/^[a-z]:/i.test(path)&&!path.split('/').some(part=>!part||part==='.'||part==='..'||/[. ]$/.test(part)||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part)),'Недопустимый путь файла.')
  const component='[\\p{L}\\p{Nd}_+.,()\\[\\] -]+'
  check((kind==='mod'&&new RegExp('^mods/'+component+'\\.jar$','iu').test(path))||
    (kind==='config'&&new RegExp('^(?:config|defaultconfigs)/'+component+'(?:/'+component+')*\\.(?:toml|json|cfg|properties|yml|yaml|txt)$','iu').test(path))||
    (kind==='resourcepack'&&new RegExp('^resourcepacks/'+component+'\\.zip$','iu').test(path))||
    (kind==='shader'&&new RegExp('^shaderpacks/'+component+'\\.zip$','iu').test(path)),
    'Разрешены mods/*.jar, безопасные config/ и defaultconfigs/, resourcepacks/*.zip и shaderpacks/*.zip.')
  const lower=path.toLowerCase()
  check(!/(^|\/)(?:options\.txt|servers\.dat|usercache\.json|launcher_profiles\.json|logs?|saves|screenshots|journeymap|xaero|auth|token|password|account)(\/|$)/i.test(lower),'Файл содержит личные данные или данные мира.')
  return path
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
async function downloadModrinth(url:string,expectedSha512?:string,expectedSha1?:string){
  const parsed=modrinthUrl(url)
  if(expectedSha512!==undefined)check(isSha512(expectedSha512),'Некорректный хеш SHA-512 Modrinth.',422)
  if(expectedSha1!==undefined)check(isSha1(expectedSha1),'Некорректный хеш SHA-1 Modrinth.',422)
  const response=await fetch(parsed,{signal:AbortSignal.timeout(30000),redirect:'error',headers:{'user-agent':MODRINTH_UA}})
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
    const response=await fetch(MODRINTH_API+endpoint,{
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
    const response=await fetch(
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
    validateOptionalManifest(parsed)
    return parsed as PublishedItem[]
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
);`)
  migrateLegacyStable(s)
  initializedStores.add(s)
}
function activeReleaseFor(s:Store,channel:ReleaseChannel):ReleaseRow|null{
  ensureChannelTables(s)
  return dbOne<ReleaseRow>(
    s,
    'SELECT r.id,r.channel,r.version,r.revision,r.manifest,r.note,r.seq,r.createdAt,r.createdBy FROM pack_channels c JOIN pack_releases r ON r.id=c.activeReleaseId WHERE c.channel=?',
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
    'SELECT id,channel,version,revision,note,seq,itemCount,totalSize,createdAt,createdBy FROM pack_releases ORDER BY seq DESC,createdAt DESC'
  )
  const accessRows=dbAll<{userId:string,name:string,email:string,linked:number,channel:ReleaseChannel,updatedAt:string,updatedBy:string|null}>(
    s,
    "SELECT a.userId,u.name,u.email,u.minecraft IS NOT NULL AS linked,a.channel,a.updatedAt,a.updatedBy FROM pack_channel_access a JOIN users u ON u.id=a.userId WHERE a.channel='test' ORDER BY u.name"
  )
  const activeByChannel=new Map<ReleaseChannel,{activeReleaseId:string|null,updatedAt:string|null,updatedBy:string|null}>()
  for(const row of channelRows)activeByChannel.set(row.channel,{activeReleaseId:row.activeReleaseId,updatedAt:row.updatedAt,updatedBy:row.updatedBy})
  const releaseById=new Map<string,ReleaseMetaRow>()
  for(const row of releaseRows)releaseById.set(row.id,row)
  const names=userNames(s,[
    ...channelRows.map(row=>row.updatedBy),
    ...releaseRows.map(row=>row.createdBy),
  ])
  const summarize=(channel:ReleaseChannel):ChannelSummary=>{
    const entry=activeByChannel.get(channel)
    const active=entry?.activeReleaseId?releaseById.get(entry.activeReleaseId)??null:null
    return {
      channel,
      activeReleaseId:active?.id??null,
      version:active?.version??null,
      revision:active?.revision??null,
      fileCount:active?.itemCount??0,
      totalSize:active?.totalSize??0,
      note:active?.note??'',
      updatedAt:entry?.updatedAt??active?.createdAt??null,
      updatedBy:entry?.updatedBy??active?.createdBy??null,
      updatedByName:(entry?.updatedBy?names.get(entry.updatedBy):active?.createdBy?names.get(active.createdBy):null)??null,
      isCurrentDraft:Boolean(active&&active.revision===state.revision),
    }
  }
  const stable=summarize('stable')
  const test=summarize('test')
  const activeIds=new Set([stable.activeReleaseId,test.activeReleaseId].filter((id):id is string=>Boolean(id)))
  const releases:ReleaseSummary[]=releaseRows.map(row=>({
    id:row.id,
    channel:row.channel,
    version:row.version,
    revision:row.revision,
    note:row.note,
    fileCount:row.itemCount,
    totalSize:row.totalSize,
    createdAt:row.createdAt,
    createdBy:row.createdBy,
    createdByName:row.createdBy?names.get(row.createdBy)??null:null,
    active:activeIds.has(row.id),
  }))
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
const snapshot=(s:Store,state:State)=>({
  version:state.publishedVersion??'',revision:state.revision,
  status:state.publishedVersion&&state.revision===state.publishedRevision?'published':'draft',
  items:state.items,issues:[],bundled:!state.items.some(i=>isMediaChatJar(i.path)),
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
function findServerMediaChatJar(s:Store){
  if(existsSync(s.config.mods)){
    for(const entry of readdirSync(s.config.mods,{withFileTypes:true})){
      if(entry.isFile()&&entry.name.toLowerCase()==='mediachat.jar')return join(s.config.mods,entry.name)
    }
  }
  const bundled=join(import.meta.dir,'..','build','libs','mediachat.jar')
  return existsSync(bundled)?bundled:null
}
function published(s:Store,userId?:string){
  const {release}=resolveActiveRelease(s,userId,activeReleaseFor)
  if(release)return parseReleaseManifest(release.manifest)
  return []
}
export function publishedPack(s:Store,userId?:string){
  const {assigned,effective,release}=resolveActiveRelease(s,userId,activeReleaseFor)
  if(!release)return null
  return {version:release.version,channel:effective,assignedChannel:assigned,items:parseReleaseManifest(release.manifest).map(stripUpdate)}
}
export function effectivePackRelease(s:Store,userId:string){
  return resolveActiveRelease(s,userId,(store,channel)=>dbOne<{id:string,version:string}>(
    store,
    'SELECT r.id,r.version FROM pack_channels c JOIN pack_releases r ON r.id=c.activeReleaseId WHERE c.channel=?',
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
export function registerPackAdmin(s:Store,route:Routes,onReleaseChanged:(userId?:string)=>void){
  ensureChannelTables(s)
  const requireAdmin=(req:Request)=>{
    const user=actor(s,req)
    check(user.isOwner,'Только владелец сервера может управлять сборкой.',403)
    return user
  }
  const draft=(state:State)=>snapshot(s,state)
  route('GET','/api/pack/admin',req=>{
    requireAdmin(req);const state=readState(s)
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
      const {bytes,url:canonicalUrl}=await downloadModrinth(url,expected)
      const fileName=urlFilename(new URL(canonicalUrl))
      const kind=String(body.kind||'mod') as Kind
      check(kind==='mod'||kind==='config'||kind==='resourcepack'||kind==='shader','Недопустимый тип файла.')
      path=safePath(String(body.path||((kind==='mod'?'mods/':kind==='resourcepack'?'resourcepacks/':kind==='shader'?'shaderpacks/':'config/')+fileName)),kind)
      check(kindFor(path)===kind,'Тип файла не соответствует пути.')
      item=makeItem(s,path,bytes,'modrinth',{sourceUrl:canonicalUrl,modrinthUrl:canonicalUrl,projectId:typeof body.projectId==='string'?body.projectId:undefined,versionId:typeof body.versionId==='string'?body.versionId:undefined})
    }else{
      const form=await req.formData(),file=form.get('file')
      check(file instanceof File,'Нужен файл для загрузки.',400)
      check(file.size>0&&file.size<=MAX_FILE,'Размер файла должен быть до 512 МиБ.',413)
      const rawPath=String(form.get('path')||'')
      path=safePath(rawPath,kindFor(rawPath))
      const bytes=new Uint8Array(await file.arrayBuffer())
      item=makeItem(s,path,bytes)
    }
    const state=readState(s);put(state,item);saveState(s,state);s.audit(user.id,'pack.item.add',path)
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
    const form=await req.formData(),file=form.get('file')
    check(file instanceof File&&file.size>0&&file.size<=MAX_ARCHIVE,'Нужен ZIP или mrpack размером до 512 МиБ.',413)
    const mode=String(form.get('mode')||'merge')
    check(mode==='merge'||mode==='replace','Недопустимый режим импорта.')
    const data=new Uint8Array(await file.arrayBuffer())
    const files=await readArchiveFiles(data,{
      maxArchiveBytes:MAX_ARCHIVE,
      maxFileBytes:MAX_FILE,
      maxUncompressedBytes:MAX_UNCOMPRESSED,
      maxEntries:MAX_ITEMS*3,
    })

    type OverrideCandidate={path:string,file:{size:number,bytes():Promise<Uint8Array>}}
    const baseOverrides=new Map<string,OverrideCandidate>()
    const clientOverrides=new Map<string,OverrideCandidate>()
    const mrpack=files.get('modrinth.index.json')

    for(const [name,blob] of files){
      const normalized=name.replaceAll('\\','/')
      if(normalized==='modrinth.index.json')continue
      let target:Map<string,OverrideCandidate>=baseOverrides
      let candidate=normalized
      if(normalized.startsWith('client-overrides/')){
        candidate=normalized.slice('client-overrides/'.length)
        target=clientOverrides
      }else if(normalized.startsWith('overrides/')){
        candidate=normalized.slice('overrides/'.length)
        target=baseOverrides
      }else if(mrpack){
        continue
      }
      if(!approvedPrefix(candidate))continue
      let safe:string
      try{safe=safePath(candidate,kindFor(candidate))}catch{continue}
      if(isMediaChatJar(safe))continue
      check(blob.size<=MAX_FILE,'Файл архива превышает лимит.',413)
      target.set(safe.toLowerCase(),{path:safe,file:blob})
    }

    const finalItems=new Map<string,Item>()
    let totalBytes=0

    if(mrpack){
      let index:MrpackIndex
      try{index=JSON.parse(await mrpack.text()) as MrpackIndex}catch{throw new Problem(400,'Некорректный modrinth.index.json.')}
      check(index.formatVersion===undefined||index.formatVersion===1,'Неподдерживаемая версия формата mrpack.',422)
      check(index.game==='minecraft'&&index.dependencies?.minecraft===TARGET_GAME&&typeof index.dependencies?.neoforge==='string'&&index.dependencies.neoforge.length>0,'mrpack должен быть для Minecraft 1.21.1 и NeoForge.',422)
      check(!index.files||Array.isArray(index.files),'Некорректный список файлов в modrinth.index.json.',400)
      const list=index.files||[]
      check(list.length<=MAX_ITEMS,'В mrpack слишком много файлов.',413)

      type PlannedDownload={safe:string,url:string,sha512:string,sha1:string,fileSize?:number}
      const planned:PlannedDownload[]=[]
      let plannedBytes=0
      for(const entry of list){
        if(entry.env?.client==='unsupported')continue
        const raw=String(entry.path||'').replaceAll('\\','/')
        if(!approvedPrefix(raw))continue
        let safe:string
        try{safe=safePath(raw,kindFor(raw))}catch{continue}
        if(isMediaChatJar(safe))continue
        check(isSha512(entry.hashes?.sha512),'Для файла mrpack отсутствует корректный хеш SHA-512.',422)
        check(isSha1(entry.hashes?.sha1),'Для файла mrpack отсутствует корректный хеш SHA-1.',422)
        if(entry.fileSize!==undefined){
          check(Number.isSafeInteger(entry.fileSize)&&entry.fileSize>0&&entry.fileSize<=MAX_FILE,'Файл mrpack превышает лимит.',413)
          plannedBytes+=entry.fileSize
          check(plannedBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 1 ГиБ.',413)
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
        check(totalBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 1 ГиБ.',413)
        finalItems.set(entry.safe.toLowerCase(),makeItem(s,entry.safe,bytes,'modrinth',{sourceUrl:url,modrinthUrl:url}))
      }
    }

    const mergedOverrides=new Map<string,OverrideCandidate>()
    for(const [key,candidate] of baseOverrides)mergedOverrides.set(key,candidate)
    for(const [key,candidate] of clientOverrides)mergedOverrides.set(key,candidate)

    for(const [key,candidate] of mergedOverrides){
      const bytes=await candidate.file.bytes()
      if(!bytes.length||bytes.length>MAX_FILE)continue
      totalBytes+=bytes.byteLength
      check(totalBytes<=MAX_UNCOMPRESSED,'Распакованный архив больше 1 ГиБ.',413)
      finalItems.set(key,makeItem(s,candidate.path,bytes,'upload'))
    }

    const entries=[...finalItems.values()]
    check(entries.length>0,'В архиве нет файлов mods/ или config/.')
    check(entries.length<=MAX_ITEMS,'В сборке слишком много файлов.',413)

    const state=readState(s)
    if(mode==='replace'){
      state.items=[]
      for(const group of state.optionalGroups??[])group.modIds=[]
    }
    for(const item of entries)put(state,item)
    saveState(s,state)
    s.audit(user.id,'pack.import',String(entries.length))
    return {...draft(state),imported:entries.length}
  })
  route('POST','/api/pack/admin/publish',async req=>{
    const user=requireAdmin(req),body=await json(req),version=String(body.version||'').trim()
    const channel=parseChannel(body.channel,'stable')
    const note=parseNote(body.note)
    check(/^[\p{L}\p{Nd}._+-]{1,64}$/u.test(version),'Недопустимая версия сборки.')
    const state=readState(s)
    const publishedRevision=state.revision
    let media=state.items.find(item=>isMediaChatJar(item.path))
    if(!media){
      const source=findServerMediaChatJar(s)
      if(source){
        const bytes=new Uint8Array(readFileSync(source))
        media=makeItem(s,'mods/MediaChat.jar',bytes,'manual')
      }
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
        'INSERT INTO pack_releases(id,channel,version,revision,manifest,note,seq,itemCount,totalSize,createdAt,createdBy) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        releaseId,channel,version,publishedRevision,manifestJson,note,seq,publishedItems.length,totalSize,timestamp,user.id
      )
      dbRun(s,'DELETE FROM pack_channels WHERE channel=?',channel)
      dbRun(s,'INSERT INTO pack_channels(channel,activeReleaseId,updatedAt,updatedBy) VALUES(?,?,?,?)',channel,releaseId,timestamp,user.id)
    })
    onReleaseChanged()
    let latestState=readState(s)
    if(channel==='stable'){
      latestState.published=publishedItems
      latestState.publishedVersion=version
      latestState.publishedRevision=publishedRevision
      saveState(s,latestState)
    }
    s.audit(user.id,'pack.publish',channel+':'+version)
    return draft(latestState)
  })
  route('POST','/api/pack/admin/rollback',async req=>{
    const user=requireAdmin(req),body=await json(req)
    const channel=parseChannel(body.channel)
    const releaseId=typeof body.releaseId==='string'?body.releaseId.trim():''
    const version=typeof body.version==='string'?body.version.trim():''
    check(releaseId||version,'Укажите релиз или версию для отката.')
    ensureChannelTables(s)
    const target=releaseId
      ?dbOne<ReleaseRow>(s,'SELECT id,channel,version,revision,manifest,note,seq,createdAt,createdBy FROM pack_releases WHERE id=? AND channel=?',releaseId,channel)
      :dbOne<ReleaseRow>(s,'SELECT id,channel,version,revision,manifest,note,seq,createdAt,createdBy FROM pack_releases WHERE channel=? AND version=?',channel,version)
    check(target,'Релиз не найден в канале '+channel+'.',404)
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
    const response=await fetch(MODRINTH_API+'/search?'+new URLSearchParams({query:q,facets:JSON.stringify([['versions:'+TARGET_GAME],['categories:'+TARGET_LOADER]]),limit:'20'}),{signal:AbortSignal.timeout(10000),redirect:'error',headers:{'user-agent':MODRINTH_UA}})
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
      return {projectId,title:hit.title,description:hit.description,iconUrl:hit.icon_url,downloads:hit.downloads,versions}
    })
    s.audit(user.id,'pack.search',q.slice(0,100));return {hits}
  })
  route('POST','/api/pack/admin/update/check',async req=>{
    requireAdmin(req)
    const initial=readState(s)
    const targets=initial.items
      .filter(item=>item.kind==='mod'&&!isMediaChatJar(item.path))
      .map(item=>({
        id:item.id,
        path:item.path,
        sha256:item.sha256,
        sha512:item.sha512.toLowerCase(),
        projectId:item.projectId,
        versionId:item.versionId,
      }))

    if(!targets.length)return {revision:initial.revision,checked:0,updates:[]}

    const uniqueHashes=[...new Set(targets.map(target=>target.sha512).filter(isSha512))]
    const batches=batchArray(uniqueHashes,HASH_BATCH)

    const exactMatches=new Map<string,ExactMatch>()
    const versionFilesChecked=new Set<string>()
    await mapLimit(batches,2,async batch=>{
      const data=await modrinthPostJson<Record<string,ModrinthVersion>>('/version_files',{hashes:batch,algorithm:'sha512'})
      if(!data)return
      for(const h of batch)versionFilesChecked.add(h)
      const allowed=new Set(batch)
      for(const [rawHash,version] of Object.entries(data)){
        const h=rawHash.toLowerCase()
        if(!allowed.has(h))continue
        const matched=matchExactJar(version,h)
        if(matched)exactMatches.set(h,matched)
      }
    })

    const latestByHash=new Map<string,ResolvedUpdate>()
    const versionUpdatesChecked=new Set<string>()
    await mapLimit(batches,2,async batch=>{
      const data=await modrinthPostJson<Record<string,ModrinthVersion>>('/version_files/update',{
        hashes:batch,
        algorithm:'sha512',
        loaders:[TARGET_LOADER],
        game_versions:[TARGET_GAME],
      })
      if(!data)return
      for(const h of batch)versionUpdatesChecked.add(h)
      const allowed=new Set(batch)
      for(const [rawHash,version] of Object.entries(data)){
        const h=rawHash.toLowerCase()
        if(!allowed.has(h))continue
        const candidate=toUpdateCandidate(version)
        if(!candidate)continue
        const exact=exactMatches.get(h)
        if(exact&&candidate.projectId&&candidate.projectId!==exact.projectId)continue
        latestByHash.set(h,candidate)
      }
    })

    const projectIdsToFetch=[...new Set(targets
      .filter(target=>{
        const exact=exactMatches.get(target.sha512)
        const projectId=exact?.projectId||target.projectId
        return Boolean(projectId)&&!latestByHash.has(target.sha512)
      })
      .map(target=>exactMatches.get(target.sha512)?.projectId||target.projectId!)
    )]
    const latestByProject=new Map<string,{checked:boolean,update:ResolvedUpdate|null}>()
    await mapLimit(projectIdsToFetch,4,async projectId=>{
      const raw=await fetchProjectVersions(projectId)
      if(!raw){
        latestByProject.set(projectId,{checked:false,update:null})
        return
      }
      const compatible=sortVersionsNewest(raw)
        .map(toUpdateCandidate)
        .find((entry):entry is ResolvedUpdate=>entry!==null)||null
      latestByProject.set(projectId,{checked:true,update:compatible})
    })

    const fresh=readState(s)
    let changed=false
    const updates:Item[]=[]
    let verified=0

    for(const snap of targets){
      const current=fresh.items.find(item=>item.id===snap.id)
      if(!current||current.path!==snap.path||current.sha256!==snap.sha256||current.sha512.toLowerCase()!==snap.sha512)continue

      const exact=exactMatches.get(snap.sha512)
      if(exact){
        if(
          current.source!=='modrinth'||
          current.projectId!==exact.projectId||
          current.versionId!==exact.versionId||
          current.sourceUrl!==exact.url||
          current.modrinthUrl!==exact.url
        ){
          current.source='modrinth'
          current.projectId=exact.projectId
          current.versionId=exact.versionId
          current.sourceUrl=exact.url
          current.modrinthUrl=exact.url
          changed=true
        }
      }

      let checked=false
      let candidate:ResolvedUpdate|null=null
      const hashUpdate=latestByHash.get(snap.sha512)
      const resolvedProjectId=exact?.projectId||current.projectId
      if(hashUpdate){
        checked=true
        candidate=hashUpdate
      }else if(resolvedProjectId&&latestByProject.has(resolvedProjectId)){
        const projectResult=latestByProject.get(resolvedProjectId)!
        checked=projectResult.checked
        candidate=projectResult.update
      }else if(versionFilesChecked.has(snap.sha512)&&versionUpdatesChecked.has(snap.sha512)&&!resolvedProjectId){
        checked=true
        candidate=null
      }

      if(checked){
        verified++
        if(candidate&&candidate.versionId!==current.versionId&&candidate.sha512!==current.sha512.toLowerCase()){
          const next:UpdateInfo={
            versionId:candidate.versionId,
            version:candidate.version,
            sha512:candidate.sha512,
            downloadUrl:candidate.downloadUrl,
          }
          const prev=current.updateAvailable
          if(
            !prev||
            prev.versionId!==next.versionId||
            prev.version!==next.version||
            prev.sha512!==next.sha512||
            prev.downloadUrl!==next.downloadUrl
          ){
            current.updateAvailable=next
            changed=true
          }
          updates.push(current)
        }else if(current.updateAvailable!==undefined){
          delete current.updateAvailable
          changed=true
        }
      }else if(isStaleOrInvalidUpdate(current)){
        delete current.updateAvailable
        changed=true
      }
    }

    if(changed){
      fresh.revision++
      saveState(s,fresh)
    }
    return {revision:fresh.revision,checked:targets.length,verified,updates}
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
    const updated=makeItem(s,current.path,bytes,'modrinth',{
      sourceUrl:canonicalUrl,
      modrinthUrl:canonicalUrl,
      projectId:current.projectId||snap.projectId,
      versionId:next.versionId,
    })
    updated.id=current.id
    put(fresh,updated)
    saveState(s,fresh)
    s.audit(user.id,'pack.item.update',current.path)
    return draft(fresh)
  })
}

export async function publishedFile(s:Store,digestValue:string,userId?:string){
  if(!isSha256(digestValue))return null
  const item=published(s,userId).find(entry=>entry.sha256===digestValue)
  if(!item)return null
  const path=publishedBlob(s,item)
  return path?{path,name:item.name,kind:item.kind}:null
}
