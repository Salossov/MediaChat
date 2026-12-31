import {randomBytes,timingSafeEqual} from 'node:crypto'
import {existsSync} from 'node:fs'
import sharp from 'sharp'
import {actor,check,cookie,cooldownNextAt,DISPLAY_NAME_COOLDOWN_MS,hash,json,MINECRAFT_NAME_COOLDOWN_MS,now,ok,permit,Problem,secret,session,Store,str,uuid,type Routes,type User} from './core'
import {microsoftEnabled,microsoftProfile,microsoftUrl,type MinecraftProfile} from './microsoft'
import {registerMicrosoftDeviceLink} from './microsoft-device'
import {canonical,mixedProfile,onlineProfile} from './identity'
import {publishLookEvent,publishProfileEvent} from './events'
import {resolveOfficialLook} from './looks'
import {security} from './security'
import {validParent} from './core'
import {minecraftPermissions,publishMinecraftPermissions} from './minecraft-permissions'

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
function displayNick(raw:unknown){
  const name=str(raw,32,3)
  check(!/[\u00a7\p{Cf}]/u.test(name)&&!name.startsWith('@'),'Укажите отображаемый ник от 3 до 32 символов без @ в начале и символов форматирования.')
  return name
}
const MAX_AVATAR_JSON_BYTES=3_000_000
const MAX_AVATAR_INPUT_BYTES=2*1024*1024
const MAX_AVATAR_INPUT_PIXELS=4096*4096
const MAX_AVATAR_OUTPUT_BYTES=512*1024
const MAX_AVATAR_SIZE=256
const AVATAR_DATA_URL_RE=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/
function hasAvatarMagic(data:Buffer,mime:string){
  if(mime==='image/png')return data.length>=8&&data.subarray(0,8).toString('hex')==='89504e470d0a1a0a'
  if(mime==='image/jpeg')return data.length>=3&&data[0]===255&&data[1]===216&&data[2]===255
  if(mime==='image/webp')return data.length>=12&&data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP'
  return false
}
async function normalizeAvatar(raw:unknown):Promise<Buffer|null>{
  if(raw===null)return null
  check(typeof raw==='string','Ожидается изображение в формате data URL или null.')
  const match=AVATAR_DATA_URL_RE.exec(raw)
  check(match,'Поддерживаются только статические изображения PNG, JPEG и WebP.')
  const mime=match[1]!,b64=match[2]!
  check(b64.length%4===0&&Math.floor(b64.length*3/4)<=MAX_AVATAR_INPUT_BYTES,'Аватар превышает допустимый размер (2 МБ).',413)
  const data=Buffer.from(b64,'base64')
  check(data.length>0&&data.length<=MAX_AVATAR_INPUT_BYTES,'Аватар превышает допустимый размер (2 МБ).',413)
  check(hasAvatarMagic(data,mime),'Содержимое файла не соответствует формату изображения.')
  const expectedFormat=mime==='image/png'?'png':mime==='image/jpeg'?'jpeg':'webp'
  try{
    const probe=sharp(data,{limitInputPixels:MAX_AVATAR_INPUT_PIXELS,animated:true,failOn:'error'})
    const meta=await probe.metadata()
    check(meta.format===expectedFormat&&meta.width&&meta.height&&meta.width<=4096&&meta.height<=4096&&(meta.pages??1)===1)
    let out=await sharp(data,{limitInputPixels:MAX_AVATAR_INPUT_PIXELS,pages:1,failOn:'error'})
      .rotate()
      .resize(MAX_AVATAR_SIZE,MAX_AVATAR_SIZE,{fit:'inside',withoutEnlargement:true})
      .png({compressionLevel:9,palette:false})
      .toBuffer()
    if(out.length>MAX_AVATAR_OUTPUT_BYTES){
      out=await sharp(out,{limitInputPixels:MAX_AVATAR_SIZE*MAX_AVATAR_SIZE,pages:1,failOn:'error'})
        .png({compressionLevel:9,palette:true})
        .toBuffer()
    }
    check(out.length>0&&out.length<=MAX_AVATAR_OUTPUT_BYTES)
    return out
  }catch{
    check(false,'Не удалось обработать изображение аватара. Используйте статический PNG, JPEG или WebP до 4096×4096.')
  }
}
const mint=(s:Store,id:string,kind:string,seconds:number)=>{
  const raw=secret()
  s.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(raw),id,kind,Date.now()+seconds*1000)
  return raw
}
const days=86400
function publicUser({id,name,handle,minecraftName,minecraftNameLocked,minecraftNameNextAt,displayNameNextAt,chatNameStyle,avatarUrl,permissions,roleIds,look,effectiveLook}:User){
  return {id,name,handle,minecraftName,minecraftNameLocked,minecraftNameNextAt,displayNameNextAt,chatNameStyle,avatarUrl,permissions,roleIds,look,effectiveLook}
}
function gameSessionUser(s:Store,id:string){
  const {isOwner,...user}=s.gameUser(id)
  return user
}
function desktopSessionUser(s:Store,id:string){
  return s.user(id)
}
export function auth(s:Store,route:Routes){
  const {origin,serverKey}=s.config
  const redirectUri=origin+'/api/microsoft/callback'
  function setCookie(name:string,value:string,seconds:number,lax=false){
    return name+'='+value+'; Path=/; HttpOnly; SameSite='+(lax?'Lax':'Strict')+'; Max-Age='+seconds+(origin.startsWith('https:')?'; Secure':'')
  }
  const securityApi=security(s,route,(id,kind,seconds)=>mint(s,id,kind,seconds),setCookie)
  const issue=(id:string,kind:string,seconds:number,userAgent:string|null)=>{
    const raw=mint(s,id,kind,seconds)
    securityApi.recordSession(raw,userAgent)
    return raw
  }
  function login(id:string,redirect=false,userAgent:string|null=null){
    const pending=securityApi.microsoftLogin(id,redirect)
    if(pending)return pending
    const token=issue(id,'web',7*days,userAgent)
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
      const pending=proof?s.one<{minecraft:string,minecraftName:string|null}>('DELETE FROM registrations WHERE hash=? AND expires>? RETURNING minecraft,minecraftName',hash(proof),Date.now()):null
      check(!proof||pending,'Привязка истекла. Повторите вход через Microsoft.',410)
      const mcName=pending?(pending.minecraftName??name):(b.minecraftName===undefined?name:nick(b.minecraftName))
      s.run('UPDATE instance_owner_bootstrap SET initialized=initialized WHERE id=1')
      if(!pending)check(!s.one('SELECT 1 FROM users WHERE lower(coalesce(minecraftName,name))=lower(?)',mcName),'Этот ник Minecraft уже занят.',409)
      const id=uuid(),bootstrap=s.run('UPDATE instance_owner_bootstrap SET initialized=1 WHERE id=1 AND initialized=0').changes
      const first=bootstrap&&!s.one('SELECT 1 FROM users LIMIT 1')
      s.run('INSERT INTO users(id,name,email,password,minecraft,minecraftName) VALUES(?,?,?,?,?,?)',id,name,email,digest,pending?.minecraft??null,mcName)
      s.accountHandle(id,name)
      s.run("INSERT INTO membership VALUES(?,'everyone')",id)
      if(first)s.run('INSERT INTO instance_owners(userId,createdAt) VALUES(?,?)',id,now())
      return login(id,false,req.headers.get('user-agent'))
    })
  })
  route('POST','/api/login',async req=>{
    const b=await json(req)
    const row=s.one<{id:string,password:string}>('SELECT id,password FROM users WHERE email=?',address(b.email))
    const pass=password(b.password)
    if(!row)await Bun.password.hash(pass,'argon2id')
    check(row&&await Bun.password.verify(pass,row.password)&&s.one('SELECT id FROM users WHERE id=? AND password=?',row.id,row.password),'Неверная почта или пароль.',401)
    return login(row.id,false,req.headers.get('user-agent'))
  })
  route('GET','/api/me',req=>{
    const {userId,kind}=session(s,req)
    if(kind==='game')return gameSessionUser(s,userId)
    return kind==='desktop'?desktopSessionUser(s,userId):s.user(userId)
  })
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
    const name=b.name===undefined?user.name:displayNick(b.name)
    const email=b.email===undefined?user.email:address(b.email)
    const requestedMc=b.minecraftName===undefined?undefined:nick(b.minecraftName)
    const previous=s.one<{password:string}>('SELECT password FROM users WHERE id=?',user.id)!.password
    if(change)check(await Bun.password.verify(password(b.currentPassword),previous),'Неверный текущий пароль.',403)
    if(change&&securityApi.isEnabled(user.id))securityApi.requireCode(user.id,str(b.code,32))
    const next=b.password===undefined?previous:await Bun.password.hash(password(b.password),'argon2id')
    const {updated,profileChanged}=s.atomic(()=>{
      session(s,req,'web')
      if(requestedMc!==undefined)s.run('UPDATE instance_owner_bootstrap SET initialized=initialized WHERE id=1')
      s.run('UPDATE users SET minecraftName=minecraftName WHERE id=?',user.id)
      const state=s.one<{
        name:string,email:string,password:string,minecraft:string|null,
        minecraftName:string|null,minecraftNameChangedAt:string|null,displayNameChangedAt:string|null
      }>('SELECT name,email,password,minecraft,minecraftName,minecraftNameChangedAt,displayNameChangedAt FROM users WHERE id=?',user.id)
      check(state&&state.password===previous&&state.email===user.email&&state.name===user.name,'Данные уже изменены. Обновите страницу.',409)
      const currentMc=state.minecraftName??state.name
      const nextMc=requestedMc===undefined?currentMc:requestedMc
      const atMs=Date.now(),stamp=new Date(atMs).toISOString()
      let nextDisplayChangedAt=state.displayNameChangedAt
      let nextMcChangedAt=state.minecraftNameChangedAt
      const nameChanged=name!==state.name
      const mcChanged=nextMc!==currentMc
      if(nameChanged){
        const nextAllowed=cooldownNextAt(state.displayNameChangedAt,DISPLAY_NAME_COOLDOWN_MS,atMs)
        check(!nextAllowed,'Отображаемый ник можно менять не чаще одного раза в 15 минут. Следующая смена: '+nextAllowed,429)
        check(!s.one('SELECT 1 FROM users WHERE id<>? AND lower(name)=lower(?)',user.id,name),'Этот отображаемый ник уже занят.',409)
        nextDisplayChangedAt=stamp
      }
      if(mcChanged){
        check(state.minecraft===null,'Ник Minecraft привязан к лицензии Microsoft и меняется только в официальном профиле.',403)
        const nextAllowed=cooldownNextAt(state.minecraftNameChangedAt,MINECRAFT_NAME_COOLDOWN_MS,atMs)
        check(!nextAllowed,'Ник Minecraft можно менять не чаще одного раза в 7 дней. Следующая смена: '+nextAllowed,429)
        check(!s.one('SELECT 1 FROM users WHERE id<>? AND lower(coalesce(minecraftName,name))=lower(?)',user.id,nextMc),'Этот ник Minecraft уже занят.',409)
        nextMcChangedAt=stamp
      }
      const result=s.run(
        `UPDATE users SET name=?,email=?,password=?,minecraftName=?,minecraftNameChangedAt=?,displayNameChangedAt=?
         WHERE id=? AND password=? AND email=? AND name=? AND coalesce(minecraftName,name)=? AND coalesce(minecraft,'')=?`,
        name,email,next,nextMc,nextMcChangedAt,nextDisplayChangedAt,
        user.id,state.password,state.email,state.name,currentMc,state.minecraft??''
      )
      check(result.changes,'Данные уже изменены. Обновите страницу.',409)
      if(change){revoke(user.id,current.hash);securityApi.revokePasswordRecovery(user.id)}
      return {updated:s.user(user.id),profileChanged:nameChanged||mcChanged}
    })
    if(profileChanged)publishProfileEvent(s,user.id)
    return updated
  })
  route('POST','/api/profile/avatar',async req=>{
    const current=session(s,req,'web')
    const b=await json(req,MAX_AVATAR_JSON_BYTES)
    check(b.data!==undefined&&(b.data===null||typeof b.data==='string'),'Укажите поле data (строка data URL или null).')
    const avatar=await normalizeAvatar(b.data)
    const updated=s.atomic(()=>{
      session(s,req,'web')
      s.run('UPDATE users SET avatar=?,avatarRevision=avatarRevision+1 WHERE id=?',avatar,current.userId)
      return s.user(current.userId)
    })
    publishProfileEvent(s,current.userId)
    return updated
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
      s.run('UPDATE users SET minecraft=NULL,officialSkinValue=NULL,officialSkinSignature=NULL,officialSkinAt=NULL,officialSkin=NULL,officialCape=NULL,officialWings=NULL,officialThin=0,revision=revision+1 WHERE id=?',current.userId)
      publishLookEvent(s,current.userId)
    }
    revoke(current.userId,current.hash)
    return s.user(current.userId)
  })
  async function linkMicrosoft(sessionHash:string,profile:MinecraftProfile){
    const {userId,minecraftChanged,minecraftNameChanged,prevRevision}=s.atomic(()=>{
      const owner=s.one<{userId:string}>("SELECT userId FROM sessions WHERE hash=? AND kind='web' AND expires>?",sessionHash,Date.now())
      check(owner,'Сеанс завершен. Повторите привязку.',401)
      const fixed=s.one<{profileId:string}>('SELECT profileId FROM identities WHERE userId=?',owner.userId)
      check(!fixed||fixed.profileId.replaceAll('-','')===profile.id,'За профилем уже закреплены игровые данные. Сначала согласуйте перенос с администратором.',409)
      const existing=s.one<{id:string}>('SELECT id FROM users WHERE minecraft=?',profile.id)
      check(!existing||existing.id===owner.userId,'Эта лицензия уже принадлежит другому профилю.',409)
      const previous=s.one<{minecraft:string|null,minecraftName:string|null,revision:number}>('SELECT minecraft,minecraftName,revision FROM users WHERE id=?',owner.userId)
      check(!previous?.minecraft||previous.minecraft===profile.id,'Сначала отвяжите текущую лицензию.',409)
      const minecraftChanged=previous?.minecraft!==profile.id
      const minecraftNameChanged=previous?.minecraftName!==profile.name
      const updated=minecraftChanged
        ?s.run('UPDATE users SET minecraft=?,minecraftName=?,officialSkinValue=NULL,officialSkinSignature=NULL,officialSkinAt=NULL,officialSkin=NULL,officialCape=NULL,officialWings=NULL,officialThin=0,revision=revision+1 WHERE id=? AND minecraft IS NULL',profile.id,profile.name,owner.userId)
        :s.run('UPDATE users SET minecraftName=? WHERE id=? AND minecraft=?',profile.name,owner.userId,profile.id)
      check(updated.changes,'Состояние привязки изменилось. Повторите вход.',409)
      const nextRevision=Number(s.one<{revision:number}>('SELECT revision FROM users WHERE id=?',owner.userId)?.revision??0)
      return {userId:owner.userId,minecraftChanged,minecraftNameChanged,prevRevision:nextRevision}
    })
    await resolveOfficialLook(s,userId,true)
    const afterRevision=Number(s.one<{revision:number}>('SELECT revision FROM users WHERE id=?',userId)?.revision??0)
    if(afterRevision===prevRevision){
      if(minecraftChanged)publishLookEvent(s,userId)
      else if(minecraftNameChanged)publishProfileEvent(s,userId)
    }
    return s.user(userId)
  }
  registerMicrosoftDeviceLink(s,route,linkMicrosoft)

  route('GET','/api/microsoft/start',req=>{
    check(microsoftEnabled(),'Приложение Microsoft не настроено.',503)
    const mode=new URL(req.url).searchParams.get('mode')
    check(mode==='login'||mode==='link')
    const link=mode==='link'?session(s,req,'web').hash:null
    const state=secret(),browser=secret(),verifier=secret()
    const url=microsoftUrl(redirectUri,state,verifier,mode==='link')
    s.run('INSERT INTO oauth VALUES(?,?,?,?,?)',hash(state),hash(browser),verifier,link,Date.now()+600000)
    return new Response(null,{status:303,headers:{Location:url,'Set-Cookie':setCookie('mc_oauth',browser,600,true)}})
  })
  route('GET','/api/microsoft/callback',async req=>{
    const query=new URL(req.url).searchParams
    const back=(text:string)=>Response.redirect(origin+'/?error='+encodeURIComponent(text),303)
    const row=s.one<{verifier:string,session:string|null}>('DELETE FROM oauth WHERE state=? AND browser=? AND expires>? RETURNING *',
      hash(query.get('state')||''),hash(cookie(req,'mc_oauth')||''),Date.now())
    if(!row)return back('Запрос Microsoft устарел или открыт в другом браузере. Начните вход заново.')
    const providerError=query.get('error'), code=query.get('code')
    if(providerError==='access_denied')return back('Вход Microsoft отменен или доступ не разрешен. При повторном входе подтвердите доступ к Xbox Live.')
    if(providerError==='server_error'||providerError==='temporarily_unavailable'){
      return back('Microsoft не смог завершить вход. Повторите попытку позже в том же браузере.')
    }
    if(providerError||!code)return back('Microsoft не выдал код авторизации. Начните вход заново и проверьте выбранный аккаунт.')
    try{
      const profile=await microsoftProfile(redirectUri,code,row.verifier)
      if(row.session){
        await linkMicrosoft(row.session,profile)
        return Response.redirect(origin+'/',303)
      }
      const existing=s.one<{id:string}>('SELECT id FROM users WHERE minecraft=?',profile.id)
      if(existing){
        const nameChanged=s.run("UPDATE users SET minecraftName=? WHERE id=? AND minecraft=? AND coalesce(minecraftName,'')<>?",profile.name,existing.id,profile.id,profile.name).changes>0
        const prevRev=Number(s.one<{revision:number}>('SELECT revision FROM users WHERE id=?',existing.id)?.revision??0)
        await resolveOfficialLook(s,existing.id,false)
        const afterRev=Number(s.one<{revision:number}>('SELECT revision FROM users WHERE id=?',existing.id)?.revision??0)
        if(nameChanged&&afterRev===prevRev)publishProfileEvent(s,existing.id)
        return login(existing.id,true,req.headers.get('user-agent'))
      }
      const proof=secret()
      s.run('INSERT INTO registrations(hash,minecraft,minecraftName,expires) VALUES(?,?,?,?)',hash(proof),profile.id,profile.name,Date.now()+600000)
      return new Response(null,{status:303,headers:{Location:'/?microsoft=register','Set-Cookie':setCookie('mc_register',proof,600)}})
    }catch(error){return back(error instanceof Problem?error.message:'Не удалось подтвердить лицензию Minecraft Java. Проверьте аккаунт и настройки Microsoft.')}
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
      const game=row.kind==='game'
      return {token:issue(row.userId,row.kind,game?days:30*days,null),
        user:game?gameSessionUser(s,row.userId):desktopSessionUser(s,row.userId)}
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
    permit(s.gameUser(current.userId),'game.join')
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
    const resolved=s.atomic(()=>{
      const user=s.gameUser(game.userId)
      permit(user,'game.join')
      const profileId=mixedProfile(s,user)
      s.run('INSERT OR REPLACE INTO admissions VALUES(?,?,?)',claim.session,profileId,Date.now()+60000)
      return {payload:{...publicUser(user),profileId},userId:user.id}
    })
    const official=await resolveOfficialLook(s,resolved.userId,false)
    return official?{...resolved.payload,official}:resolved.payload
  })
  route('POST','/api/game/ticket',async req=>{
    const nonce=str((await json(req)).nonce)
    const current=session(s,req,'game')
    permit(s.gameUser(current.userId),'game.join')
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
    const user=s.gameUser(game.userId)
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
      return {...publicUser(user),profileId,connectionId,minecraftPermissions:minecraftPermissions(s,user)}
    })
  })
  route('POST','/api/game/refresh',async req=>{
    server(req)
    const b=await json(req,4096),id=str(b.id),connectionId=str(b.connectionId,64)
    const active=s.one<{session:string}>(`SELECT c.session FROM game_connections c JOIN sessions t ON c.session=t.hash
      WHERE c.id=? AND t.userId=? AND t.kind='game' AND t.expires>?`,connectionId,id,Date.now())
    const user=s.gameUser(id)
    if(!active||!validParent(s,active.session))user.permissions=[]
    return {...publicUser(user),minecraftPermissions:minecraftPermissions(s,user)}
  })
  route('POST','/api/game/permissions/nodes',async req=>{
    server(req)
    const {nodes}=await json(req,768000)
    publishMinecraftPermissions(s,nodes)
    return ok
  })
  route('GET','/api/game/users/:id',(req,{id})=>{server(req);return publicUser(s.gameUser(id))})
  route('POST','/api/game/check',async req=>{
    server(req)
    const b=await json(req)
    return {allowed:s.gameUser(str(b.id)).permissions.includes(str(b.permission))}
  })
}
