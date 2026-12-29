import {join,resolve} from 'node:path'
import {root} from './core'
import {installUpdate,loadPinnedKey,readRegularFile,verifyEnvelope} from './updater'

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
installUpdate(dir,key,channel,raw,bytes)
console.log('Installed signed desktop update',meta.version,meta.sha256)
