import {check,now,Store,type User} from './core'

export function canonical(raw:unknown){
  check(typeof raw==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw),'Ожидается UUID Minecraft.')
  return raw
}
type Binding={userId:string,profileId:string,kind:'guest'|'licensed'}
export function license(s:Store,id:string){
  const key=s.one<{minecraft:string|null}>('SELECT minecraft FROM users WHERE id=?',id)?.minecraft
  return key?canonical(key.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')):null
}
export function bind(s:Store,user:User,profileId:string,kind:Binding['kind'],enroll:boolean){
  const previous=s.one<Binding>('SELECT * FROM identities WHERE userId=?',user.id)
  if(previous){
    check(previous.profileId===profileId&&previous.kind===kind,'Профиль уже закреплен. Изменение требует проверки и переноса данных администратором.',403)
    return previous.profileId
  }
  check(enroll,'Запросите у администратора предварительную привязку для этого мира.',403)
  check(!s.one('SELECT 1 FROM identities WHERE profileId=?',profileId),'Этот профиль Minecraft уже закреплен.',403)
  s.run('INSERT INTO identities VALUES(?,?,?,?)',user.id,profileId,kind,now())
  s.audit(user.id,'identity.'+kind,profileId)
  return profileId
}
export function mixedProfile(s:Store,user:User){
  const paid=license(s,user.id)
  return bind(s,user,paid??user.id,paid?'licensed':'guest',!!s.config.newWorld)
}
export function onlineProfile(s:Store,user:User,profileId:string){
  const paid=license(s,user.id)
  check(!paid||paid===profileId,'Профиль сервера не соответствует привязанной лицензии.',403)
  return bind(s,user,profileId,'licensed',true)
}
