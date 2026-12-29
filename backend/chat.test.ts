import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,Problem,Store,type Params,type Routes} from './core'
import {chat} from './chat'

type Handler=(req:Request,params:Params)=>unknown
let directory:string
let store:Store
let handlers:Map<string,Handler>
const tokens={owner:'owner-game-token',guest:'guest-game-token',outsider:'outsider-game-token'}
function request(user:keyof typeof tokens='owner',body?:unknown){
  return new Request('http://localhost/api/chat',{
    method:body===undefined?'GET':'POST',
    headers:{authorization:'Bearer '+tokens[user],...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body)
  })
}
async function call(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}
async function problem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected request to fail')}
  catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(status)}
}
beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-chat-test-'))
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
  for(const [id,name,key] of [['owner','Owner',tokens.owner],['guest','Guest',tokens.guest],['outsider','Outsider',tokens.outsider]]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),id,'game',Date.now()+60_000)
    store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",id)
  }
  handlers=new Map()
  chat(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})
afterEach(()=>{
  handlers.clear()
  store.db.close()
  Bun.gc(true)
  rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:75})
})

describe('chat routes',()=>{
  it('creates server and global channels and stores retry-safe messages',async()=>{
    const snapshot=await call('GET','/api/chat',request()) as {channels:Array<{channel:{id:string}}>,user:{id:string}}
    expect(snapshot.user.id).toBe('owner')
    expect(snapshot.channels.map(row=>row.channel.id).sort()).toEqual(['global','server'])
    const body={channelId:'global',clientId:'retry-1',text:'Hello'}
    const first=await call('POST','/api/chat/send',request('owner',body)) as {message:{id:string}}
    const retry=await call('POST','/api/chat/send',request('owner',body)) as {message:{id:string}}
    expect(retry.message.id).toBe(first.message.id)
    expect(store.one<{count:number}>('SELECT count(*) count FROM chat_messages')?.count).toBe(1)
  })

  it('rejects commands and prevents duplicate retry keys from crossing channels',async()=>{
    await problem(()=>call('POST','/api/chat/send',request('owner',{channelId:'server',clientId:'command',text:'/give @p dirt'})),400)
    await call('POST','/api/chat/send',request('owner',{channelId:'server',clientId:'same-key',text:'first'}))
    await problem(()=>call('POST','/api/chat/send',request('owner',{channelId:'global',clientId:'same-key',text:'second'})),409)
  })

  it('creates groups, requires membership, supports joins and reactions',async()=>{
    const created=await call('POST','/api/chat/group',request('owner',{
      title:'Builders',access:'open',fullHistory:true,members:[]
    })) as {channel:{id:string}}
    await problem(()=>call('POST','/api/chat/send',request('guest',{channelId:created.channel.id,clientId:'blocked',text:'No'})),403)
    const joined=await call('POST','/api/chat/join',request('guest',{channelId:created.channel.id})) as {ok:boolean}
    expect(joined.ok).toBe(true)
    const sent=await call('POST','/api/chat/send',request('guest',{channelId:created.channel.id,clientId:'group-1',text:'Build here'})) as {message:{id:string}}
    const reaction=await call('POST','/api/chat/react',request('owner',{messageId:sent.message.id,emoji:':heart:'})) as {reactions:Array<{emoji:string,count:number,me:number}>}
    expect(reaction.reactions).toEqual([{emoji:':heart:',count:1,me:1}])
  })

  it('requires a game session and chat permission',async()=>{
    const webToken='web-token'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(webToken),'outsider','web',Date.now()+60_000)
    await problem(()=>call('GET','/api/chat',new Request('http://localhost/api/chat',{headers:{authorization:'Bearer '+webToken}})),401)
    store.run("DELETE FROM membership WHERE userId='outsider' AND roleId='everyone'")
    store.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('game-only','Game only','#abcdef',1,'[\"game.join\"]','[]',0)")
    store.run("INSERT INTO membership(userId,roleId) VALUES('outsider','game-only')")
    await problem(()=>call('POST','/api/chat/send',request('outsider',{channelId:'server',clientId:'denied',text:'No'})),403)
  })
})
