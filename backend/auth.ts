import {randomBytes,timingSafeEqual} from 'node:crypto'
import {existsSync} from 'node:fs'
import {actor,check,cookie,hash,json,now,ok,permit,secret,session,Store,str,uuid,type Routes,type User} from './core'
import {microsoftEnabled,microsoftProfile,microsoftUrl} from './microsoft'
import {canonical,mixedProfile,onlineProfile} from './identity'
import {security} from './security'
import {validParent} from './core'

const phoneSeconds=300
function password(raw:unknown){
  check(typeof raw==='string'&&raw.length>=8&&raw.length<=128,'Пароль должен содержать от 8 до 128 символов.')
  return raw
}
function address(raw:unknown){
  const email=str(raw,254).toLowerCase()
  check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),'Проверьте адрес почты.')
  return email
}
function nick(raw:unknown){
  const name=str(raw,16,3)
  check(/^[a-zA-Z0-9_]+$/.test(name),'Используйте латинские буквы, цифры и знак подчеркивания.')
  return name
}
const mint=(s:Store,id:string,kind:string,seconds:number)=>{
  const raw=secret()
  s.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(raw),id,kind,Date.now()+seconds*1000)
  return raw
}
const days=86400
function publicUser({id,name,permissions,roleIds,look}:User){return {id,name,permissions,roleIds,look}}
export function auth(s:Store,route:Routes){
  const {origin,serverKey}=s.config
  const redirectUri=origin+'/api/microsoft/callback'
  function setCookie(name:string,value:string,seconds:number,lax=false){
    return name+'='+value+'; Path=/; HttpOnly; SameSite='+(lax?'Lax':'Strict')+'; Max-Age='+seconds+(origin.startsWith('https:')?'; Secure':'')
  }
  const securityApi=security(s,route,(id,kind,seconds)=>mint(s,id,kind,seconds),setCookie)
  const issue=(id:string,kind:string,seconds:number)=>{
    const raw=mint(s,id,kind,seconds)
    securityApi.recordSession(raw)
    return raw
  }
  function login(id:string,redirect=false){
    const pending=securityApi.microsoftLogin(id,redirect)
    if(pending)return pending
    const token=issue(id,'web',7*days)
    const headers=new Headers()
    headers.append('Set-Cookie',setCookie('mc_session',token,7*days))
    headers.append('Set-Cookie',setCookie('mc_register','',0))
    if(redirect){
      headers.set('Location','/')
      return new Response(null,{status:303,headers})
    }
    return Response.json(s.user(id),{headers})
  }
  function server(req:Request){
    const value=req.headers.get('authorization')||''
    check(serverKey&&timingSafeEqual(Buffer.from(hash(value)),Buffer.from(hash('Bearer '+serverKey))),'Нужен ключ игрового сервера.',403)
  }
  route('GET','/api/config',()=>({microsoft:microsoftEnabled(),desktop:existsSync(s.config.exe)}))
  route('POST','/api/register',async req=>{
    const b=await json(req)
    const name=nick(b.name), email=address(b.email)
    const digest=await Bun.password.hash(password(b.password),'argon2id')
    return s.atomic(()=>{
      const proof=cookie(req,'mc_register')
      const pending=proof?s.one<{minecraft:string}>('DELETE FROM registrations WHERE hash=? AND expires>? RETURNING minecraft',hash(proof),Date.now()):null
      check(!proof||pending,'Привязка истекла. Повторите вход через Microsoft.',410)
      const id=uuid(),first=!s.one('SELECT id FROM users LIMIT 1')
      s.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',id,name,email,digest,pending?.minecraft??null)
      s.run("INSERT INTO membership VALUES(?,'everyone')",id)
      if(first)s.run("INSERT INTO membership VALUES(?,'owner')",id)
      return login(id)
    })
  })
  route('POST','/api/login',async req=>{
    const b=await json(req)
    const row=s.one<{id:string,password:string}>('SELECT id,password FROM users WHERE email=?',address(b.email))
    const pass=password(b.password)
    if(!row)await Bun.password.hash(pass,'argon2id')
    check(row&&await Bun.password.verify(pass,row.password)&&s.one('SELECT id FROM users WHERE id=? AND password=?',row.id,row.password),'Неверная почта или пароль.',401)
    return login(row.id)
  })
  route('GET','/api/me',req=>s.user(session(s,req).userId))
  route('POST','/api/logout',req=>{
    const current=session(s,req)
    s.run('DELETE FROM sessions WHERE hash=?',current.hash)
    return current.kind==='web'?Response.json(ok,{headers:{'Set-Cookie':setCookie('mc_session','',0)}}):ok
  })
  route('POST','/api/security/password-recovery/issue',async req=>{
    const body=await json(req),current=session(s,req,'web')
    const row=s.one<{password:string}>('SELECT password FROM users WHERE id=?',current.userId)
    check(row&&await Bun.password.verify(password(body.currentPassword),row.password),'Неверный текущий пароль.',403)
    if(securityApi.isEnabled(current.userId))securityApi.requireCode(current.userId,str(body.code,32))
    session(s,req,'web')
    return {recoveryCodes:securityApi.issuePasswordRecovery(current.userId)}
  })
  route('POST','/api/password/recovery/reset',async req=>{
    const body=await json(req),email=address(body.email),code=str(body.code,32),next=password(body.password)
    const userId=securityApi.checkPasswordRecovery(email,code)
    check(userId,'Неверный адрес, код восстановления или истекший код.',401)
    const digest=await Bun.password.hash(next,'argon2id')
    check(securityApi.resetPassword(email,code,digest),'Неверный адрес, код восстановления или истекший код.',401)
    return ok
  })
  securityApi.routes()
  route('POST','/api/profile',async req=>{
    const b=await json(req)
    const current=session(s,req,'web')
    const user=s.user(current.userId)
    const change=b.password!==undefined||b.email!==undefined
    const name=b.name===undefined?user.name:nick(b.name)
    const email=b.email===undefined?user.email:address(b.email)
    const previous=s.one<{password:string}>('SELECT password FROM users WHERE id=?',user.id)!.password
    if(change)check(await Bun.password.verify(password(b.currentPassword),previous),'Неверный текущий пароль.',403)
    if(change&&securityApi.isEnabled(user.id))securityApi.requireCode(user.id,str(b.code,32))
    const next=b.password===undefined?previous:await Bun.password.hash(password(b.password),'argon2id')
    return s.atomic(()=>{
      session(s,req,'web')
      const result=s.run('UPDATE users SET name=?,email=?,password=? WHERE id=? AND password=? AND email=? AND name=?',name,email,next,user.id,previous,user.email,user.name)
      check(result.changes,'Данные уже изменены. Обновите страницу.',409)
      if(change){revoke(user.id,current.hash);securityApi.revokePasswordRecovery(user.id)}
      return s.user(user.id)
    })
  })
  function revoke(id:string,except:string){
    s.run('DELETE FROM sessions WHERE userId=? AND hash<>?',id,except)
    s.run('DELETE FROM devices WHERE userId=?',id)
    s.run('DELETE FROM security_challenges WHERE userId=?',id)
  }
  for(const action of ['revoke','unlink'])route('POST','/api/'+action,req=>{
    const current=session(s,req,'web')
    if(action==='unlink'){
      check(!s.one("SELECT 1 FROM identities WHERE userId=? AND kind='licensed'",current.userId),'Этот профиль уже закреплен за игровыми данными. Для отвязки нужен перенос у администратора.',409)
      s.run('UPDATE users SET minecraft=NULL WHERE id=?',current.userId)
    }
    revoke(current.userId,current.hash)
    return s.user(current.userId)
  })
  route('GET','/api/microsoft/start',req=>{
    check(microsoftEnabled(),'Приложение Microsoft не настроено.',503)
    const mode=new URL(req.url).searchParams.get('mode')
    check(mode==='login'||mode==='link')
    const link=mode==='link'?session(s,req,'web').hash:null
    const state=secret(),browser=secret(),verifier=secret()
    const url=microsoftUrl(redirectUri,state,verifier)
    s.run('INSERT INTO oauth VALUES(?,?,?,?,?)',hash(state),hash(browser),verifier,link,Date.now()+600000)
    return new Response(null,{status:303,headers:{Location:url,'Set-Cookie':setCookie('mc_oauth',browser,600,true)}})
  })
  route('GET','/api/microsoft/callback',async req=>{
    const query=new URL(req.url).searchParams
    const back=(text:string)=>Response.redirect(origin+'/?error='+encodeURIComponent(text),303)
    const row=s.one<{verifier:string,session:string|null}>('DELETE FROM oauth WHERE state=? AND browser=? AND expires>? RETURNING *',
      hash(query.get('state')||''),hash(cookie(req,'mc_oauth')||''),Date.now())
    if(!row||!query.get('code'))return back('Вход отменен или запрос устарел. Повторите вход.')
    try{
      const profile=await microsoftProfile(redirectUri,query.get('code')!,row.verifier)
      const existing=s.one<{id:string}>('SELECT id FROM users WHERE minecraft=?',profile.id)
      if(row.session){
        const owner=s.one<{userId:string}>('SELECT userId FROM sessions WHERE hash=? AND expires>?',row.session,Date.now())
        if(!owner)return back('Сеанс завершен. Повторите привязку.')
        const fixed=s.one<{profileId:string}>('SELECT profileId FROM identities WHERE userId=?',owner.userId)
        if(fixed&&fixed.profileId.replaceAll('-','')!==profile.id)return back('За профилем уже закреплены игровые данные. Сначала согласуйте перенос с администратором.')
        if(existing&&existing.id!==owner.userId)return back('Эта лицензия уже принадлежит другому профилю.')
        const updated=s.run('UPDATE users SET minecraft=? WHERE id=? AND (minecraft IS NULL OR minecraft=?)',profile.id,owner.userId,profile.id)
        if(!updated.changes)return back('Сначала отвяжите текущую лицензию.')
        return Response.redirect(origin+'/',303)
      }
      if(existing)return login(existing.id,true)
      const proof=secret()
      s.run('INSERT INTO registrations VALUES(?,?,?)',hash(proof),profile.id,Date.now()+600000)
      return new Response(null,{status:303,headers:{Location:'/?microsoft=register','Set-Cookie':setCookie('mc_register',proof,600)}})
    }catch{return back('Не удалось подтвердить лицензию Minecraft Java. Проверьте аккаунт и настройки Microsoft.')}
  })
  route('POST','/api/device/start',async req=>{
    const {kind}=await json(req)
    check(kind==='desktop'||kind==='game')
    const raw=secret(),code=randomBytes(6).toString('hex').toUpperCase()
    s.run('INSERT INTO devices(hash,code,kind,expires) VALUES(?,?,?,?)',hash(raw),code,kind,Date.now()+phoneSeconds*1000)
    return {code,secret:raw,verificationUrl:origin+'/?device='+code,expiresIn:phoneSeconds}
  })
  route('GET','/api/device/:code',(req,{code})=>{
    session(s,req,'web')
    const row=s.one('SELECT kind,code FROM devices WHERE code=? AND userId IS NULL AND expires>?',code,Date.now())
    check(row,'Запрос уже подтвержден или истек.',410)
    return row
  })
  route('POST','/api/device/:code/approve',(req,{code})=>{
    const user=actor(s,req)
    const result=s.run('UPDATE devices SET userId=? WHERE code=? AND userId IS NULL AND expires>?',user.id,code,Date.now())
    check(result.changes,'Запрос уже подтвержден или истек.',410)
    return ok
  })
  route('POST','/api/device/poll',async req=>{
    const key=hash(str((await json(req)).secret))
    return s.atomic(()=>{
      const row=s.one<{kind:string,userId:string|null}>('SELECT kind,userId FROM devices WHERE hash=? AND expires>?',key,Date.now())
      check(row,'Срок входа истек.',410)
      if(!row.userId)return {pending:true}
      s.run('DELETE FROM devices WHERE hash=?',key)
      return {token:issue(row.userId,row.kind,row.kind==='game'?days:30*days),user:s.user(row.userId)}
    })
  })
  route('POST','/api/game/begin',req=>{
    server(req)
    s.prune()
    const nonce=randomBytes(16).toString('hex')
    s.run('INSERT INTO challenges(nonce,expires) VALUES(?,?)',nonce,Date.now()+30000)
    return {nonce}
  })
  route('POST','/api/game/claim',async req=>{
    const nonce=str((await json(req)).nonce)
    const current=session(s,req,'game')
    permit(s.user(current.userId),'game.join')
    const result=s.run('UPDATE challenges SET session=? WHERE nonce=? AND session IS NULL AND expires>?',current.hash,nonce,Date.now())
    check(result.changes,'Запрос недействителен.',403)
    return ok
  })
  route('POST','/api/game/resolve',async req=>{
    server(req)
    const nonce=str((await json(req)).nonce)
    const claim=s.one<{session:string}>('DELETE FROM challenges WHERE nonce=? AND expires>? RETURNING session',nonce,Date.now())
    const game=claim?.session&&s.one<{userId:string}>('SELECT userId FROM sessions WHERE hash=? AND kind=? AND expires>?',claim.session,'game',Date.now())
    check(claim&&game,'Подтверждение входа отсутствует.',403)
    return s.atomic(()=>{
      const user=s.user(game.userId)
      permit(user,'game.join')
      const profileId=mixedProfile(s,user)
      s.run('INSERT OR REPLACE INTO admissions VALUES(?,?,?)',claim.session,profileId,Date.now()+60000)
      return {...publicUser(user),profileId}
    })
  })
  route('POST','/api/game/ticket',async req=>{
    const nonce=str((await json(req)).nonce)
    const current=session(s,req,'game')
    permit(s.user(current.userId),'game.join')
    const ticket=secret()
    s.run('INSERT INTO tickets VALUES(?,?,?,?)',hash(ticket),current.hash,nonce,Date.now()+30000)
    return {ticket}
  })
  route('POST','/api/game/verify',async req=>{
    server(req)
    const b=await json(req)
    const row=s.one<{session:string}>('DELETE FROM tickets WHERE hash=? AND nonce=? AND expires>? RETURNING session',hash(str(b.ticket)),str(b.nonce),Date.now())
    const game=row&&s.one<{userId:string}>('SELECT userId FROM sessions WHERE hash=? AND expires>?',row.session,Date.now())
    check(row&&game&&validParent(s,row.session),'Недействительный билет.',403)
    const user=s.user(game.userId)
    permit(user,'game.join')
    const profileId=canonical(b.profileId)
    check(typeof b.onlineMode==='boolean')
    return s.atomic(()=>{
      if(b.onlineMode)onlineProfile(s,user,profileId)
      else{
        const admission=s.run('DELETE FROM admissions WHERE session=? AND profileId=? AND expires>?',row.session,profileId,Date.now())
        check(admission.changes&&mixedProfile(s,user)===profileId,'Нет подтверждения раннего входа.',403)
      }
      const connectionId=uuid()
      s.run('INSERT INTO game_connections(id,session) VALUES(?,?)',connectionId,row.session)
      return {...publicUser(user),profileId,connectionId}
    })
  })
  route('POST','/api/game/refresh',async req=>{
    server(req)
    const b=await json(req,4096),id=str(b.id),connectionId=str(b.connectionId,64)
    const active=s.one<{session:string}>(`SELECT c.session FROM game_connections c JOIN sessions t ON c.session=t.hash
      WHERE c.id=? AND t.userId=? AND t.kind='game' AND t.expires>?`,connectionId,id,Date.now())
    const user=s.user(id)
    if(!active||!validParent(s,active.session))user.permissions=[]
    return publicUser(user)
  })
  route('GET','/api/game/users/:id',(req,{id})=>{server(req);return publicUser(s.user(id))})
  route('POST','/api/game/check',async req=>{
    server(req)
    const b=await json(req)
    return {allowed:s.user(str(b.id)).permissions.includes(str(b.permission))}
  })
  route('POST','/api/game/messages',async req=>{
    server(req)
    const b=await json(req)
    const user=s.user(str(b.id))
    permit(user,'game.join')
    permit(user,'chat.send')
    const text=str(b.text,4096)
    check(!text.startsWith('/'),'Команды не архивируются.')
    s.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?)',str(b.messageId),user.id,text,now())
    return ok
  })
}
