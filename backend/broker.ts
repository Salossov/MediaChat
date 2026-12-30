import {randomBytes} from 'node:crypto'
import {check,hash,json,session,Store,str,type Routes} from './core'

const lifetime=30_000
const noncePattern=/^[a-f0-9]{32,64}$/

function trustedServers(){
  return [...new Set((process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS??'').split(',')
    .map(value=>value.trim().toLowerCase()).filter(value=>/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):[1-9][0-9]{0,4}$/.test(value)))]
}

export function broker(s:Store,route:Routes){
  s.db.exec(`CREATE TABLE IF NOT EXISTS broker_codes(
    hash TEXT PRIMARY KEY, session TEXT NOT NULL, userId TEXT NOT NULL, server TEXT NOT NULL,
    nonce TEXT NOT NULL, expires INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS broker_codes_expiry ON broker_codes(expires);
  CREATE TABLE IF NOT EXISTS broker_games(
    gameSession TEXT PRIMARY KEY, desktopSession TEXT NOT NULL, userId TEXT NOT NULL, expires INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS broker_games_desktop ON broker_games(desktopSession);`)

  const servers=trustedServers()
  const networkId=hash(s.config.origin+'\n'+servers.join('\n')).slice(0,32)
  route('GET','/api/broker/config',()=>({version:1,api:s.config.origin,networkId,trustedServers:servers}))

  route('POST','/api/broker/code',async req=>{
    const current=session(s,req,'desktop')
    const body=await json(req,4096)
    const server=str(body.server,255).toLowerCase()
    const nonce=str(body.nonce,64)
    check(noncePattern.test(nonce),'Недопустимый запрос игры.')
    check(servers.includes(server),'Игровой сервер не входит в доверенную сеть.',403)
    const code=randomBytes(32).toString('base64url')
    s.run('INSERT INTO broker_codes(hash,session,userId,server,nonce,expires) VALUES(?,?,?,?,?,?)',
      hash(code),current.hash,current.userId,server,nonce,Date.now()+lifetime)
    return {code,expiresIn:lifetime/1000,networkId}
  })

  route('POST','/api/broker/redeem',async req=>{
    const body=await json(req,4096)
    const code=str(body.code,128)
    const nonce=str(body.nonce,64)
    const server=str(body.server,255).toLowerCase()
    check(noncePattern.test(nonce),'Недопустимый запрос игры.')
    check(servers.includes(server),'Игровой сервер не входит в доверенную сеть.',403)
    const row=s.atomic(()=>{
      const found=s.one<{session:string,userId:string}>('DELETE FROM broker_codes WHERE hash=? AND server=? AND nonce=? AND expires>? RETURNING session,userId',
        hash(code),server,nonce,Date.now())
      check(found,'Код входа недействителен или уже использован.',403)
      const desktop=s.one<{userId:string}>('SELECT userId FROM sessions WHERE hash=? AND kind=? AND expires>?',found.session,'desktop',Date.now())
      check(desktop&&desktop.userId===found.userId,'Сеанс приложения завершен.',401)
      check(s.gameUser(found.userId).permissions.includes('game.join'),'Недостаточно прав для входа в игру.',403)
      const token=randomBytes(32).toString('base64url')
      const gameHash=hash(token)
      const expires=Date.now()+86400_000
      s.run('INSERT INTO sessions VALUES(?,?,?,?)',gameHash,found.userId,'game',expires)
      s.run('INSERT INTO broker_games VALUES(?,?,?,?)',gameHash,found.session,found.userId,expires)
      return {token,expiresIn:86400}
    })
    return row
  })

  route('POST','/api/broker/revoke',req=>{
    const current=session(s,req,'desktop')
    s.atomic(()=>{
      s.run('DELETE FROM sessions WHERE hash IN (SELECT gameSession FROM broker_games WHERE desktopSession=?)',current.hash)
      s.run('DELETE FROM broker_games WHERE desktopSession=?',current.hash)
      s.run('DELETE FROM broker_codes WHERE session=?',current.hash)
    })
    return {ok:true}
  })
}
