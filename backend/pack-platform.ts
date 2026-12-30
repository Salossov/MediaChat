import {createHash} from 'node:crypto'
import {basename} from 'node:path'
import {check,now,Problem,type Store} from './core'
import {outboundFetch} from './outbound-proxy'

export const MODRINTH_API='https://api.modrinth.com/v2'
export const MODRINTH_UA='MediaChat/0.1'
export const CURSEFORGE_API='https://api.curseforge.com/v1'
export const CURSEFORGE_NEOFORGE_LOADER=6
export const TARGET_GAME='1.21.1'
export const TARGET_LOADER='neoforge'
export const HASH_BATCH=100
export const MAX_DESCRIPTOR_BYTES=64*1024
export const MAX_VERSION_OPTIONS=50
const MAX_PLATFORM_FILE=512*1024*1024

export type PlatformProvider='modrinth'|'curseforge'
export type MatchMethod='hash'|'packwiz-index'|'fingerprint'|'manual'
export type VersionReleaseType='release'|'beta'|'alpha'|'unknown'

export type UpdateInfo={
  versionId:string
  version:string
  sha512:string
  downloadUrl:string
}

export type PlatformIdentity={
  provider:PlatformProvider
  projectId:string
  versionId?:string
  version?:string
  url?:string
  method:MatchMethod
  verified:boolean
  matchedAt:string
  note?:string
}

export type CurseForgeMeta={
  projectId:string
  fileId?:string
  version?:string
  downloadUrl?:string
  sha1?:string
  matchedAt:string
  method:MatchMethod
  verified:boolean
}

export type PackPlatformItem={
  id:string
  path:string
  name:string
  filename:string
  title?:string
  version?:string
  iconUrl?:string
  kind:'mod'|'config'|'resourcepack'|'shader'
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
  platform?:PlatformProvider
  platformMatch?:PlatformIdentity
  curseforge?:CurseForgeMeta
}

export type PackPlatformState={
  revision:number
  items:PackPlatformItem[]
  optionalGroups?:Array<{id:string,name:string,modIds:string[]}>
}

export type ProviderStatus={
  modrinth:{configured:true}
  curseforge:{configured:boolean,reason?:'missing_api_key',message?:string}
}

export type PlatformVersionOption={
  provider:PlatformProvider
  projectId:string
  versionId:string
  version:string
  versionType:VersionReleaseType
  filename:string
  datePublished:string|null
  size:number|null
  sha512:string|null
  sha1:string|null
  downloadUrl:string|null
  downloadable:boolean
  unavailableReason?:string
  current:boolean
}

export type PackwizDescriptor={
  targetPath:string
  name?:string
  filename:string
  hashFormat?:'sha512'|'sha256'|'sha1'|'md5'
  hash?:string
  downloadUrl?:string
  modrinth?:{modId:string,version?:string}
  curseforge?:{projectId:number,fileId?:number}
}

export type EnrichmentStatus={
  running:boolean
  queuedCount:number
  lastRunAt:string|null
  lastChecked:number
  lastVerified:number
  lastMatched:number
  lastUpdated:number
  lastError:string|null
  providers:ProviderStatus
}

export type EnrichmentResult={
  revision:number
  checked:number
  verified:number
  matched:number
  updates:PackPlatformItem[]
  providers:ProviderStatus
}

export type ModrinthFile={
  hashes?:{sha1?:string,sha512?:string}
  url?:string
  filename?:string
  primary?:boolean
  size?:number
  file_type?:string|null
}

export type ModrinthVersion={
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

export type CurseForgeFileHash={value?:string,algo?:number}
export type CurseForgeFile={
  id?:number
  modId?:number
  isAvailable?:boolean
  displayName?:string
  fileName?:string
  releaseType?:number
  fileDate?:string
  fileLength?:number
  downloadUrl?:string|null
  gameVersions?:string[]
  hashes?:CurseForgeFileHash[]
}

export type PlatformDeps={
  readState:(s:Store)=>PackPlatformState
  saveState:(s:Store,state:PackPlatformState)=>void
  makeItem:(s:Store,path:string,bytes:Uint8Array,source:PackPlatformItem['source'],extra?:Partial<PackPlatformItem>)=>PackPlatformItem
  put:(state:PackPlatformState,item:PackPlatformItem)=>void
  readBlobBytes:(s:Store,item:Pick<PackPlatformItem,'sha256'|'size'>)=>Uint8Array|null
  isMediaChatJar:(path:string)=>boolean
}

type ExactMatch={projectId:string,versionId:string,version?:string,url:string,sha512:string}
type ResolvedUpdate={versionId:string,version:string,sha512:string,downloadUrl:string,projectId?:string}
type StoreEnrichmentState={
  running:boolean
  queueAll:boolean
  queuedIds:Set<string>
  lastRunAt:string|null
  lastChecked:number
  lastVerified:number
  lastMatched:number
  lastUpdated:number
  lastError:string|null
}

const isSha1=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{40}$/i.test(value)
const isSha256=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/i.test(value)
const isSha512=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{128}$/i.test(value)
const isModrinthId=(value:unknown):value is string=>typeof value==='string'&&/^[a-z0-9]{1,32}$/i.test(value)
const isPositiveInt=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0
const isPositiveIntString=(value:unknown):value is string=>typeof value==='string'&&/^[1-9][0-9]{0,15}$/.test(value)
const digest=(bytes:Uint8Array,algorithm:'sha1'|'sha256'|'sha512')=>createHash(algorithm).update(bytes).digest('hex')

export function curseforgeApiKey():string|null{
  const value=(process.env.CURSEFORGE_API_KEY??'').trim()
  return value.length>0?value:null
}

export function getProviderStatus():ProviderStatus{
  const hasKey=Boolean(curseforgeApiKey())
  return {
    modrinth:{configured:true},
    curseforge:hasKey
      ?{configured:true}
      :{configured:false,reason:'missing_api_key',message:'Ключ CurseForge API не настроен на сервере.'},
  }
}

export function modrinthUrl(value:string):URL{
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

export function tryModrinthUrl(value:unknown):URL|null{
  if(typeof value!=='string'||!value)return null
  try{return modrinthUrl(value)}catch{return null}
}

export function curseforgeUrl(value:string):URL{
  let url:URL
  try{url=new URL(value)}catch{throw new Problem(400,'Некорректная ссылка CurseForge.')}
  check(
    url.protocol==='https:'&&
    (url.hostname==='edge.forgecdn.net'||url.hostname==='mediafilez.forgecdn.net')&&
    url.port===''&&
    !url.username&&
    !url.password&&
    !url.search&&
    !url.hash&&
    !url.pathname.includes('\\')&&
    !/%2f|%5c|%2e/i.test(url.pathname)&&
    !url.pathname.split('/').some(part=>part==='..'||part==='.'),
    'Разрешены только канонические HTTPS ссылки forgecdn.net.',
    400,
  )
  return url
}

export function tryCurseForgeUrl(value:unknown):URL|null{
  if(typeof value!=='string'||!value)return null
  try{return curseforgeUrl(value)}catch{return null}
}

function urlFilename(url:URL){
  const raw=basename(url.pathname)
  try{return decodeURIComponent(raw)}catch{return raw}
}

function fileNameFor(file:ModrinthFile,parsed:URL){
  return typeof file.filename==='string'&&file.filename?file.filename:urlFilename(parsed)
}

function isSecondaryArtifact(name:string){
  return /-(sources|javadoc|dev|api)\.jar$/i.test(name)
}

async function readResponseBytes(response:Response,maxBytes:number,label:string):Promise<Uint8Array>{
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
      throw new Problem(413,'Файл '+label+' превышает лимит.')
    }
    chunks.push(value)
  }
  const merged=new Uint8Array(total)
  let offset=0
  for(const chunk of chunks){merged.set(chunk,offset);offset+=chunk.byteLength}
  return merged
}

export async function downloadModrinth(url:string,expectedSha512?:string,expectedSha1?:string){
  const parsed=modrinthUrl(url)
  if(expectedSha512!==undefined)check(isSha512(expectedSha512),'Некорректный хеш SHA-512 Modrinth.',422)
  if(expectedSha1!==undefined)check(isSha1(expectedSha1),'Некорректный хеш SHA-1 Modrinth.',422)
  const response=await outboundFetch('modrinth',parsed,{signal:AbortSignal.timeout(30000),headers:{'user-agent':MODRINTH_UA}})
  check(response.ok,'Не удалось скачать файл с Modrinth.',502)
  const declared=Number(response.headers.get('content-length')||0)
  check(!declared||(Number.isSafeInteger(declared)&&declared>0&&declared<=MAX_PLATFORM_FILE),'Файл Modrinth превышает лимит.',413)
  const bytes=await readResponseBytes(response,MAX_PLATFORM_FILE,'Modrinth')
  check(bytes.length>0&&bytes.length<=MAX_PLATFORM_FILE,'Файл Modrinth превышает лимит.',413)
  if(expectedSha512!==undefined)check(digest(bytes,'sha512')===expectedSha512.toLowerCase(),'Хеш SHA-512 Modrinth не совпадает.',422)
  if(expectedSha1!==undefined)check(digest(bytes,'sha1')===expectedSha1.toLowerCase(),'Хеш SHA-1 Modrinth не совпадает.',422)
  return {bytes,url:parsed.href}
}

export async function downloadCurseForge(url:string,expectedSha1?:string,expectedSize?:number){
  const parsed=curseforgeUrl(url)
  if(expectedSha1!==undefined)check(isSha1(expectedSha1),'Некорректный хеш SHA-1 CurseForge.',422)
  const response=await outboundFetch('curseforge',parsed,{signal:AbortSignal.timeout(30000),headers:{'user-agent':MODRINTH_UA}})
  check(response.ok,'Не удалось скачать файл с CurseForge.',502)
  const declared=Number(response.headers.get('content-length')||0)
  check(!declared||(Number.isSafeInteger(declared)&&declared>0&&declared<=MAX_PLATFORM_FILE),'Файл CurseForge превышает лимит.',413)
  const bytes=await readResponseBytes(response,MAX_PLATFORM_FILE,'CurseForge')
  check(bytes.length>0&&bytes.length<=MAX_PLATFORM_FILE,'Файл CurseForge превышает лимит.',413)
  if(expectedSize!==undefined&&isPositiveInt(expectedSize))check(bytes.byteLength===expectedSize,'Размер файла CurseForge не совпадает.',422)
  if(expectedSha1!==undefined)check(digest(bytes,'sha1')===expectedSha1.toLowerCase(),'Хеш SHA-1 CurseForge не совпадает.',422)
  return {bytes,url:parsed.href}
}

export function isCompatibleVersion(version:ModrinthVersion,requireListed=true){
  if(!version||typeof version!=='object')return false
  if(typeof version.id!=='string'||!version.id)return false
  if(typeof version.version_number!=='string'||!version.version_number)return false
  if(!Array.isArray(version.game_versions)||!version.game_versions.includes(TARGET_GAME))return false
  if(!Array.isArray(version.loaders)||!version.loaders.includes(TARGET_LOADER))return false
  if(requireListed&&version.status!==undefined&&version.status!=='listed')return false
  return true
}

export function pickPrimaryJar(version:ModrinthVersion):{url:string,sha512:string,sha1?:string,filename:string,size?:number}|null{
  if(!Array.isArray(version.files)||!version.files.length)return null
  const valid:Array<{url:string,sha512:string,sha1?:string,filename:string,primary:boolean,size?:number}>=[]
  for(const file of version.files){
    if(!file||typeof file!=='object')continue
    const parsed=tryModrinthUrl(file.url)
    const sha512=file.hashes?.sha512
    if(!parsed||!isSha512(sha512))continue
    const filename=fileNameFor(file,parsed)
    if(!filename.toLowerCase().endsWith('.jar'))continue
    valid.push({
      url:parsed.href,
      sha512:sha512.toLowerCase(),
      sha1:isSha1(file.hashes?.sha1)?file.hashes.sha1.toLowerCase():undefined,
      filename,
      primary:file.primary===true,
      size:isPositiveInt(file.size)?file.size:undefined,
    })
  }
  if(!valid.length)return null
  const primary=valid.find(entry=>entry.primary)
  if(primary)return primary
  return valid.find(entry=>!isSecondaryArtifact(entry.filename))||null
}

export function matchExactJar(version:ModrinthVersion,expectedSha512:string):ExactMatch|null{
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
    return {
      projectId:version.project_id,
      versionId:version.id,
      version:typeof version.version_number==='string'&&version.version_number?version.version_number:undefined,
      url:parsed.href,
      sha512:wanted,
    }
  }
  return null
}

export function sortVersionsNewest(versions:ModrinthVersion[]){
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

function isStaleOrInvalidUpdate(item:PackPlatformItem){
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

async function mapLimit<T,R>(values:T[],limit:number,run:(value:T)=>Promise<R>):Promise<R[]>{
  const result=new Array<R>(values.length);let next=0
  await Promise.all(Array.from({length:Math.min(limit,values.length)},async()=>{
    while(true){const index=next++;if(index>=values.length)return;result[index]=await run(values[index])}
  }))
  return result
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

export function sanitizePlatformText(value:unknown,max:number):string|undefined{
  if(typeof value!=='string')return undefined
  const text=value.replace(/[\p{Cc}\p{Cf}]/gu,'').trim()
  if(!text)return undefined
  return text.slice(0,max)
}

type ModrinthProjectMeta={title?:string,iconUrl?:string,expires:number}
const MODRINTH_PROJECT_TTL_MS=6*60*60_000
const projectMetaCache=new Map<string,ModrinthProjectMeta>()

export async function fetchModrinthProjects(projectIds:string[]):Promise<Map<string,{title?:string,iconUrl?:string}>>{
  const result=new Map<string,{title?:string,iconUrl?:string}>()
  const nowMs=Date.now()
  const missing:string[]=[]
  const unique=[...new Set(projectIds.filter(isModrinthId))]
  for(const id of unique){
    const cached=projectMetaCache.get(id)
    if(cached&&cached.expires>nowMs){
      if(cached.title||cached.iconUrl)result.set(id,{title:cached.title,iconUrl:cached.iconUrl})
    }else{
      missing.push(id)
    }
  }
  const batches=batchArray(missing,HASH_BATCH)
  await mapLimit(batches,2,async batch=>{
    try{
      const response=await outboundFetch('modrinth',
        MODRINTH_API+'/projects?'+new URLSearchParams({ids:JSON.stringify(batch)}),
        {signal:AbortSignal.timeout(10000),redirect:'error',headers:{'user-agent':MODRINTH_UA}},
      )
      if(!response.ok)return
      const data=await response.json()
      if(!Array.isArray(data))return
      const allowed=new Set(batch)
      for(const raw of data){
        if(!raw||typeof raw!=='object')continue
        const entry=raw as Record<string,unknown>
        const id=typeof entry.id==='string'?entry.id:''
        if(!id||!allowed.has(id))continue
        const title=sanitizePlatformText(entry.title,160)
        const iconUrl=tryModrinthUrl(entry.icon_url)?.href
        projectMetaCache.delete(id)
        if(projectMetaCache.size>=2048)projectMetaCache.delete(projectMetaCache.keys().next().value!)
        projectMetaCache.set(id,{title,iconUrl,expires:nowMs+MODRINTH_PROJECT_TTL_MS})
        if(title||iconUrl)result.set(id,{title,iconUrl})
      }
    }catch{
      return
    }
  })
  return result
}

export async function fetchModrinthProjectVersions(projectId:string):Promise<ModrinthVersion[]|null>{
  if(!isModrinthId(projectId))return null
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

/**
 * CurseForge Murmur2 fingerprint (32-bit unsigned, seed 1).
 * Whitespace bytes 0x09, 0x0a, 0x0d, 0x20 are stripped before hashing.
 */
export function curseforgeMurmur2(bytes:Uint8Array):number{
  let length=0
  for(let i=0;i<bytes.length;i++){
    const b=bytes[i]
    if(b!==9&&b!==10&&b!==13&&b!==32)length++
  }
  const m=0x5bd1e995
  let h=(1^length)>>>0
  let num=0
  let shift=0
  for(let i=0;i<bytes.length;i++){
    const b=bytes[i]
    if(b===9||b===10||b===13||b===32)continue
    num|=b<<shift
    shift+=8
    if(shift===32){
      let k=Math.imul(num,m)>>>0
      k=(k^(k>>>24))>>>0
      k=Math.imul(k,m)>>>0
      h=Math.imul(h,m)>>>0
      h=(h^k)>>>0
      num=0
      shift=0
    }
  }
  if(shift>0){
    h=(h^num)>>>0
    h=Math.imul(h,m)>>>0
  }
  h=(h^(h>>>13))>>>0
  h=Math.imul(h,m)>>>0
  h=(h^(h>>>15))>>>0
  return h>>>0
}

function curseforgeFileSha1(file:CurseForgeFile):string|null{
  if(!Array.isArray(file.hashes))return null
  for(const entry of file.hashes){
    if(entry?.algo===1&&isSha1(entry.value))return entry.value.toLowerCase()
  }
  return null
}

function curseforgeReleaseType(value:unknown):VersionReleaseType{
  if(value===1)return 'release'
  if(value===2)return 'beta'
  if(value===3)return 'alpha'
  return 'unknown'
}

function modrinthVersionType(value:unknown):VersionReleaseType{
  if(value==='release'||value==='beta'||value==='alpha')return value
  return 'unknown'
}

async function curseforgePostJson<T>(endpoint:string,payload:unknown,apiKey:string):Promise<T|null>{
  try{
    const response=await outboundFetch('curseforge',CURSEFORGE_API+endpoint,{
      method:'POST',
      signal:AbortSignal.timeout(15000),
      redirect:'error',
      headers:{'content-type':'application/json','x-api-key':apiKey,'user-agent':MODRINTH_UA},
      body:JSON.stringify(payload),
    })
    if(!response.ok)return null
    const data=await response.json()
    return data&&typeof data==='object'&&!Array.isArray(data)?data as T:null
  }catch{
    return null
  }
}

export async function fetchCurseForgeModFiles(projectId:string,apiKey:string):Promise<CurseForgeFile[]|null>{
  if(!isPositiveIntString(projectId))return null
  try{
    const params=new URLSearchParams({
      gameVersion:TARGET_GAME,
      modLoaderType:String(CURSEFORGE_NEOFORGE_LOADER),
      pageSize:String(MAX_VERSION_OPTIONS),
    })
    const response=await outboundFetch('curseforge',CURSEFORGE_API+'/mods/'+encodeURIComponent(projectId)+'/files?'+params,{
      signal:AbortSignal.timeout(10000),
      redirect:'error',
      headers:{'x-api-key':apiKey,'user-agent':MODRINTH_UA},
    })
    if(!response.ok)return null
    const data=await response.json() as {data?:unknown}
    return Array.isArray(data?.data)?data.data as CurseForgeFile[]:null
  }catch{
    return null
  }
}

function isCurseForgeCompatible(file:CurseForgeFile):boolean{
  if(!file||typeof file!=='object')return false
  if(!isPositiveInt(file.id)||!isPositiveInt(file.modId))return false
  if(typeof file.fileName!=='string'||!file.fileName.toLowerCase().endsWith('.jar'))return false
  if(isSecondaryArtifact(file.fileName))return false
  if(Array.isArray(file.gameVersions)&&file.gameVersions.length>0){
    if(!file.gameVersions.includes(TARGET_GAME))return false
    const loaderTags=file.gameVersions.filter(v=>/^(forge|neoforge|fabric|quilt)$/i.test(v))
    if(loaderTags.length>0&&!loaderTags.some(v=>v.toLowerCase()==='neoforge'))return false
  }
  return true
}

function toCurseForgeVersionOption(
  projectId:string,
  file:CurseForgeFile,
  currentFileId?:string,
  currentSha1?:string,
):PlatformVersionOption|null{
  if(!isCurseForgeCompatible(file))return null
  const fileId=String(file.id!)
  const sha1=curseforgeFileSha1(file)
  const parsedUrl=tryCurseForgeUrl(file.downloadUrl)
  const available=file.isAvailable!==false&&parsedUrl!==null
  const unavailableReason=file.isAvailable===false
    ?'Файл недоступен на CurseForge.'
    :parsedUrl===null
      ?'Автор отключил загрузку через сторонние приложения.'
      :undefined
  return {
    provider:'curseforge',
    projectId,
    versionId:fileId,
    version:typeof file.displayName==='string'&&file.displayName?file.displayName:file.fileName!,
    versionType:curseforgeReleaseType(file.releaseType),
    filename:file.fileName!,
    datePublished:typeof file.fileDate==='string'&&file.fileDate?file.fileDate:null,
    size:isPositiveInt(file.fileLength)?file.fileLength:null,
    sha512:null,
    sha1,
    downloadUrl:available?parsedUrl!.href:null,
    downloadable:available,
    ...(unavailableReason?{unavailableReason}:{}),
    current:Boolean((currentFileId&&fileId===currentFileId)||(currentSha1&&sha1&&sha1===currentSha1.toLowerCase())),
  }
}

function safeDescriptorFilename(value:unknown,baseDir:'mods'|'resourcepacks'|'shaderpacks'):string|null{
  if(typeof value!=='string')return null
  const name=value.trim()
  if(!name||name.length>200||name.includes('/')||name.includes('\\'))return null
  if(name==='.'||name==='..'||/[. ]$/.test(name)||/[\x00-\x1f\x7f]/.test(name))return null
  if(/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name))return null
  const ext=baseDir==='mods'?'.jar':'.zip'
  if(!name.toLowerCase().endsWith(ext))return null
  return name
}

function descriptorBaseAndPriority(rawPath:string):{baseDir:'mods'|'resourcepacks'|'shaderpacks',priority:number}|null{
  const normalized=rawPath.replaceAll('\\','/')
  let rel=normalized
  let priority=0
  if(normalized.startsWith('client-overrides/')){
    rel=normalized.slice('client-overrides/'.length)
    priority=2
  }else if(normalized.startsWith('overrides/')){
    rel=normalized.slice('overrides/'.length)
    priority=1
  }
  rel=rel.replace(/^\.?minecraft\//,'')
  const lower=rel.toLowerCase()
  if(!lower.endsWith('.pw.toml'))return null
  const match=rel.match(/^(?:(mods|resourcepacks|shaderpacks)\/)?\.index\/[^/]+\.pw\.toml$/i)
  if(!match)return null
  const dir=(match[1]?.toLowerCase()||'mods') as 'mods'|'resourcepacks'|'shaderpacks'
  return {baseDir:dir,priority}
}

function isRecord(value:unknown):value is Record<string,unknown>{
  return Boolean(value)&&typeof value==='object'&&!Array.isArray(value)
}

/**
 * Extracts safe Packwiz (.index/*.pw.toml) descriptors from an archive file map.
 * Descriptors are keyed by lowercase target path (e.g. "mods/sodium.jar").
 * Identities are NOT trusted until verified against the actual file hash via applyPackwizDescriptor.
 */
export async function extractPackwizDescriptors(
  files:Map<string,{size:number,text():Promise<string>}>,
):Promise<Map<string,PackwizDescriptor>>{
  const results=new Map<string,{priority:number,descriptor:PackwizDescriptor}>()
  for(const [rawPath,entry] of files){
    const meta=descriptorBaseAndPriority(rawPath)
    if(!meta)continue
    if(!entry||entry.size<=0||entry.size>MAX_DESCRIPTOR_BYTES)continue
    let parsed:unknown
    try{
      const content=await entry.text()
      if(content.length>MAX_DESCRIPTOR_BYTES)continue
      parsed=Bun.TOML.parse(content)
    }catch{
      continue
    }
    if(!isRecord(parsed))continue
    const filename=safeDescriptorFilename(parsed.filename,meta.baseDir)
    if(!filename)continue
    const targetPath=meta.baseDir+'/'+filename
    const key=targetPath.toLowerCase()

    const download=isRecord(parsed.download)?parsed.download:undefined
    const rawFormat=typeof download?.['hash-format']==='string'?download['hash-format'].toLowerCase():undefined
    const rawHash=typeof download?.hash==='string'?download.hash.trim().toLowerCase():undefined
    let hashFormat:PackwizDescriptor['hashFormat']
    let hash:string|undefined
    if(rawFormat==='sha512'&&isSha512(rawHash)){hashFormat='sha512';hash=rawHash}
    else if(rawFormat==='sha256'&&isSha256(rawHash)){hashFormat='sha256';hash=rawHash}
    else if(rawFormat==='sha1'&&isSha1(rawHash)){hashFormat='sha1';hash=rawHash}
    else if(rawFormat==='md5'&&typeof rawHash==='string'&&/^[a-f0-9]{32}$/.test(rawHash)){hashFormat='md5';hash=rawHash}

    const rawUrl=typeof download?.url==='string'?download.url:undefined
    const downloadUrl=rawUrl&&(tryModrinthUrl(rawUrl)||tryCurseForgeUrl(rawUrl))?.href

    const update=isRecord(parsed.update)?parsed.update:undefined
    const modrinthSection=isRecord(update?.modrinth)?update.modrinth:undefined
    const modrinthModId=modrinthSection?.['mod-id']
    const modrinthVersion=modrinthSection?.version
    const modrinth=isModrinthId(modrinthModId)
      ?{modId:modrinthModId,version:isModrinthId(modrinthVersion)?modrinthVersion:undefined}
      :undefined

    const cfSection=isRecord(update?.curseforge)?update.curseforge:undefined
    const cfProjectId=cfSection?.['project-id']
    const cfFileId=cfSection?.['file-id']
    const curseforge=isPositiveInt(cfProjectId)
      ?{projectId:cfProjectId,fileId:isPositiveInt(cfFileId)?cfFileId:undefined}
      :undefined

    if(!modrinth&&!curseforge&&!downloadUrl)continue

    const descriptor:PackwizDescriptor={
      targetPath,
      name:typeof parsed.name==='string'&&parsed.name.trim()?parsed.name.trim().slice(0,120):undefined,
      filename,
      ...(hashFormat&&hash?{hashFormat,hash}:{}),
      ...(downloadUrl?{downloadUrl}:{}),
      ...(modrinth?{modrinth}:{}),
      ...(curseforge?{curseforge}:{}),
    }

    const existing=results.get(key)
    if(!existing||meta.priority>=existing.priority){
      results.set(key,{priority:meta.priority,descriptor})
    }
  }
  const out=new Map<string,PackwizDescriptor>()
  for(const [key,entry] of results)out.set(key,entry.descriptor)
  return out
}

function descriptorMatchesBytes(descriptor:PackwizDescriptor,bytes:Uint8Array):boolean{
  if(!descriptor.hashFormat||!descriptor.hash)return false
  if(descriptor.hashFormat==='md5')return false
  const actual=digest(bytes,descriptor.hashFormat).toLowerCase()
  return actual===descriptor.hash.toLowerCase()
}

/**
 * Applies a Packwiz descriptor to an item ONLY if a strong cryptographic hash (sha512/sha256/sha1)
 * in the descriptor matches the actual uploaded JAR bytes. Never guesses or trusts unverified IDs.
 */
export function applyPackwizDescriptor(item:PackPlatformItem,descriptor:PackwizDescriptor,source:Uint8Array|{sha1?:string}):boolean{
  const expected=descriptor.hash
  const format=descriptor.hashFormat
  if(!expected||!format||format==='md5')return false
  const matches=source instanceof Uint8Array
    ?descriptorMatchesBytes(descriptor,source)
    :(format==='sha1'?source.sha1:item[format])===expected
  if(!matches)return false
  const timestamp=now()

  if(descriptor.modrinth){
    const canonicalUrl=descriptor.downloadUrl?tryModrinthUrl(descriptor.downloadUrl)?.href:undefined
    const safeTitle=sanitizePlatformText(descriptor.name,160)
    if(safeTitle&&!item.title)item.title=safeTitle
    item.source='modrinth'
    item.projectId=descriptor.modrinth.modId
    if(descriptor.modrinth.version)item.versionId=descriptor.modrinth.version
    if(canonicalUrl){
      item.sourceUrl=canonicalUrl
      item.modrinthUrl=canonicalUrl
    }
    item.platform='modrinth'
    item.platformMatch={
      provider:'modrinth',
      projectId:descriptor.modrinth.modId,
      ...(descriptor.modrinth.version?{versionId:descriptor.modrinth.version}:{}),
      ...(canonicalUrl?{url:canonicalUrl}:{}),
      method:'packwiz-index',
      verified:true,
      matchedAt:timestamp,
    }
    return true
  }

  if(descriptor.curseforge){
    const projectId=String(descriptor.curseforge.projectId)
    const fileId=descriptor.curseforge.fileId?String(descriptor.curseforge.fileId):undefined
    const canonicalUrl=descriptor.downloadUrl?tryCurseForgeUrl(descriptor.downloadUrl)?.href:undefined
    const sha1=format==='sha1'?expected:source instanceof Uint8Array?digest(source,'sha1'):source.sha1
    const safeTitle=sanitizePlatformText(descriptor.name,160)
    if(safeTitle&&!item.title)item.title=safeTitle
    item.platform='curseforge'
    item.curseforge={
      projectId,
      ...(fileId?{fileId}:{}),
      ...(canonicalUrl?{downloadUrl:canonicalUrl}:{}),
      sha1,
      matchedAt:timestamp,
      method:'packwiz-index',
      verified:true,
    }
    item.platformMatch={
      provider:'curseforge',
      projectId,
      ...(fileId?{versionId:fileId}:{}),
      ...(canonicalUrl?{url:canonicalUrl}:{}),
      method:'packwiz-index',
      verified:true,
      matchedAt:timestamp,
    }
    return true
  }

  if(descriptor.downloadUrl){
    const mrUrl=tryModrinthUrl(descriptor.downloadUrl)
    if(mrUrl){
      const match=mrUrl.pathname.match(/^\/data\/([a-z0-9]{1,32})\/versions\/([a-z0-9]{1,32})\//i)
      if(match){
        item.source='modrinth'
        item.projectId=match[1]
        item.versionId=match[2]
        item.sourceUrl=mrUrl.href
        item.modrinthUrl=mrUrl.href
        item.platform='modrinth'
        item.platformMatch={
          provider:'modrinth',
          projectId:match[1],
          versionId:match[2],
          url:mrUrl.href,
          method:'packwiz-index',
          verified:true,
          matchedAt:timestamp,
        }
        return true
      }
    }
  }

  return false
}

export function resolveItemProvider(item:PackPlatformItem):{provider:PlatformProvider,projectId:string,versionId?:string}|null{
  const mrFromUrl=tryModrinthUrl(item.modrinthUrl)?.pathname.match(/^\/data\/([a-z0-9]{1,32})\/versions\//i)?.[1]
  const mrProjectId=mrFromUrl??(
    (item.source==='modrinth'||item.platform==='modrinth'||item.platformMatch?.provider==='modrinth')&&isModrinthId(item.projectId)
      ?item.projectId
      :undefined
  )
  if(mrProjectId){
    return {provider:'modrinth',projectId:mrProjectId,versionId:item.versionId??item.platformMatch?.versionId}
  }
  const cfProjectId=item.curseforge?.projectId??(item.platformMatch?.provider==='curseforge'?item.platformMatch.projectId:undefined)
  if(cfProjectId&&isPositiveIntString(cfProjectId)){
    return {provider:'curseforge',projectId:cfProjectId,versionId:item.curseforge?.fileId??item.platformMatch?.versionId}
  }
  return null
}

const storeRegistry=new WeakMap<Store,PlatformDeps>()
const enrichmentStates=new WeakMap<Store,StoreEnrichmentState>()

export function registerPlatformStore(s:Store,deps:PlatformDeps){
  storeRegistry.set(s,deps)
}

function getEnrichmentState(s:Store):StoreEnrichmentState{
  let state=enrichmentStates.get(s)
  if(!state){
    state={
      running:false,
      queueAll:false,
      queuedIds:new Set(),
      lastRunAt:null,
      lastChecked:0,
      lastVerified:0,
      lastMatched:0,
      lastUpdated:0,
      lastError:null,
    }
    enrichmentStates.set(s,state)
  }
  return state
}

export function getEnrichmentStatus(s:Store):EnrichmentStatus{
  const st=getEnrichmentState(s)
  return {
    running:st.running,
    queuedCount:st.queueAll?-1:st.queuedIds.size,
    lastRunAt:st.lastRunAt,
    lastChecked:st.lastChecked,
    lastVerified:st.lastVerified,
    lastMatched:st.lastMatched,
    lastUpdated:st.lastUpdated,
    lastError:st.lastError,
    providers:getProviderStatus(),
  }
}

export async function runPlatformEnrichment(
  s:Store,
  deps:PlatformDeps,
  options:{itemIds?:string[]}={},
):Promise<EnrichmentResult>{
  const providers=getProviderStatus()
  const initial=deps.readState(s)
  const filterIds=options.itemIds?.length?new Set(options.itemIds):null
  const targets=initial.items
    .filter(item=>item.kind==='mod'&&!deps.isMediaChatJar(item.path)&&(!filterIds||filterIds.has(item.id)))
    .map(item=>({
      id:item.id,
      path:item.path,
      sha256:item.sha256,
      sha512:item.sha512.toLowerCase(),
      size:item.size,
      projectId:item.projectId,
      versionId:item.versionId,
      curseforgeProjectId:item.curseforge?.projectId,
    }))

  if(!targets.length)return {revision:initial.revision,checked:0,verified:0,matched:0,updates:[],providers}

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
    const raw=await fetchModrinthProjectVersions(projectId)
    if(!raw){
      latestByProject.set(projectId,{checked:false,update:null})
      return
    }
    const compatible=sortVersionsNewest(raw)
      .map(toUpdateCandidate)
      .find((entry):entry is ResolvedUpdate=>entry!==null)||null
    latestByProject.set(projectId,{checked:true,update:compatible})
  })

  const metaProjectIds=[...new Set(targets
    .map(target=>{
      const exact=exactMatches.get(target.sha512)
      const current=initial.items.find(item=>item.id===target.id)
      const projectId=exact?.projectId||(current?.source==='modrinth'||current?.platform==='modrinth'||current?.platformMatch?.provider==='modrinth'?current?.projectId:undefined)
      if(!projectId||!isModrinthId(projectId))return null
      if(current?.title&&current?.iconUrl)return null
      return projectId
    })
    .filter((id):id is string=>id!==null)
  )]
  const projectMetaById=metaProjectIds.length?await fetchModrinthProjects(metaProjectIds):new Map<string,{title?:string,iconUrl?:string}>()

  // Optional CurseForge fingerprint matching (only when explicitly configured with CURSEFORGE_API_KEY)
  const cfKey=curseforgeApiKey()
  const cfMatches=new Map<string,{projectId:string,fileId:string,version?:string,downloadUrl?:string,sha1?:string}>()
  if(cfKey){
    const unmatchedForCf=targets.filter(t=>!exactMatches.has(t.sha512)&&!t.projectId&&!t.curseforgeProjectId)
    if(unmatchedForCf.length>0){
      const byFingerprint=new Map<number,string[]>()
      for(const target of unmatchedForCf){
        const bytes=deps.readBlobBytes(s,{sha256:target.sha256,size:target.size})
        if(!bytes)continue
        const fp=curseforgeMurmur2(bytes)
        const list=byFingerprint.get(fp)??[]
        list.push(target.sha512)
        byFingerprint.set(fp,list)
      }
      const fpBatches=batchArray([...byFingerprint.keys()],HASH_BATCH)
      await mapLimit(fpBatches,2,async batch=>{
        const res=await curseforgePostJson<{
          data?:{exactMatches?:Array<{id?:number,file?:CurseForgeFile}>}
        }>('/fingerprints',{fingerprints:batch},cfKey)
        const matches=res?.data?.exactMatches
        if(!Array.isArray(matches))return
        for(const match of matches){
          const file=match?.file
          if(!file||!isPositiveInt(file.modId)||!isPositiveInt(file.id))continue
          const fileFp=(file as {fileFingerprint?:number}).fileFingerprint
          if(typeof fileFp!=='number')continue
          const hashes=byFingerprint.get(fileFp)
          if(!hashes?.length)continue
          const sha1=curseforgeFileSha1(file)??undefined
          const parsedUrl=file.isAvailable!==false?tryCurseForgeUrl(file.downloadUrl)?.href:undefined
          for(const sha512 of hashes){
            cfMatches.set(sha512,{
              projectId:String(file.modId),
              fileId:String(file.id),
              version:typeof file.displayName==='string'&&file.displayName?file.displayName:file.fileName,
              downloadUrl:parsedUrl,
              sha1,
            })
          }
        }
      })
    }
  }

  const fresh=deps.readState(s)
  const timestamp=now()
  let changed=false
  const updates:PackPlatformItem[]=[]
  let verified=0
  let matched=0

  for(const snap of targets){
    const current=fresh.items.find(item=>item.id===snap.id)
    if(!current||current.path!==snap.path||current.sha256!==snap.sha256||current.sha512.toLowerCase()!==snap.sha512)continue

    const exact=exactMatches.get(snap.sha512)
    if(exact){
      matched++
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
      if(
        current.platform!=='modrinth'||
        current.platformMatch?.provider!=='modrinth'||
        current.platformMatch?.projectId!==exact.projectId||
        current.platformMatch?.versionId!==exact.versionId||
        current.platformMatch?.url!==exact.url||
        current.platformMatch?.method!=='hash'||
        current.platformMatch?.verified!==true||
        (exact.version!==undefined&&current.platformMatch?.version!==exact.version)
      ){
        current.platform='modrinth'
        current.platformMatch={
          provider:'modrinth',
          projectId:exact.projectId,
          versionId:exact.versionId,
          ...(exact.version!==undefined?{version:exact.version}:{}),
          url:exact.url,
          method:'hash',
          verified:true,
          matchedAt:timestamp,
        }
        changed=true
      }
      if(exact.version!==undefined&&current.version!==exact.version){
        current.version=exact.version
        changed=true
      }
    }else{
      const cf=cfMatches.get(snap.sha512)
      if(cf){
        matched++
        if(
          current.platform!=='curseforge'||
          current.curseforge?.projectId!==cf.projectId||
          current.curseforge?.fileId!==cf.fileId||
          current.platformMatch?.provider!=='curseforge'||
          current.platformMatch?.projectId!==cf.projectId||
          current.platformMatch?.versionId!==cf.fileId
        ){
          current.platform='curseforge'
          current.curseforge={
            projectId:cf.projectId,
            fileId:cf.fileId,
            ...(cf.version?{version:cf.version}:{}),
            ...(cf.downloadUrl?{downloadUrl:cf.downloadUrl}:{}),
            ...(cf.sha1?{sha1:cf.sha1}:{}),
            matchedAt:timestamp,
            method:'fingerprint',
            verified:true,
          }
          current.platformMatch={
            provider:'curseforge',
            projectId:cf.projectId,
            versionId:cf.fileId,
            ...(cf.version?{version:cf.version}:{}),
            ...(cf.downloadUrl?{url:cf.downloadUrl}:{}),
            method:'fingerprint',
            verified:true,
            matchedAt:timestamp,
          }
          if(cf.version&&current.version!==cf.version)current.version=cf.version
          changed=true
        }
      }
    }

    const mrProjectId=exact?.projectId||(current.source==='modrinth'||current.platform==='modrinth'||current.platformMatch?.provider==='modrinth'?current.projectId:undefined)
    if(mrProjectId){
      const meta=projectMetaById.get(mrProjectId)
      if(meta?.title&&current.title!==meta.title){
        current.title=meta.title
        changed=true
      }
      if(meta?.iconUrl&&current.iconUrl!==meta.iconUrl){
        current.iconUrl=meta.iconUrl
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
    deps.saveState(s,fresh)
  }

  const st=getEnrichmentState(s)
  st.lastRunAt=timestamp
  st.lastChecked=targets.length
  st.lastVerified=verified
  st.lastMatched=matched
  st.lastUpdated=updates.length
  st.lastError=null

  return {revision:fresh.revision,checked:targets.length,verified,matched,updates,providers}
}

async function drainEnrichmentQueue(s:Store,deps:PlatformDeps){
  const st=getEnrichmentState(s)
  if(st.running)return
  st.running=true
  try{
    while(st.queueAll||st.queuedIds.size>0){
      const runAll=st.queueAll
      const ids=runAll?undefined:[...st.queuedIds]
      st.queueAll=false
      st.queuedIds.clear()
      await runPlatformEnrichment(s,deps,{itemIds:ids})
    }
  }catch(error){
    st.lastRunAt=now()
    st.lastError=error instanceof Error?error.message:'Не удалось выполнить проверку платформ.'
  }finally{
    st.running=false
  }
}

/**
 * Schedules non-blocking background platform enrichment for the given item IDs (or all mods if omitted).
 * Concurrent calls coalesce into a single sequential runner per Store so state.json edits are never lost.
 */
export function schedulePlatformEnrichment(s:Store,itemIds?:string[]):EnrichmentStatus&{scheduled:boolean}{
  const deps=storeRegistry.get(s)
  if(!deps){
    return {scheduled:false,...getEnrichmentStatus(s)}
  }
  const st=getEnrichmentState(s)
  if(!itemIds||!itemIds.length){
    st.queueAll=true
    st.queuedIds.clear()
  }else if(!st.queueAll){
    for(const id of itemIds){
      if(typeof id==='string'&&id)st.queuedIds.add(id)
    }
  }
  if(!st.running){
    queueMicrotask(()=>{void drainEnrichmentQueue(s,deps)})
  }
  return {scheduled:true,...getEnrichmentStatus(s)}
}

export async function listItemVersions(s:Store,deps:PlatformDeps,itemId:string){
  const providers=getProviderStatus()
  const state=deps.readState(s)
  const item=state.items.find(entry=>entry.id===itemId)
  check(item,'Файл черновика не найден.',404)
  check(item.kind==='mod','Выбор версии поддерживается только для модов.',400)
  check(!deps.isMediaChatJar(item.path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)

  const resolved=resolveItemProvider(item)
  if(!resolved){
    return {
      itemId:item.id,
      path:item.path,
      matched:false,
      provider:null,
      projectId:null,
      currentVersionId:null,
      currentVersion:null,
      currentSha512:item.sha512,
      currentSha256:item.sha256,
      versions:[] as PlatformVersionOption[],
      providers,
    }
  }

  if(resolved.provider==='modrinth'){
    const raw=await fetchModrinthProjectVersions(resolved.projectId)
    check(raw,'Modrinth временно недоступен.',502)
    const lowerSha512=item.sha512.toLowerCase()
    const versions:PlatformVersionOption[]=sortVersionsNewest(raw)
      .filter(version=>isCompatibleVersion(version,true))
      .map(version=>{
        const jar=pickPrimaryJar(version)
        if(!jar)return null
        const option:PlatformVersionOption={
          provider:'modrinth',
          projectId:resolved.projectId,
          versionId:version.id!,
          version:version.version_number!,
          versionType:modrinthVersionType(version.version_type),
          filename:jar.filename,
          datePublished:typeof version.date_published==='string'&&version.date_published?version.date_published:null,
          size:jar.size??null,
          sha512:jar.sha512,
          sha1:jar.sha1??null,
          downloadUrl:jar.url,
          downloadable:true,
          current:version.id===resolved.versionId||jar.sha512===lowerSha512,
        }
        return option
      })
      .filter((entry):entry is PlatformVersionOption=>entry!==null)
      .slice(0,MAX_VERSION_OPTIONS)
    const currentOpt=versions.find(v=>v.current)
    return {
      itemId:item.id,
      path:item.path,
      matched:true,
      provider:'modrinth' as PlatformProvider,
      projectId:resolved.projectId,
      currentVersionId:resolved.versionId??currentOpt?.versionId??null,
      currentVersion:currentOpt?.version??item.platformMatch?.version??null,
      currentSha512:item.sha512,
      currentSha256:item.sha256,
      versions,
      providers,
    }
  }

  const cfKey=curseforgeApiKey()
  if(!cfKey){
    return {
      itemId:item.id,
      path:item.path,
      matched:true,
      provider:'curseforge' as PlatformProvider,
      projectId:resolved.projectId,
      currentVersionId:resolved.versionId??null,
      currentVersion:item.curseforge?.version??item.platformMatch?.version??null,
      currentSha512:item.sha512,
      currentSha256:item.sha256,
      versions:[] as PlatformVersionOption[],
      providers,
      warning:'Ключ CurseForge API не настроен на сервере.',
    }
  }

  const raw=await fetchCurseForgeModFiles(resolved.projectId,cfKey)
  check(raw,'CurseForge временно недоступен.',502)
  const versions=raw
    .map(file=>toCurseForgeVersionOption(resolved.projectId,file,resolved.versionId,item.curseforge?.sha1))
    .filter((entry):entry is PlatformVersionOption=>entry!==null)
    .sort((a,b)=>(Date.parse(b.datePublished||'')||0)-(Date.parse(a.datePublished||'')||0))
    .slice(0,MAX_VERSION_OPTIONS)
  const currentOpt=versions.find(v=>v.current)
  return {
    itemId:item.id,
    path:item.path,
    matched:true,
    provider:'curseforge' as PlatformProvider,
    projectId:resolved.projectId,
    currentVersionId:resolved.versionId??currentOpt?.versionId??null,
    currentVersion:currentOpt?.version??item.curseforge?.version??item.platformMatch?.version??null,
    currentSha512:item.sha512,
    currentSha256:item.sha256,
    versions,
    providers,
  }
}

export async function applyItemVersion(
  s:Store,
  deps:PlatformDeps,
  itemId:string,
  body:Record<string,unknown>,
){
  const provider=body.provider
  check(provider==='modrinth'||provider==='curseforge','Укажите платформу modrinth или curseforge.')
  const versionId=typeof body.versionId==='string'?body.versionId.trim():''
  check(versionId.length>0&&versionId.length<=64,'Укажите идентификатор версии.')
  const expectedSha256=body.expectedSha256
  if(expectedSha256!==undefined)check(isSha256(expectedSha256),'Некорректный expectedSha256.',400)
  const expectedRevision=body.expectedRevision
  if(expectedRevision!==undefined)check(typeof expectedRevision==='number'&&Number.isSafeInteger(expectedRevision)&&expectedRevision>=0,'Некорректный expectedRevision.',400)
  const assertedSha512=body.sha512
  if(assertedSha512!==undefined)check(isSha512(assertedSha512),'Некорректный хеш SHA-512.',422)

  const initial=deps.readState(s)
  if(expectedRevision!==undefined)check(initial.revision===expectedRevision,'Черновик изменился. Обновите список модов.',409)
  const entry=initial.items.find(item=>item.id===itemId)
  check(entry,'Файл черновика не найден.',404)
  check(entry.kind==='mod','Выбор версии поддерживается только для модов.',400)
  check(!deps.isMediaChatJar(entry.path),'MediaChat.jar управляется сервером и не заменяется через черновик.',403)
  if(expectedSha256!==undefined)check(entry.sha256.toLowerCase()===expectedSha256.toLowerCase(),'Файл изменился. Обновите список модов.',409)

  const resolved=resolveItemProvider(entry)
  check(resolved&&resolved.provider===provider,'Мод не сопоставлен с указанной платформой.',422)

  const snap={
    id:entry.id,
    path:entry.path,
    filename:entry.filename,
    sha256:entry.sha256,
    sha512:entry.sha512.toLowerCase(),
    versionId:entry.versionId,
    projectId:resolved.projectId,
  }

  let downloadedBytes:Uint8Array
  let canonicalUrl:string
  let selectedVersionLabel:string
  let selectedSha1:string|undefined

  if(provider==='modrinth'){
    check(isModrinthId(versionId),'Некорректный идентификатор версии Modrinth.',400)
    const raw=await fetchModrinthProjectVersions(resolved.projectId)
    check(raw,'Modrinth временно недоступен.',502)
    const selected=raw.find(v=>v.id===versionId)
    check(selected&&isCompatibleVersion(selected,true),'Выбранная версия недоступна или несовместима с 1.21.1 NeoForge.',422)
    const jar=pickPrimaryJar(selected)
    check(jar,'Для выбранной версии не найден основной JAR файл Modrinth.',422)
    if(assertedSha512!==undefined)check(jar.sha512===assertedSha512.toLowerCase(),'Хеш SHA-512 не совпадает с выбранной версией Modrinth.',422)
    const dl=await downloadModrinth(jar.url,jar.sha512,jar.sha1)
    downloadedBytes=dl.bytes
    canonicalUrl=dl.url
    selectedVersionLabel=selected.version_number!
    selectedSha1=jar.sha1
  }else{
    check(isPositiveIntString(versionId),'Некорректный идентификатор файла CurseForge.',400)
    const cfKey=curseforgeApiKey()
    check(cfKey,'Ключ CurseForge API не настроен на сервере.',503)
    const raw=await fetchCurseForgeModFiles(resolved.projectId,cfKey)
    check(raw,'CurseForge временно недоступен.',502)
    const selected=raw.find(f=>String(f.id)===versionId)
    check(selected&&isCurseForgeCompatible(selected),'Выбранный файл недоступен или несовместим с 1.21.1 NeoForge.',422)
    check(selected.isAvailable!==false,'Файл недоступен на CurseForge.',422)
    const parsedUrl=tryCurseForgeUrl(selected.downloadUrl)
    check(parsedUrl,'Автор отключил загрузку через сторонние приложения.',422)
    const expectedSha1=curseforgeFileSha1(selected)??undefined
    const dl=await downloadCurseForge(parsedUrl.href,expectedSha1,isPositiveInt(selected.fileLength)?selected.fileLength:undefined)
    if(assertedSha512!==undefined)check(digest(dl.bytes,'sha512')===assertedSha512.toLowerCase(),'Хеш SHA-512 не совпадает с выбранной версией CurseForge.',422)
    downloadedBytes=dl.bytes
    canonicalUrl=dl.url
    selectedVersionLabel=typeof selected.displayName==='string'&&selected.displayName?selected.displayName:selected.fileName!
    selectedSha1=expectedSha1
  }

  const fresh=deps.readState(s)
  const current=fresh.items.find(item=>item.id===snap.id)
  check(
    current&&
    current.path===snap.path&&
    current.sha256===snap.sha256&&
    current.sha512.toLowerCase()===snap.sha512,
    'Файл изменился во время загрузки версии. Повторите попытку.',
    409,
  )
  const currentResolved=resolveItemProvider(current)
  check(
    currentResolved&&currentResolved.provider===provider&&currentResolved.projectId===snap.projectId,
    'Сопоставление мода изменилось во время загрузки версии. Повторите попытку.',
    409,
  )

  const timestamp=now()
  const preservedTitle=current.title
  const preservedIconUrl=current.iconUrl
  const updated=provider==='modrinth'
    ?deps.makeItem(s,current.path,downloadedBytes,'modrinth',{
      ...(preservedTitle?{title:preservedTitle}:{}),
      ...(preservedIconUrl?{iconUrl:preservedIconUrl}:{}),
      version:selectedVersionLabel,
      sourceUrl:canonicalUrl,
      modrinthUrl:canonicalUrl,
      projectId:snap.projectId,
      versionId,
      platform:'modrinth',
      platformMatch:{
        provider:'modrinth',
        projectId:snap.projectId,
        versionId,
        version:selectedVersionLabel,
        url:canonicalUrl,
        method:'hash',
        verified:true,
        matchedAt:timestamp,
      },
    })
    :deps.makeItem(s,current.path,downloadedBytes,'upload',{
      ...(preservedTitle?{title:preservedTitle}:{}),
      ...(preservedIconUrl?{iconUrl:preservedIconUrl}:{}),
      version:selectedVersionLabel,
      platform:'curseforge',
      curseforge:{
        projectId:snap.projectId,
        fileId:versionId,
        version:selectedVersionLabel,
        downloadUrl:canonicalUrl,
        ...(selectedSha1?{sha1:selectedSha1}:{}),
        matchedAt:timestamp,
        method:'manual',
        verified:Boolean(selectedSha1),
      },
      platformMatch:{
        provider:'curseforge',
        projectId:snap.projectId,
        versionId,
        version:selectedVersionLabel,
        url:canonicalUrl,
        method:'manual',
        verified:Boolean(selectedSha1),
        matchedAt:timestamp,
      },
    })
  updated.id=current.id
  deps.put(fresh,updated)
  deps.saveState(s,fresh)

  return {
    state:fresh,
    previous:{
      sha256:snap.sha256,
      sha512:snap.sha512,
      versionId:snap.versionId??null,
      filename:snap.filename,
    },
    auditDetail:current.path+':'+provider+':'+versionId,
  }
}
