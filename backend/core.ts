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
export const DISPLAY_NAME_COOLDOWN_MS=15*60*1000
export const MINECRAFT_NAME_COOLDOWN_MS=7*24*60*60*1000
export function cooldownNextAt(changedAt:string|null|undefined,cooldownMs:number,atMs=Date.now()):string|null{
  if(!changedAt)return null
  const parsed=Date.parse(changedAt)
  if(!Number.isFinite(parsed))return null
  const next=parsed+cooldownMs
  return next>atMs?new Date(next).toISOString():null
}
export function avatarUrl(id:string,present:boolean|number,revision:number):string|null{
  return present?'/api/looks/'+encodeURIComponent(id)+'/avatar?v='+Number(revision):null
}
export type RoleColorStop={color:string,position:number}
export type Role={id:string,name:string,color:string,gradientStops:RoleColorStop[]|null,position:number,allow:string[],deny:string[],system:boolean}
export const roleColorPattern=/^#[0-9a-f]{6}$/i
export function validRoleGradient(raw:unknown):raw is RoleColorStop[]{
  if(!Array.isArray(raw)||raw.length<2||raw.length>7)return false
  let previous=-1
  for(const stop of raw){
    if(!stop||typeof stop!=='object'||typeof stop.color!=='string'||!roleColorPattern.test(stop.color)
      ||!Number.isInteger(stop.position)||stop.position<=previous||stop.position>100)return false
    previous=stop.position
  }
  return raw[0].position===0&&previous===100
}
export function storedRoleGradient(color:unknown,stops:unknown,legacyEnd:unknown):RoleColorStop[]|null{
  if(typeof stops==='string'&&stops){
    try{
      const parsed:unknown=JSON.parse(stops)
      if(validRoleGradient(parsed))return parsed
    }catch{}
  }
  return typeof color==='string'&&roleColorPattern.test(color)&&typeof legacyEnd==='string'&&roleColorPattern.test(legacyEnd)
    ?[{color,position:0},{color:legacyEnd,position:100}]:null
}
export function chatRoleColors(color:unknown,gradientStops?:RoleColorStop[]|null):RoleColorStop[]{
  return gradientStops??(typeof color==='string'&&roleColorPattern.test(color)?[{color,position:0}]:[])
}
export type ChatNameStyle='minecraft'|'display'
export const normalizeChatNameStyle=(raw:unknown):ChatNameStyle=>raw==='display'?'display':'minecraft'
export type LookState={skin:string|null,cape:string|null,wings:string|null,thin:boolean}
export type User={id:string,name:string,handle:string,minecraftName:string,minecraftNameLocked:boolean,minecraftNameNextAt:string|null,displayNameNextAt:string|null,chatNameStyle:ChatNameStyle,nameColors:RoleColorStop[],avatarUrl:string|null,email:string,linked:boolean,quota:number,used:number,isOwner:boolean,roleIds:string[],permissions:string[],look:LookState,officialLook?:LookState,effectiveLook?:LookState}
export type Session={hash:string,userId:string,kind:string}
export type Config={
  dir:string,origin:string,serverKey:string,mods:string,exe:string,newWorld?:boolean
}
export const permissions=[
 'files.upload','files.share','files.manage','packs.view','packs.create','packs.add','packs.official','packs.manage','packs.limit.manage',
 'roles.view','roles.manage','roles.assign','quota.manage','reports.view','chat.send','chat.moderate','groups.create','game.join','minecraft.permissions.manage'
]
const defaults=['files.upload','files.share','packs.view','packs.create','packs.add','chat.send','groups.create','game.join']
export function effective(roles:Role[]){
  return permissions.filter(p=>{
    const decisions=roles.filter(r=>r.allow.includes(p)||r.deny.includes(p))
    const highest=Math.max(...decisions.map(r=>r.position))
    return decisions.length>0&&!decisions.some(r=>r.position===highest&&r.deny.includes(p))
  })
}
export function highestRole(roles:Role[],user:User){
  return user.isOwner?Infinity:Math.max(...roles.filter(r=>user.roleIds.includes(r.id)).map(r=>r.position))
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
    const columnsOf=(table:string)=>this.all<{name:string}>(driver==='postgres'?`SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='${table.toLowerCase()}'`:'PRAGMA table_info('+table+')').map(column=>column.name)
    if(!columnsOf('role_gradients').includes('gradientStops'))this.db.exec('ALTER TABLE role_gradients ADD COLUMN gradientStops TEXT')
    if(!columnsOf('audit').includes('detail'))this.db.exec(driver==='postgres'?'ALTER TABLE audit ADD COLUMN IF NOT EXISTS detail TEXT':'ALTER TABLE audit ADD COLUMN detail TEXT')
    const fileColumns=columnsOf('files')
    for(const [name,definition] of [['parentId','TEXT'],['starred','INTEGER NOT NULL DEFAULT 0'],['trashedAt','TEXT'],['shareName','TEXT']] as const)
      if(!fileColumns.includes(name))this.db.exec('ALTER TABLE files ADD COLUMN '+name+' '+definition)
    const userColumns=columnsOf('users')
    for(const [name,definition] of [
      ['minecraftName','TEXT'],
      ['minecraftNameChangedAt','TEXT'],
      ['displayNameChangedAt','TEXT'],
      ['avatar','BLOB'],
      ['avatarRevision','INTEGER NOT NULL DEFAULT 0'],
      ['officialSkinValue','TEXT'],
      ['officialSkinSignature','TEXT'],
      ['officialSkinAt','INTEGER'],
      ['officialSkin','BLOB'],
      ['officialCape','BLOB'],
      ['officialWings','BLOB'],
      ['officialThin','INTEGER NOT NULL DEFAULT 0'],
      ['chatNameStyle',"TEXT NOT NULL DEFAULT 'minecraft' CHECK(chatNameStyle IN ('minecraft','display'))"]
    ] as const)
      if(!userColumns.includes(name))this.db.exec('ALTER TABLE users ADD COLUMN '+name+' '+definition)
    const regColumns=columnsOf('registrations')
    if(!regColumns.includes('minecraftName'))this.db.exec('ALTER TABLE registrations ADD COLUMN minecraftName TEXT')
    this.run('UPDATE files SET shareName=name WHERE share IS NOT NULL AND shareName IS NULL')
    this.atomic(()=>{
      for(const row of this.all<{id:string,name:string}>(`SELECT u.id,u.name FROM users u
        WHERE NOT EXISTS(SELECT 1 FROM account_handles h WHERE h.userId=u.id) ORDER BY u.id`))
        this.accountHandle(row.id,row.name)
      // Creating the singleton also marks the legacy migration as run.
      const {changes}=this.run(`INSERT INTO instance_owner_bootstrap(id,initialized)
        VALUES(1,CASE WHEN EXISTS(SELECT 1 FROM users) THEN 1 ELSE 0 END) ON CONFLICT(id) DO NOTHING`)
      if(changes){
        this.run(`INSERT INTO instance_owners(userId,createdAt)
          SELECT m.userId,? FROM membership m JOIN roles r ON r.id=m.roleId JOIN users u ON u.id=m.userId
          WHERE r.id='owner' AND r.system=1 ON CONFLICT(userId) DO NOTHING`,now())
        this.run("DELETE FROM roles WHERE id='owner' AND system=1")
      }
      this.run("INSERT OR IGNORE INTO roles VALUES(?,?,?,?,?,'[]',1)",'everyone','Все игроки','#b7abdb',0,JSON.stringify(defaults))
    })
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
  audit(actor:string,operation:string,target:string,detail:string|null=null){
    this.run('INSERT INTO audit(actor,operation,target,createdAt,detail) VALUES(?,?,?,?,?)',actor,operation,target,now(),detail)
  }
  roles(){
    type Row=Omit<Role,'allow'|'deny'|'system'|'gradientStops'>&{allow:string,deny:string,system:number,gradientStops:string|null,gradientEnd:string|null}
    return this.all<Row>(`SELECT r.*,g.gradientStops,g.gradientEnd FROM roles r LEFT JOIN role_gradients g ON g.roleId=r.id
      WHERE r.id<>'owner' ORDER BY r.position DESC,r.name`).map(({gradientStops,gradientEnd,...r}):Role=>({
      ...r,system:!!r.system,allow:JSON.parse(r.allow),deny:JSON.parse(r.deny),gradientStops:storedRoleGradient(r.color,gradientStops,gradientEnd)
    }))
  }
  user(id:string,roles=this.roles(),scope:'backend'|'game'='backend'):User{
    const row=this.one<{
      name:string,email:string,quota:number,linked:boolean|number,used:number,isOwner:boolean|number,
      revision:number,thin:boolean|number,skin:boolean|number,cape:boolean|number,wings:boolean|number,
      identityKind:string|null,officialSkin:boolean|number,officialCape:boolean|number,officialWings:boolean|number,officialThin:boolean|number,
      minecraftName:string|null,minecraftNameChangedAt:string|null,displayNameChangedAt:string|null,
      chatNameStyle:string|null,
      hasAvatar:boolean|number,avatarRevision:number
    }>(
      `SELECT u.name,u.email,u.quota,u.minecraft IS NOT NULL linked,u.revision,u.thin,
        u.skin IS NOT NULL skin,u.cape IS NOT NULL cape,u.wings IS NOT NULL wings,
        i.kind identityKind,
        u.officialSkin IS NOT NULL officialSkin,u.officialCape IS NOT NULL officialCape,
        u.officialWings IS NOT NULL officialWings,u.officialThin,
        u.minecraftName,u.minecraftNameChangedAt,u.displayNameChangedAt,u.chatNameStyle,
        u.avatar IS NOT NULL hasAvatar,u.avatarRevision,
        EXISTS(SELECT 1 FROM instance_owners WHERE userId=u.id) isOwner,
        (SELECT coalesce(sum(size),0) FROM files WHERE ownerId=u.id) used
       FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,id)
    check(row,'Игрок не найден.',404)
    const isOwner=!!row.isOwner
    const linked=!!row.linked
    const licensed=linked&&row.identityKind!=='guest'
    const handle=this.accountHandle(id,row.name)
    const roleIds=this.all<{roleId:string}>("SELECT roleId FROM membership WHERE userId=? AND roleId<>'owner'",id).map(r=>r.roleId)
    const assignedRoles=roles.filter(r=>roleIds.includes(r.id))
    const assigned=effective(assignedRoles)
    const nameRole=assignedRoles.filter(r=>!r.system).sort((a,b)=>b.position-a.position||(a.id<b.id?-1:a.id>b.id?1:0))[0]
    const allowed=isOwner&&scope==='backend'?permissions.filter(p=>p!=='game.join'||assigned.includes(p)):assigned
    const hasCustomSkin=!!row.skin,hasCustomCape=!!row.cape,hasCustomWings=!!row.wings
    const hasOfficialSkin=licensed&&!!row.officialSkin,hasOfficialCape=licensed&&!!row.officialCape,hasOfficialWings=licensed&&!!row.officialWings
    const part=(key:'skin'|'cape'|'wings',present:boolean)=>present?'/api/looks/'+id+'/'+key+'?v='+row.revision:null
    const officialPart=(key:'skin'|'cape'|'wings',present:boolean)=>present?'/api/looks/'+id+'/official/'+key+'?v='+row.revision:null
    const look:LookState={skin:part('skin',hasCustomSkin),cape:part('cape',hasCustomCape),wings:part('wings',hasCustomWings),thin:!!row.thin}
    const effectiveLook:LookState={
      skin:part('skin',hasCustomSkin||hasOfficialSkin),
      cape:part('cape',hasCustomCape||hasOfficialCape),
      wings:part('wings',hasCustomWings||hasOfficialWings),
      thin:hasCustomSkin?!!row.thin:(hasOfficialSkin?!!row.officialThin:!!row.thin)
    }
    const officialLook:LookState|undefined=(hasOfficialSkin||hasOfficialCape||hasOfficialWings)
      ?{skin:officialPart('skin',hasOfficialSkin),cape:officialPart('cape',hasOfficialCape),wings:officialPart('wings',hasOfficialWings),thin:!!row.officialThin}
      :undefined
    const restrictions=this.all<{kind:string}>("SELECT kind FROM sanctions WHERE subject=? AND revoked IS NULL AND (untilAt IS NULL OR untilAt>?) AND kind IN ('ban','mute')",id,now())
    const banned=restrictions.some(r=>r.kind==='ban')
    const atMs=Date.now()
    return {id,name:row.name,handle,
      minecraftName:row.minecraftName??row.name,
      minecraftNameLocked:linked,
      minecraftNameNextAt:linked?null:cooldownNextAt(row.minecraftNameChangedAt,MINECRAFT_NAME_COOLDOWN_MS,atMs),
      displayNameNextAt:cooldownNextAt(row.displayNameChangedAt,DISPLAY_NAME_COOLDOWN_MS,atMs),
      chatNameStyle:normalizeChatNameStyle(row.chatNameStyle),
      nameColors:chatRoleColors(nameRole?.color,nameRole?.gradientStops),
      avatarUrl:avatarUrl(id,row.hasAvatar,row.avatarRevision),
      email:row.email,quota:row.quota,used:row.used,linked,isOwner,roleIds,
      permissions:allowed.filter(p=>!(p==='game.join'&&banned||p==='chat.send'&&restrictions.length)),
      look,
      effectiveLook,
      ...(officialLook?{officialLook}:{})}
  }
  gameUser(id:string){return this.user(id,undefined,'game')}
  accountHandle(id:string,name:string){
    const stored=this.one<{handle:string}>('SELECT handle FROM account_handles WHERE userId=?',id)
    if(stored)return stored.handle
    const base=name.toLowerCase()
    const insert='INSERT INTO account_handles(userId,handle) VALUES(?,?) ON CONFLICT DO NOTHING'
    if(this.run(insert,id,base).changes)return base
    this.run(insert,id,`${base}-${id}`)
    return this.one<{handle:string}>('SELECT handle FROM account_handles WHERE userId=?',id)!.handle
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
  const {userId}=session(store,req,kind)
  const user=kind==='game'?store.gameUser(userId):store.user(userId)
  if(permission)permit(user,permission)
  return user
}
export type Params=Record<string,string>
export type Routes=(method:'GET'|'POST'|'HEAD'|'OPTIONS'|'DELETE',path:string,fn:(req:Request,params:Params)=>unknown)=>void
