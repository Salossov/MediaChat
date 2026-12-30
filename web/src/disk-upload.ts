import {ApiError,request,type FileItem} from './api'

const endpoint='/api/disk/uploads'
export type UploadProgress={confirmed:number,sent:number,total:number,phase:'upload'|'retry'|'finish'}
type UploadState={id:string,received:number,chunkBytes:number,file?:FileItem}
type Options={userId:string,folderId:string|null,shared:boolean,signal:AbortSignal,progress:(value:UploadProgress)=>void}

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
async function retry<T>(action:()=>Promise<T>,signal:AbortSignal,onRetry:()=>void):Promise<T>{
  for(let n=0;;n++){
    signal.throwIfAborted()
    try{return await action()}catch(error){
      const retryable=!(error instanceof ApiError)||[408,409,425,429,500,502,503,504].includes(error.status)
      if(signal.aborted||n===4||!retryable)throw error
      onRetry()
      await pause(1000*2**n,signal)
    }
  }
}
function sendChunk(path:string,offset:number,part:Blob,signal:AbortSignal,progress:(sent:number)=>void){
  return new Promise<UploadState>((resolve,reject)=>{
    const xhr=new XMLHttpRequest()
    const cancel=()=>xhr.abort()
    const failed=()=>reject(new Error('Связь прервалась. Уже сохраненная часть файла доступна для продолжения.'))
    signal.throwIfAborted()
    xhr.open('POST',path)
    xhr.timeout=180000
    xhr.responseType='json'
    xhr.setRequestHeader('Content-Type','application/octet-stream')
    xhr.setRequestHeader('X-Upload-Offset',String(offset))
    xhr.upload.onprogress=event=>progress(offset+event.loaded)
    xhr.onerror=xhr.ontimeout=failed
    xhr.onabort=()=>reject(signal.reason)
    xhr.onloadend=()=>signal.removeEventListener('abort',cancel)
    xhr.onload=()=>{
      if(xhr.status>=200&&xhr.status<300&&xhr.response)resolve(xhr.response)
      else reject(new ApiError(xhr.status,xhr.response?.error??`Ошибка сервера (${xhr.status}).`))
    }
    signal.addEventListener('abort',cancel,{once:true})
    xhr.send(part)
  })
}
const active=new Map<string,string>()
function uploadKey(file:File,{userId,folderId,shared}:Pick<Options,'userId'|'folderId'|'shared'>){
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
async function control(path:string,signal:AbortSignal,data?:object):Promise<UploadState>{
  return (await request(path,{
    method:'POST',signal,
    ...(data?{headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
  })).json()
}
export async function uploadToDisk(file:File,options:Options):Promise<FileItem>{
  const {folderId,shared,signal,progress}=options
  const key=uploadKey(file,options)
  const id=savedId(key)??uploadId()
  remember(key,id)
  let confirmed=0
  const report=(phase:UploadProgress['phase'],sent=confirmed)=>progress({total:file.size,confirmed,sent,phase})
  const attempt=<T>(fn:()=>Promise<T>)=>retry(fn,signal,()=>report('retry'))
  report('upload')
  let state=await attempt(()=>control(endpoint,signal,{id,name:file.name,size:file.size,shared,parentId:shared?null:folderId}))
  while(!state.file&&state.received<file.size){
    confirmed=state.received
    const part=file.slice(confirmed,confirmed+state.chunkBytes)
    report('upload')
    state=await attempt(()=>sendChunk(endpoint+'/'+id+'/chunk',confirmed,part,signal,sent=>report('upload',sent)))
  }
  if(!state.file){
    confirmed=state.received
    report('finish')
    state=await attempt(()=>control(endpoint+'/'+id+'/finish',signal))
  }
  if(!state.file)throw new Error('Сервер не подтвердил сохранение файла.')
  remember(key,null)
  return state.file
}

export async function cancelDiskUpload(file:File,options:Pick<Options,'userId'|'folderId'|'shared'>){
  const key=uploadKey(file,options)
  const id=savedId(key)
  if(!id)return
  try{
    await request(endpoint+'/'+id+'/cancel',{method:'POST'})
  }catch(error){
    if(!(error instanceof ApiError)||error.status!==404)throw error
  }
  remember(key,null)
}
