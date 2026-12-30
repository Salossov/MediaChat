import {afterEach,beforeEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,Store,type Params,type Routes} from './core'
import {outboundFetch,outboundProxy} from './outbound-proxy'

const endpoint='/api/admin/outbound-proxy'
const controller='http://outbound-proxy:9090'
const proxyUrl='http://outbound-proxy:7890/'
const token='f'.repeat(48)
const routes={mojang:true,microsoft:false,modrinth:true,curseforge:false}
const allDirect={mojang:false,microsoft:false,modrinth:false,curseforge:false}
const initialEnv={...process.env}
const originalFetch=globalThis.fetch
let dir:string,store:Store
let available:boolean,active:string,forwarded:Array<{url:string,proxy:BunFetchRequestInit['proxy']}>

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'mediachat-outbound-proxy-'))
  const tokenPath=join(dir,'controller-token')
  writeFileSync(tokenPath,token)
  process.env.MEDIA_CHAT_PROXY_CONTROLLER_URL=controller
  process.env.MEDIA_CHAT_PROXY_URL=proxyUrl
  process.env.MEDIA_CHAT_PROXY_TOKEN_FILE=tokenPath
  store=new Store({dir,origin:'http://localhost',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'unused.exe')})
  for(const name of ['owner','member']){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',name,name,name+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(name),name,'web',Date.now()+60_000)
  }
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
  available=true
  active='REJECT'
  forwarded=[]
  globalThis.fetch=(async(input,init)=>{
    const url=String(input)
    const requestProxy=(init as BunFetchRequestInit|undefined)?.proxy
    if(url===controller+'/proxies/MediaChat'){
      expect(requestProxy).toBe(false)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer '+token)
      if(!available)return new Response(null,{status:503})
      if(init?.method==='PUT'){
        active=JSON.parse(String(init.body)).name
        return new Response(null,{status:204})
      }
      return Response.json({now:active,all:['Proxy NL','Proxy DE','REJECT','DIRECT','vless://secret']})
    }
    forwarded.push({url,proxy:requestProxy})
    return new Response('ok')
  }) as typeof fetch
})

afterEach(()=>{
  globalThis.fetch=originalFetch
  for(const name of ['MEDIA_CHAT_PROXY_CONTROLLER_URL','MEDIA_CHAT_PROXY_URL','MEDIA_CHAT_PROXY_TOKEN_FILE']){
    const original=initialEnv[name]
    if(original===undefined)delete process.env[name]
    else process.env[name]=original
  }
  store.db.close()
  rmSync(dir,{recursive:true,force:true})
})

function install(){
  const handlers=new Map<string,(r:Request,p:Params)=>unknown>()
  const withProxy=outboundProxy(store,((method,path,handler)=>{
    handlers.set(method+' '+path,handler)
  }) as Routes)
  const call=(method:'GET'|'POST',body?:unknown,user='owner')=>Promise.resolve().then(()=>handlers.get(method+' '+endpoint)!(
    new Request('http://localhost'+endpoint,{
      method,
      headers:{cookie:'mc_session='+user,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    }),{}
  ))
  return {withProxy,call}
}

test('only the owner can select a VPN node and route each backend service independently',async()=>{
  const {call,withProxy}=install()
  await expect(call('GET',undefined,'member')).rejects.toMatchObject({status:403})
  await expect(call('POST',{selected:'Proxy NL'},'member')).rejects.toMatchObject({status:403})
  expect(await call('GET')).toEqual({configured:true,available:true,selected:null,active:null,nodes:['Proxy NL','Proxy DE'],routes:allDirect})
  await expect(call('POST',{routes})).rejects.toMatchObject({status:400})
  await expect(call('POST',{selected:'DIRECT',routes})).rejects.toMatchObject({status:400})
  await expect(call('POST',{selected:'missing',routes})).rejects.toMatchObject({status:409})
  expect(await call('POST',{selected:'Proxy NL',routes})).toMatchObject({selected:'Proxy NL',active:'Proxy NL',routes})
  await withProxy(()=>outboundFetch('mojang','https://textures.minecraft.net/texture/test'))
  await withProxy(()=>outboundFetch('microsoft','https://login.microsoftonline.com/'))
  await withProxy(()=>outboundFetch('modrinth','https://api.modrinth.com/'))
  await withProxy(()=>outboundFetch('curseforge','https://api.curseforge.com/'))
  expect(forwarded.map(entry=>entry.proxy&&typeof entry.proxy==='object'&&'url' in entry.proxy?String(entry.proxy.url):entry.proxy))
    .toEqual([proxyUrl,false,proxyUrl,false])
  expect(()=>withProxy(()=>outboundFetch('modrinth','https://localhost/'))).toThrow()
  expect(await install().call('GET')).toMatchObject({selected:'Proxy NL',routes})
})

test('configured services only use the selected VPN node, and can be disabled while the proxy is unavailable',async()=>{
  const {call,withProxy}=install()
  await call('POST',{selected:'Proxy DE',routes})
  active='Proxy NL'
  await call('GET')
  await expect(withProxy(()=>outboundFetch('modrinth','https://api.modrinth.com/'))).rejects.toThrow()
  available=false
  expect(await call('GET')).toMatchObject({configured:true,available:false,selected:'Proxy DE',routes})
  await expect(withProxy(()=>outboundFetch('modrinth','https://api.modrinth.com/'))).rejects.toThrow()
  expect(forwarded).toHaveLength(0)
  expect(await call('POST',{routes:allDirect})).toMatchObject({available:false,routes:allDirect})
  await withProxy(()=>outboundFetch('modrinth','https://api.modrinth.com/'))
  expect(forwarded[0]?.proxy).toBe(false)
})
