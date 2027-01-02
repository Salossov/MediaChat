import {actor,check,highestRole,json,now,ok,permissions,permit,roleColorPattern,storedRoleGradient,Store,str,uuid,validRoleGradient,type User,type Role,type Routes} from './core'
import {publishProfileEvent} from './events'
import {minecraftPermissionNode,minecraftRoleProtected} from './minecraft-permissions'
import {
  DEFAULT_SHARED_DRIVE_QUOTA_BYTES,
  MAX_CHAT_MEDIA_INPUT_BYTES,
  MAX_CHAT_IMAGE_OUTPUT_BYTES,
  MAX_REQUEST_BODY_BYTES,
  WATERMEDIA_UPLOAD_MAX_BYTES,
  getUploadLimits,
  setUploadLimits,
} from './upload-settings'

function keys(raw:unknown){
  check(Array.isArray(raw)&&raw.length<=permissions.length&&raw.every(p=>permissions.includes(p)),'Неверный список прав.')
  return [...new Set<string>(raw)]
}
function manageable(user:User,roles:Role[],role:Role){
  check(!role.system&&role.position<highestRole(roles,user),'Нельзя менять системную, равную или более высокую роль.',403)
  check(user.isOwner||[...role.allow,...role.deny].every(p=>user.permissions.includes(p)),'Нельзя управлять правами, которых у вас нет.',403)
}
function editRole(s:Store,me:User,roles:Role[],id:string){
  check(id!=='owner','Владение нельзя изменять через панель управления.',403)
  const role=roles.find(r=>r.id===id)
  check(role,'Роль не найдена.',404)
  manageable(me,roles,role)
  if(!me.isOwner){
    for(const {userId} of s.all<{userId:string}>('SELECT userId FROM membership WHERE roleId=?',id)){
      check(userId!==me.id&&highestRole(roles,s.user(userId,roles))<highestRole(roles,me),'Роль используется игроком с равным или более высоким приоритетом.',403)
    }
  }
}
function changeRoleMembership(s:Store,me:User,roles:Role[],target:User,roleId:string,assigned:boolean){
  const role=roles.find(r=>r.id===roleId)
  check(role,'Роль не найдена.',404)
  s.run('UPDATE roles SET position=position WHERE id=?',roleId)
  if(roleId!=='everyone'||!me.isOwner)manageable(me,roles,role)
  if(minecraftRoleProtected(s,roleId))permit(me,'minecraft.permissions.manage')
  const {changes}=assigned
    ?s.run('INSERT INTO membership(userId,roleId) VALUES(?,?) ON CONFLICT(userId,roleId) DO NOTHING',target.id,roleId)
    :s.run('DELETE FROM membership WHERE userId=? AND roleId=?',target.id,roleId)
  if(changes)s.audit(me.id,assigned?'role.member.add':'role.member.remove',roleId,JSON.stringify({userId:target.id,userName:target.name}))
  return Boolean(changes)
}
function roleMemberInfo(detail:string|null){
  if(!detail)return null
  try{
    const value=JSON.parse(detail)
    return typeof value?.userId==='string'&&typeof value.userName==='string'?{id:value.userId,name:value.userName}:null
  }catch{return null}
}
export function administration(s:Store,route:Routes){
  route('GET','/api/admin',req=>{
    const me=actor(s,req,'roles.view')
    const roles=s.roles()
    const users=s.all<{id:string}>('SELECT id FROM users ORDER BY name').map(({id})=>{
      const user=s.user(id,roles)
      if(!me.isOwner&&me.id!==id)user.email=''
      return user
    })
    const minecraftRoleIds=s.all<{roleId:string}>('SELECT DISTINCT roleId FROM minecraft_role_permissions').map(row=>row.roleId)
    return {users,roles,permissions,minecraftRoleIds}
  })
  route('GET','/api/admin/roles/:id/minecraft', (req,{id})=>{
    actor(s,req,'roles.view')
    check(s.roles().some(role=>role.id===id),'Роль не найдена.',404)
    const nodes=s.all<{node:string,allowed:number|null}>(`SELECT n.node,p.allowed FROM minecraft_permission_nodes n
      LEFT JOIN minecraft_role_permissions p ON p.node=n.node AND p.roleId=? ORDER BY n.node`,id)
    return {nodes:nodes.map(({node,allowed})=>({node,allowed:allowed===null?null:!!allowed}))}
  })
  route('POST','/api/admin/roles/:id/minecraft',async(req,{id})=>{
    const me=actor(s,req,'minecraft.permissions.manage')
    const {node,nodes,all,allowed}=await json(req,800_000)
    check(allowed===null||typeof allowed==='boolean','Некорректное правило Minecraft.')
    check(Number(node!==undefined)+Number(nodes!==undefined)+Number(all===true)===1,'Выберите права Minecraft для изменения.')
    let selected:string[]|null=null
    if(all!==true){
      const requested=node===undefined?nodes:[node]
      check(Array.isArray(requested)&&requested.length>0&&requested.length<=4096&&requested.every(minecraftPermissionNode),'Некорректный список прав Minecraft.')
      selected=[...new Set<string>(requested)]
    }
    return s.atomic(()=>{
      s.run('UPDATE roles SET position=position WHERE id=?',id)
      if(!(me.isOwner&&id==='everyone'))editRole(s,me,s.roles(),id)
      const filter=selected?`node IN (${selected.map(()=>'?').join(',')})`:'1=1'
      const params=selected??[]
      if(selected){
        const found=s.one<{count:number}>('SELECT count(*) AS count FROM minecraft_permission_nodes WHERE '+filter,...params)
        check(Number(found?.count)===selected.length,'Право не зарегистрировано сервером NeoForge.',404)
      }
      if(allowed===null)s.run('DELETE FROM minecraft_role_permissions WHERE roleId=? AND '+filter,id,...params)
      else s.run(`INSERT INTO minecraft_role_permissions(roleId,node,allowed)
        SELECT ?,node,? FROM minecraft_permission_nodes WHERE ${filter}
        ON CONFLICT(roleId,node) DO UPDATE SET allowed=excluded.allowed`,id,+allowed,...params)
      s.audit(me.id,'role.minecraft',id)
      return ok
    })
  })
  route('GET','/api/admin/roles/:id/history',(req,{id})=>{
    actor(s,req,'roles.view')
    check(s.roles().some(role=>role.id===id),'Роль не найдена.',404)
    const rows=s.all<{id:number,actorName:string|null,operation:string,createdAt:string,detail:string|null}>(`SELECT a.id,u.name actorName,a.operation,a.createdAt,a.detail
      FROM audit a LEFT JOIN users u ON a.actor=u.id WHERE a.target=?
      AND a.operation IN ('role.save','role.create','role.settings','role.permissions','role.minecraft','role.member.add','role.member.remove')
      ORDER BY a.id DESC LIMIT 50`,id)
    return {events:rows.map(({detail,...event})=>({...event,
      member:event.operation.startsWith('role.member.')?roleMemberInfo(detail):null,
    }))}
  })
  route('POST','/api/admin/roles/:id/members',async(req,{id})=>{
    const me=actor(s,req,'roles.view')
    permit(me,'roles.assign')
    check(id!=='owner','Владение нельзя изменять через панель управления.',403)
    const {userId,assigned}=await json(req)
    check(typeof assigned==='boolean','Укажите действие с ролью.')
    const targetId=str(userId)
    const {changed,roleIds}=s.atomic(()=>{
      s.run('UPDATE users SET quota=quota WHERE id=?',targetId)
      const roles=s.roles(),target=s.user(targetId,roles)
      check(me.id!==targetId&&highestRole(roles,target)<highestRole(roles,me)||me.isOwner&&target.isOwner,
        'Нельзя менять себя, равного или старшего.',403)
      check(id!=='everyone'||assigned||target.isOwner,'Роль «Все игроки» обязательна для игрока.',403)
      const changed=changeRoleMembership(s,me,roles,target,id,assigned)
      const roleIds=s.all<{roleId:string}>("SELECT roleId FROM membership WHERE userId=? AND roleId<>'owner'",targetId).map(row=>row.roleId)
      return {changed,roleIds}
    })
    if(changed)publishProfileEvent(s,targetId)
    return {ok:true,roleIds}
  })
  route('POST','/api/admin/roles',async req=>{
    const b=await json(req)
    const me=actor(s,req,'roles.manage')
    const id=b.id===undefined?uuid():str(b.id)
    const roles=s.roles()
    if(b.id!==undefined)editRole(s,me,roles,id)
    const position=b.position
    check(typeof position==='number'&&Number.isSafeInteger(position)&&position>0,'Укажите положительный целый приоритет.')
    const name=str(b.name,48),solidColor=str(b.color,7)
    check(roleColorPattern.test(solidColor),'Неверный цвет.')
    const rawStops=b.gradientStops
    check(rawStops===undefined||rawStops===null||validRoleGradient(rawStops),'Нужны 2–7 цветов градиента с возрастающими целыми позициями от 0 до 100%.')
    const gradientStops=rawStops?.map(({color,position})=>({color,position}))??rawStops
    const allow=keys(b.allow),deny=keys(b.deny)
    check(!allow.some(k=>deny.includes(k)),'Право нельзя одновременно разрешить и запретить.')
    manageable(me,roles,{id,name,color:solidColor,gradientStops:gradientStops??null,position,allow,deny,system:false})
    const affected=s.atomic(()=>{
      s.run('UPDATE roles SET position=position WHERE id=?',id)
      const previous=s.one<{name:string,color:string,position:number,allow:string,deny:string,gradientEnd:string|null,gradientStops:string|null}>(`SELECT r.name,r.color,r.position,r.allow,r.deny,g.gradientEnd,g.gradientStops
        FROM roles r LEFT JOIN role_gradients g ON g.roleId=r.id WHERE r.id=?`,id)
      const previousStops=storedRoleGradient(previous?.color,previous?.gradientStops,previous?.gradientEnd)
      const color=(gradientStops===undefined?previousStops:gradientStops)?.[0]?.color??solidColor
      if(minecraftRoleProtected(s,id))permit(me,'minecraft.permissions.manage')
      s.run(`INSERT INTO roles(id,name,color,position,allow,deny) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,position=excluded.position,
        allow=excluded.allow,deny=excluded.deny WHERE roles.system=0`,id,name,color,position,JSON.stringify(allow),JSON.stringify(deny))
      if(gradientStops===null)s.run('DELETE FROM role_gradients WHERE roleId=?',id)
      else if(gradientStops)s.run(`INSERT INTO role_gradients(roleId,gradientEnd,gradientStops) VALUES(?,?,?)
        ON CONFLICT(roleId) DO UPDATE SET gradientEnd=excluded.gradientEnd,gradientStops=excluded.gradientStops`,
        id,gradientStops.at(-1)!.color,JSON.stringify(gradientStops))
      const appearanceChanged=previous&&(previous.color!==color||Number(previous.position)!==position
        ||gradientStops!==undefined&&JSON.stringify(previousStops)!==JSON.stringify(gradientStops))
      if(!previous)s.audit(me.id,'role.create',id)
      else{
        if(appearanceChanged||previous.name!==name)s.audit(me.id,'role.settings',id)
        const oldAllow=JSON.parse(previous.allow) as string[],oldDeny=JSON.parse(previous.deny) as string[]
        if(allow.length!==oldAllow.length||deny.length!==oldDeny.length||allow.some(p=>!oldAllow.includes(p))||deny.some(p=>!oldDeny.includes(p)))
          s.audit(me.id,'role.permissions',id)
      }
      return appearanceChanged
        ?s.all<{userId:string}>('SELECT userId FROM membership WHERE roleId=?',id):[]
    })
    for(const {userId} of affected)publishProfileEvent(s,userId)
    return {ok:true,id}
  })
  route('POST','/api/admin/roles/:id/delete',(req,{id})=>{
    const me=actor(s,req,'roles.manage')
    editRole(s,me,s.roles(),id)
    const affected=s.atomic(()=>{
      s.run('UPDATE roles SET position=position WHERE id=?',id)
      if(minecraftRoleProtected(s,id))permit(me,'minecraft.permissions.manage')
      const members=s.all<{userId:string}>('SELECT userId FROM membership WHERE roleId=?',id)
      s.run('DELETE FROM roles WHERE id=? AND system=0',id)
      s.audit(me.id,'role.delete',id)
      return members
    })
    for(const {userId} of affected)publishProfileEvent(s,userId)
    return ok
  })
  route('POST','/api/admin/users/:id',async(req,{id})=>{
    const b=await json(req)
    const me=actor(s,req,'roles.view')
    check(b.isOwner===undefined,'Владение нельзя изменять через панель управления.',403)
    check(b.roleIds!==undefined||b.quota!==undefined)
    const hierarchyError='Нельзя менять себя, равного или старшего.'
    const roleChanged=s.atomic(()=>{
      s.run('UPDATE users SET quota=quota WHERE id=?',id)
      const roles=s.roles(),target=s.user(id,roles)
      const lower=me.id!==id&&highestRole(roles,target)<highestRole(roles,me)
      let roleChanged=false
      if(b.roleIds!==undefined){
        check(lower||me.isOwner&&target.isOwner,hierarchyError,403)
        permit(me,'roles.assign')
        check(Array.isArray(b.roleIds))
        const wanted=new Set(b.roleIds.map(k=>str(k)))
        check(!wanted.has('owner'),'Владение нельзя изменять через панель управления.',403)
        check(b.roleIds.length<=roles.length)
        if(!target.isOwner)wanted.add('everyone')
        for(const key of [...new Set([...target.roleIds,...wanted])].sort()){
          if(target.roleIds.includes(key)===wanted.has(key))continue
          if(changeRoleMembership(s,me,roles,target,key,wanted.has(key)))roleChanged=true
        }
        s.audit(me.id,'role.assign',id)
      }
      if(b.quota!==undefined){
        check(lower||me.isOwner&&me.id===id,hierarchyError,403)
        permit(me,'quota.manage')
        check(typeof b.quota==='number'&&Number.isSafeInteger(b.quota)&&b.quota>=0,'Некорректная квота.')
        s.run('UPDATE users SET quota=? WHERE id=?',b.quota,id)
        s.audit(me.id,'quota.set',id)
      }
      return roleChanged
    })
    if(roleChanged)publishProfileEvent(s,id)
    return ok
  })
  route('GET','/api/admin/upload-limits',req=>{
    actor(s,req,'quota.manage')
    const limits=getUploadLimits(s)
    const quota=Number(s.one<{quota:number|string|bigint}>('SELECT quota FROM shared_drive_settings WHERE id=1')?.quota??DEFAULT_SHARED_DRIVE_QUOTA_BYTES)
    const used=Number(s.one<{used:number|string|bigint}>('SELECT coalesce(sum(size),0) used FROM shared_drive_files')?.used??0)
    return {
      ...limits,
      maxRequestBodyBytes:MAX_REQUEST_BODY_BYTES,
      chatMediaInputMaxBytes:MAX_CHAT_MEDIA_INPUT_BYTES,
      chatMediaOutputMaxBytes:MAX_CHAT_IMAGE_OUTPUT_BYTES,
      watermediaMaxBytes:WATERMEDIA_UPLOAD_MAX_BYTES,
      sharedDrive:{quota,used},
    }
  })
  route('POST','/api/admin/upload-limits',async req=>{
    const b=await json(req)
    const me=actor(s,req,'quota.manage')
    check(b.chatMediaMaxBytes!==undefined||b.diskFileMaxBytes!==undefined,'Укажите хотя бы один лимит для сохранения.')
    const updated=setUploadLimits(s,{
      ...(b.chatMediaMaxBytes!==undefined?{chatMediaMaxBytes:b.chatMediaMaxBytes}:{}),
      ...(b.diskFileMaxBytes!==undefined?{diskFileMaxBytes:b.diskFileMaxBytes}:{}),
    })
    s.audit(me.id,'limits.set',JSON.stringify(updated))
    return {
      ...updated,
      maxRequestBodyBytes:MAX_REQUEST_BODY_BYTES,
      chatMediaInputMaxBytes:MAX_CHAT_MEDIA_INPUT_BYTES,
      chatMediaOutputMaxBytes:MAX_CHAT_IMAGE_OUTPUT_BYTES,
      watermediaMaxBytes:WATERMEDIA_UPLOAD_MAX_BYTES,
    }
  })
  route('GET','/api/admin/reports',req=>{
    const user=actor(s,req,'reports.view')
    s.audit(user.id,'reports.read','all')
    return {reports:s.all('SELECT reports.id,users.name ownerName,text,createdAt FROM reports JOIN users ON ownerId=users.id ORDER BY createdAt DESC LIMIT 100')}
  })
  route('POST','/api/reports',async req=>{
    const {text}=await json(req,800000)
    const me=actor(s,req,undefined,'desktop')
    check(typeof text==='string'&&text.trim()&&Buffer.byteLength(text)<=131072,'Отчет должен содержать от 1 байта до 128 КиБ.')
    s.run('INSERT INTO reports VALUES(?,?,?,?)',uuid(),me.id,text,now())
    return ok
  })
}
