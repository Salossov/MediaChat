import {actor,check,json,now,Store,str,uuid,type Routes} from './core'
import {online} from './servers'

type FriendRow={id:string,name:string}
type NoticeRow={id:string,userId:string,kind:string,text:string,createdAt:string,readAt:string|null}
type ChatNoticeTarget={channelId:string,messageId:string}
const initialized=new WeakSet<Store>()

function schema(s:Store){
  if(initialized.has(s))return
  s.db.exec(`
    CREATE TABLE IF NOT EXISTS community_friends(
      userA TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      userB TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,PRIMARY KEY(userA,userB),CHECK(userA<userB));
    CREATE TABLE IF NOT EXISTS community_requests(
      fromId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      toId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,PRIMARY KEY(fromId,toId),CHECK(fromId<>toId));
    CREATE TABLE IF NOT EXISTS community_blocks(
      fromId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      toId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,PRIMARY KEY(fromId,toId),CHECK(fromId<>toId));
    CREATE TABLE IF NOT EXISTS community_notifications(
      id TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,text TEXT NOT NULL,createdAt TEXT NOT NULL,readAt TEXT);
    CREATE INDEX IF NOT EXISTS community_notifications_user ON community_notifications(userId,createdAt DESC,id);
    CREATE TABLE IF NOT EXISTS community_notification_targets(
      id TEXT PRIMARY KEY REFERENCES community_notifications(id) ON DELETE CASCADE,
      channelId TEXT NOT NULL,messageId TEXT NOT NULL);
  `)
  initialized.add(s)
}

export function blocked(s:Store,a:string,b:string):boolean{
  if(!a||!b||a===b)return false
  schema(s)
  return Boolean(s.one('SELECT 1 FROM community_blocks WHERE (fromId=? AND toId=?) OR (fromId=? AND toId=?)',a,b,b,a))
}

export function blockedIds(s:Store,userId:string):Set<string>{
  if(!userId)return new Set()
  schema(s)
  return new Set(s.all<{id:string}>(
    'SELECT CASE WHEN fromId=? THEN toId ELSE fromId END AS id FROM community_blocks WHERE fromId=? OR toId=?',
    userId,userId,userId
  ).map(row=>row.id))
}

export function notify(s:Store,userId:string,kind:string,text:string,target?:ChatNoticeTarget):void{
  schema(s)
  const safeKind=/^[a-z][a-z0-9._-]{0,47}$/.test(kind)?kind:'community.notice'
  const id=uuid()
  s.atomic(()=>{
    s.run('INSERT INTO community_notifications(id,userId,kind,text,createdAt) VALUES(?,?,?,?,?)',id,userId,safeKind,String(text).slice(0,500),now())
    if(target)s.run('INSERT INTO community_notification_targets(id,channelId,messageId) VALUES(?,?,?)',id,target.channelId,target.messageId)
  })
}

function pair(a:string,b:string){return a<b?[a,b] as const:[b,a] as const}
function current(s:Store,req:Request){return actor(s,req)}
function isOnline(s:Store,userId:string){
  try{return online(s,userId)}
  catch(error){
    if(error instanceof Error&&/server_presence|no such table|does not exist/i.test(error.message))return false
    throw error
  }
}

export function community(s:Store,route:Routes){
  schema(s)
  route('GET','/api/community',(req)=>{
    const me=current(s,req)
    const friends=s.all<FriendRow>(`SELECT u.id,u.name FROM community_friends f JOIN users u ON u.id=case when f.userA=? then f.userB else f.userA end
      WHERE f.userA=? OR f.userB=? ORDER BY u.name COLLATE NOCASE`,me.id,me.id,me.id)
      .filter(friend=>!blocked(s,me.id,friend.id)).map(friend=>({...friend,online:isOnline(s,friend.id)}))
    const incoming=s.all<FriendRow>(`SELECT u.id,u.name FROM community_requests r JOIN users u ON u.id=r.fromId
      WHERE r.toId=? ORDER BY r.createdAt`,me.id)
    const outgoing=s.all<FriendRow>(`SELECT u.id,u.name FROM community_requests r JOIN users u ON u.id=r.toId
      WHERE r.fromId=? ORDER BY r.createdAt`,me.id)
    const blocks=s.all<FriendRow>(`SELECT u.id,u.name FROM community_blocks b JOIN users u ON u.id=b.toId WHERE b.fromId=? ORDER BY u.name COLLATE NOCASE`,me.id)
    return {friends,incoming,outgoing,blocks}
  })

  route('POST','/api/community/request',async req=>{
    const me=current(s,req),b=await json(req),nickname=str(b.nickname,16)
    const target=s.one<{id:string,name:string}>('SELECT id,name FROM users WHERE lower(name)=lower(?)',nickname)
    check(target,'Игрок с таким ником не найден.',404);check(target.id!==me.id,'Нельзя добавить себя в друзья.')
    check(!blocked(s,me.id,target.id),'Запрос недоступен.',403)
    const [a,z]=pair(me.id,target.id)
    check(!s.one('SELECT 1 FROM community_friends WHERE userA=? AND userB=?',a,z),'Вы уже друзья.')
    check(!s.one('SELECT 1 FROM community_requests WHERE fromId=? AND toId=?',target.id,me.id),'Уже есть входящий запрос. Примите его или отклоните.')
    const inserted=s.run('INSERT INTO community_requests(fromId,toId,createdAt) VALUES(?,?,?) ON CONFLICT(fromId,toId) DO NOTHING',me.id,target.id,now())
    if(inserted.changes)notify(s,target.id,'friend.request',me.name+' отправил(а) вам запрос в друзья.')
    return {ok:true}
  })

  route('POST','/api/community/accept',async req=>{
    const me=current(s,req),b=await json(req),userId=str(b.userId,80)
    const request=s.one('SELECT 1 FROM community_requests WHERE fromId=? AND toId=?',userId,me.id)
    check(request,'Запрос не найден.',404);check(!blocked(s,me.id,userId),'Запрос недоступен.',403)
    const [a,z]=pair(me.id,userId)
    s.atomic(()=>{
      s.run('DELETE FROM community_requests WHERE fromId=? AND toId=?',userId,me.id)
      s.run('INSERT INTO community_friends(userA,userB,createdAt) VALUES(?,?,?) ON CONFLICT(userA,userB) DO NOTHING',a,z,now())
      notify(s,userId,'friend.accepted',me.name+' принял(а) ваш запрос в друзья.')
    })
    return {ok:true}
  })

  route('POST','/api/community/decline',async req=>{
    const me=current(s,req),b=await json(req),userId=str(b.userId,80)
    s.run('DELETE FROM community_requests WHERE fromId=? AND toId=?',userId,me.id)
    return {ok:true}
  })

  route('POST','/api/community/remove',async req=>{
    const me=current(s,req),b=await json(req),userId=str(b.userId,80),[a,z]=pair(me.id,userId)
    s.run('DELETE FROM community_friends WHERE userA=? AND userB=?',a,z)
    return {ok:true}
  })

  route('POST','/api/community/block',async req=>{
    const me=current(s,req),b=await json(req),userId=str(b.userId,80)
    check(userId!==me.id,'Нельзя заблокировать себя.')
    s.user(userId)
    const inserted=s.run('INSERT INTO community_blocks(fromId,toId,createdAt) VALUES(?,?,?) ON CONFLICT(fromId,toId) DO NOTHING',me.id,userId,now())
    const [a,z]=pair(me.id,userId)
    s.atomic(()=>{
      s.run('DELETE FROM community_friends WHERE userA=? AND userB=?',a,z)
      s.run('DELETE FROM community_requests WHERE (fromId=? AND toId=?) OR (fromId=? AND toId=?)',me.id,userId,userId,me.id)
    })
    return {ok:true,blocked:Boolean(inserted.changes)}
  })

  route('POST','/api/community/unblock',async req=>{
    const me=current(s,req),b=await json(req),userId=str(b.userId,80)
    s.run('DELETE FROM community_blocks WHERE fromId=? AND toId=?',me.id,userId)
    return {ok:true}
  })

  route('GET','/api/notifications',(req)=>{
    const me=current(s,req),notifications=s.all<NoticeRow&Partial<ChatNoticeTarget>>(`SELECT n.id,n.userId,n.kind,n.text,n.createdAt,n.readAt,t.channelId,t.messageId FROM community_notifications n
      LEFT JOIN community_notification_targets t ON t.id=n.id WHERE n.userId=? ORDER BY n.createdAt DESC,n.id DESC LIMIT 100`,me.id)
    return {notifications,unread:notifications.filter(row=>!row.readAt).length}
  })

  route('POST','/api/notifications/read',async req=>{
    const me=current(s,req),b=await json(req),id=str(b.id,80)
    s.run('UPDATE community_notifications SET readAt=? WHERE id=? AND userId=? AND readAt IS NULL',now(),id,me.id)
    return {ok:true}
  })

  route('POST','/api/notifications/read-all',req=>{
    const me=current(s,req)
    s.run('UPDATE community_notifications SET readAt=? WHERE userId=? AND readAt IS NULL',now(),me.id)
    return {ok:true}
  })

  route('POST','/api/community/announce',async req=>{
    const me=current(s,req)
    check(me.isOwner,'Объявления может публиковать только владелец.',403)
    const b=await json(req),text=str(b.text,500)
    const users=s.all<{id:string}>('SELECT id FROM users WHERE id<>?',me.id)
    s.atomic(()=>{for(const user of users)notify(s,user.id,'admin.announcement',text)})
    return {ok:true,delivered:users.length}
  })
}
