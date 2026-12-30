import {createCipheriv,createDecipheriv,createHmac,randomBytes,randomInt,createHash,timingSafeEqual} from 'node:crypto'
import {check,hash,json,ok,Problem,secret,session,Store,type Routes} from './core'

const windowMs=5*60*1000
const b32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const keyFor=(key:string)=>createHash('sha256').update(key).digest()
function encode32(bytes:Uint8Array){
  let bits=0,value=0,out=''
  for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=b32[(value>>>(bits-=5))&31]}}
  if(bits)out+=b32[(value<<(5-bits))&31]
  return out
}
function decode32(text:string){
  let bits=0,value=0
  const out:number[]=[]
  for(const char of text.toUpperCase().replace(/=+$/,'')){const digit=b32.indexOf(char);check(digit>=0,'Ключ проверки некорректен.');value=(value<<5)|digit;bits+=5;if(bits>=8)out.push((value>>>(bits-=8))&255)}
  return Buffer.from(out)
}
export function newTotpSecret(){return encode32(randomBytes(20))}
export function totp(secret:string,time=Date.now(),step=30){
  const counter=BigInt(Math.floor(time/(step*1000))),buf=Buffer.alloc(8);buf.writeBigUInt64BE(counter)
  const digest=createHmac('sha1',decode32(secret)).update(buf).digest(),offset=digest[digest.length-1]!&15
  const value=(digest.readUInt32BE(offset)&0x7fffffff)%1000000
  return String(value).padStart(6,'0')
}
export function verifyTotp(secret:string,code:string,time=Date.now()){
  if(!/^\d{6}$/.test(code))return false
  const actual=Buffer.from(code)
  for(const drift of [-1,0,1]){const expected=Buffer.from(totp(secret,time+drift*30000));if(timingSafeEqual(actual,expected))return true}
  return false
}
function encrypt(key:string,value:string){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',keyFor(key),iv),body=Buffer.concat([cipher.update(value),cipher.final()])
  return [iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),body.toString('base64url')].join('.')
}
function decrypt(key:string,value:string){
  const [iv,tag,body]=value.split('.');check(iv&&tag&&body,'Не удалось прочитать ключ двухфакторной защиты.',500)
  const decipher=createDecipheriv('aes-256-gcm',keyFor(key),Buffer.from(iv,'base64url'));decipher.setAuthTag(Buffer.from(tag,'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(body,'base64url')),decipher.final()]).toString()
}
function codes(){return Array.from({length:10},()=>randomBytes(5).toString('hex').toUpperCase())}
function digestCode(code:string){return hash(code.replaceAll('-','').toUpperCase())}
function passwordCodes(){return Array.from({length:10},()=>randomBytes(10).toString('hex').toUpperCase().match(/.{1,5}/g)!.join('-'))}
export function security(s:Store,route:Routes,mint:(id:string,kind:string,seconds:number)=>string,setCookie:(name:string,value:string,seconds:number,lax?:boolean)=>string){
  s.db.exec(`CREATE TABLE IF NOT EXISTS security_totp(userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,secret TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS security_recovery(userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,codeHash TEXT NOT NULL,PRIMARY KEY(userId,codeHash));
    CREATE TABLE IF NOT EXISTS security_pending(userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,secret TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS security_challenges(hash TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS securityChallengeExpiry ON security_challenges(expires);
    CREATE TABLE IF NOT EXISTS security_sessions(hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,createdAt INTEGER NOT NULL,userAgent TEXT);
    CREATE TABLE IF NOT EXISTS security_password_recovery(userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,codeHash TEXT NOT NULL,PRIMARY KEY(userId,codeHash));
    CREATE TABLE IF NOT EXISTS security_password_limits(emailHash TEXT PRIMARY KEY,failures INTEGER NOT NULL,windowStarted INTEGER NOT NULL,blockedUntil INTEGER NOT NULL);`)
  const sessionColumns=s.all<{name:string}>("PRAGMA table_info(security_sessions)").map(column=>column.name)
  if(!sessionColumns.includes('userAgent'))s.db.exec('ALTER TABLE security_sessions ADD COLUMN userAgent TEXT')
  const configKey=s.config.serverKey
  function userTotp(id:string){return s.one<{secret:string,enabled:number}>('SELECT secret,enabled FROM security_totp WHERE userId=?',id)}
  function challenge(req:Request){
    const raw=req.headers.get('cookie')?.split(';').map(v=>v.trim()).find(v=>v.startsWith('mc_mfa='))?.slice(7)||''
    const row=raw&&s.one<{hash:string,userId:string}>('SELECT hash,userId FROM security_challenges WHERE hash=? AND expires>?',hash(raw),Date.now())
    check(row,'Проверка входа истекла. Войдите снова.',401)
    return {raw,...row}
  }
  function requireCode(id:string,code:string){
    const setting=userTotp(id);check(setting?.enabled,'Двухфакторная защита не включена.',409)
    const totpSecret=decrypt(configKey,setting.secret)
    if(verifyTotp(totpSecret,code))return
    const consumed=s.run('DELETE FROM security_recovery WHERE userId=? AND codeHash=?',id,digestCode(code))
    check(consumed.changes,'Неверный код проверки.',401)
  }
  function issuePasswordRecovery(id:string){
    const recovery=passwordCodes()
    s.atomic(()=>{
      s.run('DELETE FROM security_password_recovery WHERE userId=?',id)
      for(const code of recovery)s.run('INSERT INTO security_password_recovery(userId,codeHash) VALUES(?,?)',id,digestCode(code))
    })
    return recovery
  }
  function revokePasswordRecovery(id:string){s.run('DELETE FROM security_password_recovery WHERE userId=?',id)}
  function passwordRecoveryAllowed(email:string){
    const key=hash(email.toLowerCase()),current=Date.now()
    const limit=s.one<{failures:number,windowStarted:number,blockedUntil:number}>('SELECT failures,windowStarted,blockedUntil FROM security_password_limits WHERE emailHash=?',key)
    if(limit&&limit.blockedUntil>current)throw new Problem(429,'Слишком много попыток. Попробуйте позже.')
    return key
  }
  function checkPasswordRecovery(email:string,code:string){
    const key=passwordRecoveryAllowed(email)
    const user=s.one<{id:string}>('SELECT users.id FROM users JOIN security_password_recovery r ON r.userId=users.id WHERE users.email=? AND r.codeHash=?',email,digestCode(code))
    if(user)return user.id
    if(s.one('SELECT id FROM users WHERE email=?',email))s.atomic(()=>{
      const current=Date.now(),limit=s.one<{failures:number,windowStarted:number}>('SELECT failures,windowStarted FROM security_password_limits WHERE emailHash=?',key)
      const failures=(limit&&current-limit.windowStarted<15*60*1000?limit.failures:0)+1
      const blockedUntil=failures>=5?current+15*60*1000:0
      s.run('INSERT INTO security_password_limits(emailHash,failures,windowStarted,blockedUntil) VALUES(?,?,?,?) ON CONFLICT(emailHash) DO UPDATE SET failures=excluded.failures,windowStarted=excluded.windowStarted,blockedUntil=excluded.blockedUntil',key,blockedUntil?0:failures,current,blockedUntil)
    })
    return null
  }
  function resetPassword(email:string,code:string,digest:string){
    const key=passwordRecoveryAllowed(email),codeHash=digestCode(code)
    return s.atomic(()=>{
      const user=s.one<{id:string}>('SELECT users.id FROM users JOIN security_password_recovery r ON r.userId=users.id WHERE users.email=? AND r.codeHash=?',email,codeHash)
      if(!user)return false
      const consumed=s.run('DELETE FROM security_password_recovery WHERE userId=? AND codeHash=?',user.id,codeHash)
      if(!consumed.changes)return false
      s.run('DELETE FROM security_password_recovery WHERE userId=?',user.id)
      s.run('UPDATE users SET password=? WHERE id=?',digest,user.id)
      s.run('DELETE FROM sessions WHERE userId=?',user.id)
      s.run('DELETE FROM security_challenges WHERE userId=?',user.id)
      s.run('DELETE FROM devices WHERE userId=?',user.id)
      s.run('DELETE FROM oauth WHERE session IN (SELECT hash FROM sessions WHERE userId=?)',user.id)
      s.run('DELETE FROM security_password_limits WHERE emailHash=?',key)
      return true
    })
  }
  function challengeLogin(id:string,redirect=false){
    const token=secret();s.run('INSERT INTO security_challenges(hash,userId,expires) VALUES(?,?,?)',hash(token),id,Date.now()+windowMs)
    const headers=new Headers({'Set-Cookie':setCookie('mc_mfa',token,300,true)})
    if(redirect){headers.set('Location','/?mfa=1');return new Response(null,{status:303,headers})}
    return Response.json({mfa:true},{headers})
  }
  function finishChallenge(req:Request,code:string){
    const row=challenge(req)
    let token:string
    try{
      token=s.atomic(()=>{
        const fresh=s.one<{hash:string,userId:string}>('SELECT hash,userId FROM security_challenges WHERE hash=? AND expires>?',row.hash,Date.now())
        check(fresh,'Проверка входа истекла. Войдите снова.',401)
        requireCode(fresh.userId,code)
        const consumed=s.run('DELETE FROM security_challenges WHERE hash=?',fresh.hash)
        check(consumed.changes,'Проверка входа уже завершена.',401)
        const issued=mint(fresh.userId,'web',7*86400)
        const userAgent=req.headers.get('user-agent')?.slice(0,512)??null
        s.run('INSERT INTO security_sessions(hash,createdAt,userAgent) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET createdAt=excluded.createdAt,userAgent=excluded.userAgent',hash(issued),Date.now(),userAgent)
        return issued
      })
    }catch(error){
      const attempts=s.run('UPDATE security_challenges SET attempts=attempts+1 WHERE hash=? AND attempts<4',row.hash)
      if(!attempts.changes)s.run('DELETE FROM security_challenges WHERE hash=?',row.hash)
      throw error
    }
    const headers=new Headers()
    headers.append('Set-Cookie',setCookie('mc_session',token,7*86400))
    headers.append('Set-Cookie',setCookie('mc_mfa','',0,true))
    return Response.json(s.user(row.userId),{headers})
  }
  return {
    challengeLogin,
    microsoftLogin(id:string,redirect=false){return userTotp(id)?.enabled?challengeLogin(id,redirect):null},
    isEnabled(id:string){return !!userTotp(id)?.enabled},
    requireCode,
    issuePasswordRecovery,
    revokePasswordRecovery,
    checkPasswordRecovery,
    resetPassword,
    recordSession(raw:string,userAgent:string|null=null){
      const boundedUserAgent=userAgent?.slice(0,512)??null
      s.run('INSERT INTO security_sessions(hash,createdAt,userAgent) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET createdAt=excluded.createdAt,userAgent=excluded.userAgent',hash(raw),Date.now(),boundedUserAgent)
    },
    routes(){
      route('POST','/api/mfa/verify',async req=>finishChallenge(req,String((await json(req)).code??'')))
      route('GET','/api/security',req=>{
        const current=session(s,req,'web'),setting=userTotp(current.userId)
        const devices=s.all<{hash:string,kind:string,expires:number,createdAt:number|null,userAgent:string|null}>('SELECT sessions.hash,sessions.kind,sessions.expires,security_sessions.createdAt,security_sessions.userAgent FROM sessions LEFT JOIN security_sessions ON security_sessions.hash=sessions.hash WHERE sessions.userId=? AND sessions.expires>? ORDER BY security_sessions.createdAt DESC',current.userId,Date.now())
        return {enabled:!!setting?.enabled,recoveryCount:s.one<{total:number}>('SELECT count(*) AS total FROM security_recovery WHERE userId=?',current.userId)?.total??0,
          passwordRecoveryCount:s.one<{total:number}>('SELECT count(*) AS total FROM security_password_recovery WHERE userId=?',current.userId)?.total??0,
          sessions:devices.map(item=>({id:item.hash,current:item.hash===current.hash,kind:item.kind,expires:item.expires,createdAt:item.createdAt,userAgent:item.userAgent}))}
      })
      route('POST','/api/security/totp/setup',req=>{
        const current=session(s,req,'web');check(configKey,'Настройка защиты недоступна без ключа сервера.',503);check(!userTotp(current.userId)?.enabled,'Сначала отключите текущую двухфакторную защиту.',409)
        const value=newTotpSecret();s.run('INSERT INTO security_pending(userId,secret,expires) VALUES(?,?,?) ON CONFLICT(userId) DO UPDATE SET secret=excluded.secret,expires=excluded.expires',current.userId,encrypt(configKey,value),Date.now()+600000)
        const user=s.user(current.userId)
        return {secret:value,uri:'otpauth://totp/'+encodeURIComponent('MediaChat:'+user.email)+'?secret='+value+'&issuer=MediaChat&algorithm=SHA1&digits=6&period=30'}
      })
      route('POST','/api/security/totp/enable',async req=>{
        const current=session(s,req,'web'),body=await json(req),pending=s.one<{secret:string,expires:number}>('SELECT secret,expires FROM security_pending WHERE userId=?',current.userId)
        check(pending&&pending.expires>Date.now(),'Срок настройки истек. Начните снова.',410)
        check(verifyTotp(decrypt(configKey,pending.secret),String(body.code??'')),'Неверный код проверки.',401)
        const recovery=codes()
        s.atomic(()=>{
          s.run('INSERT INTO security_totp(userId,secret,enabled) VALUES(?,?,1) ON CONFLICT(userId) DO UPDATE SET secret=excluded.secret,enabled=1',current.userId,pending.secret)
          s.run('DELETE FROM security_pending WHERE userId=?',current.userId)
          s.run('DELETE FROM security_recovery WHERE userId=?',current.userId)
          for(const code of recovery)s.run('INSERT INTO security_recovery(userId,codeHash) VALUES(?,?)',current.userId,digestCode(code))
        })
        return {recoveryCodes:recovery}
      })
      route('POST','/api/security/totp/disable',async req=>{
        const current=session(s,req,'web'),body=await json(req);requireCode(current.userId,String(body.code??''))
        s.run('DELETE FROM security_totp WHERE userId=?',current.userId);s.run('DELETE FROM security_recovery WHERE userId=?',current.userId)
        return ok
      })
      route('POST','/api/security/recovery/rotate',async req=>{
        const current=session(s,req,'web'),body=await json(req);requireCode(current.userId,String(body.code??''))
        const recovery=codes();s.atomic(()=>{s.run('DELETE FROM security_recovery WHERE userId=?',current.userId);for(const code of recovery)s.run('INSERT INTO security_recovery(userId,codeHash) VALUES(?,?)',current.userId,digestCode(code))})
        return {recoveryCodes:recovery}
      })
      route('POST','/api/security/sessions/:id/revoke',(req,{id})=>{
        const current=session(s,req,'web');check(id!==current.hash,'Текущий сеанс завершите кнопкой выхода.',409)
        const result=s.run('DELETE FROM sessions WHERE hash=? AND userId=?',id,current.userId);check(result.changes,'Сеанс уже завершен.',404);return ok
      })
    }
  }
}
