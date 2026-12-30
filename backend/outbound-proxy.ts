import {AsyncLocalStorage} from 'node:async_hooks'
import {readFileSync,statSync} from 'node:fs'
import {actor,check,json,Problem,type Routes,type Store} from './core'

const providers=['mojang','microsoft','modrinth','curseforge'] as const
type Provider=typeof providers[number]
type ProviderRoutes=Record<Provider,boolean>
type Selection={selected:string|null,routes:ProviderRoutes}
type ControllerStatus={active:string|null,nodes:string[]}
type ProxyConfig={controller:URL,proxy:URL,token:string}

const hosts:Record<Provider,ReadonlySet<string>>={
  mojang:new Set(['sessionserver.mojang.com','textures.minecraft.net']),
  microsoft:new Set(['login.microsoftonline.com','user.auth.xboxlive.com','xsts.auth.xboxlive.com','api.minecraftservices.com']),
  modrinth:new Set(['api.modrinth.com','cdn.modrinth.com']),
  curseforge:new Set(['api.curseforge.com','edge.forgecdn.net','mediafilez.forgecdn.net']),
}
const controllerGroup='/proxies/MediaChat'
const adminPath='/api/admin/outbound-proxy'
const context=new AsyncLocalStorage<OutboundProxy>()
const directRoutes=():ProviderRoutes=>({mojang:false,microsoft:false,modrinth:false,curseforge:false})

function endpoint(value:string|undefined){
  if(!value)return null
  const url=URL.parse(value)
  return url&&url.protocol==='http:'&&url.pathname==='/'&&!url.username&&!url.password&&!url.search&&!url.hash?url:null
}

function configuredProxy():ProxyConfig|null{
  const controller=endpoint(process.env.MEDIA_CHAT_PROXY_CONTROLLER_URL)
  const proxy=endpoint(process.env.MEDIA_CHAT_PROXY_URL)
  const path=process.env.MEDIA_CHAT_PROXY_TOKEN_FILE
  if(!controller||!proxy||!path)return null
  try{
    const file=statSync(path)
    if(!file.isFile()||file.size>512)return null
    const token=readFileSync(path,'utf8').trim()
    return /^[A-Za-z0-9._~-]{32,128}$/.test(token)?{controller,proxy,token}:null
  }catch{return null}
}

function validNode(value:unknown):value is string{
  return typeof value==='string'&&value.length>0&&value.length<=240&&value.trim()===value&&!/[\x00-\x1f\x7f]|:\/\//.test(value)&&
    !/^(?:DIRECT|REJECT(?:-DROP)?|COMPATIBLE|PASS|GLOBAL|MediaChat)$/i.test(value)
}

class OutboundProxy{
  private config=configuredProxy()
  private policy:Selection
  private cached?:{until:number,status:Promise<ControllerStatus>}
  private saving=false

  constructor(private store:Store){
    const row=store.one<{node:string|null,routes:string}>('SELECT node,routes FROM outbound_proxy_settings WHERE id=1')
    const routes=directRoutes()
    if(row){
      const saved=JSON.parse(row.routes) as Partial<ProviderRoutes>
      for(const provider of providers)routes[provider]=saved[provider]===true
    }
    this.policy={selected:row?.node??null,routes}
  }

  private async request(method:'GET'|'PUT',selected?:string){
    const config=this.config
    check(config,'Сервис прокси не настроен.',503)
    const response=await fetch(new URL(controllerGroup,config.controller),{
      method,redirect:'error',proxy:false,signal:AbortSignal.timeout(3500),
      headers:{authorization:'Bearer '+config.token,...(selected?{'content-type':'application/json'}:{})},
      ...(selected?{body:JSON.stringify({name:selected})}:{})
    })
    if(!response.ok){
      await response.body?.cancel()
      throw new Problem(503,'Сервис прокси недоступен.')
    }
    return response
  }

  private async readController():Promise<ControllerStatus>{
    const response=await this.request('GET')
    const reader=response.body?.getReader()
    const chunks:Uint8Array[]=[]
    let size=0
    if(!reader)throw new Problem(503,'Сервис прокси не вернул список узлов.')
    try{
      while(true){
        const {done,value}=await reader.read()
        if(done)break
        size+=value.byteLength
        if(size>256*1024){
          await reader.cancel()
          throw new Problem(503,'Список узлов прокси слишком большой.')
        }
        chunks.push(value)
      }
    }finally{reader.releaseLock()}
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {all?:unknown,now?:unknown}
    if(!Array.isArray(data.all))throw new Problem(503,'Сервис прокси не вернул список узлов.')
    const nodes=[...new Set(data.all.filter(validNode))]
    return {active:validNode(data.now)&&nodes.includes(data.now)?data.now:null,nodes}
  }

  private status(force=false){
    const now=Date.now()
    if(!force&&this.cached&&this.cached.until>now)return this.cached.status
    const status=this.readController()
    this.cached={until:now+4000,status}
    return status
  }

  async view(){
    const controller=this.config?await this.status(true).catch(()=>null):null
    return {configured:Boolean(this.config),available:Boolean(controller),...this.policy,active:controller?.active??null,nodes:controller?.nodes??[]}
  }

  async update(body:Record<string,unknown>,userId:string){
    check(!this.saving,'Настройки прокси уже меняются. Повтори запрос.',409)
    const hasNode=body.selected!==undefined
    const hasRoutes=body.routes!==undefined
    check(hasNode||hasRoutes,'Укажи узел или правила маршрутизации.')
    if(hasNode)check(validNode(body.selected),'Выбери узел из подписки.')
    const selected=hasNode?body.selected as string:this.policy.selected
    let routes=this.policy.routes
    if(hasRoutes){
      const value=body.routes
      check(value&&typeof value==='object'&&!Array.isArray(value),'Некорректные правила маршрутизации.')
      const record=value as Record<string,unknown>
      check(Object.keys(record).length===providers.length&&providers.every(key=>typeof record[key]==='boolean'),'Укажи режим каждого сервиса.')
      routes={mojang:record.mojang as boolean,microsoft:record.microsoft as boolean,modrinth:record.modrinth as boolean,curseforge:record.curseforge as boolean}
    }

    this.saving=true
    try{
      const enabling=providers.some(key=>routes[key]&&!this.policy.routes[key])
      if(hasNode||enabling){
        check(selected,'Сначала выбери узел из подписки.')
        const controller=await this.status(true).catch(()=>null)
        check(controller,'Сервис прокси недоступен.',503)
        check(controller.nodes.includes(selected),'Выбранный узел исчез из подписки.',409)
        if(controller.active!==selected){
          try{
            const response=await this.request('PUT',selected)
            await response.body?.cancel()
          }catch{throw new Problem(503,'Не удалось переключить узел прокси.')}
          const current=await this.status(true).catch(()=>null)
          check(current?.active===selected,'Сервис прокси не подтвердил переключение узла.',503)
        }
      }
      this.store.atomic(()=>{
        this.store.run('INSERT INTO outbound_proxy_settings(id,node,routes) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET node=excluded.node,routes=excluded.routes',selected,JSON.stringify(routes))
        this.store.audit(userId,'proxy.routing',providers.filter(provider=>routes[provider]).join(','))
      })
      this.policy={selected,routes}
    }finally{this.saving=false}
    return this.view()
  }

  async fetch(provider:Provider,url:URL,init:RequestInit){
    if(!this.policy.routes[provider])return fetch(url,{...init,proxy:false})
    const config=this.config
    const selected=this.policy.selected
    if(!config||!selected||this.saving)throw new Error('Исходящий прокси не готов.')
    const controller=await this.status().catch(()=>null)
    if(!controller||controller.active!==selected)throw new Error('Выбранный узел прокси недоступен.')
    return fetch(url,{...init,proxy:{url:config.proxy,respectNoProxy:false}})
  }
}

export function outboundProxy(store:Store,route:Routes){
  const proxy=new OutboundProxy(store)
  const owner=(req:Request)=>{
    const user=actor(store,req)
    check(user.isOwner,'Настройки прокси доступны владельцу.',403)
    return user
  }
  route('GET',adminPath,req=>{owner(req);return proxy.view()})
  route('POST',adminPath,async req=>{
    const user=owner(req)
    return proxy.update(await json(req,4096),user.id)
  })
  return <T>(run:()=>T):T=>context.run(proxy,run)
}

export function outboundFetch(provider:Provider,input:string|URL,init:RequestInit={}){
  const url=new URL(input)
  if(url.protocol!=='https:'||url.port||url.username||url.password||!hosts[provider].has(url.hostname))
    throw new Error('Недопустимый адрес внешнего сервиса.')
  const options={...init,redirect:'error' as const}
  const proxy=context.getStore()
  return proxy?proxy.fetch(provider,url,options):fetch(input,options)
}
