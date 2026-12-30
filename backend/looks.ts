import sharp from 'sharp'
import {check,json,permit,session,Store,type Routes} from './core'
import {publishLookEvent} from './events'
import {canonical,license} from './identity'
import {outboundFetch} from './outbound-proxy'

export const MAX_LOOK_PROFILES=64
export const MAX_LOOK_REQUEST_BYTES=8192
export const OFFICIAL_REFRESH_MS=5*60*1000
export const OFFICIAL_ERROR_COOLDOWN_MS=60*1000
export const OFFICIAL_TIMEOUT_MS=3000
export const MAX_OFFICIAL_RESPONSE_BYTES=64*1024
export const MAX_OFFICIAL_IMAGE_BYTES=1024*1024
export const MAX_OFFICIAL_FIELD_LENGTH=8192
const MAX_OFFICIAL_ERROR_CACHE=512
const MOJANG_SESSION_PROFILE_BASE='https://sessionserver.mojang.com/session/minecraft/profile/'
const UNDASHED_UUID_RE=/^[0-9a-f]{32}$/
const BASE64_RE=/^[A-Za-z0-9+/]+={0,2}$/
const OFFICIAL_TEXTURE_PATH_RE=/^\/texture\/[0-9a-f]{1,128}$/i

export type OfficialLook={
  value:string
  signature:string
}

type ParsedOfficial={
  official:OfficialLook
  skinUrl:string|null
  capeUrl:string|null
  wingsUrl:string|null
  thin:boolean
}

type OfficialAssets={
  official:OfficialLook|null
  skin:Uint8Array<ArrayBuffer>|null
  cape:Uint8Array<ArrayBuffer>|null
  wings:Uint8Array<ArrayBuffer>|null
  thin:boolean
}

export type LookEntry={
  userId:string
  profileId:string|null
  revision:number
  thin:boolean
  skin:string|null
  cape:string|null
  wings:string|null
  official?:OfficialLook
}

type LookRow={
  id:string
  profileId:string|null
  identityKind:string|null
  minecraft:string|null
  revision:number
  thin:number|boolean
  skin:number|boolean
  cape:number|boolean
  wings:number|boolean
  officialSkinValue:string|null
  officialSkinSignature:string|null
  officialSkinAt:number|null
  officialSkin:number|boolean
  officialCape:number|boolean
  officialWings:number|boolean
  officialThin:number|boolean
}

type OfficialState={
  closed:boolean
  inFlight:Map<string,Promise<OfficialLook|null>>
  errorUntil:Map<string,number>
}

const officialStates=new WeakMap<Store,OfficialState>()

function getOfficialState(s:Store):OfficialState{
  let state=officialStates.get(s)
  if(!state){
    state={closed:false,inFlight:new Map(),errorUntil:new Map()}
    officialStates.set(s,state)
  }
  return state
}

export function stopOfficialLookRefreshes(s:Store){
  const state=officialStates.get(s)
  if(!state)return
  state.closed=true
  state.inFlight.clear()
  state.errorUntil.clear()
}

function isPlainObject(value:unknown):value is Record<string,unknown>{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
}

function isLicensedLookRow(row:{minecraft:string|null,identityKind?:string|null}){
  return Boolean(row.minecraft)&&row.identityKind!=='guest'
}

export function isAllowedOfficialTextureUrl(raw:unknown):boolean{
  if(typeof raw!=='string'||raw.length===0||raw.length>256)return false
  const parsed=URL.parse(raw)
  if(!parsed)return false
  if(parsed.protocol!=='https:'&&parsed.protocol!=='http:')return false
  if(parsed.username||parsed.password||parsed.search||parsed.hash||parsed.port!=='')return false
  if(parsed.hostname.toLowerCase()!=='textures.minecraft.net')return false
  return OFFICIAL_TEXTURE_PATH_RE.test(parsed.pathname)
}

function isValidBase64Field(raw:unknown):raw is string{
  return typeof raw==='string'&&raw.length>0&&raw.length<=MAX_OFFICIAL_FIELD_LENGTH&&raw.length%4===0&&BASE64_RE.test(raw)
}

function parseOfficialDetails(payload:unknown,expectedUndashedUuid:string):ParsedOfficial|null{
  const target=expectedUndashedUuid.toLowerCase()
  if(!UNDASHED_UUID_RE.test(target)||!isPlainObject(payload))throw new Error('Invalid official profile payload')
  if(typeof payload.id!=='string'||payload.id.replaceAll('-','').toLowerCase()!==target)throw new Error('Official profile ID mismatch')
  const props=payload.properties
  if(!Array.isArray(props))throw new Error('Official profile properties missing')
  const texturesProp=props.find(item=>isPlainObject(item)&&item.name==='textures')
  if(!texturesProp)return null
  if(!isPlainObject(texturesProp))throw new Error('Invalid official textures property')
  const {value,signature}=texturesProp
  if(!isValidBase64Field(value)||!isValidBase64Field(signature))throw new Error('Official textures must be validly signed')
  let decoded:unknown
  try{
    decoded=JSON.parse(Buffer.from(value,'base64').toString('utf8'))
  }catch{
    throw new Error('Invalid official textures JSON')
  }
  if(!isPlainObject(decoded))throw new Error('Invalid official textures object')
  if(decoded.profileId!==undefined){
    if(typeof decoded.profileId!=='string'||decoded.profileId.replaceAll('-','').toLowerCase()!==target){
      throw new Error('Official textures profile ID mismatch')
    }
  }
  const textures=decoded.textures
  if(!isPlainObject(textures))throw new Error('Missing official textures map')
  let skinUrl:string|null=null
  let capeUrl:string|null=null
  let wingsUrl:string|null=null
  let thin=false
  for(const key of ['SKIN','CAPE','ELYTRA'] as const){
    const entry=textures[key]
    if(entry===undefined)continue
    if(!isPlainObject(entry))throw new Error('Invalid official texture entry')
    if(entry.url!==undefined){
      if(!isAllowedOfficialTextureUrl(entry.url))throw new Error('Disallowed official texture URL')
      const url=entry.url as string
      if(key==='SKIN')skinUrl=url
      else if(key==='CAPE')capeUrl=url
      else wingsUrl=url
    }
    if(key==='SKIN'&&entry.metadata!==undefined){
      if(!isPlainObject(entry.metadata))throw new Error('Invalid official skin metadata')
      const model=entry.metadata.model
      if(model!==undefined&&model!=='slim'&&model!=='default')throw new Error('Invalid official skin model')
      thin=model==='slim'
    }
  }
  return {official:{value,signature},skinUrl,capeUrl,wingsUrl,thin}
}

export function parseOfficialTextures(payload:unknown,expectedUndashedUuid:string):OfficialLook|null{
  return parseOfficialDetails(payload,expectedUndashedUuid)?.official??null
}

async function readBoundedBytes(response:Response,maxBytes:number):Promise<Uint8Array<ArrayBuffer>>{
  const reader=response.body?.getReader()
  if(!reader)throw new Error('Missing official response body')
  const chunks:Uint8Array[]=[]
  let total=0
  try{
    while(true){
      const {value,done}=await reader.read()
      if(done)break
      total+=value.byteLength
      if(total>maxBytes){
        await reader.cancel().catch(()=>{})
        throw new Error('Official response exceeds limit')
      }
      chunks.push(value)
    }
  }finally{
    reader.releaseLock()
  }
  const merged=new Uint8Array(new ArrayBuffer(total))
  let offset=0
  for(const chunk of chunks){
    merged.set(chunk,offset)
    offset+=chunk.byteLength
  }
  return merged
}

function copyRect(
  src:Uint8Array,srcWidth:number,dst:Uint8Array,dstWidth:number,
  sx:number,sy:number,dx:number,dy:number,w:number,h:number,flipX=false
){
  for(let y=0;y<h;y++){
    for(let x=0;x<w;x++){
      const srcIdx=((sy+y)*srcWidth+(sx+x))*4
      const targetX=flipX?(dx+w-1-x):(dx+x)
      const dstIdx=((dy+y)*dstWidth+targetX)*4
      dst[dstIdx]=src[srcIdx]!
      dst[dstIdx+1]=src[srcIdx+1]!
      dst[dstIdx+2]=src[srcIdx+2]!
      dst[dstIdx+3]=src[srcIdx+3]!
    }
  }
}

function upgradeLegacySkinRaw(raw32:Uint8Array):Uint8Array{
  const out=new Uint8Array(64*64*4)
  copyRect(raw32,64,out,64,0,0,0,0,64,32,false)
  // Match Minecraft HttpTexture.processLegacySkin left leg/arm mirroring
  const mirrors:[number,number,number,number,number,number][]=[
    [4,16,20,48,4,4],
    [8,16,24,48,4,4],
    [0,20,24,52,4,12],
    [4,20,20,52,4,12],
    [8,20,16,52,4,12],
    [12,20,28,52,4,12],
    [44,16,36,48,4,4],
    [48,16,40,48,4,4],
    [40,20,40,52,4,12],
    [44,20,36,52,4,12],
    [48,20,32,52,4,12],
    [52,20,44,52,4,12]
  ]
  for(const [sx,sy,dx,dy,w,h] of mirrors){
    copyRect(raw32,64,out,64,sx,sy,dx,dy,w,h,true)
  }
  return out
}

export const MAX_CAPE_WIDTH=1024
export const MAX_CAPE_HEIGHT=512
export const MAX_CAPE_PIXELS=MAX_CAPE_WIDTH*MAX_CAPE_HEIGHT
export function isValidCapeDimensions(width:unknown,height:unknown):boolean{
  return typeof width==='number'&&typeof height==='number'
    &&Number.isSafeInteger(width)&&Number.isSafeInteger(height)
    &&width>=64&&height>=32&&width<=MAX_CAPE_WIDTH&&height<=MAX_CAPE_HEIGHT
    &&width===height*2
}

async function normalizeOfficialPng(data:Uint8Array,part:'skin'|'cape'|'wings'):Promise<Uint8Array<ArrayBuffer>>{
  if(data.byteLength<8||Buffer.from(data.subarray(0,8)).toString('hex')!=='89504e470d0a1a0a'){
    throw new Error('Official texture is not PNG')
  }
  const pixelLimit=part==='cape'?MAX_CAPE_PIXELS:4096
  const probe=sharp(data,{limitInputPixels:pixelLimit,animated:true,failOn:'error'})
  const meta=await probe.metadata()
  if(meta.format!=='png'||(meta.pages??1)!==1){
    throw new Error('Invalid official texture format')
  }
  if(part==='skin'){
    if(meta.width!==64||(meta.height!==64&&meta.height!==32))throw new Error('Invalid official skin dimensions')
    if(meta.height===32){
      const raw32=await sharp(data,{limitInputPixels:4096,pages:1,failOn:'error'}).ensureAlpha().raw().toBuffer()
      const raw64=upgradeLegacySkinRaw(raw32)
      const encoded=await sharp(raw64,{raw:{width:64,height:64,channels:4}}).png().toBuffer()
      return new Uint8Array(encoded.buffer.slice(encoded.byteOffset,encoded.byteOffset+encoded.byteLength) as ArrayBuffer)
    }
  }else if(part==='cape'){
    if(!isValidCapeDimensions(meta.width,meta.height))throw new Error('Invalid official cape dimensions')
  }else if(meta.width!==64||meta.height!==32){
    throw new Error('Invalid official accessory dimensions')
  }
  const encoded=await sharp(data,{limitInputPixels:pixelLimit,pages:1,failOn:'error'}).png().toBuffer()
  return new Uint8Array(encoded.buffer.slice(encoded.byteOffset,encoded.byteOffset+encoded.byteLength) as ArrayBuffer)
}

async function downloadOfficialPng(url:string|null,part:'skin'|'cape'|'wings',timeoutMs:number):Promise<Uint8Array<ArrayBuffer>|null>{
  if(!url)return null
  if(!isAllowedOfficialTextureUrl(url))throw new Error('Disallowed official texture URL')
  const httpsUrl=url.startsWith('http:')?'https:'+url.slice(5):url
  const response=await outboundFetch('mojang',httpsUrl,{
    method:'GET',
    redirect:'error',
    headers:{accept:'image/png'},
    signal:AbortSignal.timeout(timeoutMs)
  })
  if(!response.ok)throw new Error('Official texture HTTP '+response.status)
  const bytes=await readBoundedBytes(response,MAX_OFFICIAL_IMAGE_BYTES)
  return await normalizeOfficialPng(bytes,part)
}

export async function fetchOfficialTextures(undashedUuid:string,timeoutMs=OFFICIAL_TIMEOUT_MS):Promise<OfficialLook|null>{
  const normalized=undashedUuid.toLowerCase()
  if(!UNDASHED_UUID_RE.test(normalized))return null
  const response=await outboundFetch('mojang',MOJANG_SESSION_PROFILE_BASE+normalized+'?unsigned=false',{
    method:'GET',
    redirect:'error',
    headers:{accept:'application/json'},
    signal:AbortSignal.timeout(timeoutMs)
  })
  if(response.status===204||response.status===404)return null
  if(!response.ok)throw new Error('Official profile HTTP '+response.status)
  const bytes=await readBoundedBytes(response,MAX_OFFICIAL_RESPONSE_BYTES)
  const payload=JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown
  return parseOfficialTextures(payload,normalized)
}

async function fetchOfficialAssets(
  undashedUuid:string,
  existing:{
    officialSkinValue:string|null
    officialSkinSignature:string|null
    officialSkin:Uint8Array<ArrayBuffer>|null
    officialCape:Uint8Array<ArrayBuffer>|null
    officialWings:Uint8Array<ArrayBuffer>|null
    officialThin:number|boolean
  }|null,
  timeoutMs=OFFICIAL_TIMEOUT_MS
):Promise<OfficialAssets>{
  const normalized=undashedUuid.toLowerCase()
  const response=await outboundFetch('mojang',MOJANG_SESSION_PROFILE_BASE+normalized+'?unsigned=false',{
    method:'GET',
    redirect:'error',
    headers:{accept:'application/json'},
    signal:AbortSignal.timeout(timeoutMs)
  })
  if(response.status===204||response.status===404){
    return {official:null,skin:null,cape:null,wings:null,thin:false}
  }
  if(!response.ok)throw new Error('Official profile HTTP '+response.status)
  const bytes=await readBoundedBytes(response,MAX_OFFICIAL_RESPONSE_BYTES)
  const payload=JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown
  const parsed=parseOfficialDetails(payload,normalized)
  if(!parsed){
    return {official:null,skin:null,cape:null,wings:null,thin:false}
  }
  const sameSigned=existing
    &&existing.officialSkinValue===parsed.official.value
    &&existing.officialSkinSignature===parsed.official.signature
    &&(!parsed.skinUrl||existing.officialSkin!==null)
    &&(!parsed.capeUrl||existing.officialCape!==null)
    &&(!parsed.wingsUrl||existing.officialWings!==null)
  if(sameSigned){
    return {
      official:parsed.official,
      skin:parsed.skinUrl?existing.officialSkin:null,
      cape:parsed.capeUrl?existing.officialCape:null,
      wings:parsed.wingsUrl?existing.officialWings:null,
      thin:parsed.thin
    }
  }
  const [skin,cape,wings]=await Promise.all([
    downloadOfficialPng(parsed.skinUrl,'skin',timeoutMs),
    downloadOfficialPng(parsed.capeUrl,'cape',timeoutMs),
    downloadOfficialPng(parsed.wingsUrl,'wings',timeoutMs)
  ])
  return {official:parsed.official,skin,cape,wings,thin:parsed.thin}
}

function cachedOfficial(row:{minecraft:string|null,identityKind?:string|null,officialSkinValue:string|null,officialSkinSignature:string|null}):OfficialLook|null{
  if(!isLicensedLookRow(row))return null
  if(!row.officialSkinValue||!row.officialSkinSignature)return null
  return {value:row.officialSkinValue,signature:row.officialSkinSignature}
}

function bytesEqual(a:Uint8Array|null,b:Uint8Array|null):boolean{
  if(a===b)return true
  if(!a||!b||a.byteLength!==b.byteLength)return false
  for(let i=0;i<a.byteLength;i++){
    if(a[i]!==b[i])return false
  }
  return true
}

function recordOfficialError(state:OfficialState,key:string,untilMs:number){
  state.errorUntil.set(key,untilMs)
  while(state.errorUntil.size>MAX_OFFICIAL_ERROR_CACHE){
    const oldest=state.errorUntil.keys().next().value
    if(oldest===undefined)break
    state.errorUntil.delete(oldest)
  }
}

function persistOfficialAssets(s:Store,userId:string,undashedUuid:string,assets:OfficialAssets,atMs:number):boolean{
  const current=s.one<{
    minecraft:string|null
    officialSkinValue:string|null
    officialSkinSignature:string|null
    officialSkin:Uint8Array<ArrayBuffer>|null
    officialCape:Uint8Array<ArrayBuffer>|null
    officialWings:Uint8Array<ArrayBuffer>|null
    officialThin:number|boolean
  }>(
    'SELECT minecraft,officialSkinValue,officialSkinSignature,officialSkin,officialCape,officialWings,officialThin FROM users WHERE id=?',
    userId
  )
  if(!current||current.minecraft!==undashedUuid)return false
  const nextValue=assets.official?.value??null
  const nextSignature=assets.official?.signature??null
  const nextThin=assets.thin?1:0
  const unchanged=current.officialSkinValue===nextValue
    &&current.officialSkinSignature===nextSignature
    &&Number(current.officialThin)===nextThin
    &&bytesEqual(current.officialSkin,assets.skin)
    &&bytesEqual(current.officialCape,assets.cape)
    &&bytesEqual(current.officialWings,assets.wings)
  if(unchanged){
    s.run('UPDATE users SET officialSkinAt=? WHERE id=? AND minecraft=?',atMs,userId,undashedUuid)
    return false
  }
  const result=s.run(
    `UPDATE users SET officialSkinValue=?,officialSkinSignature=?,officialSkinAt=?,
       officialSkin=?,officialCape=?,officialWings=?,officialThin=?,revision=revision+1
     WHERE id=? AND minecraft=?`,
    nextValue,nextSignature,atMs,assets.skin,assets.cape,assets.wings,nextThin,userId,undashedUuid
  )
  if(!result.changes)return false
  publishLookEvent(s,userId)
  return true
}

function readCachedOfficialRow(s:Store,userId:string,undashedUuid:string){
  const row=s.one<{
    minecraft:string|null
    officialSkinValue:string|null
    officialSkinSignature:string|null
    officialSkin:Uint8Array<ArrayBuffer>|null
    officialCape:Uint8Array<ArrayBuffer>|null
    officialWings:Uint8Array<ArrayBuffer>|null
    officialThin:number|boolean
  }>(
    'SELECT minecraft,officialSkinValue,officialSkinSignature,officialSkin,officialCape,officialWings,officialThin FROM users WHERE id=?',
    userId
  )
  if(!row||row.minecraft!==undashedUuid)return null
  return row
}

function refreshOfficialLook(s:Store,userId:string,undashedUuid:string,force=false):Promise<OfficialLook|null>{
  const normalized=undashedUuid.toLowerCase()
  if(!UNDASHED_UUID_RE.test(normalized))return Promise.resolve(null)
  const state=getOfficialState(s)
  if(state.closed)return Promise.resolve(null)
  const key=userId+':'+normalized
  const existingPromise=state.inFlight.get(key)
  if(existingPromise)return existingPromise
  let existingRow=null
  try{existingRow=readCachedOfficialRow(s,userId,normalized)}
  catch{return Promise.resolve(null)}
  const until=state.errorUntil.get(key)??0
  if(!force&&Date.now()<until){
    return Promise.resolve(existingRow?cachedOfficial(existingRow):null)
  }
  const promise=fetchOfficialAssets(normalized,existingRow)
    .then(assets=>{
      if(state.closed)return assets.official
      state.errorUntil.delete(key)
      try{persistOfficialAssets(s,userId,normalized,assets,Date.now())}
      catch{return assets.official}
      return assets.official
    })
    .catch(()=>{
      if(state.closed)return null
      recordOfficialError(state,key,Date.now()+OFFICIAL_ERROR_COOLDOWN_MS)
      try{
        const fallback=readCachedOfficialRow(s,userId,normalized)
        return fallback?cachedOfficial(fallback):null
      }catch{
        return null
      }
    })
    .finally(()=>{
      if(state.inFlight.get(key)===promise)state.inFlight.delete(key)
    })
  state.inFlight.set(key,promise)
  return promise
}

export async function resolveOfficialLook(s:Store,userId:string,force=false):Promise<OfficialLook|null>{
  const row=s.one<{minecraft:string|null,identityKind:string|null,officialSkinValue:string|null,officialSkinSignature:string|null,officialSkinAt:number|null}>(
    `SELECT u.minecraft,i.kind identityKind,u.officialSkinValue,u.officialSkinSignature,u.officialSkinAt
     FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,
    userId
  )
  if(!row||!isLicensedLookRow(row)||!row.minecraft)return null
  const cached=cachedOfficial(row)
  if(!force&&row.officialSkinAt!==null&&Date.now()-Number(row.officialSkinAt)<OFFICIAL_REFRESH_MS){
    return cached
  }
  return await refreshOfficialLook(s,userId,row.minecraft,force)
}

function scheduleOfficialRefresh(s:Store,row:LookRow){
  if(!isLicensedLookRow(row)||!row.minecraft)return
  if(row.officialSkinAt!==null&&Date.now()-Number(row.officialSkinAt)<OFFICIAL_REFRESH_MS)return
  void refreshOfficialLook(s,row.id,row.minecraft,false)
}

const partUrl=(userId:string,part:'skin'|'cape'|'wings',present:number|boolean,revision:number)=>
  present?'/api/looks/'+userId+'/'+part+'?v='+revision:null

function formatLook(row:LookRow,profileId:string|null):LookEntry{
  const revision=Number(row.revision)
  const licensed=isLicensedLookRow(row)
  const hasCustomSkin=!!row.skin
  const hasOfficialSkin=licensed&&!!row.officialSkin
  const hasSkin=hasCustomSkin||hasOfficialSkin
  const hasCape=!!row.cape||(licensed&&!!row.officialCape)
  const hasWings=!!row.wings||(licensed&&!!row.officialWings)
  const thin=hasCustomSkin?!!row.thin:(hasOfficialSkin?!!row.officialThin:!!row.thin)
  const entry:LookEntry={
    userId:row.id,
    profileId,
    revision,
    thin,
    skin:partUrl(row.id,'skin',hasSkin,revision),
    cape:partUrl(row.id,'cape',hasCape,revision),
    wings:partUrl(row.id,'wings',hasWings,revision)
  }
  const official=cachedOfficial(row)
  if(official)entry.official=official
  return entry
}

const lookColumns=`u.id,i.profileId,i.kind identityKind,u.minecraft,u.revision,u.thin,
  u.skin IS NOT NULL skin,u.cape IS NOT NULL cape,u.wings IS NOT NULL wings,
  u.officialSkinValue,u.officialSkinSignature,u.officialSkinAt,
  u.officialSkin IS NOT NULL officialSkin,u.officialCape IS NOT NULL officialCape,
  u.officialWings IS NOT NULL officialWings,u.officialThin`

function findLookByProfile(s:Store,profileId:string):LookEntry|null{
  const bound=s.one<LookRow>(
    `SELECT ${lookColumns}
     FROM identities i JOIN users u ON u.id=i.userId WHERE i.profileId=?`,
    profileId
  )
  if(bound){
    scheduleOfficialRefresh(s,bound)
    return formatLook(bound,profileId)
  }
  const undashed=profileId.replaceAll('-','')
  const licensed=s.one<LookRow>(
    `SELECT ${lookColumns}
     FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.minecraft=?`,
    undashed
  )
  if(!licensed||(licensed.profileId&&licensed.profileId!==profileId))return null
  scheduleOfficialRefresh(s,licensed)
  return formatLook(licensed,profileId)
}

function selfLook(s:Store,userId:string):LookEntry{
  const row=s.one<LookRow>(
    `SELECT ${lookColumns}
     FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,
    userId
  )
  check(row,'Игрок не найден.',404)
  scheduleOfficialRefresh(s,row)
  return formatLook(row,row.profileId??license(s,userId))
}

function gameViewer(s:Store,req:Request){
  const game=session(s,req,'game')
  const viewer=s.gameUser(game.userId)
  permit(viewer,'game.join')
  return viewer
}

export function looks(s:Store,route:Routes){
  route('GET','/api/looks/:id/avatar',(req,{id})=>{
    const current=session(s,req)
    if(current.kind==='game')permit(s.gameUser(current.userId),'game.join')
    const row=s.one<{data:Uint8Array<ArrayBuffer>|null}>('SELECT avatar data FROM users WHERE id=?',id)
    check(row?.data,'Аватар не найден.',404)
    return new Response(row.data,{
      headers:{
        'Content-Type':'image/png',
        'Content-Length':String(row.data.byteLength),
        'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; sandbox",
        'Referrer-Policy':'no-referrer',
        'X-Frame-Options':'DENY'
      }
    })
  })
  route('POST','/api/game/looks',async req=>{
    const viewer=gameViewer(s,req)
    const body=await json(req,MAX_LOOK_REQUEST_BYTES)
    const raw=body.profiles===undefined?[]:body.profiles
    check(Array.isArray(raw)&&raw.length<=MAX_LOOK_PROFILES,'Укажите не более 64 UUID профилей.')
    const unique=new Set<string>()
    for(const item of raw)unique.add(canonical(item))
    const result:Record<string,LookEntry>={}
    for(const profileId of unique){
      const entry=findLookByProfile(s,profileId)
      if(entry)result[profileId]=entry
    }
    return {self:selfLook(s,viewer.id),looks:result}
  })
  route('GET','/api/game/looks/:profileId',(req,{profileId})=>{
    gameViewer(s,req)
    const id=canonical(profileId)
    const entry=findLookByProfile(s,id)
    check(entry,'Внешний вид не найден.',404)
    return entry
  })
}
