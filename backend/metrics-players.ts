import {actor,check,json,now,session,uuid,type Routes,type Store} from './core'
import {notify} from './community'

const diagnosticLimit=48*1024
type DiagnosticRequest={id:string,userId:string,createdAt:string,expiresAt:string,sentAt:string|null}
type DeviceSample={deviceId:string|null,version:string,createdAt:string,valuesJson:string,errorsJson:string,client:string}

function owner(s:Store,req:Request){
  const me=actor(s,req)
  check(me.isOwner,'Доступно владельцу сервера.',403)
  return me
}
function requests(s:Store,userId:string){
  return s.all<DiagnosticRequest>(`SELECT id,userId,createdAt,expiresAt,sentAt FROM metrics_diagnostics
    WHERE userId=? AND expiresAt>? ORDER BY createdAt DESC LIMIT 10`,userId,now())
}
export function playerMetrics(s:Store,route:Routes,desktopPrefix:string){
  route('GET','/api/admin/metrics/players',req=>{
    owner(s,req)
    const url=new URL(req.url)
    const selected=url.searchParams.get('userId')
    if(selected){
      check(s.one('SELECT 1 FROM users WHERE id=?',selected),'Игрок не найден.',404)
      const days=s.one<{retentionDays:number}>('SELECT retentionDays FROM metrics_policy WHERE id=1')!.retentionDays
      const cutoff=new Date(Date.now()-days*86_400_000).toISOString()
      const devices=s.all<DeviceSample>(`WITH samples AS (
        SELECT *,CASE WHEN version LIKE ? THEN 'desktop' ELSE 'game' END client
        FROM metrics_samples WHERE userId=? AND createdAt>=?
      ), ranked AS (
        SELECT *,row_number() OVER (PARTITION BY deviceId,client ORDER BY createdAt DESC,id DESC) recent FROM samples
      ) SELECT deviceId,version,createdAt,valuesJson,errorsJson,client
        FROM ranked WHERE recent=1 ORDER BY createdAt DESC LIMIT 200`,desktopPrefix+'%',selected,cutoff)
      return {devices:devices.map(({valuesJson,errorsJson,version,client,...row})=>({
        ...row,version:client==='desktop'?version.slice(desktopPrefix.length):version,
        client,values:JSON.parse(valuesJson),errors:JSON.parse(errorsJson)
      })),requests:requests(s,selected)}
    }
    const search=(url.searchParams.get('q')??'').trim().slice(0,40).toLowerCase().replace(/[!%_]/g,c=>'!'+c)
    return {players:s.all<{id:string,name:string,lastSampleAt:string|null}>(`
      SELECT * FROM (SELECT u.id,u.name,(SELECT MAX(m.createdAt) FROM metrics_samples m WHERE m.userId=u.id) lastSampleAt
        FROM users u WHERE lower(u.name) LIKE ? ESCAPE '!') candidates
      ORDER BY CASE WHEN lastSampleAt IS NULL THEN 1 ELSE 0 END,lastSampleAt DESC,name,id LIMIT 50`,'%'+search+'%')}
  })
}

export function diagnosticRequests(s:Store,route:Routes){
  s.db.exec(`CREATE TABLE IF NOT EXISTS metrics_diagnostics(
    id TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    createdAt TEXT NOT NULL,expiresAt TEXT NOT NULL,sentAt TEXT,log TEXT);
    CREATE INDEX IF NOT EXISTS metrics_diagnostics_player ON metrics_diagnostics(userId,expiresAt);`)
  const prune=()=>s.run('DELETE FROM metrics_diagnostics WHERE expiresAt<=?',now())
  const adminBase='/api/admin/metrics/diagnostics'
  const playerBase='/api/metrics/diagnostics'
  route('POST',adminBase,async req=>{
    const me=owner(s,req)
    const {userId}=await json(req,1024)
    check(typeof userId==='string'&&s.one('SELECT 1 FROM users WHERE id=?',userId),'Игрок не найден.',404)
    return s.atomic(()=>{
      prune()
      const pending=requests(s,userId).find(row=>!row.sentAt)
      if(pending)return pending
      const id=uuid(),createdAt=now(),expiresAt=new Date(Date.now()+86_400_000).toISOString()
      s.run('INSERT INTO metrics_diagnostics(id,userId,createdAt,expiresAt) VALUES(?,?,?,?)',id,userId,createdAt,expiresAt)
      notify(s,userId,'metrics.diagnostics','Администратор запросил журнал Minecraft. Отправить его можно в разделе «Диагностика» приложения.')
      s.audit(me.id,'metrics.diagnostics.request',id)
      return {id,userId,createdAt,expiresAt,sentAt:null}
    })
  })
  route('GET',playerBase,req=>{
    const {userId}=session(s,req,'desktop')
    prune()
    return {request:requests(s,userId).find(row=>!row.sentAt)??null}
  })
  route('POST',playerBase+'/:id',async(req,{id})=>{
    const {userId}=session(s,req,'desktop')
    const {log}=await json(req,diagnosticLimit*6+1024)
    check(typeof log==='string'&&log.trim().length>0&&Buffer.byteLength(log)<=diagnosticLimit&&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(log),'Нужен текстовый журнал до 48 КиБ.')
    const sanitized=log.split(/\r?\n/).filter(line=>!/(?:token|authorization|password|secret|sessionid|\/login\s|\/register\s)/i.test(line)).join('\n')
    check(sanitized.trim(),'Журнал пуст после очистки.')
    const sentAt=now(),expiresAt=new Date(Date.now()+7*86_400_000).toISOString()
    const update=s.run('UPDATE metrics_diagnostics SET log=?,sentAt=?,expiresAt=? WHERE id=? AND userId=? AND sentAt IS NULL AND expiresAt>?',
      sanitized,sentAt,expiresAt,id,userId,sentAt)
    check(update.changes,'Запрос истек или уже обработан.',409)
    s.audit(userId,'metrics.diagnostics.submit',id)
    return {ok:true}
  })
  route('GET',adminBase+'/:id',(req,{id})=>{
    const me=owner(s,req)
    const report=s.one<{log:string|null}>('SELECT log FROM metrics_diagnostics WHERE id=? AND expiresAt>?',id,now())
    check(report?.log,'Журнал недоступен.',404)
    s.audit(me.id,'metrics.diagnostics.download',id)
    return new Response(report.log,{headers:{'Content-Type':'text/plain; charset=utf-8','Content-Disposition':'attachment; filename="minecraft-latest.log"',
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}})
  })
}
