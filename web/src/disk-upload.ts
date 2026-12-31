import {ApiError,request,type FileItem} from './api'

const endpoint='/api/disk/uploads'
export type UploadProgress={confirmed:number,sent:number,total:number,phase:'upload'|'retry'|'finish'}
type UploadState={id:string,received:number,chunkBytes:number,file?:FileItem}
type UploadScope={userId:string,folderId:string|null,shared:boolean}
type Options=UploadScope&{
  signal:AbortSignal
  progress:(value:UploadProgress)=>void
  isActive?:()=>boolean
}
type CancelOptions=UploadScope&{
  signal?:AbortSignal
  isActive?:()=>boolean
}

function assertActive(signal:AbortSignal|undefined,isActive?:()=>boolean){
  signal?.throwIfAborted()
  if(isActive&&!isActive())throw new DOMException('Upload session changed','AbortError')
}

function uploadId(){
  const bytes=crypto.getRandomValues(new Uint8Array(16))
  bytes[6]=(bytes[6]&15)|64
  bytes[8]=(bytes[8]&63)|128
  const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}
function pause(ms:number,signal:AbortSignal){
  return new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve()},ms)
    function cancel(){clearTimeout(timer);reject(signal.reason)}
    if(signal.aborted)cancel()
    else signal.addEventListener('abort',cancel,{once:true})
  })
}
async function retry<T>(action:()=>Promise<T>,signal:AbortSignal,onRetry:()=>void,isActive?:()=>boolean):Promise<T>{
  for(let n=0;;n++){
    assertActive(signal,isActive)
    try{return await action()}catch(error){
      const retryable=!(error instanceof ApiError)||[408,409,425,429,500,502,503,504].includes(error.status)
      if(signal.aborted||(isActive&&!isActive())||n===4||!retryable)throw error
      onRetry()
      await pause(1000*2**n,signal)
    }
  }
}
function sendChunk(path:string,offset:number,part:Blob,signal:AbortSignal,progress:(sent:number)=>void,isActive?:()=>boolean){
  return new Promise<UploadState>((resolve,reject)=>{
    const xhr=new XMLHttpRequest()
    const cancel=()=>xhr.abort()
    const failed=()=>{
      if(signal.aborted||(isActive&&!isActive())){
        reject(signal.reason??new DOMException('Upload aborted','AbortError'))
        return
      }
      reject(new Error('Связь прервалась. Уже сохраненная часть файла доступна для продолжения.'))
    }
    try{assertActive(signal,isActive)}catch(error){reject(error);return}
    xhr.open('POST',path)
    xhr.timeout=180000
    xhr.responseType='json'
    xhr.setRequestHeader('Content-Type','application/octet-stream')
    xhr.setRequestHeader('X-Upload-Offset',String(offset))
    xhr.upload.onprogress=event=>{
      if(signal.aborted||(isActive&&!isActive()))return
      progress(offset+event.loaded)
    }
    xhr.onerror=xhr.ontimeout=failed
    xhr.onabort=()=>reject(signal.reason??new DOMException('Upload aborted','AbortError'))
    xhr.onloadend=()=>signal.removeEventListener('abort',cancel)
    xhr.onload=()=>{
      if(signal.aborted||(isActive&&!isActive())){
        reject(signal.reason??new DOMException('Upload aborted','AbortError'))
        return
      }
      if(xhr.status>=200&&xhr.status<300&&xhr.response)resolve(xhr.response)
      else reject(new ApiError(xhr.status,xhr.response?.error??`Ошибка сервера (${xhr.status}).`))
    }
    signal.addEventListener('abort',cancel,{once:true})
    xhr.send(part)
  })
}
const active=new Map<string,string>()
export function diskUploadKey(file:File,{userId,folderId,shared}:UploadScope){
  return 'mediachat:disk-upload:'+JSON.stringify([userId,shared?null:folderId,shared,file.name,file.size,file.lastModified])
}
function remember(key:string,id:string|null){
  if(id)active.set(key,id)
  else active.delete(key)
  try{
    if(id)localStorage.setItem(key,id)
    else localStorage.removeItem(key)
  }catch{}
}
function savedId(key:string){
  try{return localStorage.getItem(key)??active.get(key)}catch{return active.get(key)}
}
async function control(path:string,signal:AbortSignal,data?:object,isActive?:()=>boolean):Promise<UploadState>{
  assertActive(signal,isActive)
  const response=await request(path,{
    method:'POST',signal,
    ...(data?{headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
  })
  assertActive(signal,isActive)
  const json=await response.json() as UploadState
  assertActive(signal,isActive)
  return json
}
export async function uploadToDisk(file:File,options:Options):Promise<FileItem>{
  const {folderId,shared,signal,progress,isActive}=options
  assertActive(signal,isActive)
  const key=diskUploadKey(file,options)
  const id=savedId(key)??uploadId()
  remember(key,id)
  let confirmed=0
  const report=(phase:UploadProgress['phase'],sent=confirmed)=>{
    if(signal.aborted||(isActive&&!isActive()))return
    const clamped=Math.min(file.size,Math.max(confirmed,sent))
    progress({total:file.size,confirmed,sent:clamped,phase})
  }
  const attempt=<T>(fn:()=>Promise<T>)=>retry(fn,signal,()=>report('retry'),isActive)
  report('upload')
  let state=await attempt(()=>control(endpoint,signal,{id,name:file.name,size:file.size,shared,parentId:shared?null:folderId},isActive))
  while(!state.file&&state.received<file.size){
    assertActive(signal,isActive)
    confirmed=Math.min(file.size,Math.max(0,state.received))
    const part=file.slice(confirmed,confirmed+state.chunkBytes)
    report('upload',confirmed)
    state=await attempt(()=>sendChunk(endpoint+'/'+id+'/chunk',confirmed,part,signal,sent=>report('upload',sent),isActive))
  }
  if(!state.file){
    assertActive(signal,isActive)
    confirmed=Math.min(file.size,Math.max(0,state.received))
    report('finish',confirmed)
    state=await attempt(()=>control(endpoint+'/'+id+'/finish',signal,undefined,isActive))
  }
  assertActive(signal,isActive)
  if(!state.file)throw new Error('Сервер не подтвердил сохранение файла.')
  remember(key,null)
  return state.file
}

export async function cancelDiskUpload(file:File,options:CancelOptions){
  const {signal,isActive}=options
  assertActive(signal,isActive)
  const key=diskUploadKey(file,options)
  const id=savedId(key)
  if(!id)return
  try{
    await request(endpoint+'/'+id+'/cancel',{method:'POST',signal})
  }catch(error){
    if(signal?.aborted||(isActive&&!isActive()))throw error
    if(!(error instanceof ApiError)||error.status!==404)throw error
  }
  assertActive(signal,isActive)
  remember(key,null)
}
