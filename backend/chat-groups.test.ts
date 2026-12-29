import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {hash,now,Problem,secret,Store,type Params,type Routes} from './core'
import {community} from './community'
import {servers} from './servers'
import {chat} from './chat'
import {closeEvents,events} from './events'

type Handler=(req:Request,params:Params)=>unknown
type SseEvent={id:string,event:string,data:Record<string,unknown>}

class SseReader{
  private reader:ReadableStreamDefaultReader<Uint8Array>
  private decoder=new TextDecoder()
  private buffer=''
  private queue:SseEvent[]=[]
  private waiters:Array<{resolve:(e:SseEvent)=>void,reject:(err:Error)=>void}>=[]
  private closed=false
  constructor(response:Response){
    if(!response.body)throw new Error('Missing SSE body')
    this.reader=response.body.getReader()
    void this.pump()
  }
  private async pump(){
    try{
      while(true){
        const chunk=await this.reader.read()
        if(chunk.done)break
        if(chunk.value){
          this.buffer+=this.decoder.decode(chunk.value,{stream:true})
          this.parse()
        }
      }
    }finally{
      this.closed=true
      while(this.waiters.length>0)this.waiters.shift()!.reject(new Error('SSE closed'))
    }
  }
  private parse(){
    while(true){
      const sep=this.buffer.indexOf('\n\n')
      if(sep<0)return
      const block=this.buffer.slice(0,sep)
      this.buffer=this.buffer.slice(sep+2)
      let id='',event='message'
      const dataLines:string[]=[]
      for(const line of block.split('\n')){
        if(!line||line.startsWith(':'))continue
        const colon=line.indexOf(':')
        const field=colon<0?line:line.slice(0,colon)
        const value=colon<0?'':line.slice(colon+1).replace(/^ /,'')
        if(field==='id')id=value
        else if(field==='event')event=value
        else if(field==='data')dataLines.push(value)
      }
      if(dataLines.length>0){
        const parsed={id,event,data:JSON.parse(dataLines.join('\n')) as Record<string,unknown>}
        const waiter=this.waiters.shift()
        if(waiter)waiter.resolve(parsed)
        else this.queue.push(parsed)
      }
    }
  }
  next(timeoutMs=1500):Promise<SseEvent>{
    if(this.queue.length>0)return Promise.resolve(this.queue.shift()!)
    if(this.closed)return Promise.reject(new Error('SSE closed'))
    return new Promise<SseEvent>((resolve,reject)=>{
      const waiter={
        resolve:(event:SseEvent)=>{clearTimeout(timer);resolve(event)},
        reject:(err:Error)=>{clearTimeout(timer);reject(err)}
      }
      const timer=setTimeout(()=>{
        const idx=this.waiters.indexOf(waiter)
        if(idx>=0)this.waiters.splice(idx,1)
        reject(new Error('Timed out waiting for SSE event'))
      },timeoutMs)
      this.waiters.push(waiter)
    })
  }
  async expectNone(waitMs=80){
    if(this.queue.length>0)throw new Error('Unexpected queued SSE event: '+JSON.stringify(this.queue[0]))
    await Bun.sleep(waitMs)
    if(this.queue.length>0)throw new Error('Unexpected SSE event: '+JSON.stringify(this.queue[0]))
  }
  async close(){await this.reader.cancel().catch(()=>{})}
}

const users={
  admin:{id:'00000000-0000-4000-8000-000000000000',name:'Admin',web:'admin-web'},
  alice:{id:'11111111-1111-4111-8111-111111111111',name:'Alice',game:'alice-game',profile:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'},
  bob:{id:'22222222-2222-4222-8222-222222222222',name:'Bob',game:'bob-game',profile:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'},
  carol:{id:'33333333-3333-4333-8333-333333333333',name:'Carol',game:'carol-game',profile:'cccccccc-cccc-4ccc-8ccc-cccccccccccc'},
  dave:{id:'44444444-4444-4444-8444-444444444444',name:'Dave',game:'dave-game',profile:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'},
  eve:{id:'55555555-5555-4555-8555-555555555555',name:'Eve',game:'eve-game',profile:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'},
}

let dir=''
let serverKey=''
let store:Store
let handlers:Map<string,Handler>
let readers:SseReader[]=[]

async function call(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}
async function expectProblem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected Problem '+status)}
  catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(status)}
}
function bearerReq(token:string,method='GET',path='/api/chat',body?:unknown){
  return new Request('http://localhost'+path,{
    method,
    headers:{authorization:'Bearer '+token,...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body),
  })
}
function uploadReq(token:string,channelId:string,bytes:Uint8Array){
  return new Request('http://localhost/api/chat/media/upload',{
    method:'POST',
    headers:{
      authorization:'Bearer '+token,
      'x-chat-channel':channelId,
      'x-file-name':'shot.png',
      'content-length':String(bytes.byteLength),
      'content-type':'application/octet-stream',
    },
    body:Buffer.from(bytes),
  })
}
async function openEvents(token:string){
  const res=await call('GET','/api/game/events',bearerReq(token,'GET','/api/game/events')) as Response
  const reader=new SseReader(res)
  readers.push(reader)
  await reader.next()
  return reader
}
async function registerServer(id:string,name:string){
  await call('POST','/api/admin/servers',new Request('http://localhost/api/admin/servers',{
    method:'POST',
    headers:{cookie:'mc_session='+users.admin.web,'content-type':'application/json'},
    body:JSON.stringify({id,name,address:id+'.example.test:25565',enabled:true,heartbeatIntervalSec:15})
  }))
}
async function heartbeat(serverId:string,profileIds:string[],stopping=false){
  await call('POST','/api/game/servers/heartbeat',bearerReq(serverKey,'POST','/api/game/servers/heartbeat',{
    serverId,sentAt:Date.now(),profileIds,onlineCount:profileIds.length,stopping
  }))
}
async function makePng(){
  return await sharp({create:{width:16,height:16,channels:4,background:{r:90,g:160,b:230,alpha:1}}}).png().toBuffer()
}

function setupStore(withServers:boolean){
  dir=mkdtempSync(join(tmpdir(),'mediachat-chat-groups-'))
  serverKey=secret()
  store=new Store({
    dir:join(dir,'db'),
    origin:'http://localhost',
    serverKey,
    mods:dir,
    exe:join(dir,'unused.exe'),
  })
  handlers=new Map()
  const route:Routes=(method,path,fn)=>handlers.set(method+' '+path,fn)
  community(store,route)
  if(withServers)servers(store,route)
  chat(store,route)
  events(store,route)

  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',users.admin.id,users.admin.name,'admin@example.test','pw')
  store.run("INSERT INTO membership(userId,roleId) VALUES(?,'owner')",users.admin.id)
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(users.admin.web),users.admin.id,'web',Date.now()+60_000)

  for(const u of [users.alice,users.bob,users.carol,users.dave,users.eve]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',u.id,u.name,u.name.toLowerCase()+'@example.test','pw')
    store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",u.id)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(u.game),u.id,'game',Date.now()+60_000)
    store.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',u.id,u.profile,'licensed',now())
  }
}

afterEach(async()=>{
  for(const r of readers)await r.close()
  readers=[]
  closeEvents(store)
  store.db.close()
  Bun.gc(true)
  await Bun.sleep(20)
  rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50})
})

describe('multi-server chat isolation',()=>{
  beforeEach(()=>setupStore(true))

  it('retains legacy single-server channel when registry has zero servers',async()=>{
    const snap=await call('GET','/api/chat',bearerReq(users.alice.game)) as {serverStatus:string,channels:Array<{channel:{id:string}}>}
    expect(snap.serverStatus).toBe('legacy')
    expect(snap.channels.map(r=>r.channel.id).sort()).toEqual(['global','server'])
    await call('POST','/api/chat/send',bearerReq(users.alice.game,'POST','/api/chat/send',{
      channelId:'server',clientId:'leg-1',text:'legacy ok'
    }))
    await call('POST','/api/chat/send',bearerReq(users.bob.game,'POST','/api/chat/send',{
      channelId:'server',clientId:'leg-2',text:'bob ok'
    }))
  })

  it('isolates history, reactions, media, mentions, and SSE invalidations per server and fails closed',async()=>{
    await registerServer('alpha','Alpha Survival')
    await registerServer('beta','Beta Creative')
    await heartbeat('alpha',[users.alice.profile,users.carol.profile,users.eve.profile])
    await heartbeat('beta',[users.bob.profile,users.eve.profile])

    const aSnap=await call('GET','/api/chat',bearerReq(users.alice.game)) as {serverStatus:string,activeServerId:string,channels:Array<{channel:{id:string,title:string}}>}
    const bSnap=await call('GET','/api/chat',bearerReq(users.bob.game)) as {serverStatus:string,activeServerId:string,channels:Array<{channel:{id:string,title:string}}>}
    const dSnap=await call('GET','/api/chat',bearerReq(users.dave.game)) as {serverStatus:string,activeServerId:string|null,channels:Array<{channel:{id:string}}>}
    const eSnap=await call('GET','/api/chat',bearerReq(users.eve.game)) as {serverStatus:string,activeServerId:string|null,channels:Array<{channel:{id:string}}>}

    expect(aSnap.serverStatus).toBe('active')
    expect(aSnap.activeServerId).toBe('alpha')
    expect(aSnap.channels.map(c=>c.channel.id).sort()).toEqual(['global','server:alpha'])
    expect(aSnap.channels.find(c=>c.channel.id==='server:alpha')?.channel.title).toBe('Alpha Survival')

    expect(bSnap.serverStatus).toBe('active')
    expect(bSnap.activeServerId).toBe('beta')
    expect(bSnap.channels.map(c=>c.channel.id).sort()).toEqual(['global','server:beta'])

    expect(dSnap.serverStatus).toBe('absent')
    expect(dSnap.activeServerId).toBeNull()
    expect(dSnap.channels.map(c=>c.channel.id)).toEqual(['global'])

    expect(eSnap.serverStatus).toBe('ambiguous')
    expect(eSnap.activeServerId).toBeNull()
    expect(eSnap.channels.map(c=>c.channel.id)).toEqual(['global'])

    await expectProblem(()=>call('POST','/api/chat/send',bearerReq(users.alice.game,'POST','/api/chat/send',{
      channelId:'server',clientId:'legacy-deny',text:'no'
    })),403)
    await expectProblem(()=>call('POST','/api/chat/history',bearerReq(users.dave.game,'POST','/api/chat/history',{
      channelId:'server'
    })),403)

    for(const token of [users.bob.game,users.dave.game,users.eve.game]){
      await expectProblem(()=>call('POST','/api/chat/history',bearerReq(token,'POST','/api/chat/history',{channelId:'server:alpha'})),403)
      await expectProblem(()=>call('POST','/api/chat/send',bearerReq(token,'POST','/api/chat/send',{channelId:'server:alpha',clientId:'x-'+token,text:'spy'})),403)
    }

    const aStream=await openEvents(users.alice.game)
    const bStream=await openEvents(users.bob.game)
    const cStream=await openEvents(users.carol.game)
    const dStream=await openEvents(users.dave.game)
    const eStream=await openEvents(users.eve.game)

    const png=await makePng()
    await expectProblem(()=>call('POST','/api/chat/media/upload',uploadReq(users.bob.game,'server:alpha',png)),403)
    await expectProblem(()=>call('POST','/api/chat/media/upload',uploadReq(users.dave.game,'server:alpha',png)),403)
    const uploaded=await call('POST','/api/chat/media/upload',uploadReq(users.alice.game,'server:alpha',png)) as {media:{id:string}}

    const sent=await call('POST','/api/chat/send',bearerReq(users.alice.game,'POST','/api/chat/send',{
      channelId:'server:alpha',clientId:'alpha-1',text:'Hi @Carol @Bob @Dave @Eve',
      media:{kind:'image',mediaId:uploaded.media.id}
    })) as {message:{id:string}}

    expect((await aStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:'server:alpha'})
    expect((await cStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:'server:alpha'})
    await bStream.expectNone()
    await dStream.expectNone()
    await eStream.expectNone()

    const mentionRecipients=store.all<{userId:string}>("SELECT userId FROM community_notifications WHERE kind='chat.mention'").map(r=>r.userId)
    expect(mentionRecipients).toEqual([users.carol.id])

    const okImg=await call('GET','/api/chat/media/:id',bearerReq(users.carol.game,'GET','/api/chat/media/'+uploaded.media.id),{id:uploaded.media.id}) as Response
    expect(okImg.status).toBe(200)
    for(const token of [users.bob.game,users.dave.game,users.eve.game]){
      await expectProblem(()=>call('GET','/api/chat/media/:id',bearerReq(token,'GET','/api/chat/media/'+uploaded.media.id),{id:uploaded.media.id}),403)
    }

    for(const token of [users.bob.game,users.dave.game,users.eve.game]){
      await expectProblem(()=>call('POST','/api/chat/react',bearerReq(token,'POST','/api/chat/react',{messageId:sent.message.id,emoji:':heart:'})),403)
    }
    await call('POST','/api/chat/react',bearerReq(users.carol.game,'POST','/api/chat/react',{messageId:sent.message.id,emoji:':heart:'}))
    expect((await aStream.next()).data).toMatchObject({type:'chat',action:'reaction',channelId:'server:alpha'})
    expect((await cStream.next()).data).toMatchObject({type:'chat',action:'reaction',channelId:'server:alpha'})
    await bStream.expectNone()
    await dStream.expectNone()
    await eStream.expectNone()

    await call('POST','/api/chat/send',bearerReq(users.alice.game,'POST','/api/chat/send',{
      channelId:'global',clientId:'glob-1',text:'Global ping @Bob @Dave'
    }))
    for(const st of [aStream,bStream,cStream,dStream,eStream]){
      expect((await st.next()).data).toMatchObject({type:'chat',action:'message',channelId:'global'})
    }
    const allMentions=store.all<{userId:string}>("SELECT userId FROM community_notifications WHERE kind='chat.mention'").map(r=>r.userId).sort()
    expect(allMentions).toEqual([users.bob.id,users.carol.id,users.dave.id].sort())

    await heartbeat('alpha',[],true)
    await expectProblem(()=>call('POST','/api/chat/history',bearerReq(users.alice.game,'POST','/api/chat/history',{channelId:'server:alpha'})),403)
    const afterStop=await call('GET','/api/chat',bearerReq(users.alice.game)) as {serverStatus:string,channels:Array<{channel:{id:string}}>}
    expect(afterStop.serverStatus).toBe('absent')
    expect(afterStop.channels.map(c=>c.channel.id)).toEqual(['global'])
  })
})

describe('group management endpoints',()=>{
  beforeEach(()=>setupStore(false))

  it('supports join requests, owner approve/reject, invite, update, remove, and leave ownership transfer',async()=>{
    const ownerStream=await openEvents(users.alice.game)
    const bobStream=await openEvents(users.bob.game)

    const reqGroup=await call('POST','/api/chat/group',bearerReq(users.alice.game,'POST','/api/chat/group',{
      title:'Builders',access:'request',fullHistory:false,members:[]
    })) as {channel:{id:string}}
    const gid=reqGroup.channel.id
    const encodedGid=encodeURIComponent(gid)
    expect((await ownerStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:gid})

    const hiddenGroup=await call('POST','/api/chat/group',bearerReq(users.alice.game,'POST','/api/chat/group',{
      title:'Secret',access:'invite',fullHistory:true,members:[]
    })) as {channel:{id:string}}
    expect((await ownerStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:hiddenGroup.channel.id})

    const bobList=await call('GET','/api/chat/groups',bearerReq(users.bob.game)) as {groups:Array<{id:string,joined:boolean,requested:boolean}>}
    expect(bobList.groups.map(g=>g.id)).toEqual([gid])
    expect(bobList.groups[0]).toMatchObject({joined:false,requested:false})

    const bobJoin=await call('POST','/api/chat/join',bearerReq(users.bob.game,'POST','/api/chat/join',{channelId:gid})) as {requested:boolean}
    expect(bobJoin.requested).toBe(true)
    expect((await ownerStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:gid})
    await call('POST','/api/chat/join',bearerReq(users.carol.game,'POST','/api/chat/join',{channelId:gid}))
    expect((await ownerStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:gid})

    await expectProblem(()=>call('POST','/api/chat/history',bearerReq(users.bob.game,'POST','/api/chat/history',{channelId:gid})),403)
    await expectProblem(()=>call('GET','/api/chat/groups/:id/requests',bearerReq(users.bob.game),{id:gid}),403)

    const reqs=await call('GET','/api/chat/groups/:id/requests',bearerReq(users.alice.game),{id:encodedGid}) as {requests:Array<{userId:string}>}
    expect(reqs.requests.map(r=>r.userId).sort()).toEqual([users.bob.id,users.carol.id].sort())

    await call('POST','/api/chat/groups/:id/requests/:userId/reject',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/requests/'+users.carol.id+'/reject'),{id:encodedGid,userId:users.carol.id})
    expect((await ownerStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:gid})
    await expectProblem(()=>call('POST','/api/chat/groups/:id/requests/:userId/reject',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/requests/'+users.carol.id+'/reject'),{id:encodedGid,userId:users.carol.id}),404)

    await call('POST','/api/chat/groups/:id/requests/:userId/approve',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/requests/'+users.bob.id+'/approve'),{id:encodedGid,userId:users.bob.id})
    expect((await ownerStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:gid})
    expect((await bobStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:gid})

    await call('POST','/api/chat/send',bearerReq(users.bob.game,'POST','/api/chat/send',{channelId:gid,clientId:'b-1',text:'Hi'}))
    await expectProblem(()=>call('POST','/api/chat/groups/:id/update',bearerReq(users.bob.game,'POST','/api/chat/groups/'+encodedGid+'/update',{title:'Hacked'}),{id:encodedGid}),403)
    await expectProblem(()=>call('POST','/api/chat/groups/:id/invite',bearerReq(users.bob.game,'POST','/api/chat/groups/'+encodedGid+'/invite',{userId:users.dave.id}),{id:encodedGid}),403)

    const inv=await call('POST','/api/chat/groups/:id/invite',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/invite',{members:[users.dave.id]}),{id:encodedGid}) as {added:string[]}
    expect(inv.added).toEqual([users.dave.id])
    const upd=await call('POST','/api/chat/groups/:id/update',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/update',{
      title:'Master Builders',access:'open',fullHistory:true
    }),{id:encodedGid}) as {channel:{title:string,access:string,fullHistory:number}}
    expect(upd.channel.title).toBe('Master Builders')
    expect(upd.channel.access).toBe('open')
    expect(upd.channel.fullHistory).toBe(1)

    await expectProblem(()=>call('POST','/api/chat/groups/:id/members/:userId/remove',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/members/'+users.alice.id+'/remove'),{id:encodedGid,userId:users.alice.id}),400)
    await call('POST','/api/chat/groups/:id/members/:userId/remove',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/members/'+users.dave.id+'/remove'),{id:encodedGid,userId:users.dave.id})
    await expectProblem(()=>call('POST','/api/chat/history',bearerReq(users.dave.game,'POST','/api/chat/history',{channelId:gid})),403)

    const leaveOwner=await call('POST','/api/chat/groups/:id/leave',bearerReq(users.alice.game,'POST','/api/chat/groups/'+encodedGid+'/leave'),{id:encodedGid}) as {deleted:boolean}
    expect(leaveOwner.deleted).toBe(false)
    const bobDetails=await call('GET','/api/chat/groups/:id',bearerReq(users.bob.game),{id:encodedGid}) as {isOwner:boolean,members:Array<{userId:string}>}
    expect(bobDetails.isOwner).toBe(true)
    expect(bobDetails.members.map(m=>m.userId)).toEqual([users.bob.id])

    const leaveBob=await call('POST','/api/chat/groups/:id/leave',bearerReq(users.bob.game,'POST','/api/chat/groups/'+encodedGid+'/leave'),{id:encodedGid}) as {deleted:boolean}
    expect(leaveBob.deleted).toBe(true)
    await expectProblem(()=>call('GET','/api/chat/groups/:id',bearerReq(users.bob.game),{id:encodedGid}),404)
  })
})
