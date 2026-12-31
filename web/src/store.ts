import { computed, ref, watchEffect } from 'vue'
import { defineStore } from 'pinia'
import { type Look, type Custom, type LookSource, type Part } from './model'
import { ApiError, errorText, get, lookImage, post, type DeviceRequest, type SavedLook, type SiteConfig, type User } from './api'
import { loadLocale, loadTheme, saveLocale, saveTheme, type Locale, type Theme } from './preferences'

export const sections = { profile:'Профиль', converter:'Редактор' }
export const onlineSections = { profile:sections.profile, messenger:'Чаты', files:'Диск', converter:sections.converter, packs:'Наборы', admin:'Администрирование' }
export const pages = { ...onlineSections, overview:'Обзор', download:'Скачать для Windows', wardrobe:'Гардероб', security:'Настройки', register:'Регистрация', login:'Вход', device:'Вход на устройстве', converter:'Видеоредактор' }
export const sectionLabels: Record<Locale, Record<keyof typeof onlineSections, string>> = {
  ru: { profile:'Профиль', messenger:'Чаты', files:'Диск', converter:'Редактор', packs:'Наборы', admin:'Администрирование' },
  en: { profile:'Profile', messenger:'Chats', files:'Drive', converter:'Editor', packs:'Packs', admin:'Admin' },
}
export const pageLabels: Record<Locale, Record<Page, string>> = {
  ru: { ...pages },
  en: {
    profile:'Profile', messenger:'Chats', files:'Drive', converter:'Video editor', packs:'Packs', admin:'Admin',
    overview:'Overview', download:'Download for Windows', wardrobe:'Wardrobe', security:'Settings',
    register:'Create account', login:'Sign in', device:'Device sign-in',
  },
}
export type Page = keyof typeof pages
export type MessengerView = 'chats' | 'friends' | 'reports'
export const initialLook = (): Look => ({ skin:null, cape:null, wings:null, thin:false })
export function player(name:string,email:string,linked:boolean,id:string=crypto.randomUUID()){
  return { name,email,linked,id,isOwner:false,closed:false,look:initialLook(),
    files:{ skin:[],cape:[],wings:[] } as Record<Part,Custom[]> }
}
const parts = ['skin','cape','wings'] as const
const savedNames: Record<Part,string> = { skin:'Свой скин', cape:'Свой плащ', wings:'Свои элитры' }
const officialNames: Record<Part,string> = { skin:'Скин Microsoft', cape:'Плащ Microsoft', wings:'Элитры Microsoft' }
function lookSignature(profile:User|null){
  if(!profile)return ''
  return JSON.stringify([profile.look, profile.officialLook??null, profile.effectiveLook??null])
}
function closeUnreferenced(list:Custom[], active:Custom|null, keepSources:Set<string>, kind:LookSource){
  for(let i=list.length-1;i>=0;i--){
    const item=list[i]!
    if(item===active||!item.source||item.kind!==kind)continue
    if(keepSources.has(item.source))continue
    list.splice(i,1)
    item.image.close()
  }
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
  const lookError=ref(''),lookLoading=ref(false),lookRefreshing=ref(false)
  const locale=ref<Locale>(loadLocale())
  const theme=ref<Theme>(loadTheme())
  const messengerView=ref<MessengerView>('chats')
  const chatTarget=ref<{channelId:string;messageId:string|null;nonce:number}|null>(null)
  let chatTargetSeq=0
  const day=computed({
    get:()=>theme.value==='light',
    set:(value:boolean)=>{theme.value=value?'light':'dark'}
  })
  const toast=ref('')
  let timer:number
  let lookEpoch=0
  let restoreSeq=0
  let refreshPromise:Promise<boolean>|null=null
  let profileEpoch=0
  let profileSse:EventSource|null=null
  let profileReconnectTimer:number|null=null
  let profileReconnectAttempts=0
  let profileLastEventId:string|null=null
  let profileOpenedOnce=false
  let profileRefreshPromise:Promise<void>|null=null
  let profileRefreshQueued=false
  let profileOnReady:((ev:MessageEvent<string>)=>void)|null=null
  let profileOnUpdate:((ev:MessageEvent<string>)=>void)|null=null
  function parseProfileEvent(raw:string){
    try{
      const data=JSON.parse(raw) as Record<string,unknown>
      return data&&typeof data==='object'&&!Array.isArray(data)?data:null
    }catch{return null}
  }
  function recordProfileEventId(ev:MessageEvent<string>,payload:Record<string,unknown>|null){
    if(ev.lastEventId&&ev.lastEventId.trim()){profileLastEventId=ev.lastEventId.trim();return}
    if(payload&&typeof payload.epoch==='string'&&typeof payload.seq==='number'){
      profileLastEventId=`${payload.epoch}:${payload.seq}`
    }
  }
  function clearProfileReconnect(){
    if(profileReconnectTimer!==null){
      clearTimeout(profileReconnectTimer)
      profileReconnectTimer=null
    }
  }
  function closeProfileEvents(resetCursor=false){
    clearProfileReconnect()
    if(profileSse){
      if(profileOnReady)profileSse.removeEventListener('ready',profileOnReady)
      if(profileOnUpdate)profileSse.removeEventListener('profile',profileOnUpdate)
      profileSse.onopen=null
      profileSse.onerror=null
      profileSse.close()
      profileSse=null
    }
    profileOnReady=null
    profileOnUpdate=null
    if(resetCursor){
      profileLastEventId=null
      profileOpenedOnce=false
      profileReconnectAttempts=0
    }
  }
  function refreshProfile(expectedEpoch:number,expectedUserId:string):Promise<void>{
    if(!online||expectedEpoch!==profileEpoch||user.value?.id!==expectedUserId)return Promise.resolve()
    if(profileRefreshPromise){
      profileRefreshQueued=true
      return profileRefreshPromise
    }
    const target=account.value
    let promise:Promise<void>|null=null
    promise=(async()=>{
      try{
        do{
          profileRefreshQueued=false
          const beforeLook=lookSignature(user.value)
          const profile=await get<User>('/api/me')
          if(expectedEpoch!==profileEpoch||account.value!==target||user.value?.id!==expectedUserId||profile.id!==expectedUserId)return
          updateUser(profile)
          if(lookSignature(profile)!==beforeLook)void restoreLook()
        }while(profileRefreshQueued&&expectedEpoch===profileEpoch&&user.value?.id===expectedUserId)
      }catch{}
      finally{
        if(profileRefreshPromise===promise)profileRefreshPromise=null
      }
    })()
    profileRefreshPromise=promise
    return promise
  }
  function scheduleProfileReconnect(expectedEpoch:number,expectedUserId:string){
    if(!online||profileReconnectTimer!==null||expectedEpoch!==profileEpoch||user.value?.id!==expectedUserId)return
    const delay=Math.min(30_000,2_000*Math.pow(2,Math.min(profileReconnectAttempts,4)))
    profileReconnectAttempts+=1
    profileReconnectTimer=window.setTimeout(()=>{
      profileReconnectTimer=null
      if(expectedEpoch===profileEpoch&&user.value?.id===expectedUserId)openProfileEvents(expectedEpoch,expectedUserId)
    },delay)
  }
  function openProfileEvents(expectedEpoch:number,expectedUserId:string){
    if(!online||typeof EventSource==='undefined'||expectedEpoch!==profileEpoch||user.value?.id!==expectedUserId)return
    closeProfileEvents(false)
    const url=profileLastEventId?'/api/profile/events?since='+encodeURIComponent(profileLastEventId):'/api/profile/events'
    let source:EventSource
    try{source=new EventSource(url,{withCredentials:true})}
    catch{scheduleProfileReconnect(expectedEpoch,expectedUserId);return}
    profileSse=source
    source.onopen=()=>{
      if(expectedEpoch!==profileEpoch||profileSse!==source)return
      profileReconnectAttempts=0
      clearProfileReconnect()
    }
    profileOnReady=(ev:MessageEvent<string>)=>{
      if(expectedEpoch!==profileEpoch||profileSse!==source)return
      const payload=parseProfileEvent(ev.data)
      recordProfileEventId(ev,payload)
      const shouldRefresh=!profileOpenedOnce||payload?.resync===true
      profileOpenedOnce=true
      if(shouldRefresh)void refreshProfile(expectedEpoch,expectedUserId)
    }
    profileOnUpdate=(ev:MessageEvent<string>)=>{
      if(expectedEpoch!==profileEpoch||profileSse!==source)return
      const payload=parseProfileEvent(ev.data)
      if(!payload||payload.type!=='profile'||payload.userId!==expectedUserId)return
      recordProfileEventId(ev,payload)
      void refreshProfile(expectedEpoch,expectedUserId)
    }
    source.addEventListener('ready',profileOnReady)
    source.addEventListener('profile',profileOnUpdate)
    source.onerror=()=>{
      if(expectedEpoch!==profileEpoch||profileSse!==source)return
      closeProfileEvents(false)
      scheduleProfileReconnect(expectedEpoch,expectedUserId)
    }
  }
  function setLocale(next:Locale){
    locale.value=next
    saveLocale(next)
  }
  function setTheme(next:Theme){
    theme.value=next
    saveTheme(next)
  }
  function toggleTheme(){setTheme(theme.value==='dark'?'light':'dark')}
  function toggleLocale(){setLocale(locale.value==='ru'?'en':'ru')}
  watchEffect(()=>{
    saveTheme(theme.value)
    saveLocale(locale.value)
    document.documentElement.dataset.theme=theme.value
    document.documentElement.style.colorScheme=theme.value
    document.documentElement.lang=locale.value
    document.body.classList.toggle('day',theme.value==='light')
    document.title=pageLabels[locale.value][page.value]+' | MediaChat'
  })
  const t=(ru:string,en:string)=>locale.value==='en'?en:ru
  function note(text:string){
    clearTimeout(timer)
    toast.value=text
    timer=window.setTimeout(()=>toast.value='',3400)
  }
  function open(next:ReturnType<typeof player>,target:Page='overview'){
    account.value=next
    page.value=target
  }
  function conflict(name:string,email:string,except?:string){
    const same=accounts.value.filter(a=>a.id!==except)
    if(same.some(a=>a.name.toLowerCase()===name.toLowerCase()))return 'Этот ник уже занят.'
    if(same.some(a=>a.email.toLowerCase()===email.toLowerCase()))return 'Почта уже используется.'
    return ''
  }
  function can(permission:string){return user.value?.permissions.includes(permission)??false}
  function openChat(channelId:string,messageId:string|null=null){
    if(!channelId)return
    messengerView.value='chats'
    page.value='messenger'
    chatTarget.value={channelId,messageId,nonce:++chatTargetSeq}
  }
  function clearChatTarget(nonce:number){
    if(chatTarget.value?.nonce===nonce)chatTarget.value=null
  }
  function updateUser(profile:User){
    if(user.value?.id!==profile.id)return
    const changed=lookSignature(user.value)!==lookSignature(profile)
    user.value=profile
    Object.assign(account.value,{name:profile.name,email:profile.email,linked:profile.linked})
    if(changed)lookEpoch++
  }
  async function loadPartEntry(target:ReturnType<typeof player>,part:Part,path:string|null,name:string,kind:LookSource){
    if(!path)return null
    const cached=target.files[part].find(choice=>choice.source===path&&(choice.kind??'custom')===kind)
    return cached ? {choice:cached,fresh:false} : {choice:{image:await lookImage(path),name,source:path,kind},fresh:true}
  }
  async function restoreLook(){
    if(!user.value)return
    const seq=++restoreSeq
    const target=account.value
    const saved=user.value.look
    const official=user.value.officialLook
    lookLoading.value=true
    lookError.value=''
    const restored=await Promise.all(parts.map(async part=>{
      const [customRes,officialRes]=await Promise.allSettled([
        loadPartEntry(target,part,saved[part],savedNames[part],'custom'),
        loadPartEntry(target,part,official?.[part]??null,officialNames[part],'official'),
      ])
      return {part,customRes,officialRes}
    }))
    if(account.value!==target||seq!==restoreSeq){
      for(const entry of restored){
        if(entry.customRes.status==='fulfilled'&&entry.customRes.value?.fresh)entry.customRes.value.choice.image.close()
        if(entry.officialRes.status==='fulfilled'&&entry.officialRes.value?.fresh)entry.officialRes.value.choice.image.close()
      }
      return
    }
    lookLoading.value=false
    const nextLook=initialLook()
    let customFailed=false
    for(const {part,customRes,officialRes} of restored){
      const keepCustom=new Set<string>()
      const keepOfficial=new Set<string>()
      let customChoice:Custom|null=null
      let officialChoice:Custom|null=null
      if(officialRes.status==='fulfilled'&&officialRes.value){
        officialChoice=officialRes.value.choice
        if(officialChoice.source)keepOfficial.add(officialChoice.source)
        if(officialRes.value.fresh)target.files[part].unshift(officialChoice)
      }
      if(customRes.status==='rejected'){
        customFailed=true
      }else if(customRes.value){
        customChoice=customRes.value.choice
        if(customChoice.source)keepCustom.add(customChoice.source)
        if(customRes.value.fresh)target.files[part].push(customChoice)
      }
      const active=customChoice??officialChoice??null
      nextLook[part]=active
      closeUnreferenced(target.files[part],active,keepCustom,'custom')
      closeUnreferenced(target.files[part],active,keepOfficial,'official')
    }
    nextLook.thin=nextLook.skin?.kind==='custom'
      ?saved.thin
      :(nextLook.skin?.kind==='official'?Boolean(official?.thin):false)
    if(customFailed)lookError.value='Не удалось загрузить сохраненные текстуры.'
    target.look=nextLook
  }
  async function refreshLook():Promise<boolean>{
    if(!online||!user.value||!user.value.linked)return false
    if(refreshPromise)return refreshPromise
    const target=account.value
    const before=lookSignature(user.value)
    const token=lookEpoch
    lookRefreshing.value=true
    const promise=get<User>('/api/look')
      .then(async profile=>{
        if(account.value!==target||token!==lookEpoch||!user.value||user.value.id!==profile.id)return false
        const changed=lookSignature(profile)!==before
        if(!changed)return false
        updateUser(profile)
        await restoreLook()
        return true
      })
      .catch(()=>false)
      .finally(()=>{
        if(refreshPromise===promise)refreshPromise=null
        if(account.value===target)lookRefreshing.value=false
      })
    refreshPromise=promise
    return promise
  }
  async function saveLook(look:Look){
    const target=account.value
    const customSkin=look.skin?.kind==='custom'?look.skin:null
    const data:SavedLook={
      skin:null,
      cape:null,
      wings:null,
      thin:customSkin?look.thin:false
    }
    for(const part of parts){
      const choice=look[part]
      if(choice?.kind!=='custom')continue
      const canvas=document.createElement('canvas')
      canvas.width=choice.image.width
      canvas.height=choice.image.height
      canvas.getContext('2d')!.drawImage(choice.image,0,0)
      data[part]=canvas.toDataURL('image/png')
    }
    lookEpoch++
    const profile=await post<User>('/api/look',data)
    if(account.value!==target)return
    updateUser(profile)
    const nextLook=initialLook()
    for(const part of parts){
      const chosen=look[part]
      const savedUrl=profile.look[part]
      const officialUrl=profile.officialLook?.[part]??null
      const keepCustom=new Set<string>()
      const keepOfficial=new Set<string>()
      let customChoice:Custom|null=null
      let officialChoice:Custom|null=null
      if(savedUrl&&chosen?.kind==='custom'){
        const savedChoice:Custom=chosen.source===savedUrl
          ?chosen
          :{...chosen,source:savedUrl}
        if(!target.files[part].includes(savedChoice))target.files[part].push(savedChoice)
        customChoice=savedChoice
        keepCustom.add(savedUrl)
      }
      if(officialUrl){
        officialChoice=target.files[part].find(c=>c.kind==='official'&&c.source===officialUrl)
          ??target.files[part].find(c=>c.kind==='official')
          ??null
        if(officialChoice){
          officialChoice.source=officialUrl
          keepOfficial.add(officialUrl)
        }
      }
      nextLook[part]=customChoice??officialChoice??null
      closeUnreferenced(target.files[part],nextLook[part],keepCustom,'custom')
      closeUnreferenced(target.files[part],nextLook[part],keepOfficial,'official')
    }
    nextLook.thin=nextLook.skin?.kind==='custom'
      ?profile.look.thin
      :(nextLook.skin?.kind==='official'?Boolean(profile.officialLook?.thin):false)
    target.look=nextLook
    if(parts.some(p=>Boolean(profile.officialLook?.[p])&&!target.files[p].some(c=>c.kind==='official'))){
      void restoreLook()
    }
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
    if(page.value==='device')page.value=user.value?'overview':'login'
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
      note(t('Вход подтвержден','Sign-in approved'))
    }catch(error){if(account.value===target)deviceError.value=errorText(error)}
    finally{if(account.value===target)deviceLoading.value=false}
  }
  async function loadConfig(){
    configError.value=''
    try{config.value=await get<SiteConfig>('/api/config')}
    catch(error){configError.value=errorText(error)}
  }
  async function openOnline(profile:User){
    lookEpoch++
    restoreSeq++
    refreshPromise=null
    profileEpoch++
    profileRefreshPromise=null
    profileRefreshQueued=false
    closeProfileEvents(true)
    const next=player(profile.name,profile.email,profile.linked,profile.id)
    next.look=initialLook()
    const queryPage=new URL(location.href).searchParams.get('page')
    const initialPage:Page=deviceCode.value?'device':queryPage==='download'?'download':'overview'
    open(next,initialPage)
    user.value=profile
    openProfileEvents(profileEpoch,profile.id)
    await Promise.all([restoreLook(),loadDevice()])
    if(profile.linked)void refreshLook()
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
    else if(url.searchParams.get('page')==='community'){
      page.value='messenger'
      messengerView.value='friends'
    }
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
    lookEpoch++
    restoreSeq++
    refreshPromise=null
    profileEpoch++
    profileRefreshPromise=null
    profileRefreshQueued=false
    closeProfileEvents(true)
    user.value=null
    account.value=accounts.value[0]
    device.value=null
    deviceError.value=''
    deviceLoading.value=false
    lookError.value=''
    lookLoading.value=false
    lookRefreshing.value=false
    page.value='login'
  }
  return {
    online,accounts,account,page,locale,theme,day,t,setLocale,setTheme,toggleTheme,toggleLocale,messengerView,chatTarget,openChat,clearChatTarget,toast,note,open,openOnline,conflict,user,config,loading,startupError,callbackError,configError,
    microsoftRegistration,deviceCode,device,deviceError,deviceLoading,lookError,lookLoading,lookRefreshing,can,updateUser,
    restoreLook,refreshLook,saveLook,dismissDevice,loadDevice,approveDevice,loadConfig,loadSession,init,microsoft,authenticate,signOut
  }
})
