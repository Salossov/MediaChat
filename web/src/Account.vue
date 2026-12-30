<script setup lang="ts">
import {computed,onMounted,ref,watch} from 'vue'
import {ArrowLeft,BarChart3,Copy,Download,Lock,LogOut,Trash2,Upload,UserRound,X} from 'lucide-vue-next'
import { useSite } from './store'
import { errorText, get, post, siteUrl, type User } from './api'
import Avatar from './Avatar.vue'
import Player from './Player.vue'
import PlayerStats from './PlayerStats.vue'
import Microsoft from './Microsoft.vue'
import MicrosoftDeviceLink from './MicrosoftDeviceLink.vue'
import Security from './Security.vue'
import Field from './Field.vue'
import './profile.css'

type StatsSummary = {
  online: boolean
  onlineServerName: string | null
  totals: {
    playtimeSec: number
    sessionsCount: number
    achievementsCount: number
  }
}

const site=useSite()
const t=site.t
defineEmits<{logout:[],'open-download':[]}>()
const user=site.account
const profile=computed(()=>site.user)
const displayName=computed(()=>profile.value?.name??user.name)
const demoHandle=ref(user.name.toLowerCase())
const demoMcName=ref(user.name)
const demoAvatar=ref<string|null>(null)
const handle=computed(()=>{
  if(site.online)return profile.value?.handle?`@${profile.value.handle}`:''
  return demoHandle.value?`@${demoHandle.value}`:''
})
const minecraftName=computed(()=>site.online?(profile.value?.minecraftName??null):demoMcName.value)
const minecraftLocked=computed(()=>Boolean(profile.value?.minecraftNameLocked??(site.online?profile.value?.linked:user.linked)))
const avatarSrc=computed(()=>{
  if(!site.online)return demoAvatar.value
  const raw=profile.value?.avatarUrl
  return raw?siteUrl(raw)??null:null
})
const effectiveSkinUrl=computed(()=>{
  if(!site.online)return null
  const raw=profile.value?.effectiveLook?.skin??profile.value?.look?.skin??profile.value?.officialLook?.skin
  return raw?siteUrl(raw)??null:null
})
const overviewView=ref<'overview'|'stats'>('overview')
const summary=ref<StatsSummary|null>(null)
const summaryError=ref('')
let summaryReq=0

watch(()=>site.page,()=>{
  if(site.page!=='overview')overviewView.value='overview'
})
watch(()=>user.id,()=>{
  demoHandle.value=user.name.toLowerCase()
  demoMcName.value=user.name
  demoAvatar.value=null
  avatarError.value=''
  overviewView.value='overview'
  summary.value=null
  summaryError.value=''
  if(site.online)void loadSummary()
})

function formatDuration(sec:number){
  const total=Math.max(0,Math.floor(sec))
  const hours=Math.floor(total/3600)
  const minutes=Math.floor((total%3600)/60)
  if(hours>0)return `${hours} ч ${minutes} мин`
  if(minutes>0)return `${minutes} мин`
  return `${total} сек`
}

async function loadSummary(){
  if(!site.online)return
  const seq=++summaryReq
  summaryError.value=''
  try{
    const res=await get<StatsSummary>('/api/stats/me')
    if(seq!==summaryReq)return
    summary.value=res
  }catch{
    if(seq!==summaryReq)return
    summaryError.value='Нет данных'
  }
}

const nowMs=ref(Date.now())
function cooldownUntil(iso?:string|null){
  if(!iso)return ''
  const ts=Date.parse(iso)
  if(!Number.isFinite(ts)||ts<=nowMs.value)return ''
  return new Date(ts).toLocaleString('ru',{dateStyle:'medium',timeStyle:'short'})
}
const displayCooldown=computed(()=>site.online?cooldownUntil(profile.value?.displayNameNextAt):'')
const minecraftCooldown=computed(()=>site.online?cooldownUntil(profile.value?.minecraftNameNextAt):'')

const dialog=ref<HTMLDialogElement>()
const avatarInput=ref<HTMLInputElement>()
const titles={
  name:'Отображаемое имя',
  minecraft:'Ник Minecraft',
  email:'Изменить почту',
  pass:'Сменить пароль',
  link:'Привязать Microsoft',
  unlink:'Отвязать Microsoft',
  end:'Завершить сеанс'
}
const action=ref<keyof typeof titles>('name')
const entry=ref(''),error=ref(''),again=ref(''),current=ref('')
const pending=ref(false),avatarPending=ref(false),avatarError=ref('')
const mfaEnabled=ref(false),mfaCode=ref('')
onMounted(async()=>{
  if(!site.online)return
  if(site.user?.linked)void site.refreshLook()
  void loadSummary()
  try{mfaEnabled.value=(await get<{enabled:boolean}>('/api/security')).enabled}catch{}
})

function edit(key:keyof typeof titles){
  nowMs.value=Date.now()
  if(key==='name'&&displayCooldown.value)return
  if(key==='minecraft'&&(minecraftLocked.value||minecraftCooldown.value))return
  if(site.online&&key==='link'){site.microsoft('link');return}
  action.value=key
  entry.value=key==='name'?displayName.value:key==='minecraft'?(minecraftName.value??''):key==='email'?user.email:''
  error.value=''
  again.value=''
  current.value=''
  mfaCode.value=''
  dialog.value?.showModal()
}

function readDataUrl(file:File){
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>typeof reader.result==='string'?resolve(reader.result):reject(new Error('Не удалось прочитать изображение.'))
    reader.onerror=()=>reject(new Error('Не удалось прочитать изображение.'))
    reader.readAsDataURL(file)
  })
}

async function prepareAvatar(file:File){
  if(!/^image\/(png|jpe?g|webp)$/.test(file.type))throw new Error('Выберите изображение PNG, JPEG или WebP.')
  if(file.size>5*1024*1024)throw new Error('Размер изображения превышает 5 МБ.')
  const direct=await readDataUrl(file)
  if(direct.length<=150000)return direct
  const bitmap=await createImageBitmap(file)
  try{
    const size=Math.min(256,Math.max(bitmap.width,bitmap.height))
    const side=Math.min(bitmap.width,bitmap.height)
    const sx=(bitmap.width-side)/2,sy=(bitmap.height-side)/2
    const canvas=document.createElement('canvas')
    canvas.width=size
    canvas.height=size
    canvas.getContext('2d')!.drawImage(bitmap,sx,sy,side,side,0,0,size,size)
    const webp=canvas.toDataURL('image/webp',0.86)
    const out=webp.startsWith('data:image/webp')?webp:canvas.toDataURL('image/png')
    if(out.length>170000)throw new Error('Изображение слишком большое. Выберите файл поменьше.')
    return out
  }finally{
    bitmap.close()
  }
}

async function applyAvatar(data:string|null){
  if(avatarPending.value)return
  avatarError.value=''
  if(!site.online){
    demoAvatar.value=data
    site.note(data?'Аватар обновлен':'Аватар удален')
    return
  }
  const target=user
  avatarPending.value=true
  try{
    const updated=await post<User>('/api/profile/avatar',{data})
    if(site.account!==target)return
    site.updateUser(updated)
    site.note(data?'Аватар обновлен':'Аватар удален')
  }catch(cause){
    if(site.account===target)avatarError.value=errorText(cause)
  }finally{
    avatarPending.value=false
  }
}

async function onAvatarPick(event:Event){
  const input=event.target as HTMLInputElement
  const file=input.files?.[0]
  input.value=''
  if(!file)return
  avatarError.value=''
  try{
    const data=await prepareAvatar(file)
    await applyAvatar(data)
  }catch(cause){
    avatarError.value=errorText(cause)
  }
}

async function save(){
  if(pending.value)return
  nowMs.value=Date.now()
  const key=action.value
  const value=entry.value.trim()
  if(key==='pass'&&entry.value!==again.value){error.value='Пароли не совпадают.';return}
  if(key==='name'&&!value){error.value='Введите отображаемое имя.';return}
  if(key==='name'&&displayCooldown.value){error.value=`Можно изменить после ${displayCooldown.value}.`;return}
  if(key==='minecraft'&&(minecraftLocked.value||minecraftCooldown.value)){error.value=minecraftLocked.value?'Ник Minecraft закреплен за лицензией Microsoft.':`Можно изменить после ${minecraftCooldown.value}.`;return}
  if(site.online){
    pending.value=true
    error.value=''
    try{
      let updated:User
      if(key==='unlink')updated=await post<User>('/api/unlink')
      else if(key==='end')updated=await post<User>('/api/revoke')
      else if(key==='name')updated=await post<User>('/api/profile',{name:value})
      else if(key==='minecraft')updated=await post<User>('/api/profile',{minecraftName:value})
      else if(key==='email')updated=await post<User>('/api/profile',{email:value.toLowerCase(),currentPassword:current.value,code:mfaCode.value.trim()})
      else updated=await post<User>('/api/profile',{password:entry.value,currentPassword:current.value,code:mfaCode.value.trim()})
      if(site.account!==user)return
      site.updateUser(updated)
      dialog.value?.close()
      site.note(key==='end'?'Остальные сеансы завершены':'Профиль обновлен')
    }catch(cause){error.value=errorText(cause)}
    finally{pending.value=false}
    return
  }
  if(key==='name'){
    error.value=site.conflict(value,user.email,user.id)
    if(error.value)return
    user.name=value
  }else if(key==='minecraft'){
    demoMcName.value=value
  }else if(key==='email'){
    error.value=site.conflict(user.name,value,user.id)
    if(error.value)return
    user.email=value
  }else if(key==='link'||key==='unlink'){
    user.linked=key==='link'
  }else if(key==='end'){
    user.closed=true
  }
  entry.value=''
  dialog.value?.close()
  site.note(key==='pass'?'Демо-режим. Пароли не сохраняются.':'Профиль обновлен')
}
async function copy(){
  try{await navigator.clipboard.writeText(user.id);site.note('UUID скопирован')}
  catch{site.note('Выделите UUID и скопируйте вручную.')}
}
</script>
<template>
  <div class="profile-layout" :class="{'profile-overview':site.page==='overview'&&overviewView==='overview','profile-stats-screen':site.page==='overview'&&overviewView==='stats'}">
    <input ref="avatarInput" class="profile-avatar-input" type="file" accept="image/png,image/jpeg,image/webp" aria-label="Загрузить аватар" @change="onAvatarPick">
    <template v-if="site.page==='overview'&&overviewView==='stats'">
      <div class="profile-stats-bar">
        <button type="button" class="secondary" data-action="back-overview" @click="overviewView='overview';loadSummary()">
          <ArrowLeft :size="16" aria-hidden="true"/>{{t('К обзору','Back to overview')}}
        </button>
      </div>
      <PlayerStats v-if="site.online" class="profile-stats"/>
      <p v-else class="profile-empty-note">{{t('Войдите, чтобы увидеть статистику.','Sign in to see your stats.')}}</p>
    </template>
    <template v-else-if="site.page==='overview'">
      <Player :look="user.look" part="skin"/>
      <section class="profile-info" aria-label="Обзор профиля">
        <div class="profile-identity">
          <div class="profile-identity-head">
            <div class="profile-avatar-frame">
              <Avatar :look="user.look" :url="avatarSrc" :skin-url="effectiveSkinUrl"/>
            </div>
            <div class="profile-name-row">
              <h2>{{displayName}}</h2>
              <p class="profile-subline">
                <span v-if="handle" class="profile-handle">{{handle}}</span>
                <span v-if="minecraftName&&minecraftName!==displayName" class="profile-meta">{{minecraftName}}</span>
              </p>
              <p v-if="summary?.online&&summary.onlineServerName" class="profile-live">
                <span class="profile-live-dot" aria-hidden="true"></span>
                {{t('На сервере','Playing on')}} {{summary.onlineServerName}}
              </p>
            </div>
          </div>
          <div v-if="site.online" class="profile-summary" aria-label="Краткая статистика">
            <template v-if="summary">
              <div class="profile-summary-item">
                <strong>{{formatDuration(summary.totals.playtimeSec)}}</strong>
                <span>{{t('В игре','Playtime')}}</span>
              </div>
              <div class="profile-summary-item">
                <strong>{{summary.totals.sessionsCount.toLocaleString(site.locale)}}</strong>
                <span>{{t('Сеансы','Sessions')}}</span>
              </div>
              <div class="profile-summary-item">
                <strong>{{summary.totals.achievementsCount.toLocaleString(site.locale)}}</strong>
                <span>{{t('Достижения','Advancements')}}</span>
              </div>
            </template>
            <span v-else-if="summaryError" class="profile-meta">{{summaryError}}</span>
            <span v-else class="profile-meta">{{t('Загрузка…','Loading…')}}</span>
          </div>
          <div class="profile-actions">
            <button type="button" class="primary" @click="site.page='wardrobe'">{{t('Гардероб','Wardrobe')}}</button>
            <button v-if="site.online" type="button" class="secondary" data-action="open-stats" @click="overviewView='stats'">
              <BarChart3 :size="16" aria-hidden="true"/>{{t('Статистика','Stats')}}
            </button>
            <button type="button" class="secondary" @click="site.page='profile'">{{t('Данные профиля','Profile details')}}</button>
          </div>
        </div>
      </section>
    </template>
    <section v-else-if="site.page==='profile'" class="profile-info" aria-label="Данные профиля">
      <section class="profile-details" aria-label="Учетная запись">
        <div class="profile-detail">
          <div class="profile-avatar-row">
            <div class="profile-avatar-frame compact">
              <Avatar :look="user.look" :url="avatarSrc" :skin-url="effectiveSkinUrl"/>
            </div>
            <div>
              <h3>{{t('Аватар','Avatar')}}</h3>
              <span v-if="avatarError" class="error" role="alert">{{avatarError}}</span>
            </div>
          </div>
          <div class="profile-avatar-controls">
            <button type="button" class="secondary" :disabled="avatarPending" @click="avatarInput?.click()">
              <Upload :size="16" aria-hidden="true"/>{{avatarSrc?t('Сменить','Change'):t('Загрузить','Upload')}}
            </button>
            <button v-if="avatarSrc" type="button" class="subtle" :disabled="avatarPending" @click="applyAvatar(null)">
              <Trash2 :size="16" aria-hidden="true"/>{{t('Удалить','Remove')}}
            </button>
          </div>
        </div>
        <div class="profile-detail">
          <div>
            <h3>{{t('Отображаемое имя','Display name')}}</h3>
            <p class="profile-value">{{displayName}}</p>
            <p v-if="displayCooldown" class="profile-meta">Можно изменить после {{displayCooldown}}</p>
          </div>
          <button type="button" class="secondary" :disabled="!!displayCooldown" @click="edit('name')">{{t('Изменить','Edit')}}</button>
        </div>
        <div class="profile-detail">
          <div>
            <h3>{{t('Постоянный ник','Permanent handle')}}</h3>
            <p class="profile-handle">{{handle||'Не задан'}}</p>
          </div>
          <span class="profile-meta">Неизменяемый</span>
        </div>
        <div class="profile-detail">
          <div>
            <h3>{{t('Ник Minecraft','Minecraft username')}}</h3>
            <p class="profile-value">{{minecraftName||(minecraftLocked?'По лицензии Microsoft':'Не указан')}}</p>
            <p v-if="minecraftLocked" class="profile-meta"><Lock :size="14" aria-hidden="true"/>Подтвержден лицензией Microsoft</p>
            <p v-else-if="minecraftCooldown" class="profile-meta">Можно изменить после {{minecraftCooldown}}</p>
          </div>
          <button v-if="!minecraftLocked" type="button" class="secondary" :disabled="!!minecraftCooldown" @click="edit('minecraft')">{{t('Изменить','Edit')}}</button>
        </div>
        <div class="profile-detail">
          <div><h3>UUID сети</h3><p class="profile-uuid">{{user.id}}</p></div>
          <button class="icon" aria-label="Скопировать UUID" title="Скопировать UUID" @click="copy"><Copy :size="17" aria-hidden="true"/></button>
        </div>
        <div class="profile-detail">
          <div><h3>Электронная почта</h3><p>{{user.email}}</p></div>
          <button class="secondary" aria-label="Изменить электронную почту" @click="edit('email')">Изменить</button>
        </div>
        <div v-if="site.online&&site.config?.desktop" class="profile-detail">
          <div>
            <h3>MediaChat для Windows</h3>
            <p>Установка и обновление сборок Minecraft</p>
          </div>
          <button type="button" class="secondary" aria-label="Скачать MediaChat для Windows" @click="$emit('open-download')">
            <Download :size="17" aria-hidden="true"/>Скачать
          </button>
        </div>
      </section>
    </section>
    <div v-else-if="site.page==='security'" class="profile-settings">
      <section class="profile-details" aria-label="Способы входа">
        <div class="profile-detail">
          <div>
            <h3 class="profile-detail-label"><Microsoft/>Microsoft</h3>
            <p>{{user.linked?'Аккаунт привязан':'Аккаунт не привязан'}}</p>
            <p v-if="site.online&&!user.linked&&!site.config?.microsoft">Привязка сейчас недоступна.</p>
          </div>
          <div class="notice-actions">
            <MicrosoftDeviceLink v-if="site.online&&site.config?.microsoft&&!user.linked"/>
            <button type="button" class="secondary" :disabled="site.online&&!user.linked&&!site.config?.microsoft" @click="edit(user.linked?'unlink':'link')">{{user.linked?'Отвязать':'Привязать'}}</button>
          </div>
        </div>
        <div class="profile-detail"><div><h3>Пароль</h3><p>Для входа по электронной почте</p></div><button class="secondary" @click="edit('pass')">Сменить пароль</button></div>
      </section>
    <Security v-if="site.online"/>
    <section v-else class="profile-demo-security" aria-label="Безопасность аккаунта">
      <section class="profile-details" aria-labelledby="demo-sessions-title">
        <h2 id="demo-sessions-title">Активные сеансы</h2>
        <div class="profile-detail"><h3>Браузер</h3><span class="profile-session-status">Текущий сеанс</span></div>
        <div v-if="!user.closed" class="profile-detail"><div><h3>Minecraft Java</h3><p>NeoForge 1.21.1</p></div><button class="secondary" @click="edit('end')">Завершить</button></div>
      </section>
      <section class="profile-details" aria-labelledby="demo-signin-title">
        <h2 id="demo-signin-title">Вход в аккаунт</h2>
        <div class="profile-detail"><p>Выход из MediaChat сохраняет сеанс Minecraft в лаунчере.</p><button class="secondary" @click="$emit('logout')"><LogOut :size="17" aria-hidden="true"/>Выйти</button></div>
      </section>
    </section>
    </div>
    <dialog ref="dialog" aria-labelledby="edit-title" @close="entry='';again='';current=''" @cancel="pending&&$event.preventDefault()">
      <div class="spread"><h2 id="edit-title">{{site.online&&action==='end'?'Завершить остальные сеансы?':titles[action]}}</h2><button class="icon" aria-label="Закрыть" :disabled="pending" @click="dialog?.close()"><X/></button></div>
      <form @submit.prevent="save">
        <p v-if="action==='end'">{{site.online?'Для доступа к MediaChat в игре и приложении нужно будет войти снова.':'Игра потеряет доступ к MediaChat до следующего входа.'}}</p>
        <p v-else-if="action==='unlink'">После отвязки войти можно будет по почте и паролю. UUID сети, предметы и история сохранятся.</p>
        <p v-else-if="action==='link'">Демонстрация привязки Microsoft. UUID сети, предметы и история сохранятся.</p>
        <template v-else><p v-if="!site.online">Данные изменятся только в этой вкладке.</p>
          <Field v-if="site.online&&(action==='email'||action==='pass')" id="current-password" kind="pass" label="Текущий пароль" autocomplete="current-password" :min-length="1" v-model="current"/>
          <label v-if="site.online&&mfaEnabled&&(action==='email'||action==='pass')" class="account-mfa-label" for="account-mfa-code">Код приложения или восстановления</label>
          <input v-if="site.online&&mfaEnabled&&(action==='email'||action==='pass')" id="account-mfa-code" v-model="mfaCode" class="account-mfa-input" autocomplete="one-time-code" maxlength="32" required>
          <div v-if="action==='name'" class="field">
            <span><label for="display-name-input">Отображаемое имя</label></span>
            <div class="input">
              <UserRound :size="19" aria-hidden="true"/>
              <input id="display-name-input" v-model="entry" type="text" maxlength="32" minlength="1" :autocomplete="site.online?'nickname':'off'" required>
            </div>
          </div>
          <Field v-else-if="action==='minecraft'" id="minecraft-name-input" v-model="entry" kind="nick" :autocomplete="site.online?'username':'off'" label="Ник Minecraft"/>
          <Field v-else :key="action" v-model="entry" :kind="action" :autocomplete="site.online?{email:'email',pass:'new-password'}[action]:undefined" :label="{email:'Электронная почта',pass:'Новый пароль'}[action]"/></template>
        <Field v-if="action==='pass'" id="confirmation" kind="pass" label="Повторите пароль" :autocomplete="site.online?'new-password':undefined" v-model="again"/>
        <span class="error" role="alert">{{error}}</span>
        <div class="actions"><button type="button" class="subtle" :disabled="pending" @click="dialog?.close()">Отмена</button><button class="primary" :disabled="pending">Подтвердить</button></div>
      </form>
    </dialog>
  </div>
</template>
<style scoped>
.account-mfa-label{display:block;margin:8px 0 -7px;color:var(--dim);font-size:13px}
.account-mfa-input{min-height:42px;width:100%;padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:var(--night);color:var(--text);font:inherit}
</style>
