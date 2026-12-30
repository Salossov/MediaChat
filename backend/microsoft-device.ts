import {check,session,type Routes,type Store,type User} from './core'
import {microsoftDevicePoll,microsoftDeviceStart,microsoftEnabled,type MicrosoftDevice,type MinecraftProfile} from './microsoft'

type Attempt={device?:MicrosoftDevice,expires:number,nextPoll:number,polling:boolean}

export function registerMicrosoftDeviceLink(s:Store,route:Routes,link:(sessionHash:string,profile:MinecraftProfile)=>Promise<User>){
  const attempts=new Map<string,Attempt>()
  function challenge(attempt:Attempt){
    const {userCode,verificationUrl,interval}=attempt.device!
    return {userCode,verificationUrl,intervalSeconds:interval,expiresIn:Math.ceil((attempt.expires-Date.now())/1000)}
  }
  route('POST','/api/microsoft/device/start',async req=>{
    const owner=session(s,req,'web')
    check(microsoftEnabled(),'Приложение Microsoft не настроено.',503)
    const now=Date.now()
    for(const [key,attempt] of attempts)if(attempt.expires<=now&&!attempt.polling)attempts.delete(key)
    const previous=attempts.get(owner.hash)
    if(previous){
      check(previous.device,'Код Microsoft еще запрашивается.',429)
      return challenge(previous)
    }
    check(attempts.size<128,'Слишком много запросов Microsoft. Повторите позже.',503)
    const attempt:Attempt={expires:now+30_000,nextPoll:0,polling:false}
    attempts.set(owner.hash,attempt)
    try{
      const device=await microsoftDeviceStart()
      attempt.device=device
      attempt.expires=Date.now()+device.expiresIn*1000
      attempt.nextPoll=Date.now()+device.interval*1000
      return challenge(attempt)
    }catch{
      attempts.delete(owner.hash)
      check(false,'Не удалось получить код подтверждения Microsoft. Повторите позже.',502)
    }
  })

  route('POST','/api/microsoft/device/poll',async req=>{
    const owner=session(s,req,'web')
    const attempt=attempts.get(owner.hash),now=Date.now()
    check(attempt?.device&&attempt.expires>now,'Код Microsoft истек. Запросите новый.',410)
    const device=attempt.device
    const pending=()=>({pending:true,intervalSeconds:Math.max(device.interval,Math.ceil((attempt.nextPoll-Date.now())/1000))})
    if(attempt.polling||attempt.nextPoll>now)return pending()
    attempt.polling=true
    attempt.nextPoll=now+device.interval*1000
    try{
      const profile=await microsoftDevicePoll(device.deviceCode).catch(error=>{
        attempts.delete(owner.hash)
        check(false,error instanceof Error?error.message:'Не удалось подтвердить лицензию Minecraft Java.',502)
      })
      if(profile==='slow_down'){
        device.interval=Math.min(120,device.interval+5)
        attempt.nextPoll=Date.now()+device.interval*1000
      }
      if(typeof profile==='string')return pending()
      try{return {pending:false,user:await link(owner.hash,profile)}}
      finally{attempts.delete(owner.hash)}
    }finally{attempt.polling=false}
  })
}
