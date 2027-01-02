import {createHash} from 'node:crypto'
import {createReadStream,existsSync,mkdirSync,readdirSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {check,hash,root,session,Store,type Routes,type Session} from './core'
import {HEARTBEAT_MS,MAX_CLIENTS_PER_USER,MAX_STREAM_QUEUE,MAX_TOTAL_CLIENTS} from './events'
import {stream} from './files'
import {DEFAULT_NEOFORGE_VERSION,effectivePackRelease,fetchModrinthIcon,findServerMediaChatJar,modrinthIconUrl,modrinthProjectId,packIconResponse,publishedBlob,publishedFile,publishedPack,registerPackAdmin} from './pack-admin'
import {readModPresentation,type ModPresentation} from './pack-presentation'

type PackSubscriber={
  session:Session
  releaseId:string|null
  controller:ReadableStreamDefaultController<Uint8Array>
  cleanup:()=>void
}

function packEvents(s:Store,route:Routes){
  const clients=new Set<PackSubscriber>()
  const encoder=new TextEncoder()
  let heartbeat:ReturnType<typeof setInterval>|undefined

  function close(sub:PackSubscriber){
    if(!clients.delete(sub))return
    sub.cleanup()
    try{sub.controller.close()}catch{}
    if(!clients.size){
      clearInterval(heartbeat)
      heartbeat=undefined
    }
  }
  function send(sub:PackSubscriber,frame:string){
    if((sub.controller.desiredSize??0)<=0){
      close(sub)
      return
    }
    sub.controller.enqueue(encoder.encode(frame))
  }
  function checkSession(sub:PackSubscriber){
    const {hash,userId}=sub.session
    return s.one('SELECT 1 AS active FROM sessions WHERE hash=? AND userId=? AND kind=? AND expires>?',hash,userId,'desktop',Date.now())
  }
  function forActive(sendFrame:(sub:PackSubscriber)=>void,userId?:string){
    for(const sub of clients){
      if(userId&&sub.session.userId!==userId)continue
      try{
        if(checkSession(sub))sendFrame(sub)
        else close(sub)
      }catch{close(sub)}
    }
  }
  function sendRelease(sub:PackSubscriber,release:ReturnType<typeof effectivePackRelease>){
    sub.releaseId=release?.id??null
    send(sub,'event: pack\ndata: '+JSON.stringify({version:release?.version??null,name:release?.packName??null})+'\n\n')
  }
  route('GET','/api/pack/events',req=>{
    check(req.headers.has('authorization'),'Войдите в аккаунт.',401)
    const active=session(s,req,'desktop')
    check(clients.size<MAX_TOTAL_CLIENTS,'Слишком много активных подключений событий.',503)
    const userCount=Array.from(clients).filter(sub=>sub.session.userId===active.userId).length
    check(userCount<MAX_CLIENTS_PER_USER,'Слишком много подключений событий для этого аккаунта.',429)
    const release=effectivePackRelease(s,active.userId)
    let sub:PackSubscriber
    const abort=()=>close(sub)
    const stream=new ReadableStream<Uint8Array>({
      start(controller){
        sub={session:active,releaseId:null,controller,cleanup:()=>req.signal.removeEventListener('abort',abort)}
        clients.add(sub)
        req.signal.addEventListener('abort',abort,{once:true})
        if(req.signal.aborted){
          close(sub)
          return
        }
        sendRelease(sub,release)
        if(!heartbeat){
          heartbeat=setInterval(()=>forActive(client=>send(client,': keepalive\n\n')),HEARTBEAT_MS)
          heartbeat.unref?.()
        }
      },
      cancel(){close(sub)}
    },{highWaterMark:MAX_STREAM_QUEUE})
    return new Response(stream,{headers:{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-cache, no-store, no-transform',
      'Connection':'keep-alive',
      'X-Accel-Buffering':'no'
    }})
  })

  return (userId?:string)=>{
    const releases=new Map<string,ReturnType<typeof effectivePackRelease>>()
    forActive(sub=>{
      const {userId}=sub.session
      if(!releases.has(userId))releases.set(userId,effectivePackRelease(s,userId))
      const release=releases.get(userId)??null
      if(sub.releaseId!==(release?.id??null))sendRelease(sub,release)
    },userId)
  }
}

export function pack(s:Store,route:Routes){
  const {mods}=s.config
  mkdirSync(mods,{recursive:true})
  const cache=new Map<string,{key:string,sha256:string}>()
  const presentations=new Map<string,{value:Promise<ModPresentation>,expires:number}>()
  let standalonePresentation:{digest:string,value:Promise<ModPresentation>}|undefined
  async function presentation(item:{sha256:string,size:number}){
    const saved=presentations.get(item.sha256)
    if(saved&&saved.expires>Date.now())return saved.value
    const path=publishedBlob(s,item)
    if(!path)return {}
    const entry={value:readModPresentation(Bun.file(path)),expires:Infinity}
    void entry.value.then(value=>{if(!value.title||!value.version||!value.icon)entry.expires=Date.now()+5*60_000})
    presentations.delete(item.sha256)
    if(presentations.size>=2048)presentations.delete(presentations.keys().next().value!)
    presentations.set(item.sha256,entry)
    return entry.value
  }
  async function manifest(){
    const paths=new Map<string,string>()
    const bundled=join(root,'build','libs','mediachat.jar')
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
      result.push(await describeJar(name,path,size,[mtimeMs,ctimeMs,size].join('/')))
    }
    return result
  }
  async function describeJar(name:string,path:string,size:number,key:string){
    const old=cache.get(path)
    let sha256=old?.sha256
    if(!sha256||old?.key!==key){
      const digest=createHash('sha256')
      for await(const part of createReadStream(path))digest.update(part)
      sha256=digest.digest('hex')
      cache.set(path,{key,sha256})
    }
    return {name,path,size,sha256,url:'/api/pack/files/'+sha256}
  }
  async function standaloneMod(){
    const path=findServerMediaChatJar(s)
    if(!path)return null
    const {size,mtimeMs,ctimeMs}=statSync(path,{throwIfNoEntry:false})??{}
    if(!size||size>512*1024*1024)return null
    return describeJar('MediaChat.jar',path,size,[mtimeMs,ctimeMs,size].join('/'))
  }
  route('GET','/api/pack/mediachat',async req=>{
    const active=session(s,req,'desktop')
    const entry=await standaloneMod()
    check(entry,'На сервере нет отдельной версии мода MediaChat.',404)
    const {path,...mod}=entry
    if(standalonePresentation?.digest!==mod.sha256){
      standalonePresentation={digest:mod.sha256,value:readModPresentation(Bun.file(path))}
    }
    const metadata=await standalonePresentation.value
    const version=metadata.version??mod.sha256.slice(0,16)
    const neoForgeVersion=publishedPack(s,active.userId)?.neoForgeVersion??DEFAULT_NEOFORGE_VERSION
    return {version,neoForgeVersion,mods:[{...mod,version}],files:[],optionalGroups:[]}
  })
  route('GET','/api/pack',async req=>{
    const active=session(s,req,'desktop')
    const withOptional=new URL(req.url).searchParams.get('optional')==='1'
    const snapshot=publishedPack(s,active.userId)
    if(snapshot){
      const files=snapshot.items.filter(item=>item.kind!=='mod')
      const entries=snapshot.items.filter(item=>item.kind==='mod')
      if(!withOptional){
        const mods=entries.map(({path,optionalGroup,requires,title,version,iconUrl,platform,platformMatch,curseforge,...entry})=>entry)
        return {version:snapshot.version,mods,files}
      }
      type Mod=Omit<(typeof entries)[number],'path'|'optionalGroup'>&{
        title?:string,version?:string,iconUrl?:string,modrinthProjectId?:string
      }
      const mods:Mod[]=[]
      const groups=new Map<string,{id:string,name:string,mods:Mod[]}>()
      for(const {path,optionalGroup,...entry} of entries){
        const mrId=modrinthProjectId(entry)
        if(!optionalGroup){
          const version=entry.version??entry.platformMatch?.version
          mods.push({
            ...entry,
            ...(entry.title?{title:entry.title}:{}),
            ...(version?{version}:{}),
            ...(entry.iconUrl?{iconUrl:entry.iconUrl}:{}),
            ...(mrId?{modrinthProjectId:mrId}:{}),
          })
          continue
        }
        let group=groups.get(optionalGroup.id)
        if(!group){
          group={...optionalGroup,mods:[]}
          groups.set(group.id,group)
        }
        const {title,version,icon}=await presentation(entry)
        group.mods.push({
          ...entry,
          title:title??entry.title,
          version:version??entry.version??entry.platformMatch?.version,
          iconUrl:icon||modrinthIconUrl(entry.iconUrl)?'/api/pack/icons/'+entry.sha256:undefined,
          modrinthProjectId:mrId,
        })
      }
      return {name:snapshot.name,version:snapshot.version,releaseId:snapshot.releaseId,neoForgeVersion:snapshot.neoForgeVersion,mods,files,optionalGroups:[...groups.values()]}
    }
    const mods=(await manifest()).map(({path,...entry})=>entry)
    const version=hash(JSON.stringify(mods)).slice(0,16)
    if(withOptional)return {name:null,version,neoForgeVersion:DEFAULT_NEOFORGE_VERSION,mods,files:[],optionalGroups:[]}
    return {version,mods}
  })
  route('GET','/api/pack/icons/:digest',async(req,{digest})=>{
    const active=session(s,req,'desktop')
    check(/^[a-f0-9]{64}$/.test(digest),'Иконка мода не найдена.',404)
    const item=publishedPack(s,active.userId)?.items.find(entry=>entry.kind==='mod'&&entry.optionalGroup&&entry.sha256===digest)
    check(item,'Иконка мода не найдена.',404)
    const embedded=(await presentation(item)).icon
    const remote=modrinthIconUrl(item.iconUrl)
    const icon=embedded??(remote?await fetchModrinthIcon(remote):undefined)
    check(icon,'Иконка мода не найдена.',404)
    return packIconResponse(icon)
  })
  route('GET','/api/pack/files/:digest',async(req,{digest})=>{
    const active=session(s,req,'desktop')
    check(/^[a-f0-9]{64}$/.test(digest),'Файл сборки не найден.',404)
    const published=await publishedFile(s,digest,active.userId)
    if(published)return stream(req,published.path,published.name,published.kind==='mod'?'application/java-archive':published.kind==='resourcepack'||published.kind==='shader'?'application/zip':'application/octet-stream')
    const standalone=await standaloneMod()
    if(standalone?.sha256===digest)return stream(req,standalone.path,standalone.name,'application/java-archive')
    check(!effectivePackRelease(s,active.userId),'Версия сборки изменилась. Обновите список.',404)
    const entry=(await manifest()).find(m=>m.sha256===digest)
    check(entry,'Версия сборки изменилась. Обновите список.',404)
    return stream(req,entry.path,entry.name,'application/java-archive')
  })
  registerPackAdmin(s,route,packEvents(s,route),presentation)
}
