import {join,resolve} from 'node:path'
import {createService} from './service'
import {root,releaseVersion} from './core'

const port=Number(process.env.MEDIA_CHAT_PORT||3210)
const origin=new URL(process.env.MEDIA_CHAT_URL||'http://127.0.0.1:'+port).origin
const dir=resolve(process.env.MEDIA_CHAT_DATA||join(root,'data'))
if(process.env.MEDIA_CHAT_DB_PASSWORD_FILE){
  const password=await Bun.file(process.env.MEDIA_CHAT_DB_PASSWORD_FILE).text()
  process.env.MEDIA_CHAT_DATABASE_URL='postgresql://mediachat:'+encodeURIComponent(password)+'@postgres:5432/mediachat'
}
if(process.env.MEDIA_CHAT_SERVER_KEY_FILE){
  process.env.MEDIA_CHAT_SERVER_KEY=await Bun.file(process.env.MEDIA_CHAT_SERVER_KEY_FILE).text()
}
if(!process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY){
  process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY=await Bun.file(join(root,'desktop','updater-public.json')).text()
}
const {app,db}=createService({
  origin,dir,serverKey:process.env.MEDIA_CHAT_SERVER_KEY||'',newWorld:process.env.MEDIA_CHAT_NEW_WORLD==='true',
  mods:join(dir,'mods'),exe:join(root,'build','MediaChat.exe')
})
app.listen({hostname:process.env.MEDIA_CHAT_BIND||'127.0.0.1',port})
console.log('MediaChat',releaseVersion,origin)
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,async()=>{
  await app.stop()
  db.db.close()
  process.exit(0)
})
