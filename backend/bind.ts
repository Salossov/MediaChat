import {join,resolve} from 'node:path'
import {check,root,Store} from './core'
import {bind,canonical,license} from './identity'
import {existsSync} from 'node:fs'

const dir=resolve(process.env.MEDIA_CHAT_DATA||join(root,'data'))
const [account,profile]=Bun.argv.slice(2)
if(!account||!profile||!existsSync(join(dir,'mediachat.sqlite'))){
  console.error('Укажите UUID аккаунта и проверенный UUID профиля. База должна существовать.')
  process.exit(1)
}
const s=new Store({dir,origin:'',serverKey:'',mods:'',exe:''})
try{
  s.atomic(()=>{
    const user=s.user(canonical(account))
    const paid=license(s,user.id)
    check(canonical(profile)===(paid??user.id),'Пара не соответствует лицензии или постоянному UUID гостя. Автоматический перенос данных запрещен.')
    bind(s,user,profile,paid?'licensed':'guest',true)
    console.log('Привязка подтверждена',user.name,user.id,profile)
  })
}finally{s.db.close()}
