import {check,type Store} from './core'

export const MAX_REQUEST_BODY_BYTES=4*1024**3-1
export const DEFAULT_CHAT_MEDIA_MAX_BYTES=20*1024*1024
export const MAX_CHAT_MEDIA_INPUT_BYTES=64*1024*1024
export const MAX_CHAT_IMAGE_OUTPUT_BYTES=8*1024*1024
export const DEFAULT_DISK_FILE_MAX_BYTES:number|null=null
export const DEFAULT_SHARED_DRIVE_QUOTA_BYTES=1024**3
export const WATERMEDIA_UPLOAD_MAX_BYTES=8*1024*1024

export function formatBytesLimit(bytes:number):string{
  if(bytes>0&&bytes%(1024*1024)===0)return `${bytes/(1024*1024)} МиБ`
  if(bytes>0&&bytes%1024===0)return `${bytes/1024} КиБ`
  return `${bytes} Б`
}

export function getUploadLimits(s:Store):{chatMediaMaxBytes:number,diskFileMaxBytes:number|null}{
  const row=s.one<{chatMediaMaxBytes:number|string|bigint,diskFileMaxBytes:number|string|bigint|null}>(
    'SELECT chatMediaMaxBytes,diskFileMaxBytes FROM upload_settings WHERE id=1'
  )
  if(!row){
    return {chatMediaMaxBytes:DEFAULT_CHAT_MEDIA_MAX_BYTES,diskFileMaxBytes:DEFAULT_DISK_FILE_MAX_BYTES}
  }
  const chatMax=Number(row.chatMediaMaxBytes)
  const diskMax=row.diskFileMaxBytes===null||row.diskFileMaxBytes===undefined?null:Number(row.diskFileMaxBytes)
  return {
    chatMediaMaxBytes:Number.isSafeInteger(chatMax)&&chatMax>0?Math.min(chatMax,MAX_CHAT_MEDIA_INPUT_BYTES):DEFAULT_CHAT_MEDIA_MAX_BYTES,
    diskFileMaxBytes:diskMax!==null&&Number.isSafeInteger(diskMax)&&diskMax>0?diskMax:null,
  }
}

export function getChatMediaMaxBytes(s:Store):number{
  return getUploadLimits(s).chatMediaMaxBytes
}

export function getDiskFileMaxBytes(s:Store):number|null{
  return getUploadLimits(s).diskFileMaxBytes
}

export function setUploadLimits(s:Store,patch:{chatMediaMaxBytes?:unknown,diskFileMaxBytes?:unknown}){
  const hasChat=patch.chatMediaMaxBytes!==undefined
  const hasDisk=patch.diskFileMaxBytes!==undefined
  check(hasChat||hasDisk,'Укажите хотя бы один лимит для сохранения.')
  if(hasChat){
    check(
      typeof patch.chatMediaMaxBytes==='number'
        &&Number.isSafeInteger(patch.chatMediaMaxBytes)
        &&patch.chatMediaMaxBytes>0
        &&patch.chatMediaMaxBytes<=MAX_CHAT_MEDIA_INPUT_BYTES,
      `Укажите лимит медиа чата от 1 Б до ${formatBytesLimit(MAX_CHAT_MEDIA_INPUT_BYTES)}.`
    )
  }
  if(hasDisk&&patch.diskFileMaxBytes!==null){
    check(
      typeof patch.diskFileMaxBytes==='number'
        &&Number.isSafeInteger(patch.diskFileMaxBytes)
        &&patch.diskFileMaxBytes>0
        &&patch.diskFileMaxBytes<=MAX_REQUEST_BODY_BYTES,
      `Укажите лимит файла диска от 1 Б до ${MAX_REQUEST_BODY_BYTES} Б или null.`
    )
  }
  return s.atomic(()=>{
    s.run(
      'INSERT INTO upload_settings(id,chatMediaMaxBytes,diskFileMaxBytes) VALUES(1,?,?) ON CONFLICT(id) DO NOTHING',
      DEFAULT_CHAT_MEDIA_MAX_BYTES,
      DEFAULT_DISK_FILE_MAX_BYTES
    )
    if(hasChat)s.run('UPDATE upload_settings SET chatMediaMaxBytes=? WHERE id=1',patch.chatMediaMaxBytes as number)
    if(hasDisk)s.run('UPDATE upload_settings SET diskFileMaxBytes=? WHERE id=1',patch.diskFileMaxBytes as number|null)
    return getUploadLimits(s)
  })
}
