import {Elysia} from 'elysia'
import {join} from 'node:path'
import {Problem,Store,root,releaseVersion,type Config,type Routes} from './core'
import {administration} from './roles'
import {auth} from './auth'
import {media} from './files'
import {pack} from './pack'
import {broker} from './broker'
import {metrics} from './metrics'
import {updater} from './updater'
import {servers} from './servers'
import {community} from './community'
import {chat} from './chat'
import {looks} from './looks'
import {moderation} from './moderation'
import {events} from './events'
import {MAX_REQUEST_BODY_BYTES} from './upload-settings'
import {outboundProxy} from './outbound-proxy'
import {watermediaPlaylists} from './watermedia-playlists'

export function createService(config:Config){
  const db=new Store(config)
  const app=new Elysia({
    serve:{maxRequestBodySize:MAX_REQUEST_BODY_BYTES,hostname:process.env.MEDIA_CHAT_BIND||'127.0.0.1',idleTimeout:120},
    websocket:{maxPayloadLength:8192,backpressureLimit:8192,closeOnBackpressureLimit:true}
  })
  const limits=new Map<string,{count:number,until:number}>()
  const headRoutes: Array<{pattern:URLPattern,handler:Parameters<Routes>[2]}>=[]
  const host=new URL(config.origin).host
  const error=(message:string,status:number)=>Response.json({error:message},{status})
  const foreignOrigin=(request:Request)=>{
    const origin=request.headers.get('origin')
    return !!(origin&&origin!==config.origin)||request.headers.get('sec-fetch-site')==='cross-site'
  }
  app.onRequest(({request,server,set})=>{
    const url=new URL(request.url)
    if(!/^\/(?:f\/|watermedia\/|download\/|api\/(?:content|items|(?:pack|updater)\/files)\/)/.test(url.pathname)){
      set.headers['cache-control']='no-store'
      set.headers['referrer-policy']='no-referrer'
      set.headers['x-content-type-options']='nosniff'
      set.headers['x-frame-options']='DENY'
    }
    if(request.headers.get('host')!==host)return error('Недопустимый адрес сайта.',403)
    if(request.method==='HEAD'){
      for(const {pattern,handler} of headRoutes){
        const match=pattern.exec(url.href)
        if(!match)continue
        const params:Record<string,string>={}
        try{
          for(const [key,value] of Object.entries(match.pathname.groups))params[key]=decodeURIComponent(value??'')
        }catch{return error('Некорректный адрес.',400)}
        return handler(request,params)
      }
    }
    if((request.method==='POST'||url.pathname==='/api/microsoft/start'||url.pathname==='/api/pack/events'||url.pathname==='/api/chat/events'||url.pathname==='/api/profile/events')&&foreignOrigin(request))
      return error('Откройте страницу MediaChat.',403)
    if(['/api/login','/api/register','/api/device/start','/api/microsoft/start','/api/microsoft/device/start','/api/broker/code','/api/broker/redeem'].includes(url.pathname)){
      const key=(server?.requestIP(request)?.address||'local')+url.pathname
      const now=Date.now()
      let rate=limits.get(key)
      if(!rate||rate.until<now){
        rate={count:0,until:now+60000}
        limits.set(key,rate)
        db.prune()
      }
      if(++rate.count>30)return error('Слишком много попыток. Подождите минуту.',429)
    }
  })
  app.onError(({error:err,code})=>{
    if(err instanceof Problem)return error(err.message,err.status)
    if(code==='NOT_FOUND')return error('Адрес не найден.',404)
    const state=String((err as {errno?:string})?.errno)
    if(state==='23505'||err instanceof Error&&err.message.includes('UNIQUE constraint failed'))return error('Такая запись уже существует. Проверьте ник, почту и имя объекта.',409)
    if(state==='23503'||err instanceof Error&&err.message.includes('FOREIGN KEY constraint failed'))return error('Объект изменился. Обновите страницу.',409)
    console.error('MediaChat:',code,err instanceof Error?err.name:'error')
    return error('Внутренняя ошибка сервиса.',500)
  })
  let withOutbound=<T>(run:()=>T):T=>run()
  const route:Routes=(method,path,handler)=>{
    if(method==='HEAD')headRoutes.push({pattern:new URLPattern({pathname:path}),handler})
    app.route(method,path,async({request,params})=>await withOutbound(()=>handler(request,params)),{parse:'none'})
  }
  withOutbound=outboundProxy(db,route)
  for(const path of ['/index.html','/generated/site/app.css','/generated/site/app.js','/generated/codecs.js']){
    route('GET',path==='/index.html'?'/':path,()=>{
      const file=Bun.file(join(root,'web',path))
      const type=path.endsWith('.html')?'text/html':path.endsWith('.css')?'text/css':'text/javascript'
      return file.size?new Response(file,{headers:{'Content-Type':type+'; charset=utf-8'}}):error('Соберите сайт через npm run build --prefix web.',503)
    })
  }
  route('GET','/api/health',()=>({ok:true,version:releaseVersion}))
  auth(db,route)
  broker(db,route)
  const telemetry=metrics(db,route)
  app.ws('/api/metrics/socket',{
    beforeHandle({request}){
      if(foreignOrigin(request))return error('Откройте страницу MediaChat.',403)
      if(new URL(request.url).search)return error('Недопустимый адрес WebSocket.',400)
      telemetry.authorizeSocket(request)
    },
    message(ws,message){
      try{return telemetry.submitSocket(ws.data.request,message)}
      catch(err){return {ok:false,status:err instanceof Problem?err.status:500}}
    }
  })
  updater(db,route)
  servers(db,route)
  community(db,route)
  chat(db,route)
  looks(db,route)
  moderation(db,route)
  events(db,route)
  administration(db,route)
  media(db,route)
  watermediaPlaylists(db,route)
  pack(db,route)
  return {app,db}
}
