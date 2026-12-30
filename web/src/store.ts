import { ref, watchEffect } from 'vue'
import { defineStore } from 'pinia'
import { Wardrobe, type Look, type Custom, type Part } from './model'
import { ApiError, errorText, get, lookImage, post, type DeviceRequest, type SavedLook, type SiteConfig, type User } from './api'

export const sections = { profile:'Профиль', converter:'Редактор' }
export const onlineSections = { profile:sections.profile, community:'Сообщество', messenger:'Чаты', files:'Диск', converter:sections.converter, packs:'Наборы', admin:'Администрирование' }
export const pages = { ...onlineSections, overview:'Обзор', download:'Скачать для Windows', wardrobe:'Гардероб', security:'Настройки', register:'Регистрация', login:'Вход', converter:'Видеоредактор' }
export type Page = keyof typeof pages
export const initialLook = (): Look => ({ skin:0, cape:1, wings:2, thin:false })
export function player(name:string,email:string,linked:boolean,id:string=crypto.randomUUID()){
  return { name,email,linked,id,isOwner:false,closed:false,look:initialLook(),
    files:{ skin:[],cape:[],wings:[] } as Record<Part,Custom[]> }
}
export const useSite = defineStore('site',()=>{
  const online=location.protocol==='http:'||location.protocol==='https:'
  const accounts=ref([player('Raphtalia','raphtalia@example.org',true,'a81f742c-5fca-4506-a29e-3c91933b92bc')])
  const account=ref(accounts.value[0])
  const page=ref<Page>(online?'login':'register')
  const user=ref<User|null>(null)
  const config=ref<SiteConfig|null>(null)
  const loading=ref(online)
  const startupError=ref(''),callbackError=ref(''),configError=ref('')
  const microsoftRegistration=ref(false)
  const deviceCode=ref(''),device=ref<DeviceRequest|null>(null),deviceError=ref(''),deviceLoading=ref(false)
  const lookError=ref(''),lookLoading=ref(false)
  const day=ref(false)
  const toast=ref('')
  let timer:number
  watchEffect(()=>{
    document.body.classList.toggle('day',day.value)
    document.title=pages[page.value]+' | MediaChat'
  })
  function note(text:string){
    clearTimeout(timer)
    toast.value=text
    timer=window.setTimeout(()=>toast.value='',3400)
  }
  function open(user:ReturnType<typeof player>,target:Page='overview'){
    account.value=user
    page.value=target
  }
  function conflict(name:string,email:string,except?:string){
    const same=accounts.value.filter(a=>a.id!==except)
    if(same.some(a=>a.name.toLowerCase()===name.toLowerCase()))return 'Этот ник уже занят.'
    if(same.some(a=>a.email.toLowerCase()===email.toLowerCase()))return 'Почта уже используется.'
    return ''
  }
  function can(permission:string){return user.value?.permissions.includes(permission)??false}
  function updateUser(profile:User){
    if(user.value?.id!==profile.id)return
    user.value=profile
    Object.assign(account.value,{name:profile.name,email:profile.email,linked:profile.linked})
  }
  const parts=['skin','cape','wings'] as const
  const savedNames={skin:'Сохраненный скин',cape:'Сохраненный плащ',wings:'Сохраненные элитры'}
  async function restoreLook(){
    if(!user.value||lookLoading.value)return
    const target=account.value, saved=user.value.look
    lookLoading.value=true
    lookError.value=''
    const restored=await Promise.allSettled(parts.map(async part=>{
      const path=saved[part]
      if(!path)return null
      const cached=target.files[part].find(choice=>choice.source===path)
      return cached ? {choice:cached,fresh:false} : {choice:{image:await lookImage(path),name:savedNames[part],source:path},fresh:true}
    }))
    if(account.value!==target){
      for(const result of restored)if(result.status==='fulfilled'&&result.value?.fresh)result.value.choice.image.close()
      return
    }
    lookLoading.value=false
    const look={...target.look,thin:saved.thin}
    restored.forEach((result,index)=>{
      const part=parts[index]
      if(result.status==='rejected')lookError.value='Не удалось загрузить сохраненные текстуры.'
      else if(result.value){
        if(result.value.fresh)target.files[part].push(result.value.choice)
        look[part]=result.value.choice
      }else look[part]=0
    })
    target.look=look
  }
  async function saveLook(look:Look){
    const target=account.value
    const data:SavedLook={skin:null,cape:null,wings:null,thin:look.thin}
    for(const part of parts){
      const image=look[part]===0?null:Wardrobe.texture(look,part)
      if(!image)continue
      const canvas=document.createElement('canvas')
      canvas.width=image.width
      canvas.height=image.height
      canvas.getContext('2d')!.drawImage(image,0,0)
      data[part]=canvas.toDataURL('image/png')
    }
    const profile=await post<User>('/api/look',data)
    if(account.value!==target)return
    updateUser(profile)
    target.look={...look}
  }
  function rememberDevice(code:string){
    deviceCode.value=code
    try{
      if(code)sessionStorage.setItem('mediachat-device',code)
      else sessionStorage.removeItem('mediachat-device')
    }catch{}
  }
  function dismissDevice(){
    rememberDevice('')
    device.value=null
    deviceError.value=''
    deviceLoading.value=false
  }
  function devicePath(code:string){return '/api/device/'+encodeURIComponent(code)}
  async function loadDevice(){
    const code=deviceCode.value, target=account.value
    if(!code||!user.value)return
    deviceLoading.value=true
    deviceError.value=''
    try{
      const result=await get<DeviceRequest>(devicePath(code))
      if(deviceCode.value===code&&account.value===target)device.value=result
    }catch(error){
      if(deviceCode.value===code&&account.value===target)deviceError.value=errorText(error)
    }finally{
      if(deviceCode.value===code&&account.value===target)deviceLoading.value=false
    }
  }
  async function approveDevice(){
    const code=deviceCode.value, target=account.value
    if(!code||!device.value||deviceLoading.value)return
    deviceLoading.value=true
    deviceError.value=''
    try{
      await post(devicePath(code)+'/approve')
      dismissDevice()
      note('Вход подтвержден')
    }catch(error){if(account.value===target)deviceError.value=errorText(error)}
    finally{if(account.value===target)deviceLoading.value=false}
  }
  async function loadConfig(){
    configError.value=''
    try{config.value=await get<SiteConfig>('/api/config')}
    catch(error){configError.value=errorText(error)}
  }
  async function openOnline(profile:User){
    const next=player(profile.name,profile.email,profile.linked,profile.id)
    next.look={skin:0,cape:0,wings:0,thin:profile.look.thin}
    open(next,new URL(location.href).searchParams.get('page')==='download'?'download':'overview')
    user.value=profile
    await Promise.all([restoreLook(),loadDevice()])
  }
  async function loadSession(){
    loading.value=true
    startupError.value=''
    try{await openOnline(await get<User>('/api/me'))}
    catch(error){if(!(error instanceof ApiError)||error.status!==401)startupError.value=errorText(error)}
    finally{loading.value=false}
  }
  function init(){
    if(!online)return
    const url=new URL(location.href)
    try{deviceCode.value=sessionStorage.getItem('mediachat-device')||''}catch{}
    if(url.searchParams.has('device'))rememberDevice(url.searchParams.get('device')||'')
    microsoftRegistration.value=url.searchParams.get('microsoft')==='register'
    callbackError.value=url.searchParams.get('error')||''
    if(microsoftRegistration.value)page.value='register'
    for(const key of ['device','error'])url.searchParams.delete(key)
    if(url.href!==location.href)history.replaceState(null,'',url)
    void loadConfig()
    void loadSession()
  }
  function microsoft(mode:'login'|'link'){
    if(config.value?.microsoft)location.assign('/api/microsoft/start?mode='+mode)
  }
  async function authenticate(credentials:{email:string;password:string;name?:string}){
    const profile=await post<User>(credentials.name!==undefined?'/api/register':'/api/login',credentials)
    callbackError.value=''
    if(microsoftRegistration.value){
      const url=new URL(location.href)
      url.searchParams.delete('microsoft')
      history.replaceState(null,'',url)
      microsoftRegistration.value=false
    }
    await openOnline(profile)
  }
  async function signOut(){
    try{await post('/api/logout')}
    catch(error){if(!(error instanceof ApiError)||error.status!==401)throw error}
    user.value=null
    account.value=accounts.value[0]
    device.value=null
    deviceError.value=''
    deviceLoading.value=false
    lookError.value=''
    lookLoading.value=false
    page.value='login'
  }
  return {
    online,accounts,account,page,day,toast,note,open,conflict,user,config,loading,startupError,callbackError,configError,
    microsoftRegistration,deviceCode,device,deviceError,deviceLoading,lookError,lookLoading,can,updateUser,
    restoreLook,saveLook,dismissDevice,loadDevice,approveDevice,loadConfig,loadSession,init,microsoft,authenticate,signOut
  }
})
