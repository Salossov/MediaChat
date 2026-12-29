import {actor,check,json,now,ok,permissions,permit,Store,str,uuid,type User,type Role,type Routes} from './core'

function keys(raw:unknown){
  check(Array.isArray(raw)&&raw.length<=permissions.length&&raw.every(p=>permissions.includes(p)),'Неверный список прав.')
  return [...new Set<string>(raw)]
}
function highest(roles:Role[],user:User){
  return Math.max(...roles.filter(r=>user.roleIds.includes(r.id)).map(r=>r.position))
}
function manageable(user:User,roles:Role[],role:Role){
  check(!role.system&&role.position<highest(roles,user),'Нельзя менять системную, равную или более высокую роль.',403)
  check([...role.allow,...role.deny].every(p=>user.permissions.includes(p)),'Нельзя управлять правами, которых у вас нет.',403)
}
function editRole(s:Store,me:User,roles:Role[],id:string){
  const role=roles.find(r=>r.id===id)
  check(role,'Роль не найдена.',404)
  manageable(me,roles,role)
  for(const {userId} of s.all<{userId:string}>('SELECT userId FROM membership WHERE roleId=?',id)){
    check(userId!==me.id&&highest(roles,s.user(userId,roles))<highest(roles,me),'Роль используется игроком с равным или более высоким приоритетом.',403)
  }
}
export function administration(s:Store,route:Routes){
  route('GET','/api/admin',req=>{
    const me=actor(s,req,'roles.view')
    const roles=s.roles()
    const users=s.all<{id:string}>('SELECT id FROM users ORDER BY name').map(({id})=>{
      const user=s.user(id,roles)
      if(!me.roleIds.includes('owner')&&me.id!==id)user.email=''
      return user
    })
    return {users,roles,permissions}
  })
  route('POST','/api/admin/roles',async req=>{
    const b=await json(req)
    const me=actor(s,req,'roles.manage')
    const id=b.id===undefined?uuid():str(b.id)
    const roles=s.roles()
    if(b.id!==undefined)editRole(s,me,roles,id)
    const position=b.position
    check(typeof position==='number'&&Number.isSafeInteger(position)&&position>0,'Укажите положительный целый приоритет.')
    const name=str(b.name,48),color=str(b.color,7)
    check(/^#[0-9a-f]{6}$/i.test(color),'Неверный цвет.')
    const allow=keys(b.allow),deny=keys(b.deny)
    check(!allow.some(k=>deny.includes(k)),'Право нельзя одновременно разрешить и запретить.')
    manageable(me,roles,{id,name,color,position,allow,deny,system:false})
    s.atomic(()=>{
      s.run(`INSERT INTO roles(id,name,color,position,allow,deny) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,position=excluded.position,
        allow=excluded.allow,deny=excluded.deny WHERE roles.system=0`,id,name,color,position,JSON.stringify(allow),JSON.stringify(deny))
      s.audit(me.id,'role.save',id)
    })
    return {ok:true,id}
  })
  route('POST','/api/admin/roles/:id/delete',(req,{id})=>{
    const me=actor(s,req,'roles.manage')
    editRole(s,me,s.roles(),id)
    s.atomic(()=>{
      s.run('DELETE FROM roles WHERE id=? AND system=0',id)
      s.audit(me.id,'role.delete',id)
    })
    return ok
  })
  route('POST','/api/admin/users/:id',async(req,{id})=>{
    const b=await json(req)
    const me=actor(s,req,'roles.view')
    const roles=s.roles(),target=s.user(id,roles)
    check(me.id!==id&&highest(roles,target)<highest(roles,me),'Нельзя менять себя, равного или старшего.',403)
    check(b.roleIds!==undefined||b.quota!==undefined)
    return s.atomic(()=>{
      if(b.roleIds!==undefined){
        permit(me,'roles.assign')
        check(Array.isArray(b.roleIds)&&b.roleIds.length<=roles.length)
        const wanted=new Set(b.roleIds.map(k=>str(k)))
        wanted.add('everyone')
        for(const key of new Set([...target.roleIds,...wanted])){
          if(target.roleIds.includes(key)===wanted.has(key))continue
          const role=roles.find(r=>r.id===key)
          check(role,'Роль не найдена.',404)
          manageable(me,roles,role)
          if(wanted.has(key))s.run('INSERT INTO membership VALUES(?,?)',id,key)
          else s.run('DELETE FROM membership WHERE userId=? AND roleId=?',id,key)
        }
        s.audit(me.id,'role.assign',id)
      }
      if(b.quota!==undefined){
        permit(me,'quota.manage')
        check(typeof b.quota==='number'&&Number.isSafeInteger(b.quota)&&b.quota>=0,'Некорректная квота.')
        s.run('UPDATE users SET quota=? WHERE id=?',b.quota,id)
        s.audit(me.id,'quota.set',id)
      }
      return ok
    })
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
