import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {hash,Store,type Routes} from './core'
import {community} from './community'
import {metrics} from './metrics'

const stores:Store[]=[]
const dirs:string[]=[]
afterEach(async()=>{for(const store of stores.splice(0))store.db.close();Bun.gc(true);await Bun.sleep(100);for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150})})
function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'mc-metrics-'));dirs.push(dir)
  const store=new Store({dir,origin:'https://media.example.test',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')});stores.push(store)
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','owner','owner','owner@example.test','hash')
  store.run("INSERT INTO membership(userId,roleId) VALUES(?,'owner')",'owner')
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','player','player','player@example.test','hash')
  store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",'player')
  for(const [key,user,kind] of [['owner-token','owner','web'],['game-token','player','game'],['desktop-token','player','desktop']] as const)
    store.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(key),user,kind,Date.now()+60000)
  const routes=new Map<string,(req:Request,params:Record<string,string>)=>unknown>()
  const route:Routes=(method,path,fn)=>routes.set(method+' '+path,fn);community(store,route);metrics(store,route)
  const call=(method:string,path:string,token:string,body:unknown={})=>{
    const handler=routes.get(method+' '+path);if(!handler)throw new Error('Missing '+method+' '+path)
    const headers=new Headers({'Content-Type':'application/json'})
    if(token==='owner-token')headers.set('Cookie','mc_session='+token);else headers.set('Authorization','Bearer '+token)
    return handler(new Request('https://media.example.test'+path,{method,headers,body:method==='GET'?undefined:JSON.stringify(body)}),{})
  }
  return {store,call}
}
test('only owner can change policy and game sample is validated and aggregated',async()=>{
  const {call}=fixture()
  await expect(call('POST','/api/metrics/policy','game-token',{enabled:true,intervalSeconds:30,retentionDays:14})).rejects.toMatchObject({status:403})
  expect(()=>{call('GET','/api/metrics/config','owner-token')}).toThrow(expect.objectContaining({status:403}))
  await call('POST','/api/metrics/policy','owner-token',{enabled:true,intervalSeconds:30,retentionDays:14})
  expect(await call('GET','/api/metrics/config','game-token')).toEqual({enabled:true,intervalSeconds:30})
  expect(await call('GET','/api/metrics/config','desktop-token')).toEqual({enabled:true,intervalSeconds:30})
  const session='11111111-1111-4111-8111-111111111111'
  await call('POST','/api/metrics/sample','game-token',{version:'pack-1.2',session,values:{fps:60,frameMs:16.7,pingMs:22,cpuPercent:18.5,jvmUsedMb:512},errors:['mixin','mixin','/private/path']})
  await expect(call('POST','/api/metrics/sample','desktop-token',{version:'pack-1.2',session:'22222222-2222-4222-8222-222222222222',values:{fps:60}})).rejects.toMatchObject({status:403})
  const report=await call('GET','/api/admin/metrics','owner-token') as {versions:{samples:number,fps:number,cpuPercent:number|null,errors:Record<string,number>,alert:boolean}[]}
  expect(report.versions).toHaveLength(1)
  expect(report.versions[0].samples).toBe(1)
  expect(report.versions[0].fps).toBe(60)
  expect(report.versions[0].cpuPercent).toBe(18.5)
  expect(report.versions[0].errors).toEqual({mixin:1})
  expect(report.versions[0].alert).toBe(false)
  await expect(call('POST','/api/metrics/sample','game-token',{version:'pack',session,values:{fps:999999999}})).rejects.toMatchObject({status:400})
  await expect(call('POST','/api/metrics/sample','game-token',{version:'pack',session:'33333333-3333-4333-8333-333333333333',values:{cpuPercent:120}})).rejects.toMatchObject({status:400})
  await expect(call('POST','/api/metrics/sample','game-token',{version:'pack-1.2',session,values:{fps:61}})).rejects.toMatchObject({status:429})
})

test('distinct affected sessions trigger deduplicated owner notification and respect cooldown',async()=>{
  const {store,call}=fixture()
  await call('POST','/api/metrics/policy','owner-token',{
    enabled:true,intervalSeconds:15,retentionDays:14,
    alertThresholdSessions:3,alertWindowMinutes:60,alertCooldownMinutes:60
  })
  const sessions=[
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
    '44444444-4444-4444-8444-444444444444',
  ]
  await call('POST','/api/metrics/sample','game-token',{version:'pack-2.0',session:sessions[0],values:{fps:55},errors:['mixin']})
  await call('POST','/api/metrics/sample','game-token',{version:'pack-2.0',session:sessions[1],values:{fps:50},errors:['mixin']})
  let notices=store.all<{kind:string,text:string}>('SELECT kind,text FROM community_notifications WHERE userId=?','owner')
  expect(notices).toHaveLength(0)

  await call('POST','/api/metrics/sample','game-token',{version:'pack-2.0',session:sessions[2],values:{fps:48},errors:['mixin']})
  notices=store.all<{kind:string,text:string}>('SELECT kind,text FROM community_notifications WHERE userId=?','owner')
  expect(notices).toHaveLength(1)
  expect(notices[0].kind).toBe('metrics.alert')
  expect(notices[0].text).toContain('pack-2.0')
  expect(notices[0].text).toContain('mixin')
  expect(notices[0].text).not.toContain('player')

  await call('POST','/api/metrics/sample','game-token',{version:'pack-2.0',session:sessions[3],values:{fps:47},errors:['mixin']})
  notices=store.all<{kind:string,text:string}>('SELECT kind,text FROM community_notifications WHERE userId=?','owner')
  expect(notices).toHaveLength(1)

  const report=await call('GET','/api/admin/metrics','owner-token') as {
    alerts:{version:string,category:string,affectedSessions:number}[]
    versions:{version:string,distinctSessions:number,affectedSessions:number,alert:boolean,alertCategories:string[],errorsBySessionWindow:Record<string,number>}[]
  }
  expect(report.alerts).toHaveLength(1)
  expect(report.alerts[0]).toMatchObject({version:'pack-2.0',category:'mixin',affectedSessions:3})
  expect(report.versions[0]).toMatchObject({
    version:'pack-2.0',distinctSessions:4,affectedSessions:4,alert:true,alertCategories:['mixin'],errorsBySessionWindow:{mixin:4}
  })
})

test('retention prunes expired samples and alerts and per-user burst limit blocks rotation spam',async()=>{
  const {store,call}=fixture()
  await call('POST','/api/metrics/policy','owner-token',{enabled:true,intervalSeconds:15,retentionDays:7})
  const oldAt=new Date(Date.now()-10*86_400_000).toISOString()
  store.run(
    'INSERT INTO metrics_samples(id,userId,version,session,createdAt,valuesJson,errorsJson) VALUES(?,?,?,?,?,?,?)',
    'old-sample','player','pack-old','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',oldAt,JSON.stringify({fps:30}),JSON.stringify(['network'])
  )
  store.run(
    'INSERT INTO metrics_alerts(id,version,category,affectedSessions,windowMinutes,createdAt) VALUES(?,?,?,?,?,?)',
    'old-alert','pack-old','network',3,60,oldAt
  )
  await call('POST','/api/metrics/policy','owner-token',{enabled:true,intervalSeconds:15,retentionDays:7})
  expect(store.one('SELECT id FROM metrics_samples WHERE id=?','old-sample')).toBeNull()
  expect(store.one('SELECT id FROM metrics_alerts WHERE id=?','old-alert')).toBeNull()

  for(let i=0;i<10;i++){
    await call('POST','/api/metrics/sample','game-token',{
      version:'pack-burst',session:crypto.randomUUID(),values:{fps:60}
    })
  }
  await expect(call('POST','/api/metrics/sample','game-token',{
    version:'pack-burst',session:crypto.randomUUID(),values:{fps:60}
  })).rejects.toMatchObject({status:429})
})
