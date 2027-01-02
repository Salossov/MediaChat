import sharp from 'sharp'
import {MAX_METADATA,MODS_TOML} from './pack-dependencies'
import {readJarEntries} from './pack-zip'

const MANIFEST='META-INF/MANIFEST.MF'
const MAX_LOGO_BYTES=128*1024
const MAX_LOGO_DIMENSION=512
const MAX_REMOTE_LOGO_DIMENSION=1024
const utf8=new TextDecoder('utf-8',{fatal:true})

export type ModPresentation={title?:string,version?:string,icon?:Uint8Array<ArrayBuffer>}

function displayText(input:unknown,max:number){
  if(typeof input!=='string')return undefined
  const text=input.trim()
  return text&&text.length<=max&&!/[\p{Cc}\p{Cf}]/u.test(text)&&!text.includes('${')?text:undefined
}

function implementationVersion(text:string){
  const header=text.replace(/\r?\n /g,'').split(/\r?\n\r?\n/,1)[0]
  return header.match(/^Implementation-Version: (.*)$/im)?.[1]
}

const record=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value)

export async function resizeRemoteModIcon(bytes:Uint8Array){
  try{
    const image=sharp(bytes,{limitInputPixels:MAX_REMOTE_LOGO_DIMENSION**2,failOn:'error'})
    const {format,width,height}=await image.metadata()
    if(!format||!['png','jpeg','webp','gif','heif'].includes(format)
      ||!width||!height||width>MAX_REMOTE_LOGO_DIMENSION||height>MAX_REMOTE_LOGO_DIMENSION)return undefined
    return Uint8Array.from(await image.resize(64,64,{fit:'inside',withoutEnlargement:true}).png().toBuffer())
  }catch{return undefined}
}

async function readLogo(source:Blob,path:unknown){
  if(typeof path!=='string'||path.length>240||!path.toLowerCase().endsWith('.png')||/[\\:\p{Cc}]/u.test(path)||
    path.split('/').some(part=>!part||part==='.'||part==='..'))return undefined
  try{
    const entry=(await readJarEntries(source,name=>name===path)).get(path)
    if(!entry)return undefined
    const bytes=await entry.bytes(MAX_LOGO_BYTES)
    if(!Buffer.from(bytes.subarray(0,8)).equals(Buffer.from([137,80,78,71,13,10,26,10])))return undefined
    const image=sharp(bytes,{limitInputPixels:MAX_LOGO_DIMENSION**2,failOn:'error'})
    const {format,width,height,pages}=await image.metadata()
    if(format!=='png'||!width||!height||width>MAX_LOGO_DIMENSION||height>MAX_LOGO_DIMENSION||(pages??1)!==1)return undefined
    return Uint8Array.from(await image.resize(64,64,{fit:'inside',withoutEnlargement:true}).png().toBuffer())
  }catch{return undefined}
}

export async function readModPresentation(source:Blob):Promise<ModPresentation>{
  try{
    const entries=await readJarEntries(source,name=>name===MODS_TOML||name===MANIFEST)
    const mods=entries.get(MODS_TOML)
    if(!mods)return {}
    const parsed:unknown=Bun.TOML.parse(utf8.decode(await mods.bytes(MAX_METADATA)))
    if(!record(parsed)||!Array.isArray(parsed.mods)||!record(parsed.mods[0]))return {}
    const primary=parsed.mods[0]
    let version=displayText(primary.version,100)
    const manifest=entries.get(MANIFEST)
    if(manifest&&primary.version==='${file.jarVersion}'){
      try{version=displayText(implementationVersion(utf8.decode(await manifest.bytes(MAX_METADATA))),100)}catch{}
    }
    return {title:displayText(primary.displayName,160),version,icon:await readLogo(source,primary.logoFile)}
  }catch{return {}}
}
