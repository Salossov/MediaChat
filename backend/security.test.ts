import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {auth} from './auth'
import {hash,Store,type Routes} from './core'
import {newTotpSecret,totp,verifyTotp} from './security'

const rfc6238Sha1Vector='GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

test('generates a base32 secret accepted by the authenticator format',()=>{
  const secret=newTotpSecret()
  expect(secret).toMatch(/^[A-Z2-7]{32}$/)
  expect(totp(secret)).toMatch(/^\d{6}$/)
})

test('matches RFC 6238 SHA1 six digit vectors',()=>{
  expect(totp(rfc6238Sha1Vector,59000)).toBe('287082')
  expect(totp(rfc6238Sha1Vector,1111111109000)).toBe('081804')
  expect(totp(rfc6238Sha1Vector,1234567890000)).toBe('005924')
})

test('accepts a current or adjacent time step and rejects malformed or stale codes',()=>{
  const time=1700000000000,code=totp(rfc6238Sha1Vector,time)
  expect(verifyTotp(rfc6238Sha1Vector,code,time)).toBe(true)
  expect(verifyTotp(rfc6238Sha1Vector,totp(rfc6238Sha1Vector,time-30000),time)).toBe(true)
  expect(verifyTotp(rfc6238Sha1Vector,'abcdef',time)).toBe(false)
  expect(verifyTotp(rfc6238Sha1Vector,'12345',time)).toBe(false)
})

test('exposes bounded user agents only to the session owner and migrates older session records',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mediachat-security-agent-'));temporary.push(dir)
  const store=new Store({dir,origin:'http://127.0.0.1:3210',serverKey:'security-test-key',mods:'',exe:''})
  try{
    store.db.exec('CREATE TABLE security_sessions(hash TEXT PRIMARY KEY,createdAt INTEGER NOT NULL)')
    const id=crypto.randomUUID(),otherId=crypto.randomUUID(),raw='legacy-web-session',otherRaw='other-web-session'
    const passwordHash=await Bun.password.hash('AgentPassword123','argon2id')
    for(const [userId,name,email,sessionRaw] of [[id,'AgentTest','agent@example.test',raw],[otherId,'OtherTest','other-agent@example.test',otherRaw]] as const){
      store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',userId,name,email,passwordHash)
      store.run("INSERT INTO membership VALUES(?,'everyone')",userId)
      store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(sessionRaw),userId,'web',Date.now()+60000)
    }
    store.run('INSERT INTO security_sessions(hash,createdAt) VALUES(?,?)',hash(raw),Date.now())
    const handlers=new Map<string,(request:Request,params:Record<string,string>)=>unknown>()
    auth(store,(method,path,handler)=>handlers.set(method+' '+path,handler))
    const get=()=>{
      const handler=handlers.get('GET /api/security')!
      return handler(new Request('http://127.0.0.1:3210/api/security',{headers:{cookie:'mc_session='+raw}}),{}) as {sessions:Array<{id:string,userAgent:string|null}>}
    }
    expect(store.all<{name:string}>('PRAGMA table_info(security_sessions)').some(column=>column.name==='userAgent')).toBe(true)
    expect(get().sessions).toContainEqual(expect.objectContaining({id:hash(raw),userAgent:null}))
    const userAgent='B'.repeat(700)
    store.run('INSERT INTO security_sessions(hash,createdAt,userAgent) VALUES(?,?,?)',hash(otherRaw),Date.now(),userAgent.slice(0,512))
    const sessions=get().sessions
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.userAgent).toBeNull()
    store.run('INSERT INTO security_sessions(hash,createdAt,userAgent) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET userAgent=excluded.userAgent',hash(raw),Date.now(),userAgent.slice(0,512))
    expect(get().sessions[0]?.userAgent).toHaveLength(512)
    const login=handlers.get('POST /api/login')!
    const loggedIn=await login(new Request('http://127.0.0.1:3210/api/login',{method:'POST',headers:{'content-type':'application/json','user-agent':userAgent},body:JSON.stringify({email:'agent@example.test',password:'AgentPassword123'})}),{}) as Response
    expect(loggedIn.status).toBe(200)
    const loginCookie=loggedIn.headers.get('set-cookie')?.match(/mc_session=([^;]+)/)?.[1]
    expect(loginCookie).toBeTruthy()
    const security=handlers.get('GET /api/security')!(new Request('http://127.0.0.1:3210/api/security',{headers:{cookie:'mc_session='+loginCookie}}),{}) as {sessions:Array<{userAgent:string|null}>}
    expect(security.sessions.find(item=>item.userAgent!==null)?.userAgent).toHaveLength(512)
  }finally{store.db.close()}
})

const temporary:string[]=[]
afterEach(async()=>{await Bun.sleep(100);for(const path of temporary.splice(0)){try{rmSync(path,{recursive:true,force:true,maxRetries:5,retryDelay:100})}catch{}}})

test('enables TOTP and accepts a recovery code only once',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mediachat-security-'));temporary.push(dir)
  const store=new Store({dir,origin:'http://127.0.0.1:3210',serverKey:'security-test-key',mods:'',exe:''})
  try{
    const id=crypto.randomUUID(),raw='test-web-session'
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,'SecurityTest','security@example.test','unused')
    store.run("INSERT INTO membership VALUES(?,'everyone')",id)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(raw),id,'web',Date.now()+60000)
    const handlers=new Map<string,(request:Request,params:Record<string,string>)=>unknown>()
    const route:Routes=(method,path,handler)=>handlers.set(method+' '+path,handler)
    auth(store,route)
    const call=async(path:string,body:object)=>{
      const handler=handlers.get('POST '+path)
      if(!handler)throw new Error('Missing test route '+path)
      const result=await handler(new Request('http://127.0.0.1:3210'+path,{method:'POST',headers:{cookie:'mc_session='+raw,'content-type':'application/json'},body:JSON.stringify(body)}),{})
      return result instanceof Response?result:Response.json(result)
    }
    const setup=await call('/api/security/totp/setup',{})
    const {secret}=await setup.json() as {secret:string}
    const enabled=await call('/api/security/totp/enable',{code:totp(secret)})
    const {recoveryCodes}=await enabled.json() as {recoveryCodes:string[]}
    expect(recoveryCodes).toHaveLength(10)
    const rotated=await call('/api/security/recovery/rotate',{code:recoveryCodes[0]!})
    expect((await rotated.json() as {recoveryCodes:string[]}).recoveryCodes).toHaveLength(10)
    await expect(call('/api/security/recovery/rotate',{code:recoveryCodes[0]!})).rejects.toThrow('Неверный код проверки.')
    expect(store.one<{enabled:number}>('SELECT enabled FROM security_totp WHERE userId=?',id)?.enabled).toBe(1)
  }finally{store.db.close()}
})

test('issues one-time password recovery codes after web reauthentication and preserves MFA on reset',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mediachat-password-recovery-'));temporary.push(dir)
  const store=new Store({dir,origin:'http://127.0.0.1:3210',serverKey:'security-test-key',mods:'',exe:''})
  try{
    const id=crypto.randomUUID(),raw='recovery-web-session',oldPassword='OldPassword123'
    const digest=await Bun.password.hash(oldPassword,'argon2id')
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,'RecoveryTest','recovery@example.test',digest)
    store.run("INSERT INTO membership VALUES(?,'everyone')",id)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(raw),id,'web',Date.now()+60000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash('recovery-game-session'),id,'game',Date.now()+60000)
    const handlers=new Map<string,(request:Request,params:Record<string,string>)=>unknown>()
    const route:Routes=(method,path,handler)=>handlers.set(method+' '+path,handler)
    auth(store,route)
    const post=async(path:string,body:object,authenticated=true)=>{
      const handler=handlers.get('POST '+path)
      if(!handler)throw new Error('Missing test route '+path)
      const result=await handler(new Request('http://127.0.0.1:3210'+path,{method:'POST',headers:{...(authenticated?{cookie:'mc_session='+raw}:{}),'content-type':'application/json'},body:JSON.stringify(body)}),{})
      return result instanceof Response?result:Response.json(result)
    }
    const setup=await post('/api/security/totp/setup',{})
    const {secret}=await setup.json() as {secret:string}
    await post('/api/security/totp/enable',{code:totp(secret)})
    await expect(post('/api/security/password-recovery/issue',{currentPassword:oldPassword})).rejects.toThrow()
    const issued=await post('/api/security/password-recovery/issue',{currentPassword:oldPassword,code:totp(secret)})
    const {recoveryCodes}=await issued.json() as {recoveryCodes:string[]}
    expect(recoveryCodes).toHaveLength(10)
    expect(recoveryCodes[0]).toMatch(/^[A-F0-9]{5}(-[A-F0-9]{5}){3}$/)
    expect(store.one<{total:number}>('SELECT count(*) AS total FROM security_password_recovery WHERE userId=?',id)?.total).toBe(10)
    expect(store.one('SELECT codeHash FROM security_password_recovery WHERE userId=? AND codeHash=?',id,recoveryCodes[0])).toBeNull()
    const rotated=await post('/api/security/password-recovery/issue',{currentPassword:oldPassword,code:totp(secret)})
    const {recoveryCodes:nextCodes}=await rotated.json() as {recoveryCodes:string[]}
    await expect(post('/api/password/recovery/reset',{email:'recovery@example.test',code:recoveryCodes[0],password:'NewPassword123'},false)).rejects.toThrow('Неверный адрес, код восстановления или истекший код.')
    store.run('INSERT INTO security_challenges(hash,userId,expires) VALUES(?,?,?)',hash('pending-mfa-challenge'),id,Date.now()+60000)
    const reset=await post('/api/password/recovery/reset',{email:'recovery@example.test',code:nextCodes[0],password:'NewPassword123'},false)
    expect(reset.status).toBe(200)
    const user=store.one<{password:string}>('SELECT password FROM users WHERE id=?',id)!
    expect(await Bun.password.verify('NewPassword123',user.password)).toBe(true)
    expect(store.one('SELECT hash FROM sessions WHERE userId=?',id)).toBeNull()
    expect(store.one('SELECT hash FROM security_challenges WHERE userId=?',id)).toBeNull()
    expect(store.one('SELECT codeHash FROM security_password_recovery WHERE userId=?',id)).toBeNull()
    expect(store.one<{enabled:number}>('SELECT enabled FROM security_totp WHERE userId=?',id)?.enabled).toBe(1)
    await expect(post('/api/password/recovery/reset',{email:'recovery@example.test',code:nextCodes[0],password:'AnotherPassword123'},false)).rejects.toThrow('Неверный адрес, код восстановления или истекший код.')
    const login=await post('/api/login',{email:'recovery@example.test',password:'NewPassword123'},false)
    expect(await login.json()).toEqual({mfa:true})
  }finally{store.db.close()}
})

test('rate limits failed password recovery attempts per account',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mediachat-password-limit-'));temporary.push(dir)
  const store=new Store({dir,origin:'http://127.0.0.1:3210',serverKey:'security-test-key',mods:'',exe:''})
  try{
    const id=crypto.randomUUID(),passwordHash=await Bun.password.hash('OldPassword123','argon2id')
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,'LimitTest','limit@example.test',passwordHash)
    store.run("INSERT INTO membership VALUES(?,'everyone')",id)
    const handlers=new Map<string,(request:Request,params:Record<string,string>)=>unknown>()
    auth(store,(method,path,handler)=>handlers.set(method+' '+path,handler))
    const handler=handlers.get('POST /api/password/recovery/reset')!
    for(let i=0;i<5;i++)await expect(handler(new Request('http://127.0.0.1:3210/api/password/recovery/reset',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'limit@example.test',code:'wrong-code',password:'NewPassword123'})}),{})).rejects.toThrow('Неверный адрес, код восстановления или истекший код.')
    await expect(handler(new Request('http://127.0.0.1:3210/api/password/recovery/reset',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'limit@example.test',code:'wrong-code',password:'NewPassword123'})}),{})).rejects.toThrow('Слишком много попыток. Попробуйте позже.')
  }finally{store.db.close()}
})
