import {actor,check,json,now,session,Store,uuid,type Routes} from './core'
import {notify} from './community'
import {diagnosticRequests,playerMetrics} from './metrics-players'

const metricKeys=['fps','frameMs','pingMs','cpuPercent','jvmUsedMb','jvmMaxMb','startupMs','joinMs'] as const
const desktopMetricKeys=['cpuPercent','desktopWorkingSetMb','logicalCpuCount','physicalRamMb','osMajor','osBuild'] as const
type MetricKey=(typeof metricKeys|typeof desktopMetricKeys)[number]
type Sample={version:string,session:string,deviceId?:string|null,at?:string,values:Partial<Record<MetricKey,number>>,errors?:string[]}
type PolicyRow={
  enabled:number
  intervalSeconds:number
  retentionDays:number
  alertThresholdSessions:number
  alertWindowMinutes:number
  alertCooldownMinutes:number
  updatedAt:string
}
type AlertRow={
  id:string
  version:string
  category:string
  affectedSessions:number
  windowMinutes:number
  createdAt:string
}
const categories=['mixin','memory','class_missing','network','other'] as const
const desktopVersionPrefix='MediaChat Windows '
const maxPerUserBurst=10
const userBurstWindowMs=60_000

function maxMetricValue(key:MetricKey){
  if(key==='cpuPercent')return 100
  if(key==='desktopWorkingSetMb'||key==='physicalRamMb')return 268_435_456
  if(key==='logicalCpuCount')return 4096
  if(key==='osMajor')return 255
  return 1_000_000
}

function parseIntInRange(value:unknown,min:number,max:number){
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max
}

function readPolicy(s:Store){
  const row=s.one<PolicyRow>(
    'SELECT enabled,intervalSeconds,retentionDays,alertThresholdSessions,alertWindowMinutes,alertCooldownMinutes,updatedAt FROM metrics_policy WHERE id=1')!
  return {...row,enabled:!!row.enabled}
}

function pruneExpired(s:Store,retentionDays:number,nowMs=Date.now()){
  const cutoff=new Date(nowMs-retentionDays*86_400_000).toISOString()
  s.run('DELETE FROM metrics_samples WHERE createdAt < ?',cutoff)
  s.run('DELETE FROM metrics_alerts WHERE createdAt < ?',cutoff)
}

function ensurePolicyColumns(s:Store){
  const driver=process.env.MEDIA_CHAT_DB_DRIVER??'sqlite'
  const columns=s.all<{name:string}>(
    driver==='postgres'
      ?"SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='metrics_policy'"
      :'PRAGMA table_info(metrics_policy)'
  ).map(column=>column.name)
  for(const [name,definition] of [
    ['alertThresholdSessions','INTEGER NOT NULL DEFAULT 3'],
    ['alertWindowMinutes','INTEGER NOT NULL DEFAULT 60'],
    ['alertCooldownMinutes','INTEGER NOT NULL DEFAULT 60'],
  ] as const){
    if(!columns.includes(name))s.db.exec(`ALTER TABLE metrics_policy ADD COLUMN ${name} ${definition}`)
  }
}

function parseErrors(raw:string):string[]{
  try{
    const list=JSON.parse(raw)
    return Array.isArray(list)?list.filter((v):v is string=>typeof v==='string'&&(categories as readonly string[]).includes(v)):[]
  }catch{return []}
}

function addDeviceColumn(s:Store){
  const postgres=process.env.MEDIA_CHAT_DB_DRIVER==='postgres'
  const columns=s.all<{name:string}>(postgres
    ?"SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='metrics_samples'"
    :'PRAGMA table_info(metrics_samples)')
  if(!columns.some(column=>column.name.toLowerCase()==='deviceid'))
    s.db.exec('ALTER TABLE metrics_samples ADD COLUMN deviceId TEXT')
}

export function metrics(s:Store,route:Routes){
  s.db.exec(`CREATE TABLE IF NOT EXISTS metrics_policy(
    id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,
    intervalSeconds INTEGER NOT NULL DEFAULT 60,retentionDays INTEGER NOT NULL DEFAULT 30,
    alertThresholdSessions INTEGER NOT NULL DEFAULT 3,
    alertWindowMinutes INTEGER NOT NULL DEFAULT 60,
    alertCooldownMinutes INTEGER NOT NULL DEFAULT 60,
    updatedAt TEXT NOT NULL);`)
  ensurePolicyColumns(s)
  s.db.exec(`INSERT INTO metrics_policy(id,enabled,intervalSeconds,retentionDays,alertThresholdSessions,alertWindowMinutes,alertCooldownMinutes,updatedAt)
      VALUES(1,0,60,30,3,60,60,'${now()}') ON CONFLICT(id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS metrics_samples(
      id TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      version TEXT NOT NULL,session TEXT NOT NULL,deviceId TEXT,createdAt TEXT NOT NULL,valuesJson TEXT NOT NULL,errorsJson TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS metrics_samples_created ON metrics_samples(createdAt);
    CREATE INDEX IF NOT EXISTS metrics_samples_version ON metrics_samples(version,createdAt);
    CREATE INDEX IF NOT EXISTS metrics_samples_session ON metrics_samples(userId,session,createdAt);
    CREATE INDEX IF NOT EXISTS metrics_samples_user_created ON metrics_samples(userId,createdAt);
    CREATE TABLE IF NOT EXISTS metrics_alerts(
      id TEXT PRIMARY KEY,version TEXT NOT NULL,category TEXT NOT NULL,
      affectedSessions INTEGER NOT NULL,windowMinutes INTEGER NOT NULL,createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS metrics_alerts_lookup ON metrics_alerts(version,category,createdAt);`)

  addDeviceColumn(s)
  diagnosticRequests(s,route)
  route('GET','/api/metrics/policy',req=>{
    const me=actor(s,req)
    check(me.isOwner,'Только владелец может просматривать настройки диагностики.',403)
    return readPolicy(s)
  })
  route('POST','/api/metrics/policy',async req=>{
    const body=await json(req,4096),me=actor(s,req)
    check(me.isOwner,'Только владелец может изменять настройки диагностики.',403)
    const current=readPolicy(s)
    const alertThresholdSessions=body.alertThresholdSessions===undefined?current.alertThresholdSessions:body.alertThresholdSessions
    const alertWindowMinutes=body.alertWindowMinutes===undefined?current.alertWindowMinutes:body.alertWindowMinutes
    const alertCooldownMinutes=body.alertCooldownMinutes===undefined?current.alertCooldownMinutes:body.alertCooldownMinutes
    check(typeof body.enabled==='boolean'&&
      parseIntInRange(body.intervalSeconds,15,3600)&&
      parseIntInRange(body.retentionDays,1,90)&&
      parseIntInRange(alertThresholdSessions,1,1000)&&
      parseIntInRange(alertWindowMinutes,5,1440)&&
      parseIntInRange(alertCooldownMinutes,5,1440),'Некорректная политика диагностики.')
    const updatedAt=now()
    s.run(
      'UPDATE metrics_policy SET enabled=?,intervalSeconds=?,retentionDays=?,alertThresholdSessions=?,alertWindowMinutes=?,alertCooldownMinutes=?,updatedAt=? WHERE id=1',
      body.enabled?1:0,
      Number(body.intervalSeconds),
      Number(body.retentionDays),
      Number(alertThresholdSessions),
      Number(alertWindowMinutes),
      Number(alertCooldownMinutes),
      updatedAt
    )
    pruneExpired(s,Number(body.retentionDays))
    s.audit(me.id,'metrics.policy','network')
    return {
      ok:true,
      enabled:body.enabled,
      intervalSeconds:Number(body.intervalSeconds),
      retentionDays:Number(body.retentionDays),
      alertThresholdSessions:Number(alertThresholdSessions),
      alertWindowMinutes:Number(alertWindowMinutes),
      alertCooldownMinutes:Number(alertCooldownMinutes),
      updatedAt
    }
  })
  function identify(req:Request){
    const sess=session(s,req)
    check(sess.kind==='game'||sess.kind==='desktop','Этот сеанс не подходит для операции.',403)
    const desktop=sess.kind==='desktop'
    const me=desktop?s.user(sess.userId):s.gameUser(sess.userId)
    return {userId:me.id,desktop}
  }

  function storeSample({userId,desktop}:ReturnType<typeof identify>,input:unknown){
    const policy=readPolicy(s)
    check(policy.enabled,'Диагностика отключена.',403)
    check(input&&typeof input==='object'&&!Array.isArray(input),'Некорректный набор показателей.')
    const body=input as Sample
    check(typeof body.version==='string'&&/^[\w.+-]{1,48}$/.test(body.version),'Некорректная версия сборки.')
    check(typeof body.session==='string'&&/^[a-f0-9-]{36}$/i.test(body.session),'Некорректный сеанс.')
    check(body.deviceId==null||typeof body.deviceId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.deviceId),
      'Некорректный идентификатор устройства.')
    check(body.values&&typeof body.values==='object'&&!Array.isArray(body.values),'Некорректные показатели.')
    const keys=desktop?desktopMetricKeys:metricKeys
    if(desktop){
      check(Object.keys(body.values).every(key=>(desktopMetricKeys as readonly string[]).includes(key))&&
        (body.errors===undefined||Array.isArray(body.errors)&&body.errors.length===0),
        'Клиент Windows передает только параметры устройства и своего процесса.')
    }
    const values:Partial<Record<MetricKey,number>>={}
    for(const key of keys){
      const value=body.values[key]
      if(value===undefined)continue
      check(typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=maxMetricValue(key),'Некорректный показатель.')
      if(desktop&&key!=='cpuPercent')check(Number.isSafeInteger(value)&&value>0,'Некорректный параметр устройства.')
      values[key]=Math.round(value*100)/100
    }
    check(Object.keys(values).length>0,'Нет показателей для сохранения.')
    const errors=Array.isArray(body.errors)
      ?[...new Set(body.errors.filter((value):value is string=>typeof value==='string'&&(categories as readonly string[]).includes(value)).slice(0,20))]
      :[]
    const nowMs=Date.now()
    const createdAt=new Date(nowMs).toISOString()
    const previous=s.one<{createdAt:string}>(
      'SELECT createdAt FROM metrics_samples WHERE userId=? AND session=? ORDER BY createdAt DESC LIMIT 1',
      userId,body.session
    )
    check(!previous||nowMs-Date.parse(previous.createdAt)>=policy.intervalSeconds*1000,'Слишком частая отправка показателей.',429)
    const burstCutoff=new Date(nowMs-userBurstWindowMs).toISOString()
    const burst=s.one<{cnt:number}>(
      'SELECT count(*) AS cnt FROM metrics_samples WHERE userId=? AND createdAt>=?',
      userId,burstCutoff
    )
    check(!burst||Number(burst.cnt)<maxPerUserBurst,'Превышен лимит отправки показателей.',429)
    s.run('INSERT INTO metrics_samples(id,userId,version,session,deviceId,createdAt,valuesJson,errorsJson) VALUES(?,?,?,?,?,?,?,?)',
      uuid(),userId,desktop?desktopVersionPrefix+body.version:body.version,body.session,body.deviceId??null,
      createdAt,JSON.stringify(values),JSON.stringify(errors))
    pruneExpired(s,policy.retentionDays,nowMs)

    if(errors.length>0){
      const windowStart=new Date(nowMs-policy.alertWindowMinutes*60_000).toISOString()
      const cooldownStart=new Date(nowMs-policy.alertCooldownMinutes*60_000).toISOString()
      const recent=s.all<{userId:string,session:string,errorsJson:string}>(
        'SELECT userId,session,errorsJson FROM metrics_samples WHERE version=? AND createdAt>=? LIMIT 5000',
        body.version,windowStart
      )
      const affectedByCategory=new Map<string,Set<string>>()
      for(const row of recent){
        const sessionKey=row.userId+':'+row.session
        for(const category of parseErrors(row.errorsJson)){
          let set=affectedByCategory.get(category)
          if(!set){set=new Set<string>();affectedByCategory.set(category,set)}
          set.add(sessionKey)
        }
      }
      let owners:Array<{userId:string}>|null=null
      for(const category of errors){
        const affectedCount=affectedByCategory.get(category)?.size??0
        if(affectedCount<policy.alertThresholdSessions)continue
        const existingAlert=s.one<{id:string}>(
          'SELECT id FROM metrics_alerts WHERE version=? AND category=? AND createdAt>=? LIMIT 1',
          body.version,category,cooldownStart
        )
        if(existingAlert)continue
        s.run(
          'INSERT INTO metrics_alerts(id,version,category,affectedSessions,windowMinutes,createdAt) VALUES(?,?,?,?,?,?)',
          uuid(),body.version,category,affectedCount,policy.alertWindowMinutes,createdAt
        )
        if(!owners)owners=s.all<{userId:string}>('SELECT userId FROM instance_owners')
        const message=`Диагностика: версия ${body.version}, категория ${category} затронула ${affectedCount} сеансов за ${policy.alertWindowMinutes} мин.`
        for(const owner of owners)notify(s,owner.userId,'metrics.alert',message)
      }
    }
    return {ok:true}
  }

  route('POST','/api/metrics/sample',async req=>{
    const sender=identify(req)
    check(!sender.desktop,'Клиент Windows передает показатели через WebSocket.',403)
    return storeSample(sender,await json(req,8192))
  })
  route('GET','/api/metrics/config',req=>{
    const sess=session(s,req)
    check(sess.kind==='game'||sess.kind==='desktop','Этот сеанс не подходит для операции.',403)
    s.user(sess.userId)
    const policy=s.one<{enabled:number,intervalSeconds:number}>('SELECT enabled,intervalSeconds FROM metrics_policy WHERE id=1')!
    return {enabled:!!policy.enabled,intervalSeconds:policy.intervalSeconds}
  })
  playerMetrics(s,route,desktopVersionPrefix)
  route('GET','/api/admin/metrics',req=>{
    const me=actor(s,req)
    check(me.isOwner,'Только владелец может просматривать диагностику.',403)
    const policy=readPolicy(s)
    const nowMs=Date.now()
    const retentionCutoff=new Date(nowMs-policy.retentionDays*86_400_000).toISOString()
    const windowCutoff=new Date(nowMs-policy.alertWindowMinutes*60_000).toISOString()
    const samples=s.all<{userId:string,version:string,session:string,createdAt:string,valuesJson:string,errorsJson:string}>(
      'SELECT userId,version,session,createdAt,valuesJson,errorsJson FROM metrics_samples WHERE createdAt>=? ORDER BY createdAt DESC LIMIT 10000',
      retentionCutoff
    )
    const groups=new Map<string,{
      version:string
      count:number
      crashes:number
      fps:number[]
      frameMs:number[]
      pingMs:number[]
      cpuPercent:number[]
      memoryMb:number[]
      desktopWorkingSetMb:number[]
      logicalCpuCount:number[]
      physicalRamMb:number[]
      osVersions:Set<string>
      startupMs:number[]
      joinMs:number[]
      errors:Record<string,number>
      sessions:Set<string>
      affectedSessions:Set<string>
      errorsBySessionWindow:Map<string,Set<string>>
      lastSampleAt:string|null
    }>()
    for(const sample of samples){
      let g=groups.get(sample.version)
      if(!g){
        g={
          version:sample.version,count:0,crashes:0,
          fps:[],frameMs:[],pingMs:[],cpuPercent:[],memoryMb:[],startupMs:[],joinMs:[],
          desktopWorkingSetMb:[],logicalCpuCount:[],physicalRamMb:[],osVersions:new Set(),
          errors:{},sessions:new Set(),affectedSessions:new Set(),errorsBySessionWindow:new Map(),
          lastSampleAt:sample.createdAt
        }
        groups.set(sample.version,g)
      }
      g.count++
      const sessionKey=sample.userId+':'+sample.session
      g.sessions.add(sessionKey)
      if(!g.lastSampleAt||sample.createdAt>g.lastSampleAt)g.lastSampleAt=sample.createdAt
      const v=JSON.parse(sample.valuesJson) as Partial<Record<MetricKey,number>>
      for(const [key,target] of [
        ['fps','fps'],['frameMs','frameMs'],['pingMs','pingMs'],['cpuPercent','cpuPercent'],
        ['jvmUsedMb','memoryMb'],['startupMs','startupMs'],['joinMs','joinMs'],
        ['desktopWorkingSetMb','desktopWorkingSetMb'],['logicalCpuCount','logicalCpuCount'],['physicalRamMb','physicalRamMb']
      ] as const){
        if(typeof v[key]==='number')g[target].push(v[key])
      }
      if(typeof v.osMajor==='number'&&typeof v.osBuild==='number'&&g.osVersions.size<20)
        g.osVersions.add(`${v.osMajor}.${v.osBuild}`)
      const inWindow=sample.createdAt>=windowCutoff
      for(const category of parseErrors(sample.errorsJson)){
        g.errors[category]=(g.errors[category]??0)+1
        g.crashes++
        if(inWindow){
          g.affectedSessions.add(sessionKey)
          let set=g.errorsBySessionWindow.get(category)
          if(!set){set=new Set<string>();g.errorsBySessionWindow.set(category,set)}
          set.add(sessionKey)
        }
      }
    }
    const avg=(values:number[])=>values.length?Math.round(values.reduce((a,b)=>a+b,0)/values.length*100)/100:null
    const result=[...groups.values()].map(g=>{
      const errorsBySessionWindow:Record<string,number>={}
      const alertCategories:string[]=[]
      for(const [category,set] of g.errorsBySessionWindow.entries()){
        errorsBySessionWindow[category]=set.size
        if(set.size>=policy.alertThresholdSessions)alertCategories.push(category)
      }
      return {
        version:g.version,
        client:g.version.startsWith(desktopVersionPrefix)?'desktop':'game',
        samples:g.count,
        crashes:g.crashes,
        distinctSessions:g.sessions.size,
        affectedSessions:g.affectedSessions.size,
        fps:avg(g.fps),
        frameMs:avg(g.frameMs),
        pingMs:avg(g.pingMs),
        cpuPercent:avg(g.cpuPercent),
        memoryMb:avg(g.memoryMb),
        desktopWorkingSetMb:avg(g.desktopWorkingSetMb),
        logicalCpuCount:avg(g.logicalCpuCount),
        physicalRamMb:avg(g.physicalRamMb),
        osVersions:[...g.osVersions],
        startupMs:avg(g.startupMs),
        joinMs:avg(g.joinMs),
        errors:g.errors,
        errorsBySessionWindow,
        alertCategories,
        alert:alertCategories.length>0,
        lastSampleAt:g.lastSampleAt
      }
    })
    const alerts=s.all<AlertRow>(
      'SELECT id,version,category,affectedSessions,windowMinutes,createdAt FROM metrics_alerts WHERE createdAt>=? ORDER BY createdAt DESC LIMIT 20',
      retentionCutoff
    )
    return {
      policy,
      window:{
        minutes:policy.alertWindowMinutes,
        thresholdSessions:policy.alertThresholdSessions,
        cooldownMinutes:policy.alertCooldownMinutes
      },
      alerts,
      versions:result
    }
  })
  return {
    authorizeSocket(req:Request){
      check(req.headers.has('authorization'),'Войдите в аккаунт.',401)
      identify(req)
    },
    submitSocket(req:Request,input:unknown){return storeSample(identify(req),input)}
  }
}
