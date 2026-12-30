import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {hash,Store,type Routes} from './core'
import {broker} from './broker'

const stores:Store[]=[]
const dirs:string[]=[]
const prior=process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS
afterEach(async()=>{
  for(const store of stores.splice(0))store.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  if(prior===undefined)delete process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS
  else process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS=prior
})

function fixture(){
  process.env.MEDIA_CHAT_TRUSTED_GAME_SERVERS='play.example.test:25565'
  const dir=mkdtempSync(join(tmpdir(),'mc-broker-'))
  dirs.push(dir)
  const store=new Store({dir,origin:'https://media.example.test',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')})
  stores.push(store)
  const routes=new Map<string,(req:Request,params:Record<string,string>)=>unknown>()
  const route:Routes=(method,path,fn)=>routes.set(method+' '+path,fn)
  broker(store,route)
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','u','player','p@example.test','hash')
  store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",'u')
  store.run('INSERT INTO sessions VALUES(?,?,?,?)',hash('desktop-token'),'u','desktop',Date.now()+60_000)
  const call=(method:string,path:string,token:string,body:unknown)=>{
    const handler=routes.get(method+' '+path)
    if(!handler)throw new Error('Missing '+method+' '+path)
    return handler(new Request('https://media.example.test'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}),{})
  }
  return {store,call}
}

test('broker config exposes only validated trusted game addresses',async()=>{
  const {call}=fixture()
  const config=await call('GET','/api/broker/config','',{}) as {trustedServers:string[],networkId:string}
  expect(config.trustedServers).toEqual(['play.example.test:25565'])
  expect(config.networkId).toMatch(/^[a-f0-9]{32}$/)
})

test('broker code is bound to the trusted server and nonce and redeems once',async()=>{
  const {store,call}=fixture()
  const nonce='a'.repeat(32)
  const issued=await call('POST','/api/broker/code','desktop-token',{server:'play.example.test:25565',nonce}) as {code:string}
  await expect(call('POST','/api/broker/redeem','',{code:issued.code,server:'other.example.test:25565',nonce})).rejects.toMatchObject({status:403})
  await expect(call('POST','/api/broker/redeem','',{code:issued.code,server:'play.example.test:25565',nonce:'b'.repeat(32)})).rejects.toMatchObject({status:403})
  const redeemed=await call('POST','/api/broker/redeem','',{code:issued.code,server:'play.example.test:25565',nonce}) as {token:string}
  expect(store.one<{kind:string}>('SELECT kind FROM sessions WHERE hash=?',hash(redeemed.token))?.kind).toBe('game')
  await expect(call('POST','/api/broker/redeem','',{code:issued.code,server:'play.example.test:25565',nonce})).rejects.toMatchObject({status:403})
})

test('desktop logout revocation removes issued game sessions and pending codes',async()=>{
  const {store,call}=fixture()
  await call('POST','/api/broker/code','desktop-token',{server:'play.example.test:25565',nonce:'a'.repeat(32)})
  await call('POST','/api/broker/revoke','desktop-token',{})
  expect(store.one('SELECT hash FROM broker_codes')).toBeNull()
})
