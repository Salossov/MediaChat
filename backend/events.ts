import {timingSafeEqual} from 'node:crypto'
import {randomBytes} from 'node:crypto'
import {check,hash,permit,session,Store,validParent,type Routes} from './core'
import {PostgresStoreDb} from './postgres'
import {blocked} from './community'
import {license} from './identity'

export type ServerPresenceState=
  |{managed:false}
  |{managed:true,serverId:string,serverName:string}
  |{managed:true,serverId:null,ambiguous:boolean}

function hasServerRegistryTables(s:Store):boolean{
  const isPg=s.db instanceof PostgresStoreDb
  const rows=isPg
    ?s.all<{name:string}>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name IN ('game_servers','server_presence')")
    :s.all<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('game_servers','server_presence')")
  return rows.length===2
}

export function resolveServerPresence(s:Store,userId:string,atMs=Date.now()):ServerPresenceState{
  if(!hasServerRegistryTables(s))return {managed:false}
  const countRow=s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM game_servers')
  if(Number(countRow?.cnt??0)===0)return {managed:false}
  if(!userId)return {managed:true,serverId:null,ambiguous:false}
  const rows=s.all<{
    id:string,name:string,heartbeatIntervalSec:number,serverLastHeartbeat:number,lastSeen:number
  }>(
    `SELECT g.id,g.name,g.heartbeatIntervalSec,g.lastHeartbeat AS serverLastHeartbeat,p.lastSeen
     FROM server_presence p
     JOIN game_servers g ON g.id=p.serverId
     WHERE p.userId=? AND p.online=1 AND g.enabled=1
     ORDER BY g.id`,
    userId
  )
  const active=rows.filter(row=>{
    const interval=Number(row.heartbeatIntervalSec)
    const limit=Math.max(45_000,Math.min(300_000,Math.round((Number.isFinite(interval)?interval:15)*3*1000)))
    return Number(row.serverLastHeartbeat)>0
      &&atMs-Number(row.serverLastHeartbeat)<=limit
      &&atMs-Number(row.lastSeen)<=limit
  })
  if(active.length===1)return {managed:true,serverId:active[0].id,serverName:active[0].name}
  return {managed:true,serverId:null,ambiguous:active.length>1}
}

export function canAccessServerChannel(s:Store,userId:string,channelId:string,atMs=Date.now()):boolean{
  const state=resolveServerPresence(s,userId,atMs)
  if(!state.managed)return channelId==='server'
  return state.serverId!==null&&channelId==='server:'+state.serverId
}

export const MAX_TOTAL_CLIENTS=256
export const MAX_CLIENTS_PER_USER=4
export const MAX_SERVER_CLIENTS=4
export const MAX_HISTORY=256
export const MAX_STREAM_QUEUE=64
export const HEARTBEAT_MS=20_000
export const MAX_STREAM_MS=10*60*1000
export const RETRY_MS=2_000

export type ChatChannelKind='server'|'global'|'group'|'dm'
export type ChatEventAction='message'|'reaction'|'channel'

type LookEventRecord={
  type:'look'
  epoch:string
  seq:number
  userId:string
  profileId:string|null
  revision:number
}

type ChatEventRecord={
  type:'chat'
  epoch:string
  seq:number
  channelId:string
  channelKind:ChatChannelKind
  action:ChatEventAction
  targetUserIds:Set<string>|null
}

type ProfileEventRecord={
  type:'profile'
  epoch:string
  seq:number
  userId:string
}

type EventRecord=LookEventRecord|ChatEventRecord|ProfileEventRecord

type Subscriber={
  userId:string|null
  sessionHash:string|null
  sessionKind:'game'|'web'|'desktop'|'server'
  streamKind:'game'|'chat'|'profile'|'server'
  expiresAt:number
  closed:boolean
  controller:ReadableStreamDefaultController<Uint8Array>
  cleanup:()=>void
}

type EventHub={
  epoch:string
  seq:number
  history:EventRecord[]
  clients:Set<Subscriber>
  userCounts:Map<string,number>
  profileUserCounts:Map<string,number>
  serverCount:number
  heartbeat:ReturnType<typeof setInterval>|null
}

const encoder=new TextEncoder()
const hubs=new WeakMap<Store,EventHub>()
const CURSOR_RE=/^([0-9a-f]{16}):(\d{1,16})$/

function sseFrame(id:string,event:string,payload:Record<string,unknown>){
  return 'id: '+id+'\nevent: '+event+'\ndata: '+JSON.stringify(payload)+'\n\n'
}

function validSession(s:Store,sessionHash:string,userId:string,kind:'game'|'web'|'desktop',requireGameJoin:boolean){
  const row=s.one<{userId:string,kind:string}>(
    'SELECT userId,kind FROM sessions WHERE hash=? AND expires>?',
    sessionHash,Date.now()
  )
  if(!row||row.kind!==kind||row.userId!==userId)return false
  if(kind==='game'&&!validParent(s,sessionHash))return false
  if(!requireGameJoin)return true
  try{
    return s.gameUser(userId).permissions.includes('game.join')
  }catch{
    return false
  }
}

function validSubscriber(s:Store,sub:Subscriber){
  if(sub.streamKind==='server'){
    return Boolean(s.config.serverKey)
  }
  if(!sub.sessionHash||!sub.userId||sub.sessionKind==='server')return false
  return validSession(s,sub.sessionHash,sub.userId,sub.sessionKind,sub.streamKind!=='profile')
}

function canReceiveChat(s:Store,userId:string,event:ChatEventRecord){
  if(event.targetUserIds&&!event.targetUserIds.has(userId))return false
  if(event.channelKind==='server')return canAccessServerChannel(s,userId,event.channelId)
  if(event.channelKind==='global')return true
  const channel=s.one<{id:string,kind:string}>('SELECT id,kind FROM chat_channels WHERE id=?',event.channelId)
  if(!channel)return false
  if(channel.kind==='group'){
    return Boolean(s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',event.channelId,userId))
  }
  if(channel.kind==='dm'){
    if(!s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',event.channelId,userId))return false
    const peer=s.one<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=? AND userId<>?',event.channelId,userId)
    return Boolean(peer&&!blocked(s,userId,peer.userId))
  }
  return false
}

function formatForSubscriber(s:Store,sub:Subscriber,record:EventRecord):string|null{
  if(record.type==='profile'){
    if(sub.streamKind==='profile'){
      if(sub.userId!==record.userId)return null
    }else if(sub.streamKind!=='server'){
      if(sub.userId!==null&&sub.userId!==record.userId&&blocked(s,sub.userId,record.userId))return null
    }
    return sseFrame(record.epoch+':'+record.seq,'profile',{
      epoch:record.epoch,
      seq:record.seq,
      type:'profile',
      userId:record.userId
    })
  }
  if(sub.streamKind==='profile'||sub.streamKind==='server')return null
  if(record.type==='look'){
    if(sub.streamKind==='chat')return null
    const isSelf=sub.userId===record.userId
    if(!record.profileId&&!isSelf)return null
    const payload:Record<string,unknown>={
      epoch:record.epoch,
      seq:record.seq,
      type:'look',
      profileId:record.profileId,
      revision:record.revision
    }
    if(isSelf)payload.self=true
    return sseFrame(record.epoch+':'+record.seq,'look',payload)
  }
  if(sub.userId===null||!canReceiveChat(s,sub.userId,record))return null
  return sseFrame(record.epoch+':'+record.seq,'chat',{
    epoch:record.epoch,
    seq:record.seq,
    type:'chat',
    action:record.action,
    channelId:record.channelId
  })
}

function sendRaw(hub:EventHub,sub:Subscriber,chunk:string){
  if(sub.closed)return false
  try{
    if(sub.controller.desiredSize!==null&&sub.controller.desiredSize<=0){
      closeSubscriber(hub,sub)
      return false
    }
    sub.controller.enqueue(encoder.encode(chunk))
    return true
  }catch{
    closeSubscriber(hub,sub)
    return false
  }
}

function closeSubscriber(hub:EventHub,sub:Subscriber){
  if(sub.closed)return
  sub.closed=true
  if(hub.clients.delete(sub)){
    if(sub.streamKind==='server'){
      hub.serverCount=Math.max(0,hub.serverCount-1)
    }else if(sub.userId!==null){
      const counts=sub.streamKind==='profile'?hub.profileUserCounts:hub.userCounts
      const remaining=(counts.get(sub.userId)??1)-1
      if(remaining<=0)counts.delete(sub.userId)
      else counts.set(sub.userId,remaining)
    }
  }
  sub.cleanup()
  try{sub.controller.close()}catch{}
  if(hub.clients.size===0&&hub.heartbeat){
    clearInterval(hub.heartbeat)
    hub.heartbeat=null
  }
}

function ensureHeartbeat(s:Store,hub:EventHub){
  if(hub.heartbeat||hub.clients.size===0)return
  hub.heartbeat=setInterval(()=>{
    const currentTime=Date.now()
    for(const sub of Array.from(hub.clients)){
      if(currentTime>=sub.expiresAt||!validSubscriber(s,sub)){
        closeSubscriber(hub,sub)
        continue
      }
      sendRaw(hub,sub,': keepalive\n\n')
    }
  },HEARTBEAT_MS)
  hub.heartbeat.unref?.()
}

function recordAndBroadcast(s:Store,hub:EventHub,record:EventRecord){
  hub.history.push(record)
  if(hub.history.length>MAX_HISTORY){
    hub.history.splice(0,hub.history.length-MAX_HISTORY)
  }
  if(hub.clients.size===0)return
  const currentTime=Date.now()
  for(const sub of Array.from(hub.clients)){
    if(currentTime>=sub.expiresAt||!validSubscriber(s,sub)){
      closeSubscriber(hub,sub)
      continue
    }
    const frame=formatForSubscriber(s,sub,record)
    if(frame)sendRaw(hub,sub,frame)
  }
}

function parseCursor(req:Request){
  const header=req.headers.get('last-event-id')
  const raw=(header&&header.trim())||new URL(req.url).searchParams.get('since')||''
  const match=CURSOR_RE.exec(raw.trim())
  if(!match)return null
  const seq=Number(match[2])
  if(!Number.isSafeInteger(seq)||seq<0)return null
  return {epoch:match[1],seq}
}

function replaySlice(hub:EventHub,cursor:{epoch:string,seq:number}|null){
  if(!cursor||cursor.epoch!==hub.epoch||cursor.seq>hub.seq){
    return {resync:true,events:[] as EventRecord[]}
  }
  if(cursor.seq===hub.seq){
    return {resync:false,events:[] as EventRecord[]}
  }
  if(hub.history.length===0){
    return {resync:true,events:[] as EventRecord[]}
  }
  const oldest=hub.history[0].seq
  if(cursor.seq<oldest-1){
    return {resync:true,events:[] as EventRecord[]}
  }
  return {resync:false,events:hub.history.filter(event=>event.seq>cursor.seq)}
}

function getOrCreateHub(s:Store):EventHub{
  let hub=hubs.get(s)
  if(!hub){
    hub={
      epoch:randomBytes(8).toString('hex'),
      seq:0,
      history:[],
      clients:new Set(),
      userCounts:new Map(),
      profileUserCounts:new Map(),
      serverCount:0,
      heartbeat:null
    }
    hubs.set(s,hub)
  }
  return hub
}

export function publishProfileEvent(s:Store,userId:string){
  const hub=hubs.get(s)
  if(!hub)return
  const seq=++hub.seq
  recordAndBroadcast(s,hub,{
    type:'profile',
    epoch:hub.epoch,
    seq,
    userId
  })
}

export function publishLookEvent(s:Store,userId:string){
  const hub=hubs.get(s)
  if(!hub)return
  const row=s.one<{revision:number}>('SELECT revision FROM users WHERE id=?',userId)
  if(!row)return
  const bound=s.one<{profileId:string}>('SELECT profileId FROM identities WHERE userId=?',userId)
  const profileId=bound?.profileId??license(s,userId)
  const lookSeq=++hub.seq
  recordAndBroadcast(s,hub,{
    type:'look',
    epoch:hub.epoch,
    seq:lookSeq,
    userId,
    profileId,
    revision:Number(row.revision)
  })
  const profileSeq=++hub.seq
  recordAndBroadcast(s,hub,{
    type:'profile',
    epoch:hub.epoch,
    seq:profileSeq,
    userId
  })
}

export function publishChatEvent(
  s:Store,
  channelId:string,
  channelKind:ChatChannelKind,
  action:ChatEventAction,
  targetUserIds?:Iterable<string>
){
  const hub=hubs.get(s)
  if(!hub)return
  const seq=++hub.seq
  const targets=targetUserIds?new Set(targetUserIds):null
  recordAndBroadcast(s,hub,{
    type:'chat',
    epoch:hub.epoch,
    seq,
    channelId,
    channelKind,
    action,
    targetUserIds:targets
  })
}

export function closeEvents(s:Store){
  const hub=hubs.get(s)
  if(!hub)return
  for(const sub of Array.from(hub.clients))closeSubscriber(hub,sub)
  if(hub.heartbeat){
    clearInterval(hub.heartbeat)
    hub.heartbeat=null
  }
}

function buildEventResponse(
  s:Store,
  hub:EventHub,
  req:Request,
  meta:{
    userId:string|null
    sessionHash:string|null
    sessionKind:'game'|'web'|'desktop'|'server'
    streamKind:'game'|'chat'|'profile'|'server'
  }
){
  const cursor=parseCursor(req)
  const replay=replaySlice(hub,cursor)
  let sub:Subscriber|null=null
  const onAbort=()=>{if(sub)closeSubscriber(hub,sub)}

  const stream=new ReadableStream<Uint8Array>({
    start(controller){
      sub={
        userId:meta.userId,
        sessionHash:meta.sessionHash,
        sessionKind:meta.sessionKind,
        streamKind:meta.streamKind,
        expiresAt:Date.now()+MAX_STREAM_MS,
        closed:false,
        controller,
        cleanup:()=>req.signal?.removeEventListener('abort',onAbort)
      }
      hub.clients.add(sub)
      if(meta.streamKind==='server'){
        hub.serverCount+=1
      }else if(meta.userId!==null){
        const counts=meta.streamKind==='profile'?hub.profileUserCounts:hub.userCounts
        counts.set(meta.userId,(counts.get(meta.userId)??0)+1)
      }
      ensureHeartbeat(s,hub)
      req.signal?.addEventListener('abort',onAbort,{once:true})
      if(req.signal?.aborted){
        closeSubscriber(hub,sub)
        return
      }
      const ready=sseFrame(hub.epoch+':'+hub.seq,'ready',{
        epoch:hub.epoch,
        seq:hub.seq,
        resync:replay.resync
      })
      if(!sendRaw(hub,sub,'retry: '+RETRY_MS+'\n\n'+ready))return
      for(const event of replay.events){
        if(sub.closed)break
        const frame=formatForSubscriber(s,sub,event)
        if(frame)sendRaw(hub,sub,frame)
      }
    },
    cancel(){
      if(sub)closeSubscriber(hub,sub)
    }
  },{highWaterMark:MAX_STREAM_QUEUE})

  return new Response(stream,{
    status:200,
    headers:{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-cache, no-store, no-transform',
      'Connection':'keep-alive',
      'X-Accel-Buffering':'no',
      'X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer',
      'X-Frame-Options':'DENY'
    }
  })
}

function openEventStream(s:Store,hub:EventHub,req:Request,kind:'game'|'web',streamKind:'game'|'chat'){
  const active=session(s,req,kind)
  const viewer=s.gameUser(active.userId)
  permit(viewer,'game.join')
  check(hub.clients.size<MAX_TOTAL_CLIENTS,'Слишком много активных подключений событий.',503)
  const userCount=hub.userCounts.get(viewer.id)??0
  check(userCount<MAX_CLIENTS_PER_USER,'Слишком много подключений событий для этого аккаунта.',429)
  return buildEventResponse(s,hub,req,{userId:viewer.id,sessionHash:active.hash,sessionKind:kind,streamKind})
}

function openProfileEventStream(s:Store,hub:EventHub,req:Request){
  const active=session(s,req)
  check(active.kind==='web'||active.kind==='desktop','Этот сеанс не подходит для операции.',403)
  check(hub.clients.size<MAX_TOTAL_CLIENTS,'Слишком много активных подключений событий.',503)
  const userCount=hub.profileUserCounts.get(active.userId)??0
  check(userCount<MAX_CLIENTS_PER_USER,'Слишком много подключений событий для этого аккаунта.',429)
  return buildEventResponse(s,hub,req,{userId:active.userId,sessionHash:active.hash,sessionKind:active.kind,streamKind:'profile'})
}

function openServerEventStream(s:Store,hub:EventHub,req:Request){
  const serverKey=s.config.serverKey
  const value=req.headers.get('authorization')||''
  check(serverKey&&timingSafeEqual(Buffer.from(hash(value)),Buffer.from(hash('Bearer '+serverKey))),'Нужен ключ игрового сервера.',403)
  check(hub.clients.size<MAX_TOTAL_CLIENTS,'Слишком много активных подключений событий.',503)
  check(hub.serverCount<MAX_SERVER_CLIENTS,'Слишком много активных подключений событий сервера.',429)
  return buildEventResponse(s,hub,req,{userId:null,sessionHash:null,sessionKind:'server',streamKind:'server'})
}

export function events(s:Store,route:Routes){
  const hub=getOrCreateHub(s)
  route('GET','/api/game/events',req=>openEventStream(s,hub,req,'game','game'))
  route('GET','/api/chat/events',req=>openEventStream(s,hub,req,'web','chat'))
  route('GET','/api/profile/events',req=>openProfileEventStream(s,hub,req))
  route('GET','/api/game/server-events',req=>openServerEventStream(s,hub,req))
}
