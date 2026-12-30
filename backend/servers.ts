import {timingSafeEqual} from 'node:crypto'
import {actor,check,hash,json,now,ok,session,Store,str,uuid,type Routes} from './core'
import {canonical} from './identity'

const SERVER_ID_RE=/^[a-z0-9][a-z0-9_-]{0,47}$/
const EVENT_ID_RE=/^[A-Za-z0-9_.:-]{1,96}$/
const ACH_KEY_RE=/^[a-z0-9_.:/-]{1,128}$/i
const ACH_CATEGORIES=new Set(['story','nether','end','adventure','husbandry','general'])
const MAX_PLAYERS_PER_HEARTBEAT=1000
const MAX_STAT_PLAYERS=500
const MAX_ACHIEVEMENTS_PER_PLAYER=64
const MAX_EVENTS_RETENTION_MS=7*24*60*60_000
const FUTURE_SKEW_MS=60_000

export type ServerSettings={
  motd:string
  maxPlayers:number
  heartbeatIntervalSec:number
  trackStats:boolean
  trackAchievements:boolean
  publicVisible:boolean
  maintenance:boolean
}

export type ServerRow={
  id:string
  name:string
  address:string
  description:string
  enabled:number
  sortOrder:number
  motd:string
  maxPlayers:number
  heartbeatIntervalSec:number
  trackStats:number
  trackAchievements:number
  publicVisible:number
  maintenance:number
  version:string
  onlineCount:number
  tpsX100:number
  msptX100:number
  lastHeartbeat:number
  lastServerTs:number
  createdAt:string
  updatedAt:string
}

export type PublicServerView={
  id:string
  name:string
  address:string
  description:string
  motd:string
  version:string
  online:boolean
  maintenance:boolean
  onlineCount:number
  maxPlayers:number
  tps:number
  mspt:number
  lastHeartbeat:number
}

export type AdminServerView=PublicServerView&{
  enabled:boolean
  sortOrder:number
  trackedOnlineCount:number
  activeSessionsCount:number
  createdAt:string
  updatedAt:string
  settings:ServerSettings
}

export const MAX_HEARTBEAT_STALE_MS=300_000

export function staleMs(heartbeatIntervalSec:number){
  const interval=Number.isFinite(heartbeatIntervalSec)?heartbeatIntervalSec:15
  return Math.max(45_000,Math.min(MAX_HEARTBEAT_STALE_MS,Math.round(interval*3*1000)))
}

function sessionCapSec(heartbeatIntervalSec:number){
  const interval=Number.isFinite(heartbeatIntervalSec)?heartbeatIntervalSec:15
  return Math.max(300,Math.min(900,Math.round(interval*3)))
}

function isServerOnline(row:ServerRow,atMs=Date.now()){
  const last=Number(row.lastHeartbeat)
  return Boolean(row.enabled)&&last>0&&atMs-last<=staleMs(Number(row.heartbeatIntervalSec))
}

function requireServer(s:Store,req:Request){
  const serverKey=s.config.serverKey
  const value=req.headers.get('authorization')||''
  check(serverKey&&timingSafeEqual(Buffer.from(hash(value)),Buffer.from(hash('Bearer '+serverKey))),'Нужен ключ игрового сервера.',403)
}

function requireOwner(s:Store,req:Request){
  const me=actor(s,req,undefined,'web')
  check(me.isOwner,'Доступно только владельцу.',403)
  return me
}

function parseServerId(raw:unknown){
  const id=str(raw,48).toLowerCase()
  check(SERVER_ID_RE.test(id),'Идентификатор сервера может содержать строчные латинские буквы, цифры, дефис и подчеркивание.')
  return id
}

function parseAddress(raw:unknown){
  const addr=str(raw,255)
  check(!addr.includes('://')&&!/\s/.test(addr),'Укажите адрес сервера без схемы (например, play.example.org:25565).')
  return addr
}

function parseIntRange(raw:unknown,min:number,max:number,fallback:number,message:string){
  if(raw===undefined)return fallback
  check(typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>=min&&raw<=max,message)
  return raw
}

function parseBool(raw:unknown,fallback:boolean){
  if(raw===undefined)return fallback
  check(typeof raw==='boolean','Ожидается логическое значение.')
  return raw
}

function parseOptionalStr(raw:unknown,max:number,fallback:string){
  if(raw===undefined)return fallback
  return str(raw,max,0)
}

function settingsOf(row:ServerRow):ServerSettings{
  return {
    motd:row.motd,
    maxPlayers:Number(row.maxPlayers),
    heartbeatIntervalSec:Number(row.heartbeatIntervalSec),
    trackStats:Boolean(row.trackStats),
    trackAchievements:Boolean(row.trackAchievements),
    publicVisible:Boolean(row.publicVisible),
    maintenance:Boolean(row.maintenance),
  }
}

function toPublicView(row:ServerRow,atMs=Date.now()):PublicServerView{
  const isOnline=isServerOnline(row,atMs)
  return {
    id:row.id,
    name:row.name,
    address:row.address,
    description:row.description,
    motd:row.motd,
    version:row.version,
    online:isOnline,
    maintenance:Boolean(row.maintenance),
    onlineCount:isOnline?Number(row.onlineCount):0,
    maxPlayers:Number(row.maxPlayers),
    tps:isOnline?Number((Number(row.tpsX100)/100).toFixed(2)):0,
    mspt:isOnline?Number((Number(row.msptX100)/100).toFixed(2)):0,
    lastHeartbeat:Number(row.lastHeartbeat),
  }
}

function toAdminView(s:Store,row:ServerRow,atMs=Date.now()):AdminServerView{
  const pub=toPublicView(row,atMs)
  const limit=staleMs(Number(row.heartbeatIntervalSec))
  const tracked=pub.online
    ?Number(s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM server_presence WHERE serverId=? AND online=1 AND lastSeen>=?',row.id,atMs-limit)?.cnt??0)
    :0
  const activeSessions=Number(s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM player_sessions WHERE serverId=? AND active=1',row.id)?.cnt??0)
  return {
    ...pub,
    enabled:Boolean(row.enabled),
    sortOrder:Number(row.sortOrder),
    trackedOnlineCount:tracked,
    activeSessionsCount:activeSessions,
    createdAt:row.createdAt,
    updatedAt:row.updatedAt,
    settings:settingsOf(row),
  }
}

function closeActiveSessionsForServer(s:Store,serverId:string,atMs:number,capSec:number){
  const active=s.all<{id:string,userId:string,lastSeenAt:number}>(
    'SELECT id,userId,lastSeenAt FROM player_sessions WHERE serverId=? AND active=1',
    serverId
  )
  for(const sess of active){
    const delta=Math.max(0,Math.min(capSec,Math.round((atMs-Number(sess.lastSeenAt))/1000)))
    s.run('UPDATE player_sessions SET active=0,endedAt=?,lastSeenAt=?,durationSec=durationSec+? WHERE id=?',atMs,atMs,delta,sess.id)
    s.run(
      `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,lastJoinAt,lastSeenAt)
       VALUES(?,?,?,0,?,?)
       ON CONFLICT(serverId,userId) DO UPDATE SET playtimeSec=player_activity.playtimeSec+excluded.playtimeSec,lastSeenAt=excluded.lastSeenAt`,
      serverId,sess.userId,delta,atMs,atMs
    )
  }
  s.run('UPDATE server_presence SET online=0,lastSeen=? WHERE serverId=? AND online=1',atMs,serverId)
}

function closePlayerSession(s:Store,serverId:string,userId:string,atMs:number,capSec:number){
  const active=s.all<{id:string,lastSeenAt:number}>(
    'SELECT id,lastSeenAt FROM player_sessions WHERE serverId=? AND userId=? AND active=1',
    serverId,userId
  )
  for(const sess of active){
    const delta=Math.max(0,Math.min(capSec,Math.round((atMs-Number(sess.lastSeenAt))/1000)))
    s.run('UPDATE player_sessions SET active=0,endedAt=?,lastSeenAt=?,durationSec=durationSec+? WHERE id=?',atMs,atMs,delta,sess.id)
    s.run(
      `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,lastJoinAt,lastSeenAt)
       VALUES(?,?,?,0,?,?)
       ON CONFLICT(serverId,userId) DO UPDATE SET playtimeSec=player_activity.playtimeSec+excluded.playtimeSec,lastSeenAt=excluded.lastSeenAt`,
      serverId,userId,delta,atMs,atMs
    )
  }
  s.run('UPDATE server_presence SET online=0,lastSeen=? WHERE serverId=? AND userId=?',atMs,serverId,userId)
}

function sanitizeCategory(raw:unknown){
  if(raw===undefined||raw===null||raw==='')return 'general'
  const cat=str(raw,32).toLowerCase()
  return ACH_CATEGORIES.has(cat)?cat:'general'
}

export function online(s:Store,userId:string):boolean{
  if(!userId)return false
  const atMs=Date.now()
  const rows=s.all<{heartbeatIntervalSec:number,serverLastHeartbeat:number,lastSeen:number}>(
    `SELECT g.heartbeatIntervalSec,g.lastHeartbeat AS serverLastHeartbeat,p.lastSeen
     FROM server_presence p
     JOIN game_servers g ON g.id=p.serverId
     WHERE p.userId=? AND p.online=1 AND g.enabled=1`,
    userId
  )
  return rows.some(row=>{
    const limit=staleMs(Number(row.heartbeatIntervalSec))
    return Number(row.serverLastHeartbeat)>0
      &&atMs-Number(row.serverLastHeartbeat)<=limit
      &&atMs-Number(row.lastSeen)<=limit
  })
}

export function servers(s:Store,route:Routes){
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS game_servers(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      motd TEXT NOT NULL DEFAULT '',
      maxPlayers INTEGER NOT NULL DEFAULT 20,
      heartbeatIntervalSec INTEGER NOT NULL DEFAULT 15,
      trackStats INTEGER NOT NULL DEFAULT 1,
      trackAchievements INTEGER NOT NULL DEFAULT 1,
      publicVisible INTEGER NOT NULL DEFAULT 1,
      maintenance INTEGER NOT NULL DEFAULT 0,
      version TEXT NOT NULL DEFAULT '',
      onlineCount INTEGER NOT NULL DEFAULT 0,
      tpsX100 INTEGER NOT NULL DEFAULT 0,
      msptX100 INTEGER NOT NULL DEFAULT 0,
      lastHeartbeat INTEGER NOT NULL DEFAULT 0,
      lastServerTs INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS server_presence(
      serverId TEXT NOT NULL REFERENCES game_servers(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sessionId TEXT NOT NULL,
      joinedAt INTEGER NOT NULL,
      lastSeen INTEGER NOT NULL,
      online INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(serverId,userId)
    );
    CREATE INDEX IF NOT EXISTS server_presence_user ON server_presence(userId,online,lastSeen);
    CREATE TABLE IF NOT EXISTS player_sessions(
      id TEXT PRIMARY KEY,
      serverId TEXT NOT NULL REFERENCES game_servers(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      startedAt INTEGER NOT NULL,
      lastSeenAt INTEGER NOT NULL,
      endedAt INTEGER,
      durationSec INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS player_sessions_user ON player_sessions(userId,startedAt);
    CREATE INDEX IF NOT EXISTS player_sessions_active ON player_sessions(serverId,active);
    CREATE TABLE IF NOT EXISTS player_activity(
      serverId TEXT NOT NULL REFERENCES game_servers(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      playtimeSec INTEGER NOT NULL DEFAULT 0,
      sessionsCount INTEGER NOT NULL DEFAULT 0,
      messagesCount INTEGER NOT NULL DEFAULT 0,
      blocksBroken INTEGER NOT NULL DEFAULT 0,
      blocksPlaced INTEGER NOT NULL DEFAULT 0,
      mobsKilled INTEGER NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      distanceCm INTEGER NOT NULL DEFAULT 0,
      itemsCrafted INTEGER NOT NULL DEFAULT 0,
      lastJoinAt INTEGER NOT NULL DEFAULT 0,
      lastSeenAt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(serverId,userId)
    );
    CREATE INDEX IF NOT EXISTS player_activity_user ON player_activity(userId);
    CREATE TABLE IF NOT EXISTS player_achievements(
      serverId TEXT NOT NULL REFERENCES game_servers(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      achievementKey TEXT NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      earnedAt INTEGER NOT NULL,
      PRIMARY KEY(serverId,userId,achievementKey)
    );
    CREATE INDEX IF NOT EXISTS player_achievements_user ON player_achievements(userId,earnedAt);
    CREATE TABLE IF NOT EXISTS server_stat_events(
      eventId TEXT PRIMARY KEY,
      serverId TEXT NOT NULL REFERENCES game_servers(id) ON DELETE CASCADE,
      createdAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS server_stat_events_created ON server_stat_events(createdAt);
  `)

  route('GET','/api/admin/servers',req=>{
    requireOwner(s,req)
    const atMs=Date.now()
    const rows=s.all<ServerRow>('SELECT * FROM game_servers ORDER BY sortOrder,name,id')
    return {servers:rows.map(row=>toAdminView(s,row,atMs))}
  })

  route('POST','/api/admin/servers',async req=>{
    const me=requireOwner(s,req)
    const b=await json(req,16384)
    const id=parseServerId(b.id)
    const existing=s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',id)
    const name=b.name!==undefined?str(b.name,64):existing?.name
    check(name,'Укажите название сервера.')
    const address=b.address!==undefined?parseAddress(b.address):existing?.address
    check(address,'Укажите адрес сервера.')
    const description=parseOptionalStr(b.description,240,existing?.description??'')
    const enabled=parseBool(b.enabled,existing?Boolean(existing.enabled):true)
    const sortOrder=parseIntRange(b.sortOrder,-1000,10000,existing?Number(existing.sortOrder):0,'Неверный порядок сортировки.')
    const inputSettings=(b.settings&&typeof b.settings==='object'&&!Array.isArray(b.settings)?b.settings:b) as Record<string,unknown>
    const motd=parseOptionalStr(inputSettings.motd,160,existing?.motd??'')
    const maxPlayers=parseIntRange(inputSettings.maxPlayers,1,1000,existing?Number(existing.maxPlayers):20,'Максимум игроков должен быть от 1 до 1000.')
    const heartbeatIntervalSec=parseIntRange(inputSettings.heartbeatIntervalSec,5,120,existing?Number(existing.heartbeatIntervalSec):15,'Интервал сигнала должен быть от 5 до 120 секунд.')
    const trackStats=parseBool(inputSettings.trackStats,existing?Boolean(existing.trackStats):true)
    const trackAchievements=parseBool(inputSettings.trackAchievements,existing?Boolean(existing.trackAchievements):true)
    const publicVisible=parseBool(inputSettings.publicVisible,existing?Boolean(existing.publicVisible):true)
    const maintenance=parseBool(inputSettings.maintenance,existing?Boolean(existing.maintenance):false)
    const stamp=now(),atMs=Date.now()
    const saved=s.atomic(()=>{
      s.run(
        `INSERT INTO game_servers(id,name,address,description,enabled,sortOrder,motd,maxPlayers,heartbeatIntervalSec,trackStats,trackAchievements,publicVisible,maintenance,createdAt,updatedAt)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,address=excluded.address,description=excluded.description,
           enabled=excluded.enabled,sortOrder=excluded.sortOrder,motd=excluded.motd,
           maxPlayers=excluded.maxPlayers,heartbeatIntervalSec=excluded.heartbeatIntervalSec,
           trackStats=excluded.trackStats,trackAchievements=excluded.trackAchievements,
           publicVisible=excluded.publicVisible,maintenance=excluded.maintenance,updatedAt=excluded.updatedAt`,
        id,name,address,description,enabled?1:0,sortOrder,motd,maxPlayers,heartbeatIntervalSec,
        trackStats?1:0,trackAchievements?1:0,publicVisible?1:0,maintenance?1:0,stamp,stamp
      )
      if(!enabled&&existing?.enabled){
        closeActiveSessionsForServer(s,id,atMs,sessionCapSec(heartbeatIntervalSec))
        s.run('UPDATE game_servers SET lastHeartbeat=0,onlineCount=0 WHERE id=?',id)
      }
      s.audit(me.id,'server.save',id)
      return s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',id)!
    })
    return {ok:true,server:toAdminView(s,saved,atMs)}
  })

  route('POST','/api/admin/servers/:id/settings',async(req,{id:rawId})=>{
    const me=requireOwner(s,req)
    const id=parseServerId(rawId)
    const existing=s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',id)
    check(existing,'Сервер не найден.',404)
    const b=await json(req,8192)
    const motd=parseOptionalStr(b.motd,160,existing.motd)
    const maxPlayers=parseIntRange(b.maxPlayers,1,1000,Number(existing.maxPlayers),'Максимум игроков должен быть от 1 до 1000.')
    const heartbeatIntervalSec=parseIntRange(b.heartbeatIntervalSec,5,120,Number(existing.heartbeatIntervalSec),'Интервал сигнала должен быть от 5 до 120 секунд.')
    const trackStats=parseBool(b.trackStats,Boolean(existing.trackStats))
    const trackAchievements=parseBool(b.trackAchievements,Boolean(existing.trackAchievements))
    const publicVisible=parseBool(b.publicVisible,Boolean(existing.publicVisible))
    const maintenance=parseBool(b.maintenance,Boolean(existing.maintenance))
    const updated=s.atomic(()=>{
      s.run(
        `UPDATE game_servers SET motd=?,maxPlayers=?,heartbeatIntervalSec=?,trackStats=?,trackAchievements=?,publicVisible=?,maintenance=?,updatedAt=? WHERE id=?`,
        motd,maxPlayers,heartbeatIntervalSec,trackStats?1:0,trackAchievements?1:0,publicVisible?1:0,maintenance?1:0,now(),id
      )
      s.audit(me.id,'server.settings',id)
      return s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',id)!
    })
    return {ok:true,server:toAdminView(s,updated)}
  })

  const deleteServer=(req:Request,rawId:string)=>{
    const me=requireOwner(s,req)
    const id=parseServerId(rawId)
    const removed=s.atomic(()=>{
      const res=s.run('DELETE FROM game_servers WHERE id=?',id)
      check(res.changes,'Сервер не найден.',404)
      s.audit(me.id,'server.delete',id)
      return true
    })
    return {ok:removed}
  }
  route('POST','/api/admin/servers/:id/delete',(req,{id})=>deleteServer(req,id))
  route('DELETE','/api/admin/servers/:id',(req,{id})=>deleteServer(req,id))

  route('GET','/api/servers',req=>{
    session(s,req)
    const atMs=Date.now()
    const rows=s.all<ServerRow>('SELECT * FROM game_servers WHERE enabled=1 AND publicVisible=1 ORDER BY sortOrder,name,id')
    return {servers:rows.map(row=>toPublicView(row,atMs))}
  })

  route('GET','/api/stats/me',req=>{
    const me=actor(s,req)
    const atMs=Date.now()
    const allServers=s.all<ServerRow>('SELECT * FROM game_servers ORDER BY sortOrder,name,id')
    const serverMap=new Map(allServers.map(row=>[row.id,row]))
    const presenceRows=s.all<{serverId:string,online:number,lastSeen:number}>(
      'SELECT serverId,online,lastSeen FROM server_presence WHERE userId=?',me.id
    )
    const onlineServer=presenceRows.find(p=>{
      const srv=serverMap.get(p.serverId)
      if(!srv||!p.online||!srv.enabled)return false
      const limit=staleMs(Number(srv.heartbeatIntervalSec))
      return Number(srv.lastHeartbeat)>0&&atMs-Number(srv.lastHeartbeat)<=limit&&atMs-Number(p.lastSeen)<=limit
    })
    const activityRows=s.all<{
      serverId:string,playtimeSec:number,sessionsCount:number,messagesCount:number,
      blocksBroken:number,blocksPlaced:number,mobsKilled:number,deaths:number,
      distanceCm:number,itemsCrafted:number,lastJoinAt:number,lastSeenAt:number
    }>('SELECT * FROM player_activity WHERE userId=?',me.id)
    const achCounts=s.all<{serverId:string,cnt:number|string|bigint}>(
      'SELECT serverId,count(*) cnt FROM player_achievements WHERE userId=? GROUP BY serverId',me.id
    )
    const achCountMap=new Map(achCounts.map(r=>[r.serverId,Number(r.cnt)]))
    const totals={
      playtimeSec:0,sessionsCount:0,messagesCount:0,blocksBroken:0,blocksPlaced:0,
      mobsKilled:0,deaths:0,distanceCm:0,itemsCrafted:0,achievementsCount:0,lastJoinAt:0,lastSeenAt:0
    }
    const perServer=activityRows.map(row=>{
      const srv=serverMap.get(row.serverId)
      const isSrvOnline=srv?isServerOnline(srv,atMs):false
      const isPlOnline=onlineServer?.serverId===row.serverId
      const achCount=achCountMap.get(row.serverId)??0
      const item={
        serverId:row.serverId,
        serverName:srv?.name??row.serverId,
        serverAddress:srv?.address??'',
        serverOnline:isSrvOnline,
        playerOnline:isPlOnline,
        playtimeSec:Number(row.playtimeSec),
        sessionsCount:Number(row.sessionsCount),
        messagesCount:Number(row.messagesCount),
        blocksBroken:Number(row.blocksBroken),
        blocksPlaced:Number(row.blocksPlaced),
        mobsKilled:Number(row.mobsKilled),
        deaths:Number(row.deaths),
        distanceCm:Number(row.distanceCm),
        itemsCrafted:Number(row.itemsCrafted),
        achievementsCount:achCount,
        lastJoinAt:Number(row.lastJoinAt),
        lastSeenAt:Number(row.lastSeenAt),
      }
      totals.playtimeSec+=item.playtimeSec
      totals.sessionsCount+=item.sessionsCount
      totals.messagesCount+=item.messagesCount
      totals.blocksBroken+=item.blocksBroken
      totals.blocksPlaced+=item.blocksPlaced
      totals.mobsKilled+=item.mobsKilled
      totals.deaths+=item.deaths
      totals.distanceCm+=item.distanceCm
      totals.itemsCrafted+=item.itemsCrafted
      totals.achievementsCount+=item.achievementsCount
      totals.lastJoinAt=Math.max(totals.lastJoinAt,item.lastJoinAt)
      totals.lastSeenAt=Math.max(totals.lastSeenAt,item.lastSeenAt)
      return item
    }).sort((a,b)=>b.playtimeSec-a.playtimeSec||b.lastSeenAt-a.lastSeenAt)

    for(const [srvId,cnt] of achCountMap){
      if(perServer.some(x=>x.serverId===srvId))continue
      const srv=serverMap.get(srvId)
      totals.achievementsCount+=cnt
      perServer.push({
        serverId:srvId,serverName:srv?.name??srvId,serverAddress:srv?.address??'',
        serverOnline:srv?isServerOnline(srv,atMs):false,playerOnline:onlineServer?.serverId===srvId,
        playtimeSec:0,sessionsCount:0,messagesCount:0,blocksBroken:0,blocksPlaced:0,
        mobsKilled:0,deaths:0,distanceCm:0,itemsCrafted:0,achievementsCount:cnt,lastJoinAt:0,lastSeenAt:0
      })
    }

    const recentSessions=s.all<{
      id:string,serverId:string,startedAt:number,lastSeenAt:number,endedAt:number|null,durationSec:number,active:number
    }>('SELECT id,serverId,startedAt,lastSeenAt,endedAt,durationSec,active FROM player_sessions WHERE userId=? ORDER BY startedAt DESC LIMIT 30',me.id)
      .map(sess=>{
        const srv=serverMap.get(sess.serverId)
        const limit=srv?staleMs(Number(srv.heartbeatIntervalSec)):45_000
        const live=Boolean(sess.active)&&Boolean(srv?.enabled)&&Number(srv?.lastHeartbeat??0)>0&&atMs-Number(srv?.lastHeartbeat??0)<=limit&&atMs-Number(sess.lastSeenAt)<=limit
        return {
          id:sess.id,
          serverId:sess.serverId,
          serverName:srv?.name??sess.serverId,
          startedAt:Number(sess.startedAt),
          lastSeenAt:Number(sess.lastSeenAt),
          endedAt:sess.endedAt===null?null:Number(sess.endedAt),
          durationSec:Number(sess.durationSec),
          active:live,
        }
      })

    const achievements=s.all<{
      serverId:string,achievementKey:string,title:string,category:string,earnedAt:number
    }>('SELECT serverId,achievementKey,title,category,earnedAt FROM player_achievements WHERE userId=? ORDER BY earnedAt DESC LIMIT 200',me.id)
      .map(ach=>({
        serverId:ach.serverId,
        serverName:serverMap.get(ach.serverId)?.name??ach.serverId,
        key:ach.achievementKey,
        title:ach.title,
        category:ach.category,
        earnedAt:Number(ach.earnedAt),
      }))

    return {
      userId:me.id,
      online:Boolean(onlineServer),
      onlineServerId:onlineServer?.serverId??null,
      onlineServerName:onlineServer?(serverMap.get(onlineServer.serverId)?.name??onlineServer.serverId):null,
      totals,
      servers:perServer,
      recentSessions,
      achievements,
    }
  })

  route('GET','/api/game/servers/:id/settings',(req,{id:rawId})=>{
    requireServer(s,req)
    const id=parseServerId(rawId)
    const row=s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',id)
    check(row,'Сервер не зарегистрирован.',404)
    return {
      ok:true,
      serverId:row.id,
      enabled:Boolean(row.enabled),
      settings:settingsOf(row),
    }
  })

  route('POST','/api/game/servers/heartbeat',async req=>{
    requireServer(s,req)
    const b=await json(req,128000)
    const serverId=parseServerId(b.serverId)
    const srv=s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',serverId)
    check(srv,'Сервер не зарегистрирован в реестре.',404)
    check(Boolean(srv.enabled),'Сервер отключен администратором.',403)
    const atMs=Date.now()
    const sentAt=b.sentAt===undefined?atMs:b.sentAt
    check(typeof sentAt==='number'&&Number.isSafeInteger(sentAt)&&sentAt>0,'Некорректная метка времени сигнала.')
    check(sentAt<=atMs+FUTURE_SKEW_MS,'Метка времени сигнала слишком далеко в будущем.')
    check(sentAt>=Number(srv.lastServerTs),'Устаревший сигнал сервера отклонен.',409)
    const stopping=parseBool(b.stopping,false)
    const version=parseOptionalStr(b.version,64,srv.version)
    const maxPlayers=b.maxPlayers===undefined?Number(srv.maxPlayers):parseIntRange(b.maxPlayers,1,1000,Number(srv.maxPlayers),'Некорректный лимит игроков.')
    const rawTps=b.tps===undefined?0:b.tps
    check(typeof rawTps==='number'&&Number.isFinite(rawTps)&&rawTps>=0&&rawTps<=25,'Некорректное значение TPS.')
    const tpsX100=Math.round(Math.min(20,rawTps)*100)
    const rawMspt=b.mspt===undefined?0:b.mspt
    check(typeof rawMspt==='number'&&Number.isFinite(rawMspt)&&rawMspt>=0&&rawMspt<=60000,'Некорректное значение MSPT.')
    const msptX100=Math.round(rawMspt*100)
    check(Array.isArray(b.profileIds)&&b.profileIds.length<=MAX_PLAYERS_PER_HEARTBEAT,'Некорректный список игроков.')
    const uniqueProfiles=[...new Set(b.profileIds.map(id=>canonical(id)))]
    const rawCount=b.onlineCount===undefined?uniqueProfiles.length:b.onlineCount
    check(typeof rawCount==='number'&&Number.isSafeInteger(rawCount)&&rawCount>=uniqueProfiles.length&&rawCount<=MAX_PLAYERS_PER_HEARTBEAT,'Некорректное количество игроков.')
    const capSec=sessionCapSec(Number(srv.heartbeatIntervalSec))

    const result=s.atomic(()=>{
      s.run('DELETE FROM server_stat_events WHERE createdAt<?',atMs-MAX_EVENTS_RETENTION_MS)
      if(stopping){
        closeActiveSessionsForServer(s,serverId,atMs,capSec)
        s.run(
          'UPDATE game_servers SET version=?,onlineCount=0,tpsX100=0,msptX100=0,lastHeartbeat=0,lastServerTs=?,updatedAt=? WHERE id=?',
          version,sentAt,now(),serverId
        )
        return {trackedCount:0,unmappedCount:0}
      }
      const presentUsers=new Set<string>()
      let unmappedCount=0
      for(const profileId of uniqueProfiles){
        const identity=s.one<{userId:string}>('SELECT userId FROM identities WHERE profileId=?',profileId)
        if(!identity){unmappedCount++;continue}
        presentUsers.add(identity.userId)
      }
      const activeRows=s.all<{id:string,userId:string,lastSeenAt:number}>(
        'SELECT id,userId,lastSeenAt FROM player_sessions WHERE serverId=? AND active=1',serverId
      )
      const activeByUser=new Map(activeRows.map(row=>[row.userId,row]))
      for(const active of activeRows){
        if(!presentUsers.has(active.userId))closePlayerSession(s,serverId,active.userId,atMs,capSec)
      }
      const onlinePresence=s.all<{userId:string}>('SELECT userId FROM server_presence WHERE serverId=? AND online=1',serverId)
      for(const row of onlinePresence){
        if(!presentUsers.has(row.userId))s.run('UPDATE server_presence SET online=0,lastSeen=? WHERE serverId=? AND userId=?',atMs,serverId,row.userId)
      }
      for(const userId of presentUsers){
        const active=activeByUser.get(userId)
        if(active){
          const delta=Math.max(0,Math.min(capSec,Math.round((atMs-Number(active.lastSeenAt))/1000)))
          s.run('UPDATE player_sessions SET lastSeenAt=?,durationSec=durationSec+? WHERE id=?',atMs,delta,active.id)
          s.run(
            `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,lastJoinAt,lastSeenAt)
             VALUES(?,?,?,0,?,?)
             ON CONFLICT(serverId,userId) DO UPDATE SET playtimeSec=player_activity.playtimeSec+excluded.playtimeSec,lastSeenAt=excluded.lastSeenAt`,
            serverId,userId,delta,atMs,atMs
          )
          s.run(
            `INSERT INTO server_presence(serverId,userId,sessionId,joinedAt,lastSeen,online)
             VALUES(?,?,?,?,?,1)
             ON CONFLICT(serverId,userId) DO UPDATE SET sessionId=excluded.sessionId,lastSeen=excluded.lastSeen,online=1`,
            serverId,userId,active.id,atMs,atMs
          )
        }else{
          const sessionId=uuid()
          s.run(
            'INSERT INTO player_sessions(id,serverId,userId,startedAt,lastSeenAt,endedAt,durationSec,active) VALUES(?,?,?,?,?,NULL,0,1)',
            sessionId,serverId,userId,atMs,atMs
          )
          s.run(
            `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,lastJoinAt,lastSeenAt)
             VALUES(?,?,0,1,?,?)
             ON CONFLICT(serverId,userId) DO UPDATE SET sessionsCount=player_activity.sessionsCount+1,lastJoinAt=excluded.lastJoinAt,lastSeenAt=excluded.lastSeenAt`,
            serverId,userId,atMs,atMs
          )
          s.run(
            `INSERT INTO server_presence(serverId,userId,sessionId,joinedAt,lastSeen,online)
             VALUES(?,?,?,?,?,1)
             ON CONFLICT(serverId,userId) DO UPDATE SET sessionId=excluded.sessionId,joinedAt=excluded.joinedAt,lastSeen=excluded.lastSeen,online=1`,
            serverId,userId,sessionId,atMs,atMs
          )
        }
      }
      s.run(
        'UPDATE game_servers SET version=?,maxPlayers=?,onlineCount=?,tpsX100=?,msptX100=?,lastHeartbeat=?,lastServerTs=?,updatedAt=? WHERE id=?',
        version,maxPlayers,rawCount,tpsX100,msptX100,atMs,sentAt,now(),serverId
      )
      return {trackedCount:presentUsers.size,unmappedCount}
    })
    return {
      ok:true,
      serverId,
      trackedCount:result.trackedCount,
      unmappedCount:result.unmappedCount,
      settings:settingsOf(srv),
    }
  })

  route('POST','/api/game/servers/stats',async req=>{
    requireServer(s,req)
    const b=await json(req,180000)
    const serverId=parseServerId(b.serverId)
    const srv=s.one<ServerRow>('SELECT * FROM game_servers WHERE id=?',serverId)
    check(srv,'Сервер не зарегистрирован в реестре.',404)
    check(Boolean(srv.enabled),'Сервер отключен администратором.',403)
    const eventId=str(b.eventId,96)
    check(EVENT_ID_RE.test(eventId),'Некорректный идентификатор пакета статистики.')
    check(Array.isArray(b.players)&&b.players.length<=MAX_STAT_PLAYERS,'Некорректный список статистики игроков.')
    const players=b.players as unknown[]
    const trackStats=Boolean(srv.trackStats)
    const trackAchievements=Boolean(srv.trackAchievements)
    const atMs=Date.now()

    const outcome=s.atomic(()=>{
      const inserted=s.run(
        'INSERT INTO server_stat_events(eventId,serverId,createdAt) VALUES(?,?,?) ON CONFLICT(eventId) DO NOTHING',
        eventId,serverId,atMs
      )
      if(!inserted.changes)return {duplicate:true,appliedPlayers:0,unmappedPlayers:0,achievementsAdded:0}
      let appliedPlayers=0,unmappedPlayers=0,achievementsAdded=0
      for(const entry of players){
        check(entry&&typeof entry==='object'&&!Array.isArray(entry),'Некорректная запись игрока.')
        const p=entry as Record<string,unknown>
        const profileId=canonical(p.profileId)
        const messagesCount=parseIntRange(p.messagesCount,0,10_000,0,'Некорректный счетчик сообщений.')
        const blocksBroken=parseIntRange(p.blocksBroken,0,10_000,0,'Некорректный счетчик сломанных блоков.')
        const blocksPlaced=parseIntRange(p.blocksPlaced,0,10_000,0,'Некорректный счетчик поставленных блоков.')
        const mobsKilled=parseIntRange(p.mobsKilled,0,10_000,0,'Некорректный счетчик побежденных мобов.')
        const deaths=parseIntRange(p.deaths,0,10_000,0,'Некорректный счетчик смертей.')
        const itemsCrafted=parseIntRange(p.itemsCrafted,0,10_000,0,'Некорректный счетчик созданных предметов.')
        const distanceCm=parseIntRange(p.distanceCm,0,50_000_000,0,'Некорректная дистанция.')
        const rawAchs=p.achievements===undefined?[]:p.achievements
        check(Array.isArray(rawAchs)&&rawAchs.length<=MAX_ACHIEVEMENTS_PER_PLAYER,'Слишком много достижений в одном запросе.')
        const parsedAchs=rawAchs.map(raw=>{
          check(raw&&typeof raw==='object'&&!Array.isArray(raw),'Некорректное достижение.')
          const a=raw as Record<string,unknown>
          const key=str(a.key,128)
          check(ACH_KEY_RE.test(key),'Некорректный ключ достижения.')
          const title=str(a.title,120)
          const category=sanitizeCategory(a.category)
          const earnedAt=a.earnedAt===undefined?atMs:parseIntRange(a.earnedAt,0,atMs+FUTURE_SKEW_MS,atMs,'Некорректное время достижения.')
          return {key,title,category,earnedAt:Math.min(earnedAt,atMs)}
        })

        const identity=s.one<{userId:string}>('SELECT userId FROM identities WHERE profileId=?',profileId)
        if(!identity){unmappedPlayers++;continue}
        const userId=identity.userId
        const hasActivity=messagesCount+blocksBroken+blocksPlaced+mobsKilled+deaths+itemsCrafted+distanceCm>0
        if(trackStats&&hasActivity){
          s.run(
            `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,messagesCount,blocksBroken,blocksPlaced,mobsKilled,deaths,distanceCm,itemsCrafted,lastJoinAt,lastSeenAt)
             VALUES(?,?,0,0,?,?,?,?,?,?,?,0,?)
             ON CONFLICT(serverId,userId) DO UPDATE SET
               messagesCount=player_activity.messagesCount+excluded.messagesCount,
               blocksBroken=player_activity.blocksBroken+excluded.blocksBroken,
               blocksPlaced=player_activity.blocksPlaced+excluded.blocksPlaced,
               mobsKilled=player_activity.mobsKilled+excluded.mobsKilled,
               deaths=player_activity.deaths+excluded.deaths,
               distanceCm=player_activity.distanceCm+excluded.distanceCm,
               itemsCrafted=player_activity.itemsCrafted+excluded.itemsCrafted,
               lastSeenAt=case when excluded.lastSeenAt>player_activity.lastSeenAt then excluded.lastSeenAt else player_activity.lastSeenAt end`,
            serverId,userId,messagesCount,blocksBroken,blocksPlaced,mobsKilled,deaths,distanceCm,itemsCrafted,atMs
          )
        }
        if(trackAchievements&&parsedAchs.length){
          for(const ach of parsedAchs){
            const added=s.run(
              `INSERT INTO player_achievements(serverId,userId,achievementKey,title,category,earnedAt)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(serverId,userId,achievementKey) DO NOTHING`,
              serverId,userId,ach.key,ach.title,ach.category,ach.earnedAt
            )
            if(added.changes)achievementsAdded++
          }
        }
        if((trackStats&&hasActivity)||(trackAchievements&&parsedAchs.length))appliedPlayers++
      }
      return {duplicate:false,appliedPlayers,unmappedPlayers,achievementsAdded}
    })
    return {...ok,...outcome,trackStats,trackAchievements}
  })

  void ok
}
