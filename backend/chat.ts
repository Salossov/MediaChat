import {timingSafeEqual} from 'node:crypto'
import {avatarUrl,chatRoleColors,check,hash,json,normalizeChatNameStyle,now,permit,session,storedRoleGradient,Store,str,uuid,type ChatNameStyle,type RoleColorStop,type Routes} from './core'
import {blocked,blockedIds,notify} from './community'
import {chatMedia} from './chat-media'
import {getChatMediaMaxBytes} from './upload-settings'
import {canAccessServerChannel,publishChatEvent,publishProfileEvent,resolveServerPresence} from './events'
import {MAX_HEARTBEAT_STALE_MS,staleMs} from './servers'

type Channel={id:string,kind:'server'|'global'|'group'|'dm',title:string,ownerId:string|null,access:string,fullHistory:number,createdAt:string}
type ChatMessage={id:string,channelId:string,senderId:string,senderName:string,senderMinecraftName:string,senderChatNameStyle:ChatNameStyle,senderHandle:string,clientId:string,text:string,media:string|null,createdAt:string}
type ChatMessageRow=Omit<ChatMessage,'senderHandle'|'senderChatNameStyle'>&{senderHandle:string|null,senderChatNameStyle:string|null,senderPalette:string|null,hasAvatar:number,avatarRevision:number,hasSkin:number,skinRevision:number,profileId:string|null,replyTargetId:string|null}
type PlayerCandidateRow={id:string,name:string,handle:string}
type PlayerSearchRow={id:string,name:string,minecraftName:string|null,chatNameStyle:string|null,handle:string,hasAvatar:number,avatarRevision:number,hasSkin:number,skinRevision:number,profileId:string|null}
type PlayerPresenceInfo={online:true,serverName?:string}
const PLAYER_SEARCH_LIMIT=20

function loadActivePlayerPresence(s:Store,atMs=Date.now()):Map<string,PlayerPresenceInfo>{
  const result=new Map<string,PlayerPresenceInfo>()
  if(!resolveServerPresence(s,'',atMs).managed)return result
  const cutoff=Math.floor(atMs)-MAX_HEARTBEAT_STALE_MS
  const rows=s.all<{
    userId:string,serverName:string,publicVisible:number|boolean,
    heartbeatIntervalSec:number,serverLastHeartbeat:number|string|bigint,lastSeen:number|string|bigint
  }>(
    `SELECT p.userId,g.name AS serverName,g.publicVisible,
            g.heartbeatIntervalSec,g.lastHeartbeat AS serverLastHeartbeat,p.lastSeen
     FROM server_presence p
     JOIN game_servers g ON g.id=p.serverId
     WHERE p.online=1 AND g.enabled=1 AND g.lastHeartbeat>=? AND p.lastSeen>=?
     ORDER BY p.userId,g.id`,
    cutoff,cutoff
  )
  const byUser=new Map<string,Array<{serverName:string,publicVisible:boolean}>>()
  for(const row of rows){
    const limit=staleMs(Number(row.heartbeatIntervalSec))
    const serverHb=Number(row.serverLastHeartbeat)
    const lastSeen=Number(row.lastSeen)
    if(!(serverHb>0&&atMs-serverHb<=limit&&atMs-lastSeen<=limit))continue
    let list=byUser.get(row.userId)
    if(!list){list=[];byUser.set(row.userId,list)}
    list.push({serverName:row.serverName,publicVisible:Number(row.publicVisible)===1})
  }
  for(const [userId,active] of byUser){
    if(active.length===1&&active[0].publicVisible&&active[0].serverName.trim().length>0){
      result.set(userId,{online:true,serverName:active[0].serverName})
    }else{
      result.set(userId,{online:true})
    }
  }
  return result
}
const messageFields=`m.id,m.channelId,m.senderId,u.name senderName,
  coalesce(u.minecraftName,u.name) senderMinecraftName,
  u.chatNameStyle senderChatNameStyle,
  (SELECT r.color||'|'||coalesce(g.gradientEnd,'')||'|'||coalesce(g.gradientStops,'') FROM membership rm
    JOIN roles r ON r.id=rm.roleId LEFT JOIN role_gradients g ON g.roleId=r.id
    WHERE rm.userId=m.senderId AND r.system=0 AND r.id<>'owner'
    ORDER BY r.position DESC,r.id LIMIT 1) senderPalette,
  (SELECT h.handle FROM account_handles h WHERE h.userId=m.senderId) senderHandle,
  m.clientId,m.text,m.media,m.createdAt,
  u.avatar IS NOT NULL hasAvatar,u.avatarRevision,
  (u.skin IS NOT NULL OR (u.minecraft IS NOT NULL AND u.officialSkin IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM identities i WHERE i.userId=m.senderId AND i.kind='guest'))) hasSkin,
  u.revision skinRevision,
  (SELECT i.profileId FROM identities i WHERE i.userId=m.senderId) profileId,
  (SELECT r.targetId FROM chat_replies r WHERE r.messageId=m.id) replyTargetId`
const CHANNELS=[['server','server','Сервер'],['global','global','Общий']] as const
const channelId=(raw:unknown)=>str(raw,100)
const clientId=(raw:unknown)=>str(raw,80)
const localChannelId=(serverId:string)=>'server:'+serverId
const NATIVE_MESSAGE_PREFIX='minecraft:'
const GLOBAL_CHANNEL='global'
const mergedChannels='SELECT channelId FROM chat_server_merges'
const mergedScope=`(SELECT 'global' UNION ALL ${mergedChannels})`
const messageScope=(id:string)=>id===GLOBAL_CHANNEL
  ?{where:`m.channelId IN ${mergedScope}`,params:[] as string[]}
  :{where:'m.channelId=?',params:[id]}
const decodeParam=(raw:string)=>{
  try{return str(decodeURIComponent(raw),100)}
  catch{return str(raw,100)}
}

export function chat(s:Store,route:Routes){
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS chat_channels(
      id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('server','global','group','dm')),
      title TEXT NOT NULL,ownerId TEXT REFERENCES users(id),access TEXT NOT NULL DEFAULT 'invite',
      fullHistory INTEGER NOT NULL DEFAULT 1,createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_members(
      channelId TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,joinedAt TEXT NOT NULL,
      PRIMARY KEY(channelId,userId));
    CREATE TABLE IF NOT EXISTS chat_messages(
      id TEXT PRIMARY KEY,channelId TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      senderId TEXT NOT NULL REFERENCES users(id),clientId TEXT NOT NULL,text TEXT NOT NULL,
      media TEXT,createdAt TEXT NOT NULL,UNIQUE(senderId,clientId));
    CREATE INDEX IF NOT EXISTS chat_messages_history ON chat_messages(channelId,createdAt,id);
    CREATE TABLE IF NOT EXISTS chat_read_positions(
      channelId TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      messageId TEXT NOT NULL,createdAt TEXT NOT NULL,PRIMARY KEY(channelId,userId));
    CREATE TABLE IF NOT EXISTS chat_replies(
      messageId TEXT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
      targetId TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS chat_reactions(
      messageId TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,emoji TEXT NOT NULL,
      createdAt TEXT NOT NULL,PRIMARY KEY(messageId,userId,emoji));
    CREATE TABLE IF NOT EXISTS chat_group_requests(
      channelId TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,createdAt TEXT NOT NULL,
      PRIMARY KEY(channelId,userId));
  `)
  for(const [id,kind,title] of CHANNELS){
    s.run('INSERT INTO chat_channels(id,kind,title,createdAt) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING',id,kind,title,now())
  }

  const serverMerge=(id:string)=>id.startsWith('server:')
    ?s.one<{serverName:string,mergedAt:string}>('SELECT serverName,mergedAt FROM chat_server_merges WHERE channelId=?',id)
    :null
  const visibleChannel=(id:string)=>serverMerge(id)?GLOBAL_CHANNEL:id

  const messageView=({hasAvatar,avatarRevision,hasSkin,skinRevision,profileId,senderHandle,senderChatNameStyle,senderPalette,replyTargetId,...message}:ChatMessageRow,joined?:string|null,viewId=message.channelId)=>{
    const scope=messageScope(viewId)
    const reply=replyTargetId?s.one<{id:string,senderName:string,senderMinecraftName:string,senderChatNameStyle:string|null,text:string,createdAt:string}>(`SELECT m.id,u.name senderName,coalesce(u.minecraftName,u.name) senderMinecraftName,u.chatNameStyle senderChatNameStyle,m.text,m.createdAt
      FROM chat_messages m JOIN users u ON u.id=m.senderId WHERE m.id=? AND ${scope.where}`,replyTargetId,...scope.params):null
    const origin=viewId===GLOBAL_CHANNEL?serverMerge(message.channelId):null
    const [color,gradientEnd,gradientStops]=senderPalette?.split('|')??[]
    return {
      ...message,
      channelId:viewId,
      ...(origin?{originServerChannelId:message.channelId,originServerName:origin.serverName,importedFromServer:message.createdAt<=origin.mergedAt}:{}),
      source:message.id.startsWith(NATIVE_MESSAGE_PREFIX)?'minecraft':'mediachat',
      senderChatNameStyle:normalizeChatNameStyle(senderChatNameStyle),
      senderNameColors:chatRoleColors(color,storedRoleGradient(color,gradientStops,gradientEnd)),
      senderHandle:senderHandle??s.accountHandle(message.senderId,message.senderName),
      senderAvatarUrl:avatarUrl(message.senderId,hasAvatar,avatarRevision),
      senderSkinUrl:hasSkin?'/api/looks/'+encodeURIComponent(message.senderId)+'/skin?v='+skinRevision:null,
      senderProfileId:profileId,
      ...(reply&&(!joined||reply.createdAt>=joined)?{replyToId:reply.id,
        reply:{id:reply.id,senderName:reply.senderName,senderMinecraftName:reply.senderMinecraftName,
          senderChatNameStyle:normalizeChatNameStyle(reply.senderChatNameStyle),text:reply.text.slice(0,200)}}:{})
    }
  }
  const current=(req:Request)=>{
    const active=session(s,req)
    check(active.kind==='web'||active.kind==='game','Этот сеанс не подходит для операции.',403)
    const user=s.gameUser(active.userId)
    permit(user,'game.join')
    return user
  }
  const preferenceUser=(req:Request)=>{
    const active=session(s,req)
    check(active.kind==='web'||active.kind==='game'||active.kind==='desktop','Этот сеанс не подходит для операции.',403)
    const user=s.gameUser(active.userId)
    permit(user,'game.join')
    return user
  }
  function ensureServerChannel(serverId:string,serverName:string){
    const id=localChannelId(serverId)
    const title=(serverName||'Сервер').slice(0,64)
    s.run('INSERT INTO chat_channels(id,kind,title,ownerId,access,fullHistory,createdAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
      id,'server',title,null,'invite',1,now())
    return id
  }
  function getChannel(userId:string,id:string){
    let channel=s.one<Channel>('SELECT * FROM chat_channels WHERE id=?',id)
    if(!channel&&id.startsWith('server:')){
      const presence=resolveServerPresence(s,userId)
      if(presence.managed&&presence.serverId!==null&&id===localChannelId(presence.serverId)){
        ensureServerChannel(presence.serverId,presence.serverName)
        channel=s.one<Channel>('SELECT * FROM chat_channels WHERE id=?',id)
      }
    }
    check(channel,'Чат не найден.',404)
    if(channel.kind==='server'){
      const presence=resolveServerPresence(s,userId)
      if(presence.managed){
        if(presence.serverId===null){
          check(false,presence.ambiguous
            ?'Обнаружено несколько активных серверов. Локальный чат недоступен.'
            :'Локальный чат доступен только на активном игровом сервере.',403)
        }
        check(channel.id===localChannelId(presence.serverId),'Нет доступа к локальному чату другого сервера.',403)
      }else{
        check(channel.id==='server','Чат не найден.',404)
      }
    }
    if(channel.kind==='group')check(s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',id,userId),'Нет доступа к группе.',403)
    if(channel.kind==='dm'){
      check(s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',id,userId),'Переписка недоступна.',403)
      const peer=s.one<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=? AND userId<>?',id,userId)
      check(peer&&!blocked(s,userId,peer.userId),'Переписка недоступна.',403)
    }
    return channel
  }
  function getOwnedGroup(userId:string,id:string){
    const channel=s.one<Channel>('SELECT * FROM chat_channels WHERE id=? AND kind=?',id,'group')
    check(channel,'Группа не найдена.',404)
    check(channel.ownerId===userId,'Управлять группой может только владелец.',403)
    return channel
  }
  function groupMemberIds(id:string){
    return s.all<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=?',id).map(r=>r.userId)
  }
  function groupMembers(id:string,ownerId:string|null){
    return s.all<{userId:string,name:string,joinedAt:string}>(
      `SELECT m.userId,u.name,m.joinedAt FROM chat_members m JOIN users u ON u.id=m.userId
       WHERE m.channelId=? ORDER BY CASE WHEN m.userId=? THEN 0 ELSE 1 END,m.joinedAt,u.name`,
      id,ownerId??''
    ).map(m=>({...m,isOwner:m.userId===ownerId}))
  }
  function groupRequests(id:string){
    return s.all<{userId:string,name:string,createdAt:string}>(
      `SELECT r.userId,u.name,r.createdAt FROM chat_group_requests r JOIN users u ON u.id=r.userId
       WHERE r.channelId=? ORDER BY r.createdAt,u.name`,id
    )
  }
  function joinedAt(channel:Channel,userId:string){
    return channel.kind==='group'&&!channel.fullHistory
      ?s.one<{joinedAt:string}>('SELECT joinedAt FROM chat_members WHERE channelId=? AND userId=?',channel.id,userId)?.joinedAt:null
  }
  function readPosition(channel:Channel,userId:string){
    const last=s.one<{messageId:string,createdAt:string}>(
      'SELECT messageId,createdAt FROM chat_read_positions WHERE channelId=? AND userId=?',channel.id,userId)
    const joined=joinedAt(channel,userId)
    const scope=messageScope(channel.id)
    const params=[...scope.params,userId]
    let where=scope.where+' AND m.senderId<>?'
    if(joined){where+=' AND m.createdAt>=?';params.push(joined)}
    if(last){where+=' AND (m.createdAt>? OR (m.createdAt=? AND m.id>?))';params.push(last.createdAt,last.createdAt,last.messageId)}
    const first=s.one<{id:string}>('SELECT m.id FROM chat_messages m WHERE '+where+' ORDER BY m.createdAt,m.id LIMIT 1',...params)
    const count=first?s.one<{cnt:number|string}>('SELECT count(*) cnt FROM chat_messages m WHERE '+where,...params)?.cnt:0
    const lastReadId=last&&s.one(`SELECT 1 FROM chat_messages m WHERE m.id=? AND ${scope.where}`,last.messageId,...scope.params)
      ?last.messageId:null
    return {lastReadId,firstUnreadId:first?.id??null,unreadCount:Number(count??0)}
  }
  const mediaApi=chatMedia(s,route,{current,getChannel,messageScope,visibleChannel})
  function messageRows(id:string,limit:number,after?:string,userId?:string){
    const channel=s.one<Channel>('SELECT * FROM chat_channels WHERE id=?',id)
    const joined=channel?.kind==='group'&&!channel.fullHistory&&userId
      ?s.one<{joinedAt:string}>('SELECT joinedAt FROM chat_members WHERE channelId=? AND userId=?',id,userId)?.joinedAt:null
    const scope=messageScope(id)
    return s.all<ChatMessageRow>(`SELECT ${messageFields}
      FROM chat_messages m JOIN users u ON u.id=m.senderId WHERE ${scope.where} ${after?'AND m.createdAt>?':''}
      ORDER BY m.createdAt DESC,m.id DESC LIMIT ?`,...scope.params,...(after?[after,limit]:[limit]))
      .filter(message=>!joined||message.createdAt>=joined).reverse().map(message=>({
        ...messageView(message,joined,id),reactions:userId?s.all<{emoji:string,count:number,me:number}>(`SELECT emoji,count(*) count,
          sum(CASE WHEN userId=? THEN 1 ELSE 0 END) me FROM chat_reactions WHERE messageId=? GROUP BY emoji`,userId,message.id):[]
      }))
  }

  const snapshot=(req:Request)=>{
    const me=current(req)
    const presence=resolveServerPresence(s,me.id)
    let activeLocalId:string|null=null
    let activeLocalName:string|null=null
    if(!presence.managed){
      activeLocalId='server'
    }else if(presence.serverId!==null){
      activeLocalId=ensureServerChannel(presence.serverId,presence.serverName)
      activeLocalName=presence.serverName
    }
    const mergedServerChannelIds=s.all<{channelId:string}>(mergedChannels+' ORDER BY channelId').map(row=>row.channelId)
    const activeServerChatMerged=activeLocalId!==null&&mergedServerChannelIds.includes(activeLocalId)
    const serverStatus=!presence.managed?'legacy':presence.serverId!==null?'active':presence.ambiguous?'ambiguous':'absent'
    const channels=s.all<Channel>(`SELECT c.* FROM chat_channels c WHERE c.kind='global'
      OR (c.kind='server' AND c.id=?)
      OR EXISTS(SELECT 1 FROM chat_members m WHERE m.channelId=c.id AND m.userId=?) ORDER BY c.createdAt,c.id`,
      activeServerChatMerged?'':activeLocalId??'',me.id)
      .filter(c=>c.kind!=='dm'||!blocked(s,me.id,s.one<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=? AND userId<>?',c.id,me.id)?.userId||''))
    const result=channels.map(channel=>{
      const c={...channel,...readPosition(channel,me.id)}
      if(c.kind==='dm'){
        const peer=s.one<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=? AND userId<>?',c.id,me.id)
        return {channel:peer?{...c,title:s.user(peer.userId).name}:c,messages:messageRows(c.id,60,undefined,me.id)}
      }
      if(c.kind==='server'&&activeLocalName){
        return {channel:{...c,title:activeLocalName},messages:messageRows(c.id,60,undefined,me.id)}
      }
      if(c.kind==='group'){
        const isOwner=c.ownerId===me.id
        const memberCount=Number(s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM chat_members WHERE channelId=?',c.id)?.cnt??0)
        const requestCount=isOwner?Number(s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM chat_group_requests WHERE channelId=?',c.id)?.cnt??0):0
        return {channel:{...c,isOwner,memberCount,requestCount},messages:messageRows(c.id,60,undefined,me.id)}
      }
      return {channel:c,messages:messageRows(c.id,60,undefined,me.id)}
    })
    return {user:{id:me.id,name:me.name,minecraftName:me.minecraftName,handle:me.handle,chatNameStyle:me.chatNameStyle,
        nameColors:me.nameColors,avatarUrl:me.avatarUrl,look:{skin:me.look.skin},effectiveLook:{skin:me.effectiveLook?.skin??null}},
      serverStatus,activeServerId:presence.managed?presence.serverId:null,activeServerChannelId:activeLocalId,
      activeServerChatMerged,mergedServerChannelIds,chatMediaMaxBytes:getChatMediaMaxBytes(s),channels:result}
  }
  route('GET','/api/chat',req=>snapshot(req))
  route('POST','/api/chat/snapshot',req=>snapshot(req))
  route('GET','/api/chat/name-preference',req=>{
    const me=preferenceUser(req)
    return {nameStyle:me.chatNameStyle}
  })
  route('POST','/api/chat/name-preference',async req=>{
    const me=preferenceUser(req)
    const b=await json(req,1024)
    check(b.nameStyle==='minecraft'||b.nameStyle==='display','Ожидается nameStyle: "minecraft" или "display".')
    const nameStyle:ChatNameStyle=b.nameStyle
    const updated=s.run('UPDATE users SET chatNameStyle=? WHERE id=? AND chatNameStyle<>?',nameStyle,me.id,nameStyle)
    if(updated.changes>0){
      publishProfileEvent(s,me.id)
    }
    return {nameStyle}
  })
  route('POST','/api/chat/read',async req=>{
    const me=current(req),body=await json(req),id=channelId(body.channelId)
    const channel=getChannel(me.id,id)
    const scope=messageScope(id)
    const message=s.one<{id:string,createdAt:string}>(`SELECT m.id,m.createdAt FROM chat_messages m WHERE m.id=? AND ${scope.where}`,str(body.messageId,80),...scope.params)
    const joined=joinedAt(channel,me.id)
    check(message&&(!joined||message.createdAt>=joined),'Сообщение не найдено.',404)
    const result=s.run(`INSERT INTO chat_read_positions(channelId,userId,messageId,createdAt) VALUES(?,?,?,?)
      ON CONFLICT(channelId,userId) DO UPDATE SET messageId=excluded.messageId,createdAt=excluded.createdAt
      WHERE chat_read_positions.createdAt<excluded.createdAt OR
      (chat_read_positions.createdAt=excluded.createdAt AND chat_read_positions.messageId<excluded.messageId)`,
      id,me.id,message.id,message.createdAt)
    if(result.changes)publishChatEvent(s,id,channel.kind,'channel',[me.id])
    return readPosition(channel,me.id)
  })
  route('GET','/api/chat/player',req=>{
    const me=current(req),id=str(new URL(req.url).searchParams.get('userId'),80)
    const player=s.one<PlayerSearchRow>(`SELECT u.id,u.name,u.minecraftName,u.chatNameStyle,h.handle,u.avatar IS NOT NULL hasAvatar,
      u.avatarRevision,u.skin IS NOT NULL hasSkin,u.revision skinRevision,i.profileId FROM users u
      LEFT JOIN account_handles h ON h.userId=u.id LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,id)
    check(player&&!blocked(s,me.id,id),'Игрок не найден.',404)
    const user=s.gameUser(id)
    check(user.permissions.includes('game.join'),'Игрок не найден.',404)
    const presence=loadActivePlayerPresence(s).get(id)
    const stats=resolveServerPresence(s,id).managed?s.one<{playtimeSec:number,sessionsCount:number,deaths:number}>(
      `SELECT coalesce(sum(a.playtimeSec),0) playtimeSec,coalesce(sum(a.sessionsCount),0) sessionsCount,coalesce(sum(a.deaths),0) deaths
       FROM player_activity a JOIN game_servers g ON g.id=a.serverId WHERE a.userId=? AND g.publicVisible=1 AND g.enabled=1`,id):null
    return {id,name:player.name,minecraftName:player.minecraftName??player.name,chatNameStyle:normalizeChatNameStyle(player.chatNameStyle),
      nameColors:user.nameColors,skinUrl:user.effectiveLook?.skin??null,profileId:player.profileId,
      handle:player.handle??s.accountHandle(id,player.name),
      avatarUrl:avatarUrl(id,player.hasAvatar,player.avatarRevision),online:!!presence,serverName:presence?.serverName,
      stats:stats?{playtimeSec:Number(stats.playtimeSec),sessionsCount:Number(stats.sessionsCount),deaths:Number(stats.deaths)}:null}
  })

  const normalizeHandleQuery=(raw:unknown)=>{
    const value=str(raw,128)
    const normalized=(value.startsWith('@')?value.slice(1):value).toLowerCase()
    check(normalized.length>0&&!/\s/.test(normalized),'Некорректный @handle.')
    return normalized
  }
  const normalizePrefixQuery=(raw:unknown)=>{
    const value=str(raw,128,0)
    check(!/\s/.test(value),'Некорректный @handle.')
    return (value.startsWith('@')?value.slice(1):value).toLowerCase()
  }
  const players=async(req:Request,includeAvatars=false)=>{
    const me=current(req)
    const queryHandle=new URL(req.url).searchParams.get('handle')
    let rawHandle:unknown=queryHandle===null?undefined:queryHandle
    let rawQuery:unknown=undefined
    let roster=false
    if(rawHandle===undefined&&req.method==='POST'&&req.headers.get('content-type')?.split(';')[0]==='application/json'&&req.body){
      const contentLength=req.headers.get('content-length')
      if(contentLength===null||Number(contentLength)>0){
        const b=await json(req)
        if(b.handle!==undefined&&b.handle!==null)rawHandle=b.handle
        else if(b.query!==undefined&&b.query!==null)rawQuery=b.query
        else roster=b.roster===true
      }
    }
    if(roster){
      const blockedSet=blockedIds(s,me.id)
      const roles=s.roles()
      const rows=s.all<{id:string,profileId:string|null}>(
        'SELECT u.id,i.profileId FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id<>? ORDER BY u.id',me.id)
      return {players:rows.filter(row=>!blockedSet.has(row.id)).flatMap(({id,profileId})=>{
        const user=s.user(id,roles,'game')
        if(!user.permissions.includes('game.join'))return []
        const {name,minecraftName,handle,chatNameStyle,avatarUrl,nameColors}=user
        return [{id,name,minecraftName,handle,chatNameStyle,nameColors,avatarUrl,skinUrl:user.effectiveLook?.skin??null,profileId}]
      })}
    }
    if(rawHandle===undefined&&rawQuery!==undefined){
      const prefix=normalizePrefixQuery(rawQuery)
      const prefixLen=Array.from(prefix).length
      const presenceMap=loadActivePlayerPresence(s)
      const blockedSet=blockedIds(s,me.id)
      const rawCandidates=prefixLen===0
        ?s.all<PlayerCandidateRow>(
          `SELECT u.id,u.name,h.handle
           FROM users u JOIN account_handles h ON h.userId=u.id
           WHERE u.id<>? ORDER BY lower(h.handle),u.id`,me.id)
        :s.all<PlayerCandidateRow>(
          `SELECT u.id,u.name,h.handle
           FROM users u JOIN account_handles h ON h.userId=u.id
           WHERE u.id<>? AND substr(lower(h.handle),1,?)=?
           ORDER BY lower(h.handle),u.id`,me.id,prefixLen,prefix)
      const ordered=rawCandidates.filter(player=>!blockedSet.has(player.id))
      ordered.sort((a,b)=>{
        const ha=a.handle.toLowerCase(),hb=b.handle.toLowerCase()
        const aExact=prefixLen>0&&ha===prefix?1:0
        const bExact=prefixLen>0&&hb===prefix?1:0
        if(aExact!==bExact)return bExact-aExact
        const aOnline=presenceMap.has(a.id)?1:0
        const bOnline=presenceMap.has(b.id)?1:0
        if(aOnline!==bOnline)return bOnline-aOnline
        if(ha<hb)return -1
        if(ha>hb)return 1
        if(a.name<b.name)return -1
        if(a.name>b.name)return 1
        return a.id<b.id?-1:a.id>b.id?1:0
      })
      const roles=s.roles()
      const selected:Array<PlayerCandidateRow&{nameColors:RoleColorStop[];skinUrl:string|null}>=[]
      for(const candidate of ordered){
        const user=s.user(candidate.id,roles,'game')
        if(user.permissions.includes('game.join')){
          selected.push({...candidate,nameColors:user.nameColors,skinUrl:user.effectiveLook?.skin??null})
          if(selected.length>=PLAYER_SEARCH_LIMIT)break
        }
      }
      if(selected.length===0)return {players:[]}
      const placeholders=selected.map(()=>'?').join(',')
      const details=s.all<PlayerSearchRow>(
        `SELECT u.id,u.name,u.minecraftName,u.chatNameStyle,h.handle,
                u.avatar IS NOT NULL hasAvatar,u.avatarRevision,
                u.skin IS NOT NULL hasSkin,u.revision skinRevision,
                (SELECT i.profileId FROM identities i WHERE i.userId=u.id) profileId
         FROM users u JOIN account_handles h ON h.userId=u.id
         WHERE u.id IN (${placeholders})`,
        ...selected.map(player=>player.id)
      )
      const detailMap=new Map(details.map(row=>[row.id,row]))
      const playersList=selected.flatMap(candidate=>{
        const player=detailMap.get(candidate.id)
        if(!player)return []
        const presence=presenceMap.get(player.id)
        const item:{
          id:string,name:string,handle:string,minecraftName:string,chatNameStyle:ChatNameStyle,nameColors:RoleColorStop[],
          avatarUrl:string|null,skinUrl:string|null,profileId:string|null,
          online:boolean,serverName?:string
        }={
          id:player.id,
          name:player.name,
          handle:player.handle,
          minecraftName:player.minecraftName??player.name,
          chatNameStyle:normalizeChatNameStyle(player.chatNameStyle),
          nameColors:candidate.nameColors,
          avatarUrl:avatarUrl(player.id,player.hasAvatar,player.avatarRevision),
          skinUrl:candidate.skinUrl,
          profileId:player.profileId,
          online:Boolean(presence?.online),
        }
        if(presence?.serverName!==undefined)item.serverName=presence.serverName
        return [item]
      })
      return {players:playersList}
    }
    const handleFilter=rawHandle===undefined?null:normalizeHandleQuery(rawHandle)
    const rows=handleFilter===null
      ?s.all<{id:string,name:string,minecraftName?:string|null,chatNameStyle:string|null,handle?:string|null,skin:number|boolean,revision:number}>(
        'SELECT id,name,chatNameStyle,skin IS NOT NULL skin,revision FROM users WHERE id<>? ORDER BY name',me.id)
      :s.all<{id:string,name:string,minecraftName:string|null,chatNameStyle:string|null,handle:string,skin:number|boolean,revision:number}>(
        `SELECT u.id,u.name,u.minecraftName,u.chatNameStyle,h.handle,u.skin IS NOT NULL skin,u.revision
         FROM users u JOIN account_handles h ON h.userId=u.id
         WHERE u.id<>? AND lower(h.handle)=? ORDER BY u.name`,me.id,handleFilter)
    const roles=s.roles()
    return {players:rows.flatMap(({id,name,minecraftName,chatNameStyle,handle,skin,revision})=>{
      const user=s.user(id,roles,'game')
      if(!user.permissions.includes('game.join'))return []
      const style=normalizeChatNameStyle(chatNameStyle)
      const base=handleFilter===null
        ?{id,name,chatNameStyle:style,nameColors:user.nameColors}
        :{id,name,minecraftName:minecraftName??name,chatNameStyle:style,handle:handle??s.accountHandle(id,name),nameColors:user.nameColors}
      return [includeAvatars
        ?{...base,avatarUrl:skin?'/api/looks/'+encodeURIComponent(id)+'/skin?v='+revision:null}
        :base]
    })}
  }
  route('GET','/api/chat/players',req=>players(req,true))
  route('POST','/api/chat/players',req=>players(req))

  route('POST','/api/chat/history',async(req)=>{
    const me=current(req),b=await json(req),id=channelId(b.channelId)
    const channel=getChannel(me.id,id)
    const before=b.before===undefined||b.before===null?undefined:str(b.before,80)
    const around=b.around===undefined||b.around===null?undefined:str(b.around,80)
    const after=b.after===undefined||b.after===null?undefined:str(b.after,80)
    if(after)check(!before&&!around,'Укажите один курсор истории.')
    else check(!before||!around,'Укажите один курсор истории.')
    const anchor=before??around??after
    const scope=messageScope(id)
    const cursor=anchor===undefined?null:s.one<{createdAt:string,id:string}>(
      `SELECT m.createdAt,m.id FROM chat_messages m WHERE m.id=? AND ${scope.where}`,anchor,...scope.params)
    const joined=joinedAt(channel,me.id)
    if(anchor!==undefined)check(cursor&&(!joined||cursor.createdAt>=joined),'Курсор истории не найден.',400)
    const params=[...scope.params]
    let where='WHERE '+scope.where
    if(joined){where+=' AND m.createdAt>=?';params.push(joined)}
    const side=cursor?[cursor.createdAt,cursor.createdAt,cursor.id]:[]
    const fields=`SELECT ${messageFields} FROM chat_messages m JOIN users u ON u.id=m.senderId ${where}`
    const load=(filter:string,order:string,values:string[],limit:number)=>
      s.all<ChatMessageRow>(`${fields} ${filter} ORDER BY m.createdAt ${order},m.id ${order} LIMIT ?`,...params,...values,limit)
    const format=(page:ChatMessageRow[])=>page.map(message=>({
      ...messageView(message,joined,id),reactions:s.all<{emoji:string,count:number,me:number}>(`SELECT emoji,count(*) count,
        sum(CASE WHEN userId=? THEN 1 ELSE 0 END) me FROM chat_reactions WHERE messageId=? GROUP BY emoji`,me.id,message.id)
    }))
    if(after){
      const newer=load('AND (m.createdAt>? OR (m.createdAt=? AND m.id>?))','ASC',side,61)
      return {messages:format(newer.slice(0,60)),hasMore:false,nextBefore:null,hasNewer:newer.length>60}
    }
    const size=around?25:60
    const older=load(cursor?'AND (m.createdAt<? OR (m.createdAt=? AND m.id<?))':'','DESC',side,size+1)
    const hasMore=older.length>size
    const page=older.slice(0,size).reverse()
    let hasNewer=false
    if(around){
      const newer=load('AND (m.createdAt>? OR (m.createdAt=? AND m.id>=?))','ASC',side,36)
      hasNewer=newer.length>35
      page.push(...newer.slice(0,35))
    }
    const messages=format(page)
    return {messages,hasMore,nextBefore:hasMore&&messages.length>0?messages[0].id:null,...(around?{hasNewer}:{})}
  })

  route('POST','/api/chat/send',async(req)=>{
    const me=current(req),b=await json(req)
    let id=channelId(b.channelId)
    if(id==='current-server'){
      const presence=resolveServerPresence(s,me.id)
      id='server'
      if(presence.managed){
        check(presence.serverId!==null,'Локальный чат доступен только на активном игровом сервере.',409)
        id=ensureServerChannel(presence.serverId,presence.serverName)
      }
    }
    const channel=getChannel(me.id,id)
    permit(me,'game.join');permit(me,'chat.send')
    const text=b.text===undefined?'':b.text
    check(typeof text==='string'&&text.trim().length<=2000&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text),'Слишком длинное или некорректное сообщение.')
    const hasMedia=b.media!==undefined&&b.media!==null
    check(text.length>0||hasMedia,'Напишите сообщение или добавьте вложение.')
    check(!text.startsWith('/'),'Команды остаются в игровом чате.')
    const key=clientId(b.clientId)
    const joined=joinedAt(channel,me.id)
    const viewId=visibleChannel(id)
    const scope=messageScope(viewId)
    const {message,insertedChanges,notifyLabel}=s.atomic(()=>{
      const existing=s.one<ChatMessageRow>(`SELECT ${messageFields}
        FROM chat_messages m JOIN users u ON u.id=m.senderId WHERE m.senderId=? AND m.clientId=?`,me.id,key)
      if(existing){
        check(existing.channelId===id,'Идентификатор отправки уже использован для другого чата.',409)
        return {message:existing,insertedChanges:0,notifyLabel:''}
      }
      const replyTo=b.replyToId==null?null:str(b.replyToId,80)
      if(replyTo){
        const target=s.one<{createdAt:string}>(`SELECT m.createdAt FROM chat_messages m WHERE m.id=? AND ${scope.where}`,replyTo,...scope.params)
        check(target&&(!joined||target.createdAt>=joined),'Не найдено сообщение, на которое вы отвечаете.',404)
      }
      const resolved=mediaApi.resolveAttachment(me,id,b.media,text)
      const messageId=uuid()
      const inserted=s.run(`INSERT INTO chat_messages(id,channelId,senderId,clientId,text,media,createdAt) VALUES(?,?,?,?,?,?,?)`,
        messageId,id,me.id,key,text,resolved.json,now())
      if(replyTo)s.run('INSERT INTO chat_replies(messageId,targetId) VALUES(?,?)',messageId,replyTo)
      if(resolved.mediaId)mediaApi.bindAttachment(resolved.mediaId,messageId,me.id,id)
      const saved=s.one<ChatMessageRow>(`SELECT ${messageFields}
        FROM chat_messages m JOIN users u ON u.id=m.senderId WHERE m.id=?`,messageId)
      check(saved,'Не удалось сохранить сообщение.',500)
      return {message:saved,insertedChanges:inserted.changes,notifyLabel:resolved.label||'Вложение'}
    })
    if(insertedChanges){
      publishChatEvent(s,viewId,viewId===GLOBAL_CHANNEL?'global':channel.kind,'message')
    }
    if(insertedChanges&&channel.kind==='dm'){
      const peer=s.one<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=? AND userId<>?',id,me.id)
      if(peer&&!blocked(s,me.id,peer.userId))notify(s,peer.userId,'chat.dm',(me.name+': '+(text||notifyLabel)).slice(0,180),{channelId:id,messageId:message.id})
    }
    if(insertedChanges&&text&&channel.kind!=='dm'){
      const names=[...text.matchAll(/@([A-Za-z0-9_]{3,16})/g)].map(match=>match[1].toLowerCase())
      for(const name of new Set(names)){
        const mentioned=s.one<{id:string}>(`SELECT userId id FROM account_handles WHERE handle=?
          UNION ALL SELECT id FROM users WHERE lower(name)=? AND NOT EXISTS(SELECT 1 FROM account_handles WHERE handle=?) LIMIT 1`,name,name,name)
        const eligible=mentioned&&s.user(mentioned.id).permissions.includes('game.join')
        let allowed=Boolean(eligible&&mentioned&&mentioned.id!==me.id)
        if(allowed&&channel.kind==='group'){
          allowed=Boolean(s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',id,mentioned!.id))
        }
        if(allowed&&channel.kind==='server'&&viewId!==GLOBAL_CHANNEL){
          allowed=canAccessServerChannel(s,mentioned!.id,id)
        }
        if(allowed&&!blocked(s,me.id,mentioned!.id))notify(s,mentioned!.id,'chat.mention',me.name+' упоминает вас: '+text.slice(0,160),{channelId:viewId,messageId:message.id})
      }
    }
    return {message:messageView(message,joined,viewId)}
  })

  route('POST','/api/chat/group',async(req)=>{
    const me=current(req);permit(me,'game.join');permit(me,'groups.create')
    const b=await json(req),title=str(b.title,48),access=str(b.access,16)
    check(['invite','request','open'].includes(access),'Неизвестный режим группы.')
    const rawMembers=b.members
    check(Array.isArray(rawMembers)&&rawMembers.length<=50,'Некорректный список участников.')
    const id='group:'+uuid(),stamp=now()
    const targets=[me.id]
    s.atomic(()=>{
      s.run('INSERT INTO chat_channels(id,kind,title,ownerId,access,fullHistory,createdAt) VALUES(?,?,?,?,?,?,?)',id,'group',title,me.id,access,b.fullHistory===false?0:1,stamp)
      s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?)',id,me.id,stamp)
      for(const value of new Set<string>((rawMembers as unknown[]).map((v:unknown)=>str(v,80)))){
        check(value!==me.id,'Вы уже состоите в группе.')
        check(s.user(value).permissions.includes('game.join'),'У приглашенного игрока нет доступа к игровой сети.',403)
        s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,value,stamp)
        targets.push(value)
        notify(s,value,'chat.invite',me.name+' приглашает в группу «'+title+'».')
      }
    })
    publishChatEvent(s,id,'group','channel',targets)
    return {channel:s.one<Channel>('SELECT * FROM chat_channels WHERE id=?',id)}
  })

  route('POST','/api/chat/join',async(req)=>{
    const me=current(req),b=await json(req),id=channelId(b.channelId),channel=s.one<Channel>('SELECT * FROM chat_channels WHERE id=? AND kind=?',id,'group')
    check(channel,'Группа не найдена.',404);permit(me,'game.join')
    if(s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',id,me.id)){
      return {ok:true,requested:false,alreadyMember:true}
    }
    check(channel.access==='open'||channel.access==='request','В группу можно попасть только по приглашению.',403)
    if(channel.access==='open'){
      const joined=s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,me.id,now())
      if(joined.changes){
        s.run('DELETE FROM chat_group_requests WHERE channelId=? AND userId=?',id,me.id)
        publishChatEvent(s,id,'group','channel',[me.id])
      }
    }
    else {
      const request=s.run('INSERT INTO chat_group_requests(channelId,userId,createdAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,me.id,now())
      if(request.changes&&channel.ownerId){
        notify(s,channel.ownerId,'chat.request',me.name+' просится в группу «'+channel.title+'».')
        publishChatEvent(s,id,'group','channel',[channel.ownerId])
      }
    }
    return {ok:true,requested:channel.access==='request'}
  })

  const listGroups=(req:Request)=>{
    const me=current(req)
    const rows=s.all<Channel&{ownerName:string}>(`
      SELECT c.*,coalesce(u.name,'') AS ownerName
      FROM chat_channels c
      LEFT JOIN users u ON u.id=c.ownerId
      WHERE c.kind='group' AND (
        c.access IN ('open','request')
        OR EXISTS(SELECT 1 FROM chat_members m WHERE m.channelId=c.id AND m.userId=?)
        OR EXISTS(SELECT 1 FROM chat_group_requests r WHERE r.channelId=c.id AND r.userId=?)
      )
      ORDER BY c.title,c.id`,me.id,me.id)
    const groups=rows.map(c=>{
      const joined=Boolean(s.one('SELECT 1 FROM chat_members WHERE channelId=? AND userId=?',c.id,me.id))
      const requested=Boolean(s.one('SELECT 1 FROM chat_group_requests WHERE channelId=? AND userId=?',c.id,me.id))
      const isOwner=c.ownerId===me.id
      const memberCount=Number(s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM chat_members WHERE channelId=?',c.id)?.cnt??0)
      const requestCount=isOwner?Number(s.one<{cnt:number|string|bigint}>('SELECT count(*) cnt FROM chat_group_requests WHERE channelId=?',c.id)?.cnt??0):0
      return {
        id:c.id,
        title:c.title,
        access:c.access,
        fullHistory:Boolean(c.fullHistory),
        ownerId:c.ownerId,
        ownerName:c.ownerName,
        memberCount,
        joined,
        requested,
        isOwner,
        requestCount,
      }
    })
    return {groups}
  }
  route('GET','/api/chat/groups',req=>listGroups(req))
  route('POST','/api/chat/groups',req=>listGroups(req))

  const groupDetails=(req:Request,rawId:string)=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const channel=getChannel(me.id,id)
    check(channel.kind==='group','Группа не найдена.',404)
    const isOwner=channel.ownerId===me.id
    return {
      channel:{...channel,isOwner},
      isOwner,
      members:groupMembers(id,channel.ownerId),
      requests:isOwner?groupRequests(id):[],
    }
  }
  route('GET','/api/chat/groups/:id',(req,{id})=>groupDetails(req,id))
  route('POST','/api/chat/groups/:id',(req,{id})=>groupDetails(req,id))

  route('POST','/api/chat/groups/:id/update',async(req,{id:rawId})=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const channel=getOwnedGroup(me.id,id)
    const b=await json(req)
    const title=b.title===undefined?channel.title:str(b.title,48)
    const access=b.access===undefined?channel.access:str(b.access,16)
    check(['invite','request','open'].includes(access),'Неизвестный режим группы.')
    if(b.fullHistory!==undefined)check(typeof b.fullHistory==='boolean','Ожидается логическое значение.')
    const fullHistory=b.fullHistory===undefined?channel.fullHistory:(b.fullHistory?1:0)
    s.run('UPDATE chat_channels SET title=?,access=?,fullHistory=? WHERE id=?',title,access,fullHistory,id)
    publishChatEvent(s,id,'group','channel',groupMemberIds(id))
    const updated=s.one<Channel>('SELECT * FROM chat_channels WHERE id=?',id)!
    return {channel:{...updated,isOwner:true}}
  })

  route('POST','/api/chat/groups/:id/invite',async(req,{id:rawId})=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const channel=getOwnedGroup(me.id,id)
    const b=await json(req)
    const list:unknown[]=[]
    if(b.userId!==undefined)list.push(b.userId)
    if(b.members!==undefined){
      check(Array.isArray(b.members)&&b.members.length<=50,'Некорректный список участников.')
      list.push(...b.members)
    }
    check(list.length>0&&list.length<=50,'Выберите игрока для приглашения.')
    const stamp=now()
    const added:string[]=[]
    s.atomic(()=>{
      for(const raw of new Set(list.map(v=>str(v,80)))){
        check(raw!==me.id,'Вы уже состоите в группе.')
        check(s.user(raw).permissions.includes('game.join'),'У приглашенного игрока нет доступа к игровой сети.',403)
        const ins=s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,raw,stamp)
        s.run('DELETE FROM chat_group_requests WHERE channelId=? AND userId=?',id,raw)
        if(ins.changes){
          added.push(raw)
          notify(s,raw,'chat.invite',me.name+' приглашает в группу «'+channel.title+'».')
        }
      }
    })
    if(added.length>0){
      publishChatEvent(s,id,'group','channel',groupMemberIds(id))
    }
    return {ok:true,added,members:groupMembers(id,channel.ownerId)}
  })

  const listRequests=(req:Request,rawId:string)=>{
    const me=current(req)
    const id=decodeParam(rawId)
    getOwnedGroup(me.id,id)
    return {requests:groupRequests(id)}
  }
  route('GET','/api/chat/groups/:id/requests',(req,{id})=>listRequests(req,id))
  route('POST','/api/chat/groups/:id/requests',(req,{id})=>listRequests(req,id))

  route('POST','/api/chat/groups/:id/requests/:userId/approve',(req,{id:rawId,userId:rawUserId})=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const applicantId=decodeParam(rawUserId)
    const channel=getOwnedGroup(me.id,id)
    const reqRow=s.one('SELECT 1 FROM chat_group_requests WHERE channelId=? AND userId=?',id,applicantId)
    check(reqRow,'Заявка не найдена.',404)
    check(s.user(applicantId).permissions.includes('game.join'),'У игрока нет доступа к игровой сети.',403)
    s.atomic(()=>{
      s.run('DELETE FROM chat_group_requests WHERE channelId=? AND userId=?',id,applicantId)
      s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,applicantId,now())
    })
    notify(s,applicantId,'chat.invite','Ваша заявка в группу «'+channel.title+'» одобрена.')
    publishChatEvent(s,id,'group','channel',groupMemberIds(id))
    return {ok:true,members:groupMembers(id,channel.ownerId),requests:groupRequests(id)}
  })

  route('POST','/api/chat/groups/:id/requests/:userId/reject',(req,{id:rawId,userId:rawUserId})=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const applicantId=decodeParam(rawUserId)
    const channel=getOwnedGroup(me.id,id)
    const removed=s.run('DELETE FROM chat_group_requests WHERE channelId=? AND userId=?',id,applicantId)
    check(removed.changes,'Заявка не найдена.',404)
    notify(s,applicantId,'chat.request','Заявка в группу «'+channel.title+'» отклонена.')
    publishChatEvent(s,id,'group','channel',[me.id])
    return {ok:true,requests:groupRequests(id)}
  })

  route('POST','/api/chat/groups/:id/members/:userId/remove',(req,{id:rawId,userId:rawUserId})=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const targetId=decodeParam(rawUserId)
    const channel=getOwnedGroup(me.id,id)
    check(targetId!==channel.ownerId,'Владелец не может удалить себя. Используйте выход из группы.')
    const removed=s.run('DELETE FROM chat_members WHERE channelId=? AND userId=?',id,targetId)
    check(removed.changes,'Участник не найден.',404)
    const remaining=groupMemberIds(id)
    if(remaining.length>0)publishChatEvent(s,id,'group','channel',remaining)
    return {ok:true,members:groupMembers(id,channel.ownerId)}
  })

  route('POST','/api/chat/groups/:id/leave',(req,{id:rawId})=>{
    const me=current(req)
    const id=decodeParam(rawId)
    const channel=getChannel(me.id,id)
    check(channel.kind==='group','Можно выйти только из группы.')
    const outcome=s.atomic(()=>{
      s.run('DELETE FROM chat_members WHERE channelId=? AND userId=?',id,me.id)
      const next=s.one<{userId:string}>('SELECT userId FROM chat_members WHERE channelId=? ORDER BY joinedAt,userId LIMIT 1',id)
      if(!next){
        s.run('DELETE FROM chat_channels WHERE id=?',id)
        return {deleted:true,remaining:[] as string[]}
      }
      if(channel.ownerId===me.id){
        s.run('UPDATE chat_channels SET ownerId=? WHERE id=?',next.userId,id)
      }
      return {deleted:false,remaining:groupMemberIds(id)}
    })
    if(!outcome.deleted&&outcome.remaining.length>0){
      publishChatEvent(s,id,'group','channel',outcome.remaining)
    }
    return {ok:true,deleted:outcome.deleted}
  })

  const requireServer=(req:Request)=>{
    const serverKey=s.config.serverKey
    const value=req.headers.get('authorization')||''
    check(serverKey&&timingSafeEqual(Buffer.from(hash(value)),Buffer.from(hash('Bearer '+serverKey))),'Нужен ключ игрового сервера.',403)
  }

  route('POST','/api/game/messages',async req=>{
    requireServer(req)
    const b=await json(req)
    const user=s.gameUser(str(b.id,80))
    permit(user,'game.join')
    permit(user,'chat.send')
    const text=str(b.text,4096),eventId=str(b.messageId,64)
    check(!text.startsWith('/'),'Команды не архивируются.')
    const serverId=b.serverId===undefined?null:str(b.serverId,48)
    const presence=resolveServerPresence(s,user.id)
    const server=serverId&&presence.managed
      ?s.one<{id:string,name:string}>('SELECT id,name FROM game_servers WHERE id=? AND enabled=1',serverId)
      :null
    check(!serverId||!presence.managed||server,'Игровой сервер не найден или отключен.',403)
    const channel=server??(presence.managed&&presence.serverId!==null
      ?{id:presence.serverId,name:presence.serverName}:null)
    const changedChannel=s.atomic(()=>{
      const stamp=now()
      const archived=s.run('INSERT INTO messages(messageId,author,text,createdAt) VALUES(?,?,?,?) ON CONFLICT(messageId) DO NOTHING',
        eventId,user.id,text,stamp)
      if(!archived.changes||(!channel&&presence.managed))return null
      const id=channel?ensureServerChannel(channel.id,channel.name):'server'
      const inserted=s.run(`INSERT INTO chat_messages(id,channelId,senderId,clientId,text,media,createdAt)
        VALUES(?,?,?,?,?,NULL,?) ON CONFLICT(senderId,clientId) DO NOTHING`,
        NATIVE_MESSAGE_PREFIX+uuid(),id,user.id,NATIVE_MESSAGE_PREFIX+eventId,text,stamp)
      return inserted.changes?id:null
    })
    if(changedChannel){
      const viewId=visibleChannel(changedChannel)
      publishChatEvent(s,viewId,viewId===GLOBAL_CHANNEL?'global':'server','message')
    }
    return {ok:true}
  })

  route('POST','/api/game/dm',async(req)=>{
    requireServer(req)
    const b=await json(req)
    const sender=s.gameUser(str(b.senderId,80))
    const recipient=s.gameUser(str(b.recipientId,80))
    permit(sender,'game.join')
    permit(sender,'chat.send')
    check(sender.id!==recipient.id,'Нельзя создать переписку с собой.')
    permit(recipient,'game.join')
    check(!blocked(s,sender.id,recipient.id),'Переписка недоступна.',403)
    const text=b.text
    check(typeof text==='string'&&text.trim().length>0&&text.trim().length<=2000&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text),
      'Слишком длинное или некорректное сообщение.')
    const key=clientId(b.clientId)
    const [a,z]=[sender.id,recipient.id].sort()
    const id='dm:'+a+':'+z
    const {message,createdChannel,insertedChanges}=s.atomic(()=>{
      const existing=s.one<ChatMessageRow>(`SELECT ${messageFields}
        FROM chat_messages m JOIN users u ON u.id=m.senderId WHERE m.senderId=? AND m.clientId=?`,sender.id,key)
      if(existing){
        check(existing.channelId===id,'Идентификатор отправки уже использован для другого чата.',409)
        return {message:existing,createdChannel:false,insertedChanges:0}
      }
      const stamp=now()
      let channelChanged=s.run(
        'INSERT INTO chat_channels(id,kind,title,ownerId,access,fullHistory,createdAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
        id,'dm',recipient.name,sender.id,'invite',1,stamp
      ).changes>0
      for(const userId of [a,z]){
        if(s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,userId,stamp).changes>0){
          channelChanged=true
        }
      }
      const messageId=uuid()
      const inserted=s.run(
        'INSERT INTO chat_messages(id,channelId,senderId,clientId,text,media,createdAt) VALUES(?,?,?,?,?,?,?)',
        messageId,id,sender.id,key,text,null,stamp
      )
      const saved=s.one<ChatMessageRow>(`SELECT ${messageFields}
        FROM chat_messages m JOIN users u ON u.id=m.senderId WHERE m.id=?`,messageId)
      check(saved,'Не удалось сохранить сообщение.',500)
      return {message:saved,createdChannel:channelChanged,insertedChanges:inserted.changes}
    })
    if(createdChannel)publishChatEvent(s,id,'dm','channel',[a,z])
    if(insertedChanges){
      publishChatEvent(s,id,'dm','message')
      notify(s,recipient.id,'chat.dm',(sender.name+': '+text).slice(0,180),{channelId:id,messageId:message.id})
    }
    return {ok:true,channelId:id,duplicate:!insertedChanges,message:messageView(message)}
  })

  route('POST','/api/chat/dm',async(req)=>{
    const me=current(req);permit(me,'game.join');permit(me,'chat.send')
    const b=await json(req),peerId=str(b.userId,80)
    check(me.id!==peerId,'Нельзя создать переписку с собой.')
    s.user(peerId);check(!blocked(s,me.id,peerId),'Переписка недоступна.',403)
    const [a,z]=[me.id,peerId].sort(),id='dm:'+a+':'+z
    const created=s.atomic(()=>{
      let changed=s.run('INSERT INTO chat_channels(id,kind,title,ownerId,access,fullHistory,createdAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',id,'dm',s.user(peerId).name,me.id,'invite',1,now()).changes>0
      for(const userId of [a,z]){
        if(s.run('INSERT INTO chat_members(channelId,userId,joinedAt) VALUES(?,?,?) ON CONFLICT(channelId,userId) DO NOTHING',id,userId,now()).changes>0)changed=true
      }
      return changed
    })
    if(created)publishChatEvent(s,id,'dm','channel',[a,z])
    const channel=s.one<Channel>('SELECT * FROM chat_channels WHERE id=?',id)!
    return {channel:{...channel,title:s.user(peerId).name},messages:messageRows(id,60,undefined,me.id)}
  })

  route('POST','/api/chat/react',async(req)=>{
    const me=current(req);permit(me,'game.join');permit(me,'chat.send')
    const b=await json(req),messageId=str(b.messageId,80),emoji=str(b.emoji,32)
    check(/^:[a-z_]+:$|^sticker\/[0-9]{1,2}$/.test(emoji),'Некорректная реакция.')
    const row=s.one<{channelId:string}>('SELECT channelId FROM chat_messages WHERE id=?',messageId)
    check(row,'Сообщение не найдено.',404)
    const channel=getChannel(me.id,visibleChannel(row.channelId))
    s.atomic(()=>{
      s.run('UPDATE chat_messages SET text=text WHERE id=?',messageId)
      const removed=s.run('DELETE FROM chat_reactions WHERE messageId=? AND userId=? AND emoji=?',messageId,me.id,emoji)
      if(!removed.changes)s.run('INSERT INTO chat_reactions(messageId,userId,emoji,createdAt) VALUES(?,?,?,?)',messageId,me.id,emoji,now())
    })
    publishChatEvent(s,channel.id,channel.kind,'reaction')
    return {reactions:s.all<{emoji:string,count:number,me:number}>(`SELECT emoji,count(*) count,
      sum(CASE WHEN userId=? THEN 1 ELSE 0 END) me FROM chat_reactions WHERE messageId=? GROUP BY emoji`,me.id,messageId)}
  })
}
