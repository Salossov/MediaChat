import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,Problem,Store,type Params,type Routes} from './core'
import {blocked,community,notify} from './community'

type Handler=(req:Request,params:Params)=>unknown
let directory:string
let store:Store
let handlers:Map<string,Handler>
const tokens={owner:'community-owner',alice:'community-alice',bob:'community-bob'}
function request(user:keyof typeof tokens='owner',body?:unknown){
  return new Request('http://localhost/api/community',{method:body===undefined?'GET':'POST',headers:{cookie:'mc_session='+tokens[user],...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)})
}
async function call(method:string,path:string,req:Request){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,{})
}
beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-community-test-'))
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
  for(const [id,name,key] of [['owner','Owner',tokens.owner],['alice','Alice',tokens.alice],['bob','Bob',tokens.bob]]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),id,'web',Date.now()+60_000)
    store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",id)
    if(id==='owner')store.run("INSERT INTO membership(userId,roleId) VALUES(?,'owner')",id)
  }
  handlers=new Map()
  community(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})
afterEach(()=>{
  handlers.clear()
  try{store?.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE');store?.db.close()}catch{}
  if(directory)try{rmSync(directory,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
  catch(error){if(!(error&&typeof error==='object'&&'code'in error&&(error as NodeJS.ErrnoException).code==='EBUSY'))throw error}
})

describe('community routes',()=>{
  it('creates, accepts, and removes nickname friend requests',async()=>{
    await call('POST','/api/community/request',request('alice',{nickname:'bOb'}))
    let result=await call('GET','/api/community',request('bob')) as {friends:Array<{id:string,online:boolean}>,incoming:Array<{id:string}>,outgoing:Array<{id:string}>,blocks:Array<{id:string}>}
    expect(result.incoming.map(row=>row.id)).toEqual(['alice'])
    await call('POST','/api/community/accept',request('bob',{userId:'alice'}))
    result=await call('GET','/api/community',request('alice')) as typeof result
    expect(result.friends.map(row=>row.id)).toEqual(['bob'])
    expect(result.friends[0].online).toBe(false)
    await call('POST','/api/community/remove',request('alice',{userId:'bob'}))
    result=await call('GET','/api/community',request('alice')) as typeof result
    expect(result.friends).toEqual([])
  })

  it('declines requests and blocks both directions until unblocked',async()=>{
    await call('POST','/api/community/request',request('alice',{nickname:'Bob'}))
    await call('POST','/api/community/decline',request('bob',{userId:'alice'}))
    await call('POST','/api/community/block',request('bob',{userId:'alice'}))
    expect(blocked(store,'alice','bob')).toBe(true)
    let result=await call('GET','/api/community',request('bob')) as {friends:Array<{id:string,online:boolean}>,incoming:Array<{id:string}>,outgoing:Array<{id:string}>,blocks:Array<{id:string}>}
    expect(result.blocks.map(row=>row.id)).toEqual(['alice'])
    await call('POST','/api/community/unblock',request('bob',{userId:'alice'}))
    expect(blocked(store,'alice','bob')).toBe(false)
    try{await call('POST','/api/community/request',request('alice',{nickname:'missing'}));throw new Error('Expected failure')}
    catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(404)}
  })

  it('lists and marks personal notifications read and limits announcements to owner',async()=>{
    notify(store,'alice','chat.dm','A direct message')
    notify(store,'alice','chat.mention','A mention')
    let result=await call('GET','/api/notifications',request('alice')) as {notifications:Array<{id:string,kind:string,text:string,readAt:string|null}>,unread:number}
    expect(result.unread).toBe(2)
    expect(result.notifications.map(row=>row.kind).sort()).toEqual(['chat.dm','chat.mention'])
    await call('POST','/api/notifications/read',request('alice',{id:result.notifications[0].id}))
    result=await call('GET','/api/notifications',request('alice')) as typeof result
    expect(result.unread).toBe(1)
    await call('POST','/api/notifications/read-all',request('alice'))
    result=await call('GET','/api/notifications',request('alice')) as typeof result
    expect(result.unread).toBe(0)
    try{await call('POST','/api/community/announce',request('alice',{text:'Hello'}));throw new Error('Expected failure')}
    catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(403)}
    await call('POST','/api/community/announce',request('owner',{text:'Server news'}))
    result=await call('GET','/api/notifications',request('bob')) as typeof result
    expect(result.notifications[0].kind).toBe('admin.announcement')
    expect(result.notifications[0].text).toBe('Server news')
  })

  it('supports chat notification helpers without community route initialization',()=>{
    handlers.clear()
    const isolated=new Store({dir:join(directory,'isolated'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
    try{
      isolated.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','alice','Alice','alice@isolated.test','test')
      expect(blocked(isolated,'alice','bob')).toBe(false)
      notify(isolated,'alice','chat.invite','A group invitation')
      expect(isolated.one<{text:string}>('SELECT text FROM community_notifications WHERE userId=?','alice')?.text).toBe('A group invitation')
    }finally{isolated.db.close()}
  })
})
