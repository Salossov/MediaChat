import {createHash,randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {root} from './core'
import {loadPinnedKey,readRegularFile,verifyEnvelope} from './updater'

const input=process.argv[2]
if(!input)throw Error('Usage: bun run install-update.ts <release directory>')
const dir=resolve(process.env.MEDIA_CHAT_UPDATER_DIR||join(process.env.MEDIA_CHAT_DATA||join(root,'data'),'updater'))
const key=loadPinnedKey(process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY||await Bun.file(join(root,'desktop','updater-public.json')).text())
if(!key)throw Error('No valid release public key')
const raw=readRegularFile(join(input,'manifest.json'),65536)
const channel=process.env.MEDIA_CHAT_UPDATER_CHANNEL||'stable'
const {metadata:meta}=verifyEnvelope(raw,key,channel,Date.now())
const fileName=meta.sha256+'.exe'
const bytes=readRegularFile(join(input,'files',fileName),256*1024*1024)
if(bytes.length!==meta.size||createHash('sha256').update(bytes).digest('hex')!==meta.sha256)
  throw Error('Release EXE does not match signed manifest')

function install(file:string,content:Buffer){
  const tmp=file+'.'+randomUUID()+'.tmp'
  try{
    writeFileSync(tmp,content,{flag:'wx'})
    renameSync(tmp,file)
  }finally{if(existsSync(tmp))unlinkSync(tmp)}
}
mkdirSync(join(dir,'files'),{recursive:true})
const manifest=join(dir,'manifest.json')
if(existsSync(manifest)){
  const old=JSON.parse(readRegularFile(manifest,65536).toString('utf8')).metadata
  const parts=(v:string)=>v.split('.').map(Number).concat([0])
  const prior=parts(old.version),next=parts(meta.version)
  const diff=next.slice(0,4).findIndex((n,i)=>n!==prior[i])
  if((diff<0&&old.sha256!==meta.sha256)||(diff>=0&&next[diff]<prior[diff])||
    Date.parse(meta.publishedAt)<Date.parse(old.publishedAt))throw Error('Refusing an older or conflicting release')
}
install(join(dir,'files',fileName),bytes)
install(manifest,raw)
console.log('Installed signed desktop update',meta.version,meta.sha256)
