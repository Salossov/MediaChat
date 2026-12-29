import {randomBytes} from 'node:crypto'
import {chmodSync,chownSync,lstatSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'

const owner=process.env.MEDIA_CHAT_OWNER??''
if(!/^[1-9]\d{0,8}:[1-9]\d{0,8}$/.test(owner))throw Error('MEDIA_CHAT_OWNER must be a non-root uid:gid')
const [uid,gid]=owner.split(':').map(Number)
const secrets='/run/mediachat',data='/var/lib/mediachat'
const existing=readdirSync('/existing-db').length>0||readdirSync(data).length>0

function directory(path:string,user:number,mode:number){
  if(!lstatSync(path,{throwIfNoEntry:false}))mkdirSync(path,{mode})
  if(!lstatSync(path).isDirectory())throw Error('Invalid directory: '+path)
  chownSync(path,user,gid)
  chmodSync(path,mode)
}

function provision(path:string,name:string){
  const provided=process.env[name]
  const file=lstatSync(path,{throwIfNoEntry:false})
  if(file){
    if(!file.isFile()||file.nlink!==1||!file.size)throw Error('Invalid secret file: '+path)
    if(provided&&readFileSync(path,'utf8')!==provided)throw Error(name+' differs from stored credentials')
  }else{
    if(existing&&!provided)throw Error('Existing installation: restore '+path+' or supply '+name+' from the original .env')
    if(provided&&/[\r\n]/.test(provided))throw Error('Invalid line break in '+name)
    writeFileSync(path,provided||randomBytes(32).toString('hex'),{flag:'wx',mode:0o600})
  }
  chownSync(path,0,gid)
  chmodSync(path,0o640)
}

directory(secrets,0,0o750)
directory(secrets+'/db',0,0o750)
provision(secrets+'/db/password','POSTGRES_PASSWORD')
provision(secrets+'/server-key','MEDIA_CHAT_SERVER_KEY')
directory(data,uid,0o700)
console.log('MediaChat storage ready')
