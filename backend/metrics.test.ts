import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {hash,Store,type Routes} from './core'
import {community} from './community'
import {metrics} from './metrics'
import {createService} from './service'

const stores:Store[]=[]
const dirs:string[]=[]
afterEach(async()=>{for(const store of stores.splice(0))store.db.close();Bun.gc(true);await Bun.sleep(100);for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150})})
function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'mc-metrics-'));dirs.push(dir)
  const store=new Store({dir,origin:'https://media.example.test',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')});stores.push(store)
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','owner','owner','owner@example.test','hash')
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','player','player','player@example.test','hash')
  store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",'player')
  for(const [key,user,kind] of [['owner-token','owner','web'],['game-token','player','game'],['desktop-token','player','desktop']] as const)
    store.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(key),user,kind,Date.now()+60000)
  const routes=new Map<string,(req:Request,params:Record<string,string>)=>unknown>()
  const route:Routes=(method,path,fn)=>routes.set(method+' '+path,fn);community(store,route);metrics(store,route)
  const call=(method:string,path:string,token:string,body:unknown={},params:Record<string,string>={})=>{
    const handler=routes.get(method+' '+path.split('?')[0]);if(!handler)throw new Error('Missing '+method+' '+path)
    const headers=new Headers({'Content-Type':'application/json'})
    if(token==='owner-token')headers.set('Cookie','mc_session='+token);else headers.set('Authorization','Bearer '+token)
    return handler(new Request('https://media.example.test'+path,{method,headers,body:method==='GET'?undefined:JSON.stringify(body)}),params)
  }
  return {store,call}
}
test('owner views player devices and receives a single manually submitted log',async()=>{
  const {call,store}=fixture()
  await call('POST','/api/metrics/policy','owner-token',{enabled:true,intervalSeconds:30,retentionDays:14})
  const deviceId=crypto.randomUUID()
  await call('POST','/api/metrics/sample','game-token',{version:'pack-1',session:crypto.randomUUID(),deviceId,values:{fps:80}})
  await call('POST','/api/metrics/sample','game-token',{version:'pack-2',session:crypto.randomUUID(),deviceId,values:{fps:65}})
  expect(call('GET','/api/admin/metrics/players?q=player','owner-token')).toMatchObject({players:[{id:'player'}]})
  const details='/api/admin/metrics/players?userId=player'
  expect(call('GET',details,'owner-token')).toMatchObject({devices:[{deviceId,values:{fps:expect.any(Number)}}],requests:[]})
  expect(()=>call('GET',details,'desktop-token')).toThrow()
  expect(call('GET','/api/metrics/diagnostics','desktop-token')).toEqual({request:null})
  expect(()=>call('GET','/api/metrics/diagnostics','game-token')).toThrow()
  const admin='/api/admin/metrics/diagnostics'
  const request=await call('POST',admin,'owner-token',{userId:'player'}) as {id:string}
  expect(await call('POST',admin,'owner-token',{userId:'player'})).toMatchObject({id:request.id})
  expect(call('GET','/api/metrics/diagnostics','desktop-token')).toMatchObject({request:{id:request.id}})
  expect(()=>call('GET',admin+'/:id','owner-token',undefined,{id:request.id})).toThrow()
  const log={log:'[INFO] UDP timed out\nAuthorization: Bearer never-share-this\n[INFO] Disconnected'}
  const path='/api/metrics/diagnostics/:id'
  await expect(call('POST',path,'game-token',log,{id:request.id})).rejects.toMatchObject({status:403})
  store.run('INSERT INTO sessions VALUES(?,?,?,?)',hash('other-desktop-token'),'owner','desktop',Date.now()+60000)
  await expect(call('POST',path,'other-desktop-token',log,{id:request.id})).rejects.toMatchObject({status:409})
  await call('POST',path,'desktop-token',log,{id:request.id})
  await expect(call('POST',path,'desktop-token',log,{id:request.id})).rejects.toMatchObject({status:409})
  expect(call('GET','/api/metrics/diagnostics','desktop-token')).toEqual({request:null})
  const response=call('GET',admin+'/:id','owner-token',undefined,{id:request.id}) as Response
  expect(await response.text()).toBe('[INFO] UDP timed out\n[INFO] Disconnected')
})
test('only owner can change policy and game sample is validated and aggregated',async()=>{
  const {call}=fixture()
  await expect(call('POST','/api/metrics/policy','game-token',{enabled:true,intervalSeconds:30,retentionDays:14})).rejects.toMatchObject({status:403})
  expect(()=>{call('GET','/api/metrics/config','owner-token')}).toThrow(expect.objectContaining({status:403}))
  await call('POST','/api/metrics/policy','owner-token',{enabled:true,intervalSeconds:30,retentionDays:14})
  expect(await call('GET','/api/metrics/config','game-token')).toEqual({enabled:true,intervalSeconds:30})
  expect(await call('GET','/api/metrics/config','desktop-token')).toEqual({enabled:true,intervalSeconds:30})
  const session='11111111-1111-4111-8111-111111111111'
  await call('POST','/api/metrics/sample','game-token',{version:'pack-1.2',session,values:{fps:60,frameMs:16.7,pingMs:22,cpuPercent:18.5,jvmUsedMb:512},errors:['mixin','mixin','/private/path']})
  await expect(call('POST','/api/metrics/sample','desktop-token',{version:'pack-1.2',session,values:{cpuPercent:10}})).rejects.toMatchObject({status:403})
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

test('authenticated game and desktop sockets revalidate policy and persist only allowed measurements',async()=>{
  const reserve=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()})
  const port=reserve.port
  await reserve.stop(true)
  const origin=`http://127.0.0.1:${port}`
  const dir=mkdtempSync(join(tmpdir(),'mc-metrics-socket-'));dirs.push(dir)
  const {app,db}=createService({dir,origin,serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')});stores.push(db)
  const socketUrl=`ws://127.0.0.1:${port}/api/metrics/socket`
  type BunWebSocket=new (url:string,options:{headers:Record<string,string>})=>WebSocket
  const connect=(headers:Record<string,string>,url=socketUrl)=>new Promise<WebSocket>((resolve,reject)=>{
    const socket=new (WebSocket as unknown as BunWebSocket)(url,{headers})
    socket.addEventListener('open',()=>resolve(socket),{once:true})
    socket.addEventListener('error',()=>reject(new Error('WebSocket handshake failed')),{once:true})
  })
  const submit=(socket:WebSocket,sample:unknown)=>new Promise<unknown>(resolve=>{
    socket.addEventListener('message',message=>resolve(JSON.parse(String(message.data))),{once:true})
    socket.send(JSON.stringify(sample))
  })
  const policy=(enabled:boolean)=>fetch(origin+'/api/metrics/policy',{
    method:'POST',headers:{Cookie:'mc_session=owner-token','Content-Type':'application/json'},
    body:JSON.stringify({enabled,intervalSeconds:30,retentionDays:14})
  })
  app.listen({hostname:'127.0.0.1',port})
  try{
    db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','owner','owner','owner@example.test','hash')
    db.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
    for(const kind of ['web','desktop','game'])
      db.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(kind==='web'?'owner-token':kind+'-token'),'owner',kind,Date.now()+60_000)
    await expect(connect({Cookie:'mc_session=owner-token'})).rejects.toThrow()
    await expect(connect({Authorization:'Bearer desktop-token',Origin:'https://other.example.test'})).rejects.toThrow()
    await expect(connect({Authorization:'Bearer desktop-token'},socketUrl+'?sample=unused')).rejects.toThrow()
    const desktop=await connect({Authorization:'Bearer desktop-token',Origin:origin})
    const game=await connect({Authorization:'Bearer game-token'})
    const values={cpuPercent:12.125,desktopWorkingSetMb:84,logicalCpuCount:8,physicalRamMb:16384,osMajor:10,osBuild:26100}
    const sample={version:'0.4.2.0',session:crypto.randomUUID(),values}
    expect(await submit(desktop,sample)).toEqual({ok:false,status:403})
    expect((await policy(true)).status).toBe(200)
    for(const payload of [
      {...sample,values:{...values,fps:60}},
      {...sample,values:{...values,path:'C:/private'}},
      {...sample,values:{...values,logicalCpuCount:0}},
      {...sample,errors:['/private/path']},
      null
    ])expect(await submit(desktop,payload)).toEqual({ok:false,status:400})
    expect(await submit(desktop,sample)).toEqual({ok:true})
    expect(await submit(desktop,sample)).toEqual({ok:false,status:429})
    expect(await submit(game,{...sample,session:crypto.randomUUID(),values:{fps:60,physicalRamMb:16384}})).toEqual({ok:true})
    const report=await (await fetch(origin+'/api/admin/metrics',{headers:{Cookie:'mc_session=owner-token'}})).json() as {versions:unknown[]}
    expect(report.versions).toHaveLength(2)
    expect(report.versions).toContainEqual(expect.objectContaining({
      version:'MediaChat Windows 0.4.2.0',client:'desktop',cpuPercent:12.13,desktopWorkingSetMb:84,
      physicalRamMb:16384,logicalCpuCount:8,osVersions:['10.26100'],fps:null
    }))
    expect(report.versions).toContainEqual(expect.objectContaining({version:'0.4.2.0',client:'game',physicalRamMb:null,cpuPercent:null,fps:60}))
    expect((await policy(false)).status).toBe(200)
    expect(await submit(desktop,{...sample,session:crypto.randomUUID()})).toEqual({ok:false,status:403})
    db.run('DELETE FROM sessions WHERE hash=?',hash('desktop-token'))
    expect(await submit(desktop,sample)).toEqual({ok:false,status:401})
    const closed=new Promise<CloseEvent>(resolve=>game.addEventListener('close',resolve,{once:true}))
    game.send('x'.repeat(8193))
    expect([1006,1009]).toContain((await closed).code)
    desktop.close()
  }finally{await app.stop(true)}
},15000)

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
