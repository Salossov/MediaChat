import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {hash,now,Problem,secret,Store,type Params,type Routes} from './core'
import {community} from './community'
import {chat} from './chat'
import {media} from './files'
import {looks} from './looks'
import {closeEvents,events,MAX_CLIENTS_PER_USER,MAX_HISTORY,MAX_SERVER_CLIENTS,publishChatEvent,publishProfileEvent} from './events'

type SseEvent={id:string,event:string,data:Record<string,unknown>}

class SseReader{
  private reader:ReadableStreamDefaultReader<Uint8Array>
  private decoder=new TextDecoder()
  private buffer=''
  private queue:SseEvent[]=[]
  private waiters:Array<{resolve:(e:SseEvent)=>void,reject:(err:Error)=>void}>=[]
  private closeWaiters:Array<()=>void>=[]
  private closed=false
  private failError:Error|null=null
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
          this.parseBuffer()
        }
      }
    }catch(error){
      this.failError=error instanceof Error?error:new Error(String(error))
    }finally{
      this.closed=true
      while(this.waiters.length>0){
        this.waiters.shift()!.reject(this.failError??new Error('SSE stream closed unexpectedly'))
      }
      while(this.closeWaiters.length>0){
        this.closeWaiters.shift()!()
      }
    }
  }
  private parseBuffer(){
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
  next(timeoutMs=1500,label=''):Promise<SseEvent>{
    if(this.queue.length>0)return Promise.resolve(this.queue.shift()!)
    if(this.closed)return Promise.reject(this.failError??new Error('SSE stream closed unexpectedly '+label))
    return new Promise<SseEvent>((resolve,reject)=>{
      const waiter={
        resolve:(event:SseEvent)=>{clearTimeout(timer);resolve(event)},
        reject:(err:Error)=>{clearTimeout(timer);reject(err)}
      }
      const timer=setTimeout(()=>{
        const idx=this.waiters.indexOf(waiter)
        if(idx>=0)this.waiters.splice(idx,1)
        reject(new Error('Timed out waiting for SSE event '+label))
      },timeoutMs)
      this.waiters.push(waiter)
    })
  }
  async expectNone(waitMs=80){
    if(this.queue.length>0)throw new Error('Unexpected queued SSE event: '+JSON.stringify(this.queue[0]))
    await Bun.sleep(waitMs)
    if(this.queue.length>0)throw new Error('Unexpected SSE event: '+JSON.stringify(this.queue[0]))
  }
  waitClosed(timeoutMs=1500):Promise<void>{
    if(this.closed)return Promise.resolve()
    return new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        const idx=this.closeWaiters.indexOf(done)
        if(idx>=0)this.closeWaiters.splice(idx,1)
        reject(new Error('Timed out waiting for SSE stream close'))
      },timeoutMs)
      const done=()=>{clearTimeout(timer);resolve()}
      this.closeWaiters.push(done)
    })
  }
  async close(){
    await this.reader.cancel().catch(()=>{})
  }
}

const ids={
  alice:'11111111-1111-4111-8111-111111111111',
  aliceProfile:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  bob:'22222222-2222-4222-8222-222222222222',
  bobProfile:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  carol:'33333333-3333-4333-8333-333333333333',
  dave:'44444444-4444-4444-8444-444444444444',
  eve:'55555555-5555-4555-8555-555555555555'
}
const tokens={
  aliceWeb:'alice-web-token',
  aliceGame:'alice-game-token',
  bobWeb:'bob-web-token',
  bobGame:'bob-game-token',
  carolWeb:'carol-web-token',
  carolGame:'carol-game-token',
  daveGame:'dave-game-token',
  eveGame:'eve-game-token'
}

let dir=''
let origin=''
let db:Store
let handlers:Map<string,(req:Request,params:Params)=>unknown>
let readers:SseReader[]=[]

async function makePngDataUrl(height:number,r:number,g:number,b:number){
  const buf=await sharp({create:{width:64,height,channels:4,background:{r,g,b,alpha:1}}}).png().toBuffer()
  return 'data:image/png;base64,'+buf.toString('base64')
}
async function call(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}
async function openEvents(token:string,opts?:{lastEventId?:string,since?:string,signal?:AbortSignal}){
  const headers:Record<string,string>={Authorization:'Bearer '+token}
  if(opts?.lastEventId)headers['Last-Event-ID']=opts.lastEventId
  const query=opts?.since?'?since='+encodeURIComponent(opts.since):''
  const res=await call('GET','/api/game/events',new Request(origin+'/api/game/events'+query,{headers,signal:opts?.signal})) as Response
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  const reader=new SseReader(res)
  readers.push(reader)
  return reader
}
async function openChatEvents(token:string,opts?:{lastEventId?:string,since?:string,signal?:AbortSignal}){
  const headers:Record<string,string>={Cookie:'mc_session='+token}
  if(opts?.lastEventId)headers['Last-Event-ID']=opts.lastEventId
  const query=opts?.since?'?since='+encodeURIComponent(opts.since):''
  const res=await call('GET','/api/chat/events',new Request(origin+'/api/chat/events'+query,{headers,signal:opts?.signal})) as Response
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  expect(res.headers.get('cache-control')).toContain('no-store')
  const reader=new SseReader(res)
  readers.push(reader)
  return reader
}
async function openProfileEvents(auth:{cookie?:string,bearer?:string},opts?:{lastEventId?:string,since?:string,signal?:AbortSignal}){
  const headers:Record<string,string>={}
  if(auth.cookie)headers.Cookie='mc_session='+auth.cookie
  if(auth.bearer)headers.Authorization='Bearer '+auth.bearer
  if(opts?.lastEventId)headers['Last-Event-ID']=opts.lastEventId
  const query=opts?.since?'?since='+encodeURIComponent(opts.since):''
  const res=await call('GET','/api/profile/events',new Request(origin+'/api/profile/events'+query,{headers,signal:opts?.signal})) as Response
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  expect(res.headers.get('cache-control')).toContain('no-store')
  const reader=new SseReader(res)
  readers.push(reader)
  return reader
}
async function openServerEvents(serverKey:string,opts?:{lastEventId?:string,since?:string,signal?:AbortSignal}){
  const headers:Record<string,string>={Authorization:'Bearer '+serverKey}
  if(opts?.lastEventId)headers['Last-Event-ID']=opts.lastEventId
  const query=opts?.since?'?since='+encodeURIComponent(opts.since):''
  const res=await call('GET','/api/game/server-events',new Request(origin+'/api/game/server-events'+query,{headers,signal:opts?.signal})) as Response
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  expect(res.headers.get('cache-control')).toContain('no-store')
  const reader=new SseReader(res)
  readers.push(reader)
  return reader
}
function webPost(token:string,path:string,body:unknown){
  return call('POST',path,new Request(origin+path,{
    method:'POST',
    headers:{Cookie:'mc_session='+token,'Content-Type':'application/json'},
    body:JSON.stringify(body)
  }))
}
async function expectProblem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected Problem '+status)}
  catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(status)}
}
function gamePost(token:string,path:string,body:unknown){
  return call('POST',path,new Request(origin+path,{
    method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify(body)
  }))
}

beforeEach(()=>{
  readers=[]
  dir=mkdtempSync(join(tmpdir(),'mediachat-events-'))
  origin='http://127.0.0.1:39999'
  db=new Store({
    dir:join(dir,'db'),
    origin,
    serverKey:secret(),
    mods:join(dir,'mods'),
    exe:join(dir,'unused.exe')
  })
  handlers=new Map()
  const route:Routes=(method,path,fn)=>handlers.set(method+' '+path,fn)
  community(db,route)
  chat(db,route)
  media(db,route)
  looks(db,route)
  events(db,route)

  db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',ids.alice,'Alice','alice@example.test','pw',ids.aliceProfile.replaceAll('-',''))
  db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',ids.bob,'Bob','bob@example.test','pw')
  db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',ids.carol,'Carol','carol@example.test','pw')
  db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',ids.dave,'Dave','dave@example.test','pw')
  db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',ids.eve,'Eve','eve@example.test','pw')

  db.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',ids.alice,ids.aliceProfile,'licensed',now())
  db.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',ids.bob,ids.bobProfile,'guest',now())

  for(const id of [ids.alice,ids.bob,ids.carol,ids.dave]){
    db.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",id)
  }

  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.aliceWeb),ids.alice,'web',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.aliceGame),ids.alice,'game',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.bobWeb),ids.bob,'web',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.bobGame),ids.bob,'game',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.carolWeb),ids.carol,'web',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.carolGame),ids.carol,'game',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.daveGame),ids.dave,'game',Date.now()+60_000)
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(tokens.eveGame),ids.eve,'game',Date.now()+60_000)
})

afterEach(async()=>{
  for(const r of readers)await r.close()
  readers=[]
  closeEvents(db)
  db.db.close()
  Bun.gc(true)
  await Bun.sleep(20)
  rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50})
})

describe('game event stream',()=>{
  it('enforces game session and game.join authorization',async()=>{
    await expectProblem(()=>call('GET','/api/game/events',new Request(origin+'/api/game/events')),401)
    await expectProblem(()=>call('GET','/api/game/events',new Request(origin+'/api/game/events',{
      headers:{Cookie:'mc_session='+tokens.aliceWeb}
    })),403)
    await expectProblem(()=>call('GET','/api/game/events',new Request(origin+'/api/game/events',{
      headers:{Authorization:'Bearer '+tokens.eveGame}
    })),403)
  })

  it('pushes instant look invalidations without leaking private metadata',async()=>{
    const aliceStream=await openEvents(tokens.aliceGame)
    const bobStream=await openEvents(tokens.bobGame)
    const aliceReady=await aliceStream.next()
    const bobReady=await bobStream.next()
    expect(aliceReady.event).toBe('ready')
    expect(aliceReady.data.resync).toBe(true)
    expect(bobReady.event).toBe('ready')

    const skin=await makePngDataUrl(64,20,120,220)
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin,cape:null,wings:null,thin:true})
    }))

    const bobEvt=await bobStream.next()
    const bobProfileEvt=await bobStream.next()
    const aliceEvt=await aliceStream.next()
    const aliceProfileEvt=await aliceStream.next()
    expect(bobEvt.event).toBe('look')
    expect(bobEvt.data).toMatchObject({type:'look',profileId:ids.bobProfile,revision:1,self:true})
    expect(bobProfileEvt.event).toBe('profile')
    expect(bobProfileEvt.data).toMatchObject({type:'profile',userId:ids.bob})
    expect(aliceEvt.event).toBe('look')
    expect(aliceEvt.data).toMatchObject({type:'look',profileId:ids.bobProfile,revision:1})
    expect(aliceEvt.data.self).toBeUndefined()
    expect(aliceEvt.data.userId).toBeUndefined()
    expect(aliceEvt.data.email).toBeUndefined()
    expect(aliceEvt.data.name).toBeUndefined()
    expect(aliceEvt.data.skin).toBeUndefined()
    expect(aliceEvt.data.thin).toBeUndefined()
    expect(aliceProfileEvt.event).toBe('profile')
    expect(aliceProfileEvt.data).toMatchObject({type:'profile',userId:ids.bob})
    expect(Object.keys(aliceProfileEvt.data).sort()).toEqual(['epoch','seq','type','userId'])

    const carolStream=await openEvents(tokens.carolGame)
    await carolStream.next()
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.carolWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin:null,cape:null,wings:null,thin:false})
    }))
    const carolEvt=await carolStream.next()
    expect(carolEvt.data).toMatchObject({type:'look',profileId:null,revision:1,self:true})
    expect((await carolStream.next()).data).toMatchObject({type:'profile',userId:ids.carol})
    // Alice does not receive look without profileId, only identifier-only profile invalidation
    expect((await aliceStream.next()).data).toMatchObject({type:'profile',userId:ids.carol})
    await aliceStream.expectNone()
  })

  it('isolates chat invalidations by channel authorization and omits message metadata',async()=>{
    const aliceStream=await openEvents(tokens.aliceGame)
    const bobStream=await openEvents(tokens.bobGame)
    const daveStream=await openEvents(tokens.daveGame)
    await aliceStream.next()
    await bobStream.next()
    await daveStream.next()

    await gamePost(tokens.aliceGame,'/api/chat/send',{channelId:'global',clientId:'g-1',text:'Secret-free text'})
    await gamePost(tokens.aliceGame,'/api/chat/send',{channelId:'global',clientId:'g-1',text:'Secret-free text'})
    const aGlobal=await aliceStream.next()
    const bGlobal=await bobStream.next()
    const dGlobal=await daveStream.next()
    expect(aGlobal.event).toBe('chat')
    expect(aGlobal.data).toMatchObject({type:'chat',action:'message',channelId:'global'})
    expect(aGlobal.data.text).toBeUndefined()
    expect(aGlobal.data.senderId).toBeUndefined()
    expect(aGlobal.data.senderName).toBeUndefined()
    expect(bGlobal.data.channelId).toBe('global')
    expect(dGlobal.data.channelId).toBe('global')
    await aliceStream.expectNone()

    const groupRes=await gamePost(tokens.aliceGame,'/api/chat/group',{
      title:'Private Club',access:'invite',fullHistory:true,members:[ids.bob]
    }) as {channel:{id:string}}
    const groupId=groupRes.channel.id
    const aliceEvt=await aliceStream.next(1500,'group-create-alice')
    expect(aliceEvt.data).toMatchObject({type:'chat',action:'channel',channelId:groupId})
    expect((await bobStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:groupId})
    await daveStream.expectNone()

    const sent=await gamePost(tokens.bobGame,'/api/chat/send',{channelId:groupId,clientId:'grp-1',text:'Hidden'}) as {message:{id:string}}
    expect((await aliceStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:groupId})
    expect((await bobStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:groupId})
    await daveStream.expectNone()

    await gamePost(tokens.aliceGame,'/api/chat/react',{messageId:sent.message.id,emoji:':heart:'})
    expect((await aliceStream.next()).data).toMatchObject({type:'chat',action:'reaction',channelId:groupId})
    expect((await bobStream.next()).data).toMatchObject({type:'chat',action:'reaction',channelId:groupId})
    await daveStream.expectNone()

    const openGroup=await gamePost(tokens.aliceGame,'/api/chat/group',{
      title:'Public Hall',access:'open',fullHistory:true,members:[]
    }) as {channel:{id:string}}
    expect((await aliceStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:openGroup.channel.id})
    await daveStream.expectNone()
    await gamePost(tokens.daveGame,'/api/chat/join',{channelId:openGroup.channel.id})
    expect((await daveStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:openGroup.channel.id})
    await bobStream.expectNone()

    const dm=await gamePost(tokens.aliceGame,'/api/chat/dm',{userId:ids.bob}) as {channel:{id:string}}
    const dmId=dm.channel.id
    expect((await aliceStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:dmId})
    expect((await bobStream.next()).data).toMatchObject({type:'chat',action:'channel',channelId:dmId})
    await daveStream.expectNone()

    await gamePost(tokens.aliceGame,'/api/chat/send',{channelId:dmId,clientId:'dm-1',text:'Before block'})
    expect((await aliceStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:dmId})
    expect((await bobStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:dmId})

    db.run('INSERT INTO community_blocks(fromId,toId,createdAt) VALUES(?,?,?)',ids.bob,ids.alice,now())
    publishChatEvent(db,dmId,'dm','message')
    await aliceStream.expectNone()
    await bobStream.expectNone()
  })

  it('replays missed authorized events on reconnect and forces resync on gap or wrong epoch',async()=>{
    const first=await openEvents(tokens.aliceGame)
    const ready=await first.next()
    const epoch=String(ready.data.epoch)
    await first.close()

    await gamePost(tokens.bobGame,'/api/chat/send',{channelId:'server',clientId:'r-1',text:'While offline'})
    const privateGroup=await gamePost(tokens.bobGame,'/api/chat/group',{
      title:'Bob Only',access:'invite',fullHistory:true,members:[]
    }) as {channel:{id:string}}
    await gamePost(tokens.bobGame,'/api/chat/send',{channelId:privateGroup.channel.id,clientId:'r-2',text:'Secret'})

    const reconnected=await openEvents(tokens.aliceGame,{lastEventId:ready.id})
    const replayReady=await reconnected.next()
    expect(replayReady.data.resync).toBe(false)
    const replayed=await reconnected.next()
    expect(replayed.data).toMatchObject({type:'chat',action:'message',channelId:'server'})
    await reconnected.expectNone()
    await reconnected.close()

    const sinceStream=await openEvents(tokens.aliceGame,{since:ready.id})
    expect((await sinceStream.next()).data.resync).toBe(false)
    expect((await sinceStream.next()).data).toMatchObject({type:'chat',action:'message',channelId:'server'})
    await sinceStream.close()

    const wrongEpoch=await openEvents(tokens.aliceGame,{lastEventId:'0000000000000000:0'})
    expect((await wrongEpoch.next()).data.resync).toBe(true)
    await wrongEpoch.expectNone()
    await wrongEpoch.close()

    for(let i=0;i<MAX_HISTORY+5;i++){
      publishChatEvent(db,'global','global','reaction')
    }
    const gapped=await openEvents(tokens.aliceGame,{lastEventId:epoch+':0'})
    expect((await gapped.next()).data.resync).toBe(true)
    await gapped.expectNone()
  })

  it('bounds concurrent connections per user and closes revoked sessions',async()=>{
    const opened:SseReader[]=[]
    for(let i=0;i<MAX_CLIENTS_PER_USER;i++){
      const r=await openEvents(tokens.aliceGame)
      await r.next()
      opened.push(r)
    }
    await expectProblem(()=>openEvents(tokens.aliceGame),429)

    await opened.pop()!.close()
    const replacement=await openEvents(tokens.aliceGame)
    await replacement.next()

    db.run('DELETE FROM sessions WHERE hash=?',hash(tokens.aliceGame))
    publishChatEvent(db,'global','global','message')
    await replacement.waitClosed()
  })
})

describe('web chat event stream',()=>{
  it('enforces web cookie session and game.join authorization',async()=>{
    const eveWeb='eve-web-token'
    const aliceDesktop='alice-desktop-token'
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(eveWeb),ids.eve,'web',Date.now()+60_000)
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(aliceDesktop),ids.alice,'desktop',Date.now()+60_000)

    await expectProblem(()=>call('GET','/api/chat/events',new Request(origin+'/api/chat/events')),401)
    await expectProblem(()=>call('GET','/api/chat/events',new Request(origin+'/api/chat/events',{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    })),403)
    await expectProblem(()=>call('GET','/api/chat/events',new Request(origin+'/api/chat/events',{
      headers:{Authorization:'Bearer '+aliceDesktop}
    })),403)
    await expectProblem(()=>call('GET','/api/chat/events',new Request(origin+'/api/chat/events',{
      headers:{Authorization:'Bearer '+tokens.aliceWeb}
    })),401)
    await expectProblem(()=>call('GET','/api/chat/events',new Request(origin+'/api/chat/events',{
      headers:{Cookie:'mc_session='+tokens.aliceGame}
    })),401)
    await expectProblem(()=>call('GET','/api/chat/events',new Request(origin+'/api/chat/events',{
      headers:{Cookie:'mc_session='+eveWeb}
    })),403)
  })

  it('streams only ready and chat events, deduplicates web+game sends, isolates channels, and replays Last-Event-ID',async()=>{
    const aliceChat=await openChatEvents(tokens.aliceWeb)
    const bobChat=await openChatEvents(tokens.bobWeb)
    const aliceGame=await openEvents(tokens.aliceGame)
    const aliceReady=await aliceChat.next()
    expect(aliceReady.event).toBe('ready')
    expect(aliceReady.data.resync).toBe(true)
    await bobChat.next()
    await aliceGame.next()

    // Look updates emit look+profile to /api/game/events and only profile (not look) to /api/chat/events
    const skin=await makePngDataUrl(64,20,120,220)
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin,cape:null,wings:null,thin:true})
    }))
    expect((await aliceGame.next()).event).toBe('look')
    expect((await aliceGame.next()).data).toMatchObject({type:'profile',userId:ids.bob})
    expect((await aliceChat.next()).data).toMatchObject({type:'profile',userId:ids.bob})
    expect((await bobChat.next()).data).toMatchObject({type:'profile',userId:ids.bob})
    await aliceChat.expectNone()
    await bobChat.expectNone()

    // Concurrent send with same clientId via web cookie and game bearer emits one chat invalidation
    const payload={channelId:'global',clientId:'cross-1',text:'Once only'}
    const [resWeb,resGame]=await Promise.all([
      webPost(tokens.aliceWeb,'/api/chat/send',payload) as Promise<{message:{id:string}}>,
      gamePost(tokens.aliceGame,'/api/chat/send',payload) as Promise<{message:{id:string}}>
    ])
    expect(resWeb.message.id).toBe(resGame.message.id)
    expect(db.one<{cnt:number}>('SELECT count(*) cnt FROM chat_messages')?.cnt).toBe(1)

    const aChatEvt=await aliceChat.next()
    const bChatEvt=await bobChat.next()
    const aGameEvt=await aliceGame.next()
    expect(aChatEvt.event).toBe('chat')
    expect(aChatEvt.data).toMatchObject({type:'chat',action:'message',channelId:'global'})
    expect(bChatEvt.data).toMatchObject({type:'chat',action:'message',channelId:'global'})
    expect(aGameEvt.data).toMatchObject({type:'chat',action:'message',channelId:'global'})
    await aliceChat.expectNone()
    await bobChat.expectNone()
    await aliceGame.expectNone()

    // Private group is isolated and unauthorized events are not replayed
    await aliceChat.close()
    const privateGroup=await webPost(tokens.bobWeb,'/api/chat/group',{
      title:'Bob Secret',access:'invite',fullHistory:true,members:[]
    }) as {channel:{id:string}}
    await webPost(tokens.bobWeb,'/api/chat/send',{channelId:privateGroup.channel.id,clientId:'priv-1',text:'Shh'})
    await webPost(tokens.bobWeb,'/api/chat/send',{channelId:'global',clientId:'pub-1',text:'Visible'})

    const reconnected=await openChatEvents(tokens.aliceWeb,{lastEventId:aChatEvt.id})
    expect((await reconnected.next()).data.resync).toBe(false)
    expect((await reconnected.next()).data).toMatchObject({type:'chat',action:'message',channelId:'global'})
    await reconnected.expectNone()
  })

  it('shares per-user SSE limits with /api/game/events and closes on revocation or ban',async()=>{
    const opened:SseReader[]=[]
    for(let i=0;i<2;i++){
      const g=await openEvents(tokens.aliceGame)
      await g.next()
      opened.push(g)
      const c=await openChatEvents(tokens.aliceWeb)
      await c.next()
      opened.push(c)
    }
    await expectProblem(()=>openChatEvents(tokens.aliceWeb),429)
    await expectProblem(()=>openEvents(tokens.aliceGame),429)

    await opened.pop()!.close()
    const replacement=await openChatEvents(tokens.aliceWeb)
    await replacement.next()

    db.run('DELETE FROM sessions WHERE hash=?',hash(tokens.aliceWeb))
    publishChatEvent(db,'global','global','message')
    await replacement.waitClosed()

    // Also closes on ban removing game.join
    const bobStream=await openChatEvents(tokens.bobWeb)
    await bobStream.next()
    db.run("INSERT INTO sanctions(id,subject,issuedBy,kind,reason,createdAt,untilAt,revoked,revokedBy) VALUES('ban-bob',?,?,'ban','test',?,NULL,NULL,NULL)",
      ids.bob,ids.alice,now())
    publishChatEvent(db,'global','global','message')
    await bobStream.waitClosed()
  })

  it('broadcasts identifier-only profile invalidations across chat/game/profile/server streams when nameStyle changes',async()=>{
    const aliceWeb=await openChatEvents(tokens.aliceWeb)
    const bobGame=await openEvents(tokens.bobGame)
    const aliceProfile=await openProfileEvents({cookie:tokens.aliceWeb})
    const serverStream=await openServerEvents(db.config.serverKey)
    await aliceWeb.next()
    await bobGame.next()
    await aliceProfile.next()
    await serverStream.next()

    // Changing preference emits profile invalidation (identifier only) without leaking private data
    await webPost(tokens.aliceWeb,'/api/chat/name-preference',{nameStyle:'display'})
    for(const reader of [aliceWeb,bobGame,aliceProfile,serverStream]){
      const evt=await reader.next()
      expect(evt.event).toBe('profile')
      expect(evt.data).toMatchObject({type:'profile',userId:ids.alice})
      expect(Object.keys(evt.data).sort()).toEqual(['epoch','seq','type','userId'])
    }

    // Repeating the same preference does not broadcast a duplicate invalidation
    await webPost(tokens.aliceWeb,'/api/chat/name-preference',{nameStyle:'display'})
    await aliceWeb.expectNone()
    await bobGame.expectNone()
    await aliceProfile.expectNone()
    await serverStream.expectNone()
  })
})

describe('profile and dedicated server event streams',()=>{
  it('enforces auth and sends only own profile events on /api/profile/events',async()=>{
    const eveWeb='eve-profile-web'
    const aliceDesktop='alice-profile-desktop'
    const bobDesktop='bob-profile-desktop'
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(eveWeb),ids.eve,'web',Date.now()+60_000)
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(aliceDesktop),ids.alice,'desktop',Date.now()+60_000)
    db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(bobDesktop),ids.bob,'desktop',Date.now()+60_000)

    await expectProblem(()=>call('GET','/api/profile/events',new Request(origin+'/api/profile/events')),401)
    await expectProblem(()=>call('GET','/api/profile/events',new Request(origin+'/api/profile/events',{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    })),403)
    await expectProblem(()=>call('GET','/api/profile/events',new Request(origin+'/api/profile/events',{
      headers:{Authorization:'Bearer '+tokens.aliceWeb}
    })),401)
    await expectProblem(()=>call('GET','/api/profile/events',new Request(origin+'/api/profile/events',{
      headers:{Cookie:'mc_session='+aliceDesktop}
    })),401)

    // User without game.join is still allowed on their own /api/profile/events
    const eveProfile=await openProfileEvents({cookie:eveWeb})
    const aliceProfile=await openProfileEvents({bearer:aliceDesktop})
    const bobProfile=await openProfileEvents({bearer:bobDesktop})
    const eveReady=await eveProfile.next()
    expect(eveReady.event).toBe('ready')
    await aliceProfile.next()
    await bobProfile.next()

    // Chat and look events never leak to /api/profile/events
    publishChatEvent(db,'global','global','message')
    publishProfileEvent(db,ids.eve)
    expect((await eveProfile.next()).data).toMatchObject({type:'profile',userId:ids.eve})
    await aliceProfile.expectNone()
    await bobProfile.expectNone()

    // Replay own missed profile event via Last-Event-ID without exposing others
    await aliceProfile.close()
    publishProfileEvent(db,ids.bob)
    publishProfileEvent(db,ids.alice)
    const reconnected=await openProfileEvents({bearer:aliceDesktop},{lastEventId:eveReady.id})
    expect((await reconnected.next()).data.resync).toBe(false)
    expect((await reconnected.next()).data).toMatchObject({type:'profile',userId:ids.alice})
    await reconnected.expectNone()

    // Revoking desktop session closes stream
    db.run('DELETE FROM sessions WHERE hash=?',hash(aliceDesktop))
    publishProfileEvent(db,ids.alice)
    await reconnected.waitClosed()
  })

  it('filters blocked profile invalidations on game/chat streams while keeping self and server streams intact',async()=>{
    const aliceGame=await openEvents(tokens.aliceGame)
    const bobChat=await openChatEvents(tokens.bobWeb)
    const serverStream=await openServerEvents(db.config.serverKey)
    await aliceGame.next()
    await bobChat.next()
    await serverStream.next()

    db.run('INSERT INTO community_blocks(fromId,toId,createdAt) VALUES(?,?,?)',ids.bob,ids.alice,now())
    publishProfileEvent(db,ids.alice)
    expect((await aliceGame.next()).data).toMatchObject({type:'profile',userId:ids.alice})
    expect((await serverStream.next()).data).toMatchObject({type:'profile',userId:ids.alice})
    await bobChat.expectNone()
  })

  it('enforces shared server key, connection cap, and profile-only payloads on /api/game/server-events',async()=>{
    await expectProblem(()=>call('GET','/api/game/server-events',new Request(origin+'/api/game/server-events')),403)
    await expectProblem(()=>call('GET','/api/game/server-events',new Request(origin+'/api/game/server-events',{
      headers:{Authorization:'Bearer wrong-key'}
    })),403)
    await expectProblem(()=>call('GET','/api/game/server-events',new Request(origin+'/api/game/server-events',{
      headers:{Authorization:'Bearer '+tokens.aliceGame}
    })),403)

    const streams:SseReader[]=[]
    for(let i=0;i<MAX_SERVER_CLIENTS;i++){
      const s=await openServerEvents(db.config.serverKey)
      expect((await s.next()).event).toBe('ready')
      streams.push(s)
    }
    await expectProblem(()=>openServerEvents(db.config.serverKey),429)

    await streams.pop()!.close()
    const serverStream=await openServerEvents(db.config.serverKey)
    await serverStream.next()

    publishChatEvent(db,'global','global','message')
    const skin=await makePngDataUrl(64,10,90,200)
    await call('POST','/api/look',new Request(origin+'/api/look',{
      method:'POST',
      headers:{Cookie:'mc_session='+tokens.bobWeb,'Content-Type':'application/json'},
      body:JSON.stringify({skin,cape:null,wings:null,thin:false})
    }))
    const evt=await serverStream.next()
    expect(evt.event).toBe('profile')
    expect(evt.data).toMatchObject({type:'profile',userId:ids.bob})
    expect(Object.keys(evt.data).sort()).toEqual(['epoch','seq','type','userId'])
    await serverStream.expectNone()
  })
})
