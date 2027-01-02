import {check} from './core'

export type PackKind='mod'|'config'|'resourcepack'|'shader'

export const PACK_APPROVED_ROOTS=['mods','config','defaultconfigs','kubejs','tacz','resourcepacks','shaderpacks'] as const
export const PACK_MAX_PATH_LENGTH=240
export const MEDIA_CHAT_JAR_NAME='MediaChat.jar'
export const MEDIA_CHAT_JAR_PATH='mods/'+MEDIA_CHAT_JAR_NAME

const SAFE_COMPONENT=/^[\p{L}\p{Nd}_+.,()\[\]!@ -]+$/u
const WINDOWS_RESERVED=/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i
const CONFIG_EXT=/\.(?:toml|json|json5|snbt|cfg|ini|properties|yml|yaml|txt|md|css)$/i
const KUBEJS_EXT=/\.(?:js|json|json5|snbt|toml|properties|cfg|yml|yaml|txt|md|png|mcmeta|ogg|nbt|lang|zs)$/i
const TACZ_EXT=/\.(?:json|json5|toml|snbt|ogg|png|lua|txt|md|mcmeta|zip|obj|bbmodel|geo)$/i
const PRIVATE_OR_JUNK_SEGMENT=/(^|\/)(?:options\.txt|servers\.dat|usercache\.json|usernamecache\.json|launcher_profiles\.json|command_history\.txt|ponders_watched\.json|lookuphistory\.json|web_server\.(?:json|json5|properties|toml))(\/|$)/i
const BLOCKED_DIR_SEGMENT=/(^|\/)(?:logs?|saves|screenshots|journeymap|backups?|tacz_backups|cache|debug|tmp|temp|crash[-_]?reports?|auth|token|password|account|credentials?|secrets?)(\/|$)/i
const BLOCKED_PREFIX=/^(?:config\/jei\/world|config\/spark\/tmp(?:-client)?|kubejs\/(?:local|exported))(\/|$)/i
const BLOCKED_KUBEJS_FILE=/^kubejs\/config\/web_server\.(?:json|json5|properties|toml)$/i

export function normalizePackPath(value:string):string{
  return value.replaceAll('\\','/')
}

export function isMediaChatJarPath(path:string):boolean{
  return /^mods\/mediachat(?:-\d+\.\d+\.\d+\.\d+)?\.jar$/i.test(normalizePackPath(path))
}

export function isApprovedPackPrefix(path:string):boolean{
  const normalized=normalizePackPath(path)
  return PACK_APPROVED_ROOTS.some(root=>normalized.startsWith(root+'/'))
}

export function kindForPackPath(path:string):PackKind{
  const normalized=normalizePackPath(path)
  if(normalized.startsWith('mods/'))return 'mod'
  if(normalized.startsWith('resourcepacks/'))return 'resourcepack'
  if(normalized.startsWith('shaderpacks/'))return 'shader'
  return 'config'
}

export function isSafeRelativeEntryPath(value:string,maxLength=PACK_MAX_PATH_LENGTH):boolean{
  if(!value||value.length>maxLength||value.includes('\0'))return false
  const path=normalizePackPath(value)
  if(path.startsWith('/')||path.endsWith('/')||/^[a-z]:/i.test(path))return false
  const parts=path.split('/')
  for(const part of parts){
    if(!part||part==='.'||part==='..'||part.startsWith('.')||/[. ]$/.test(part))return false
    if(WINDOWS_RESERVED.test(part))return false
    if(!SAFE_COMPONENT.test(part))return false
  }
  return true
}

export function isSafePackFolderName(name:string):boolean{
  return !name.includes('/')&&!name.includes('\\')&&isSafeRelativeEntryPath(name,120)
}

export function isBlockedPackPath(path:string):boolean{
  const lower=normalizePackPath(path).toLowerCase()
  return PRIVATE_OR_JUNK_SEGMENT.test(lower)||BLOCKED_DIR_SEGMENT.test(lower)||BLOCKED_PREFIX.test(lower)||BLOCKED_KUBEJS_FILE.test(lower)
}

export function safePackPath(value:string,kind:PackKind):string{
  check(typeof value==='string'&&!value.includes('\0'),'Недопустимый путь файла.')
  const path=normalizePackPath(value)
  check(isSafeRelativeEntryPath(path,PACK_MAX_PATH_LENGTH),'Недопустимый путь файла.')
  const parts=path.split('/')
  const root=parts[0]
  const fileName=parts[parts.length-1]
  let allowed=false
  if(kind==='mod'){
    allowed=root==='mods'&&parts.length===2&&/\.jar$/i.test(fileName)
  }else if(kind==='resourcepack'){
    allowed=root==='resourcepacks'&&parts.length===2&&/\.zip$/i.test(fileName)
  }else if(kind==='shader'){
    allowed=root==='shaderpacks'&&parts.length===2&&/\.zip$/i.test(fileName)
  }else if(kind==='config'){
    if((root==='config'||root==='defaultconfigs')&&parts.length>=2){
      allowed=CONFIG_EXT.test(fileName)
    }else if(root==='kubejs'&&parts.length>=2){
      allowed=KUBEJS_EXT.test(fileName)
    }else if(root==='tacz'&&parts.length>=2){
      allowed=TACZ_EXT.test(fileName)
    }
  }
  check(allowed,'Разрешены mods/*.jar, безопасные config/, defaultconfigs/, kubejs/, tacz/, resourcepacks/*.zip и shaderpacks/*.zip.')
  check(!isBlockedPackPath(path),'Файл содержит личные данные, кэш или данные мира.')
  return path
}

export function stripInstancePrefix(path:string):string{
  const normalized=normalizePackPath(path)
  if(normalized.startsWith('minecraft/'))return normalized.slice('minecraft/'.length)
  if(normalized.startsWith('.minecraft/'))return normalized.slice('.minecraft/'.length)
  return normalized
}

export function parseLooseResourcepackEntry(path:string):{folder:string,rel:string}|null{
  const normalized=normalizePackPath(path)
  if(!normalized.startsWith('resourcepacks/'))return null
  const rest=normalized.slice('resourcepacks/'.length)
  const slash=rest.indexOf('/')
  if(slash<=0)return null
  const folder=rest.slice(0,slash)
  const rel=rest.slice(slash+1)
  if(!isSafePackFolderName(folder)||!isSafeRelativeEntryPath(rel))return null
  return {folder,rel}
}
