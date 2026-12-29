import {Database, type SQLQueryBindings} from 'bun:sqlite'
import {createHash,randomBytes} from 'node:crypto'
import {mkdirSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {PostgresStoreDb} from './postgres'

export const root=resolve(import.meta.dir,'..')
export const releaseVersion=readFileSync(join(root,'desktop','version.txt'),'utf8').trim()
export const now=()=>new Date().toISOString()
export const uuid=()=>crypto.randomUUID()
export const secret=()=>randomBytes(32).toString('base64url')
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
export const ok={ok:true}
export class Problem extends Error {
  constructor(public status:number,message:string){super(message)}
}
export function check(value:unknown,message='Неверные параметры запроса.',status=400):asserts value{
  if(!value)throw new Problem(status,message)
}
export function str(value:unknown,max=128,min=1){
  check(typeof value==='string' && !/[\x00-\x1f\x7f]/.test(value) && value.trim().length>=min && value.length<=max)
  return value.trim()
}
export type Body=Record<string,unknown>
export async function json(req:Request,max=180000){
  check(req.headers.get('content-type')?.split(';')[0]==='application/json','Ожидается JSON.',415)
  check(Number(req.headers.get('content-length'))<=max,'Слишком большой запрос.',413)
  const reader=req.body?.getReader()
  check(reader,'Отсутствует тело запроса.')
  const chunks:Uint8Array[]=[]
  let total=0
  while(true){
    const {value,done}=await reader.read()
    if(done)break
    total+=value.byteLength
    if(total>max){await reader.cancel();throw new Problem(413,'Слишком большой запрос.')}
    chunks.push(value)
  }
  let body:Body
  try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new Problem(400,'Некорректный JSON.')}
  check(body && typeof body==='object' && !Array.isArray(body))
  return body
}
export type Role={id:string,name:string,color:string,position:number,allow:string[],deny:string[],system:boolean}
export type User={id:string,name:string,email:string,linked:boolean,quota:number,used:number,roleIds:string[],permissions:string[],look:{skin:string|null,cape:string|null,wings:string|null,thin:boolean}}
export type Session={hash:string,userId:string,kind:string}
export type Config={
  dir:string,origin:string,serverKey:string,mods:string,exe:string,newWorld?:boolean
}
export const permissions=[
 'files.upload','files.share','files.manage','packs.view','packs.create','packs.add','packs.official','packs.manage',
 'roles.view','roles.manage','roles.assign','quota.manage','reports.view','chat.send','chat.moderate','groups.create','game.join'
]
const defaults=['files.upload','files.share','packs.view','packs.create','packs.add','chat.send','groups.create','game.join']
export function effective(roles:Role[]){
  if(roles.some(r=>r.id==='owner'))return [...permissions]
  return permissions.filter(p=>{
    const decisions=roles.filter(r=>r.allow.includes(p)||r.deny.includes(p))
    const highest=Math.max(...decisions.map(r=>r.position))
    return decisions.length>0&&!decisions.some(r=>r.position===highest&&r.deny.includes(p))
  })
}
export class Store{
  db:Database|PostgresStoreDb
  constructor(public config:Config){
    mkdirSync(join(config.dir,'blobs'),{recursive:true})
    const driver=process.env.MEDIA_CHAT_DB_DRIVER??'sqlite'
    check(driver==='sqlite'||driver==='postgres','MEDIA_CHAT_DB_DRIVER must be sqlite or postgres.',500)
    if(driver==='postgres'){
      const url=process.env.MEDIA_CHAT_DATABASE_URL
      check(url,'MEDIA_CHAT_DATABASE_URL is required when PostgreSQL is selected.',500)
      this.db=new PostgresStoreDb(url)
    }else this.db=new Database(join(config.dir,'mediachat.sqlite'),{create:true,strict:true})
    this.db.exec(readFileSync(join(import.meta.dir,'schema.sql'),'utf8'))
    if(driver==='postgres')this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_name_nocase ON users(lower(name)); CREATE UNIQUE INDEX IF NOT EXISTS users_email_nocase ON users(lower(email)); CREATE UNIQUE INDEX IF NOT EXISTS roles_name_nocase ON roles(lower(name));')
    const fileColumns=this.all<{name:string}>(driver==='postgres'?'SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=\'files\'':'PRAGMA table_info(files)').map(column=>column.name)
    for(const [name,definition] of [['parentId','TEXT'],['starred','INTEGER NOT NULL DEFAULT 0'],['trashedAt','TEXT'],['shareName','TEXT']] as const)
      if(!fileColumns.includes(name))this.db.exec('ALTER TABLE files ADD COLUMN '+name+' '+definition)
    this.run('UPDATE files SET shareName=name WHERE share IS NOT NULL AND shareName IS NULL')
    for(const [id,name,color,position,allow] of [
      ['owner','Владелец','#ffbf6b',1000000,permissions],['everyone','Все игроки','#b7abdb',0,defaults]
    ] as const)this.run("INSERT OR IGNORE INTO roles VALUES(?,?,?,?,?,'[]',1)",id,name,color,position,JSON.stringify(allow))
    this.prune()
  }
  prune(){
    this.run("DELETE FROM sessions WHERE hash IN (SELECT gameSession FROM broker_games b WHERE NOT EXISTS (SELECT 1 FROM sessions d WHERE d.hash=b.desktopSession AND d.expires>?))",Date.now())
    this.run("DELETE FROM broker_games WHERE expires<=? OR NOT EXISTS (SELECT 1 FROM sessions WHERE hash=broker_games.gameSession)",Date.now())
    for(const table of ['oauth','registrations','tickets','sessions','devices','challenges','admissions','watermedia_tokens'])
      this.run('DELETE FROM '+table+' WHERE expires<=?',Date.now())
  }
  run(sql:string,...p:SQLQueryBindings[]){
    if(this.db instanceof PostgresStoreDb)return this.db.run(sql,p)
    const statement=this.db.prepare(sql)
    try{return statement.run(...p)}finally{statement.finalize()}
  }
  one<T>(sql:string,...p:SQLQueryBindings[]){
    if(this.db instanceof PostgresStoreDb)return this.db.one<T>(sql,p)
    const statement=this.db.prepare(sql)
    try{return statement.get(...p) as T|null}finally{statement.finalize()}
  }
  all<T>(sql:string,...p:SQLQueryBindings[]){
    if(this.db instanceof PostgresStoreDb)return this.db.all<T>(sql,p)
    const statement=this.db.prepare(sql)
    try{return statement.all(...p) as T[]}finally{statement.finalize()}
  }
  atomic<T>(fn:()=>T):T{
    if(this.db instanceof PostgresStoreDb)return this.db.atomic(fn)
    return this.db.transaction(fn).immediate()
  }
  audit(actor:string,operation:string,target:string){
    this.run('INSERT INTO audit(actor,operation,target,createdAt) VALUES(?,?,?,?)',actor,operation,target,now())
  }
  roles(){
    type Row=Omit<Role,'allow'|'deny'|'system'>&{allow:string,deny:string,system:number}
    return this.all<Row>('SELECT * FROM roles ORDER BY position DESC,name').map((r):Role=>({
      ...r,system:!!r.system,allow:JSON.parse(r.allow),deny:JSON.parse(r.deny)
    }))
  }
  user(id:string,roles=this.roles()):User{
    const row=this.one<{name:string,email:string,quota:number,linked:number,used:number,revision:number,thin:number,skin:number,cape:number,wings:number}>(
      `SELECT name,email,quota,minecraft IS NOT NULL linked,revision,thin,skin IS NOT NULL skin,cape IS NOT NULL cape,wings IS NOT NULL wings,
        (SELECT coalesce(sum(size),0) FROM files WHERE ownerId=users.id) used FROM users WHERE id=?`,id)
    check(row,'Игрок не найден.',404)
    const roleIds=this.all<{roleId:string}>('SELECT roleId FROM membership WHERE userId=?',id).map(r=>r.roleId)
    const part=(key:'skin'|'cape'|'wings')=>row[key]?'/api/looks/'+id+'/'+key+'?v='+row.revision:null
    const restrictions=this.all<{kind:string}>("SELECT kind FROM sanctions WHERE subject=? AND revoked IS NULL AND (untilAt IS NULL OR untilAt>?) AND kind IN ('ban','mute')",id,now())
    const banned=restrictions.some(r=>r.kind==='ban')
    return {id,name:row.name,email:row.email,quota:row.quota,used:row.used,linked:!!row.linked,roleIds,
      permissions:effective(roles.filter(r=>roleIds.includes(r.id))).filter(p=>!(p==='game.join'&&banned||p==='chat.send'&&restrictions.length)),
      look:{skin:part('skin'),cape:part('cape'),wings:part('wings'),thin:!!row.thin}}
  }
}
export function permit(user:User,permission:string){
  check(user.permissions.includes(permission),'Недостаточно прав для этого действия.',403)
}
export const cookie=(req:Request,key:string)=>req.headers.get('cookie')?.split(';').map(s=>s.trim()).find(s=>s.startsWith(key+'='))?.slice(key.length+1)
export function validParent(store:Store,key:string){
  return !store.one(`SELECT 1 FROM broker_games b WHERE b.gameSession=? AND NOT EXISTS
    (SELECT 1 FROM sessions d WHERE d.hash=b.desktopSession AND d.userId=b.userId AND d.kind='desktop' AND d.expires>?)`,key,Date.now())
}
export function session(store:Store,req:Request,kind?:string){
  const bearer=req.headers.get('authorization')
  const raw=bearer?bearer.match(/^Bearer ([\w-]+)$/)?.[1]:cookie(req,'mc_session')
  const result=raw&&store.one<Session>('SELECT hash,userId,kind FROM sessions WHERE hash=? AND expires>?',hash(raw),Date.now())
  check(result&&(bearer?result.kind!=='web':result.kind==='web'),'Войдите в аккаунт.',401)
  check(!kind||result.kind===kind,'Этот сеанс не подходит для операции.',403)
  if(result.kind==='game')check(validParent(store,result.hash),'Сеанс приложения завершен.',401)
  return result
}
export function actor(store:Store,req:Request,permission?:string,kind='web'){
  const user=store.user(session(store,req,kind).userId)
  if(permission)permit(user,permission)
  return user
}
export type Params=Record<string,string>
export type Routes=(method:'GET'|'POST'|'HEAD'|'OPTIONS'|'DELETE',path:string,fn:(req:Request,params:Params)=>unknown)=>void
