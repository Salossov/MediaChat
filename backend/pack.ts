import {createHash} from 'node:crypto'
import {createReadStream,existsSync,mkdirSync,readdirSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {check,hash,root,session,Store,type Routes} from './core'
import {stream} from './files'
import {publishedFile,publishedPack,registerPackAdmin} from './pack-admin'

export function pack(s:Store,route:Routes){
  const {mods,exe}=s.config
  mkdirSync(mods,{recursive:true})
  const cache=new Map<string,{key:string,sha256:string}>()
  async function manifest(){
    const paths=new Map<string,string>()
    const bundled=join(root,'build','libs','mediachat-0.1.0-preview.jar')
    if(existsSync(bundled))paths.set('MediaChat.jar',bundled)
    for(const entry of readdirSync(mods,{withFileTypes:true})){
      if(entry.isFile()&&/\.jar$/i.test(entry.name)){
        if(entry.name.toLowerCase()==='mediachat.jar')paths.delete('MediaChat.jar')
        paths.set(entry.name,join(mods,entry.name))
      }
    }
    check(paths.size&&[...paths.keys()].some(n=>n.toLowerCase()==='mediachat.jar'),'Сначала соберите JAR MediaChat.',503)
    check(paths.size<=2048,'В сборке больше 2048 файлов.',503)
    const result=[],names=new Set<string>()
    let total=0
    for(const [name,path] of [...paths].sort(([a],[b])=>a<b?-1:a>b?1:0)){
      const lower=name.toLowerCase()
      check(name.length<=200&&!names.has(lower)&&/^[\p{L}\p{Nd}_+\[(][\p{L}\p{Nd}\p{Mn} _+.,'!#@()\[\]{}-]*\.jar$/iu.test(name)
        &&!/^(con|prn|aux|nul|com[0-9]|lpt[0-9]) *\./i.test(name),'Неподдерживаемое или повторное имя JAR в сборке.',503)
      names.add(lower)
      const {size,mtimeMs,ctimeMs}=statSync(path)
      total+=size
      check(size>0&&size<=512*1024*1024&&total<=4*1024**3,'Проверьте размер модов.',503)
      const key=[mtimeMs,ctimeMs,size].join('/')
      const old=cache.get(path)
      let sha256=old?.sha256
      if(!sha256||old?.key!==key){
        const digest=createHash('sha256')
        for await(const part of createReadStream(path))digest.update(part)
        sha256=digest.digest('hex')
        cache.set(path,{key,sha256})
      }
      result.push({name,path,size,sha256,url:'/api/pack/files/'+sha256})
    }
    return result
  }
  route('GET','/api/pack',async req=>{
    const active=session(s,req,'desktop')
    const snapshot=publishedPack(s,active.userId)
    if(snapshot){
      const mods=snapshot.items.filter(item=>item.kind==='mod').map(({path,...entry})=>entry)
      const files=snapshot.items.filter(item=>item.kind!=='mod')
      return {version:snapshot.version,mods,files}
    }
    const mods=(await manifest()).map(({path,...entry})=>entry)
    return {version:hash(JSON.stringify(mods)).slice(0,16),mods}
  })
  route('GET','/api/pack/files/:digest',async(req,{digest})=>{
    const active=session(s,req,'desktop')
    const published=await publishedFile(s,digest,active.userId)
    if(published)return stream(req,published.path,published.name,published.kind==='mod'?'application/java-archive':published.kind==='resourcepack'||published.kind==='shader'?'application/zip':'application/octet-stream')
    check(!publishedPack(s,active.userId),'Версия сборки изменилась. Обновите список.',404)
    const entry=(await manifest()).find(m=>m.sha256===digest)
    check(entry,'Версия сборки изменилась. Обновите список.',404)
    return stream(req,entry.path,entry.name,'application/java-archive')
  })
  route('GET','/download/MediaChat.exe',req=>stream(req,exe,'MediaChat.exe','application/octet-stream'))
  registerPackAdmin(s,route)
}
