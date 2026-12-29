import {actor,check,json,now,ok,str,uuid,type Store,type User,type Routes} from './core'
import {notify} from './community'

const labels={ban:'Блокировка входа',mute:'Ограничение чата',warning:'Предупреждение'}

export function moderation(s:Store,route:Routes){
  function target(name:unknown){
    const row=s.one<{id:string}>('SELECT id FROM users WHERE lower(name)=lower(?)',str(name,16))
    check(row,'Игрок не найден.',404)
    return row.id
  }
  function allowed(me:User,id:string){
    const roles=s.roles()
    const rank=(user:User)=>Math.max(0,...roles.filter(r=>user.roleIds.includes(r.id)).map(r=>r.position))
    check(me.id!==id&&rank(me)>rank(s.user(id,roles)),'Нельзя применять меры к себе, равной или старшей роли.',403)
  }
  const moderator=(req:Request)=>actor(s,req,'chat.moderate')
  route('POST','/api/complaints',async req=>{
    const b=await json(req,4096),me=actor(s,req),subject=target(b.name),reason=str(b.reason,600,4)
    check(me.id!==subject,'Нельзя пожаловаться на себя.')
    return s.atomic(()=>{
      const recent=new Date(Date.now()-3600000).toISOString()
      check(s.all('SELECT id FROM complaints WHERE author=? AND createdAt>? LIMIT 8',me.id,recent).length<8,'Слишком много жалоб. Повторите позже.',429)
      check(!s.one('SELECT id FROM complaints WHERE author=? AND subject=? AND resolved IS NULL',me.id,subject),'Жалоба на этого игрока уже рассматривается.',409)
      const id=uuid()
      s.run('INSERT INTO complaints(id,author,subject,reason,createdAt) VALUES(?,?,?,?,?)',id,me.id,subject,reason,now())
      return {id}
    })
  })
  route('GET','/api/admin/moderation',req=>{
    moderator(req)
    const name=new URL(req.url).searchParams.get('name')?.trim()
    const where=name?'WHERE lower(u.name)=lower(?)':''
    const args=name?[str(name,16)]:[]
    const complaints=s.all(`SELECT c.*,u.name AS player,a.name AS reporter FROM complaints c
      JOIN users u ON u.id=c.subject JOIN users a ON a.id=c.author ${where}
      ORDER BY (c.resolved IS NULL) DESC,c.createdAt DESC LIMIT 100`,...args)
    const sanctions=s.all(`SELECT x.*,u.name AS player,a.name AS moderator,r.name AS revokedName FROM sanctions x
      JOIN users u ON u.id=x.subject JOIN users a ON a.id=x.issuedBy LEFT JOIN users r ON r.id=x.revokedBy
      ${where} ORDER BY x.createdAt DESC LIMIT 100`,...args)
    return {complaints,sanctions}
  })
  route('POST','/api/admin/moderation',async req=>{
    const b=await json(req,4096),me=moderator(req),subject=target(b.name),reason=str(b.reason,500,3)
    const kind=str(b.kind,10)
    check(kind==='ban'||kind==='mute'||kind==='warning')
    check(kind!=='ban'||me.roleIds.includes('owner'),'Только владелец может закрывать доступ к игре.',403)
    const minutes=b.minutes??0
    check(typeof minutes==='number'&&Number.isSafeInteger(minutes)&&minutes>=0&&minutes<=525600)
    const untilAt=minutes&&kind!=='warning'?new Date(Date.now()+minutes*60000).toISOString():null
    return s.atomic(()=>{
      allowed(me,subject)
      const id=uuid(),stamp=now()
      if(kind!=='warning')check(!s.one('SELECT id FROM sanctions WHERE subject=? AND kind=? AND revoked IS NULL AND (untilAt IS NULL OR untilAt>?)',subject,kind,stamp),'Ограничение уже действует.',409)
      s.run('INSERT INTO sanctions(id,subject,issuedBy,kind,reason,createdAt,untilAt) VALUES(?,?,?,?,?,?,?)',id,subject,me.id,kind,reason,stamp,untilAt)
      s.audit(me.id,'moderation.'+kind,id)
      notify(s,subject,'moderation.'+kind,labels[kind]+(untilAt?' до '+untilAt:'')+'. '+reason)
      return {id,untilAt}
    })
  })
  route('POST','/api/admin/moderation/:id/revoke',(req,{id})=>{
    const me=moderator(req)
    return s.atomic(()=>{
      const row=s.one<{subject:string,kind:string,issuedBy:string}>('SELECT subject,kind,issuedBy FROM sanctions WHERE id=?',id)
      check(row,'Запись не найдена.',404)
      allowed(me,row.subject)
      check(me.roleIds.includes('owner')||row.issuedBy===me.id&&row.kind!=='ban','Нельзя отменить чужое решение.',403)
      check(s.run('UPDATE sanctions SET revoked=?,revokedBy=? WHERE id=? AND revoked IS NULL AND (untilAt IS NULL OR untilAt>?)',now(),me.id,id,now()).changes,'Мера уже не действует.',409)
      s.audit(me.id,'moderation.revoke',id)
      notify(s,row.subject,'moderation.revoke','Мера отменена. '+labels[row.kind as keyof typeof labels])
      return ok
    })
  })
  route('POST','/api/admin/complaints/:id/resolve',async(req,{id})=>{
    const b=await json(req,4096),me=moderator(req),resolution=str(b.resolution,400,3)
    return s.atomic(()=>{
      const row=s.one<{author:string,subject:string}>('SELECT author,subject FROM complaints WHERE id=?',id)
      check(row,'Жалоба не найдена.',404)
      check(row.subject!==me.id&&row.author!==me.id,'Передайте жалобу другому модератору.',403)
      check(s.run('UPDATE complaints SET resolved=?,resolution=?,resolvedBy=? WHERE id=? AND resolved IS NULL',now(),resolution,me.id,id).changes,'Жалоба уже закрыта.',409)
      notify(s,row.author,'moderation.result','Жалоба рассмотрена. '+resolution)
      s.audit(me.id,'complaint.resolve',id)
      return ok
    })
  })
}
