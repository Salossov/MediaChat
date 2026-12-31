import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {hash,Problem,Store,type Routes} from './core'
import {postgresSql} from './postgres'
import {online,servers} from './servers'

const temporary:string[]=[]
afterEach(async()=>{
  await Bun.sleep(40)
  for(const path of temporary.splice(0)){
    try{rmSync(path,{recursive:true,force:true,maxRetries:5,retryDelay:50})}catch{}
  }
})

type RouteHandler=(request:Request,params:Record<string,string>)=>unknown

function setup(serverKey='test-server-key'){
  const dir=mkdtempSync(join(tmpdir(),'mediachat-servers-'))
  temporary.push(dir)
  const store=new Store({dir,origin:'http://127.0.0.1:3210',serverKey,mods:'',exe:''})
  const routes:Array<{method:string,path:string,regex:RegExp,keys:string[],handler:RouteHandler}>=[]
  const route:Routes=(method,path,handler)=>{
    const keys:string[]=[]
    const pattern=path.replace(/:([a-zA-Z0-9_]+)/g,(_m,key)=>{keys.push(key);return '([^/]+)'})
    routes.push({method,path,regex:new RegExp('^'+pattern+'$'),keys,handler})
  }
  servers(store,route)

  function makeUser(name:string,isOwner=false,profileId?:string){
    const id=crypto.randomUUID(),token='tok-'+crypto.randomUUID()
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,name.toLowerCase()+'@example.test','unused')
    store.run("INSERT INTO membership VALUES(?,'everyone')",id)
    if(isOwner)store.run('INSERT INTO instance_owners(userId) VALUES(?)',id)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(token),id,'web',Date.now()+600_000)
    if(profileId){
      store.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',id,profileId,'licensed',new Date().toISOString())
    }
    return {id,token,profileId}
  }

  async function call(method:'GET'|'POST'|'DELETE',path:string,options:{cookie?:string,bearer?:string,body?:unknown}={}){
    const pathname=path.split('?')[0]!
    const match=routes.find(r=>r.method===method&&r.regex.test(pathname))
    if(!match)throw new Error('Missing route '+method+' '+path)
    const groups=pathname.match(match.regex)!.slice(1)
    const params:Record<string,string>={}
    match.keys.forEach((key,i)=>{params[key]=decodeURIComponent(groups[i]!)})
    const headers:Record<string,string>={}
    if(options.cookie)headers.cookie='mc_session='+options.cookie
    if(options.bearer)headers.authorization='Bearer '+options.bearer
    let body:string|undefined
    if(options.body!==undefined){
      headers['content-type']='application/json'
      body=JSON.stringify(options.body)
    }
    try{
      const result=await match.handler(new Request('http://127.0.0.1:3210'+path,{method,headers,body}),params)
      if(result instanceof Response){
        const contentType=result.headers.get('content-type')||''
        if(contentType.includes('application/json'))return {status:result.status,body:await result.json() as any,headers:result.headers}
        return {status:result.status,body:Buffer.from(await result.arrayBuffer()),headers:result.headers}
      }
      return {status:200,body:result as any}
    }catch(err){
      if(err instanceof Problem)return {status:err.status,body:{error:err.message}}
      throw err
    }
  }

  return {store,makeUser,call}
}

test('owner manages server registry and public endpoint filters hidden or disabled servers',async()=>{
  const {store,makeUser,call}=setup()
  try{
    const owner=makeUser('OwnerOne',true)
    const player=makeUser('PlayerOne',false)

    expect((await call('GET','/api/admin/servers')).status).toBe(401)
    expect((await call('GET','/api/admin/servers',{cookie:player.token})).status).toBe(403)
    expect((await call('POST','/api/admin/servers',{cookie:player.token,body:{id:'main',name:'Main',address:'localhost:25565'}})).status).toBe(403)

    expect((await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'Bad ID!',name:'Main',address:'localhost:25565'}})).status).toBe(400)
    expect((await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'main',name:'Main',address:'http://localhost:25565'}})).status).toBe(400)

    const created=await call('POST','/api/admin/servers',{
      cookie:owner.token,
      body:{
        id:'main',name:'Основной мир',address:'play.example.org:25565',description:'Выживание',
        settings:{motd:'Добро пожаловать',maxPlayers:40,heartbeatIntervalSec:15,trackStats:true,trackAchievements:true,publicVisible:true,maintenance:false}
      }
    })
    expect(created.status).toBe(200)
    expect(created.body.server.id).toBe('main')
    expect(created.body.server.online).toBe(false)

    await call('POST','/api/admin/servers',{
      cookie:owner.token,
      body:{id:'staging',name:'Тест',address:'test.example.org:25566',settings:{publicVisible:false}}
    })

    const adminList=await call('GET','/api/admin/servers',{cookie:owner.token})
    expect(adminList.body.servers).toHaveLength(2)

    const pubList=await call('GET','/api/servers',{cookie:player.token})
    expect(pubList.body.servers).toHaveLength(1)
    expect(pubList.body.servers[0].id).toBe('main')

    const patched=await call('POST','/api/admin/servers/main/settings',{cookie:owner.token,body:{maxPlayers:60,maintenance:true}})
    expect(patched.status).toBe(200)
    expect(patched.body.server.maxPlayers).toBe(60)
    expect(patched.body.server.maintenance).toBe(true)

    expect((await call('DELETE','/api/admin/servers/staging',{cookie:player.token})).status).toBe(403)
    expect((await call('DELETE','/api/admin/servers/staging',{cookie:owner.token})).status).toBe(200)
    expect((await call('GET','/api/admin/servers',{cookie:owner.token})).body.servers).toHaveLength(1)
  }finally{store.db.close()}
})

test('prevents spoofing on game server heartbeat and stats endpoints',async()=>{
  const {store,makeUser,call}=setup('real-secret-key')
  try{
    const owner=makeUser('Owner',true)
    const aliceProfile=crypto.randomUUID()
    const alice=makeUser('Alice',false,aliceProfile)
    await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'main',name:'Main',address:'127.0.0.1:25565'}})

    expect((await call('POST','/api/game/servers/heartbeat',{body:{serverId:'main',profileIds:[]}})).status).toBe(403)
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'wrong-key',body:{serverId:'main',profileIds:[]}})).status).toBe(403)
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:alice.token,body:{serverId:'main',profileIds:[]}})).status).toBe(403)
    expect((await call('POST','/api/game/servers/stats',{bearer:'wrong-key',body:{serverId:'main',eventId:'e1',players:[]}})).status).toBe(403)

    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'real-secret-key',body:{serverId:'rogue',profileIds:[]}})).status).toBe(404)

    await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'main',enabled:false}})
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'real-secret-key',body:{serverId:'main',profileIds:[]}})).status).toBe(403)
    await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'main',enabled:true}})

    const now=Date.now()
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'real-secret-key',body:{serverId:'main',sentAt:now+120_000,profileIds:[]}})).status).toBe(400)
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'real-secret-key',body:{serverId:'main',sentAt:now,profileIds:[]}})).status).toBe(200)
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'real-secret-key',body:{serverId:'main',sentAt:now-1000,profileIds:[]}})).status).toBe(409)

    const unknownProfile=crypto.randomUUID()
    const hb=await call('POST','/api/game/servers/heartbeat',{
      bearer:'real-secret-key',
      body:{serverId:'main',sentAt:now+10,profileIds:[unknownProfile,aliceProfile]}
    })
    expect(hb.status).toBe(200)
    expect(hb.body.trackedCount).toBe(1)
    expect(hb.body.unmappedCount).toBe(1)

    expect((await call('POST','/api/game/servers/stats',{
      bearer:'real-secret-key',
      body:{serverId:'main',eventId:'bad-1',players:[{profileId:aliceProfile,blocksBroken:-5}]}
    })).status).toBe(400)
    expect((await call('POST','/api/game/servers/stats',{
      bearer:'real-secret-key',
      body:{serverId:'main',eventId:'bad-2',players:[{profileId:aliceProfile,blocksBroken:99999}]}
    })).status).toBe(400)
  }finally{store.db.close()}
})

test('stores per-server TAB content with owner and game-server authentication',async()=>{
  const serverKey='test-server-key'
  const {store,makeUser,call}=setup(serverKey)
  try{
    const owner=makeUser('TabOwner',true),player=makeUser('TabPlayer')
    const adminPost=(path:string,body:unknown)=>call('POST',path,{cookie:owner.token,body})
    const settingsPath='/api/admin/servers/main/settings'
    const publicPath='/api/servers'
    const tabPath='/api/game/servers/main/tab'
    const readTab=(path=tabPath)=>call('GET',path,{bearer:serverKey})
    const basic={id:'main',name:'Main',address:'play.example.test:25565'}
    const defaults={tabHeader:'',tabFooter:'',tabMetricsFormat:null}
    const format='TPS {tps}, MSPT {mspt}, {used} / {allocated}'
    expect((await adminPost('/api/admin/servers',basic)).body.server.settings).toMatchObject(defaults)
    expect((await readTab()).body).toEqual(defaults)
    expect((await call('POST',settingsPath,{cookie:player.token,body:{tabHeader:'hello'}})).status).toBe(403)
    expect((await call('GET',tabPath,{cookie:owner.token})).status).toBe(403)
    expect((await call('GET',tabPath,{bearer:'wrong-key'})).status).toBe(403)
    expect((await readTab('/api/game/servers/unknown/tab')).status).toBe(404)

    const saved={tabHeader:'Основной сервер\nВыживание',tabFooter:'До встречи!',tabMetricsFormat:format}
    expect((await adminPost('/api/admin/servers',{...basic,settings:{...saved,tabHeader:'Основной сервер\r\nВыживание'}})).body.server.settings).toMatchObject(saved)
    expect((await readTab()).body).toEqual(saved)
    expect((await call('GET',publicPath,{cookie:player.token})).body.servers[0]).not.toHaveProperty('tabHeader')
    expect((await adminPost('/api/admin/servers',{...basic,name:'Edited'})).body.server.settings).toMatchObject(saved)
    expect((await adminPost('/api/admin/servers',{...basic,id:'secondary'})).body.server.settings).toMatchObject(defaults)
    expect((await readTab('/api/game/servers/secondary/tab')).body).toEqual(defaults)

    for(const input of [
      {tabHeader:'x'.repeat(513)},{tabFooter:'line\n'.repeat(8)+'next'},
      {tabFooter:'hidden\0text'},{tabHeader:null},
      {tabMetricsFormat:'{tps}\n{mspt}'},{tabMetricsFormat:'{ping}'},{tabMetricsFormat:'x'.repeat(241)},
    ])expect((await adminPost(settingsPath,input)).status).toBe(400)
    expect((await readTab()).body).toEqual(saved)

    const disabled={...saved,tabMetricsFormat:'',tabFooter:''}
    expect((await adminPost(settingsPath,{tabMetricsFormat:'',tabFooter:''})).body.server.settings).toMatchObject(disabled)
    expect((await readTab()).body).toEqual(disabled)
    expect((await adminPost(settingsPath,{tabMetricsFormat:null})).status).toBe(200)
    expect((await readTab()).body).toEqual({...disabled,tabMetricsFormat:null})
    expect((await adminPost('/api/admin/servers',{id:'main',enabled:false})).status).toBe(200)
    expect((await readTab()).status).toBe(403)
    expect((await call('DELETE','/api/admin/servers/main',{cookie:owner.token})).status).toBe(200)
    expect(store.one('SELECT 1 FROM server_tab_settings WHERE serverId=?','main')).toBeNull()
  }finally{store.db.close()}
})

test('fails closed when MEDIA_CHAT_SERVER_KEY is empty',async()=>{
  const {store,makeUser,call}=setup('')
  try{
    const owner=makeUser('Owner',true)
    await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'main',name:'Main',address:'127.0.0.1:25565'}})
    expect((await call('POST','/api/game/servers/heartbeat',{bearer:'',body:{serverId:'main',profileIds:[]}})).status).toBe(403)
    expect((await call('GET','/api/game/servers/main/settings',{bearer:''})).status).toBe(403)
  }finally{store.db.close()}
})

test('tracks online state, session time, activity counters, idempotency and achievements',async()=>{
  const {store,makeUser,call}=setup('srv-key')
  try{
    const owner=makeUser('Owner',true)
    const aliceProfile=crypto.randomUUID()
    const bobProfile=crypto.randomUUID()
    const alice=makeUser('Alice',false,aliceProfile)
    const bob=makeUser('Bob',false,bobProfile)

    await call('POST','/api/admin/servers',{
      cookie:owner.token,
      body:{id:'main',name:'Основной',address:'play.example.org:25565',settings:{heartbeatIntervalSec:15,trackStats:true,trackAchievements:true}}
    })

    expect(online(store,alice.id)).toBe(false)

    const t0=Date.now()
    const hb1=await call('POST','/api/game/servers/heartbeat',{
      bearer:'srv-key',
      body:{serverId:'main',sentAt:t0,version:'1.21.1',tps:19.8,mspt:12.4,maxPlayers:30,onlineCount:1,profileIds:[aliceProfile]}
    })
    expect(hb1.status).toBe(200)
    expect(online(store,alice.id)).toBe(true)
    expect(online(store,bob.id)).toBe(false)

    store.run('UPDATE player_sessions SET lastSeenAt=? WHERE serverId=? AND userId=? AND active=1',t0-25_000,'main',alice.id)
    await call('POST','/api/game/servers/heartbeat',{
      bearer:'srv-key',
      body:{serverId:'main',sentAt:t0+1,profileIds:[aliceProfile]}
    })

    const batch={
      serverId:'main',
      eventId:'main-evt-1',
      players:[{
        profileId:aliceProfile,
        messagesCount:3,
        blocksBroken:42,
        blocksPlaced:18,
        mobsKilled:5,
        deaths:1,
        itemsCrafted:7,
        distanceCm:12340,
        achievements:[
          {key:'minecraft:story/mine_diamond',title:'Алмазы!',category:'story',earnedAt:t0},
          {key:'minecraft:recipes/ignored_or_custom',title:'Пользовательское',category:'adventure',earnedAt:t0}
        ]
      }]
    }
    const s1=await call('POST','/api/game/servers/stats',{bearer:'srv-key',body:batch})
    expect(s1.status).toBe(200)
    expect(s1.body.appliedPlayers).toBe(1)
    expect(s1.body.achievementsAdded).toBe(2)

    const s2=await call('POST','/api/game/servers/stats',{bearer:'srv-key',body:batch})
    expect(s2.status).toBe(200)
    expect(s2.body.duplicate).toBe(true)

    const aliceStats=await call('GET','/api/stats/me',{cookie:alice.token})
    expect(aliceStats.status).toBe(200)
    expect(aliceStats.body.online).toBe(true)
    expect(aliceStats.body.onlineServerName).toBe('Основной')
    expect(aliceStats.body.totals.playtimeSec).toBeGreaterThanOrEqual(24)
    expect(aliceStats.body.totals.sessionsCount).toBe(1)
    expect(aliceStats.body.totals.messagesCount).toBe(3)
    expect(aliceStats.body.totals.blocksBroken).toBe(42)
    expect(aliceStats.body.totals.blocksPlaced).toBe(18)
    expect(aliceStats.body.totals.mobsKilled).toBe(5)
    expect(aliceStats.body.totals.deaths).toBe(1)
    expect(aliceStats.body.totals.itemsCrafted).toBe(7)
    expect(aliceStats.body.totals.distanceCm).toBe(12340)
    expect(aliceStats.body.totals.achievementsCount).toBe(2)
    expect(aliceStats.body.recentSessions[0].active).toBe(true)

    const bobStats=await call('GET','/api/stats/me',{cookie:bob.token})
    expect(bobStats.body.online).toBe(false)
    expect(bobStats.body.totals.blocksBroken).toBe(0)
    expect(bobStats.body.achievements).toHaveLength(0)

    store.run('UPDATE game_servers SET lastHeartbeat=? WHERE id=?',Date.now()-60_000,'main')
    expect(online(store,alice.id)).toBe(false)

    await call('POST','/api/game/servers/heartbeat',{
      bearer:'srv-key',
      body:{serverId:'main',sentAt:t0+2,profileIds:[aliceProfile]}
    })
    expect(online(store,alice.id)).toBe(true)
    await call('POST','/api/game/servers/heartbeat',{
      bearer:'srv-key',
      body:{serverId:'main',sentAt:t0+3,profileIds:[]}
    })
    expect(online(store,alice.id)).toBe(false)
    const afterLeave=await call('GET','/api/stats/me',{cookie:alice.token})
    expect(afterLeave.body.recentSessions[0].active).toBe(false)
    expect(afterLeave.body.recentSessions[0].endedAt).toBeNumber()

    await call('POST','/api/game/servers/heartbeat',{
      bearer:'srv-key',
      body:{serverId:'main',sentAt:t0+4,profileIds:[aliceProfile]}
    })
    expect(online(store,alice.id)).toBe(true)
    await call('POST','/api/game/servers/heartbeat',{
      bearer:'srv-key',
      body:{serverId:'main',sentAt:t0+5,stopping:true,profileIds:[]}
    })
    expect(online(store,alice.id)).toBe(false)

    await call('POST','/api/admin/servers/main/settings',{
      cookie:owner.token,
      body:{trackStats:false,trackAchievements:false}
    })
    const ignored=await call('POST','/api/game/servers/stats',{
      bearer:'srv-key',
      body:{serverId:'main',eventId:'main-evt-2',players:[{
        profileId:aliceProfile,blocksBroken:10,
        achievements:[{key:'minecraft:nether/root',title:'Незер',category:'nether'}]
      }]}
    })
    expect(ignored.body.trackStats).toBe(false)
    expect(ignored.body.trackAchievements).toBe(false)
    expect(ignored.body.achievementsAdded).toBe(0)
    const unchanged=await call('GET','/api/stats/me',{cookie:alice.token})
    expect(unchanged.body.totals.blocksBroken).toBe(42)
    expect(unchanged.body.totals.achievementsCount).toBe(2)
  }finally{store.db.close()}
})

test('serves real server achievement icons and local atlas sprites only when available and keeps per-server sessions',async()=>{
  const atlasDir=mkdtempSync(join(tmpdir(),'mediachat-atlas-'))
  temporary.push(atlasDir)
  const atlasSheet=await sharp({create:{width:32,height:16,channels:4,background:{r:0,g:0,b:0,alpha:0}}})
    .composite([
      {input:await sharp({create:{width:16,height:16,channels:4,background:{r:40,g:200,b:240,alpha:1}}}).png().toBuffer(),left:0,top:0},
      {input:await sharp({create:{width:16,height:16,channels:4,background:{r:220,g:180,b:30,alpha:1}}}).png().toBuffer(),left:16,top:0},
    ]).png().toBuffer()
  writeFileSync(join(atlasDir,'atlas.png'),atlasSheet)
  writeFileSync(join(atlasDir,'atlas.json'),JSON.stringify({
    'minecraft:diamond':{x:0,y:0,w:16,h:16},
    'minecraft:emerald':{x:16,y:0,w:16,h:16},
  }))
  const prevAtlasEnv=process.env.MEDIA_CHAT_ITEM_ATLAS_DIR
  process.env.MEDIA_CHAT_ITEM_ATLAS_DIR=atlasDir
  const {store,makeUser,call}=setup('srv-key')
  try{
    const owner=makeUser('Owner',true)
    const aliceProfile=crypto.randomUUID()
    const alice=makeUser('Alice',false,aliceProfile)
    await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'srv-a',name:'Alpha',address:'a.example.org:25565'}})
    await call('POST','/api/admin/servers',{cookie:owner.token,body:{id:'srv-b',name:'Beta',address:'b.example.org:25565'}})

    // Insert 20 sessions on Alpha and 2 on Beta -> both servers must remain represented
    const base=Date.now()-100_000
    for(let i=0;i<20;i++){
      store.run('INSERT INTO player_sessions(id,serverId,userId,startedAt,lastSeenAt,endedAt,durationSec,active) VALUES(?,?,?,?,?,?,?,0)',
        `a-${i}`,'srv-a',alice.id,base+i*1000,base+i*1000+500,base+i*1000+500,60)
    }
    store.run('INSERT INTO player_sessions(id,serverId,userId,startedAt,lastSeenAt,endedAt,durationSec,active) VALUES(?,?,?,?,?,?,?,0)',
      'b-1','srv-b',alice.id,base-5000,base-4000,base-4000,120)

    const customIcon=await sharp({create:{width:16,height:16,channels:4,background:{r:250,g:50,b:90,alpha:1}}}).png().toBuffer()
    const uploadedItem=await sharp({create:{width:16,height:16,channels:4,background:{r:80,g:210,b:90,alpha:1}}}).png().toBuffer()
    const uploadIcons=await call('POST','/api/game/servers/achievement-icons',{
      bearer:'srv-key',
      body:{icons:[{itemId:'custom:star',data:'data:image/png;base64,'+uploadedItem.toString('base64')}]}
    })
    expect(uploadIcons.status).toBe(200)
    expect(uploadIcons.body.saved).toBe(1)

    await call('POST','/api/game/servers/stats',{
      bearer:'srv-key',
      body:{
        serverId:'srv-a',
        eventId:'icons-evt-1',
        players:[{
          profileId:aliceProfile,
          achievements:[
            {key:'custom:direct',title:'Прямая',category:'general',iconData:'data:image/png;base64,'+customIcon.toString('base64')},
            {key:'minecraft:story/mine_diamond',title:'Алмазы!',category:'story'},
            {key:'custom:atlas_item',title:'Звезда',category:'adventure',iconItem:'custom:star'},
            {key:'custom:missing',title:'Без иконки',category:'general',iconItem:'custom:nonexistent'},
          ]
        }]
      }
    })

    const stats=await call('GET','/api/stats/me',{cookie:alice.token})
    expect(stats.status).toBe(200)
    const alphaSessions=stats.body.recentSessions.filter((s:any)=>s.serverId==='srv-a')
    const betaSessions=stats.body.recentSessions.filter((s:any)=>s.serverId==='srv-b')
    expect(alphaSessions).toHaveLength(15)
    expect(betaSessions).toHaveLength(1)

    const byKey=new Map<string,any>(stats.body.achievements.map((a:any)=>[a.key,a]))
    expect(byKey.get('custom:direct').iconUrl).toContain('/api/stats/achievement-icon?')
    expect(byKey.get('minecraft:story/mine_diamond').iconUrl).toBe('/api/stats/item-icon?id=minecraft%3Adiamond')
    expect(byKey.get('custom:atlas_item').iconUrl).toBe('/api/stats/item-icon?id=custom%3Astar')
    expect(byKey.get('custom:missing').iconUrl).toBeNull()

    // Direct icon, uploaded item icon, and atlas sprite all served as real PNGs with strict headers
    const directRes=await call('GET',byKey.get('custom:direct').iconUrl,{cookie:alice.token})
    expect(directRes.status).toBe(200)
    expect(directRes.headers?.get('content-type')).toBe('image/png')
    expect(directRes.headers?.get('x-content-type-options')).toBe('nosniff')
    expect(directRes.headers?.get('content-security-policy')).toContain("default-src 'none'")
    expect(Buffer.isBuffer(directRes.body)&&(await sharp(directRes.body).metadata()).width).toBe(16)

    const atlasRes=await call('GET',byKey.get('minecraft:story/mine_diamond').iconUrl,{cookie:alice.token})
    expect(atlasRes.status).toBe(200)
    expect(atlasRes.headers?.get('content-type')).toBe('image/png')
    expect((await sharp(atlasRes.body).metadata()).width).toBe(16)

    const itemRes=await call('GET',byKey.get('custom:atlas_item').iconUrl,{cookie:alice.token})
    expect(itemRes.status).toBe(200)
    expect(itemRes.headers?.get('content-type')).toBe('image/png')

    const missingRes=await call('GET','/api/stats/item-icon?id=custom%3Anonexistent',{cookie:alice.token})
    expect(missingRes.status).toBe(404)

    const unauthRes=await call('GET',byKey.get('custom:direct').iconUrl)
    expect(unauthRes.status).toBe(401)

    // Reject non-PNG icon upload
    const badIcon=await call('POST','/api/game/servers/achievement-icons',{
      bearer:'srv-key',
      body:{icons:[{itemId:'custom:bad',data:'data:image/svg+xml;base64,'+Buffer.from('<svg/>').toString('base64')}]}
    })
    expect(badIcon.status).toBe(400)
  }finally{
    if(prevAtlasEnv===undefined)delete process.env.MEDIA_CHAT_ITEM_ATLAS_DIR
    else process.env.MEDIA_CHAT_ITEM_ATLAS_DIR=prevAtlasEnv
    store.db.close()
  }
})

test('servers DDL translates cleanly to PostgreSQL SQL',()=>{
  const source=readFileSync(new URL('./servers.ts',import.meta.url),'utf8')
  const match=source.match(/s\.db\.exec\(`([\s\S]*?)`\)/)
  expect(match).not.toBeNull()
  const statements=match![1]!.split(';').map(s=>s.trim()).filter(Boolean)
  expect(statements.length).toBeGreaterThanOrEqual(6)
  for(const stmt of statements){
    const pg=postgresSql(stmt)
    expect(pg.length).toBeGreaterThan(0)
    expect(pg).not.toContain('PRAGMA')
    expect(pg).not.toContain('NOCASE')
  }
})
