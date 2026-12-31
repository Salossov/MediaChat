<script setup lang="ts">
import {computed,onMounted,ref,watch} from 'vue'
import {ArrowLeft,BarChart3,Copy,Download,Lock,LogOut,Pencil,UserRound,X} from 'lucide-vue-next'
import { useSite } from './store'
import { errorText, get, post, type ChatNameStyle, type User } from './api'
import AvatarControls from './AvatarControls.vue'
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
const isSettings=computed(()=>site.page==='security'||site.page==='profile')
const displayName=computed(()=>profile.value?.name??user.name)
const nameParts=computed(()=>{
  const full=displayName.value.trim()
  const idx=full.indexOf(' ')
  if(idx<=0)return {lead:full,accent:''}
  const lead=full.slice(0,idx)
  const accent=full.slice(idx+1).trim()
  return {lead,accent}
})
const demoHandle=ref(user.name.toLowerCase())
const demoMcName=ref(user.name)
const handle=computed(()=>{
  if(site.online)return profile.value?.handle?`@${profile.value.handle}`:''
  return demoHandle.value?`@${demoHandle.value}`:''
})
const minecraftName=computed(()=>site.online?(profile.value?.minecraftName??null):demoMcName.value)
const minecraftLocked=computed(()=>Boolean(profile.value?.minecraftNameLocked??(site.online?profile.value?.linked:user.linked)))
const microsoftLinkDisabled=computed(()=>site.online&&!user.linked&&!site.config?.microsoft)
const demoChatNameStyle=ref<ChatNameStyle>('minecraft')
const chatNameStyle=computed<ChatNameStyle>(()=>site.online?(profile.value?.chatNameStyle==='display'?'display':'minecraft'):demoChatNameStyle.value)
const chatNameStylePreview=computed(()=>chatNameStyle.value==='display'?displayName.value:(minecraftName.value||displayName.value))
const canEditChatNameStyle=computed(()=>!site.online||site.can('game.join'))
const chatNameStylePending=ref(false)
const chatNameStyleError=ref('')
let chatNameStyleReq=0
const overviewView=ref<'overview'|'stats'>('overview')
const activeViewKey=computed(()=>isSettings.value?'settings':overviewView.value)
const summary=ref<StatsSummary|null>(null)
const summaryError=ref('')
let summaryReq=0

watch(()=>site.page,()=>{
  if(site.page!=='overview')overviewView.value='overview'
})
watch(()=>user.id,()=>{
  demoHandle.value=user.name.toLowerCase()
  demoMcName.value=user.name
  demoChatNameStyle.value='minecraft'
  chatNameStyleError.value=''
  overviewView.value='overview'
  summary.value=null
  summaryError.value=''
  if(site.online){
    void loadSummary()
    void loadChatNameStyle()
  }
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
const canEditMinecraft=computed(()=>!minecraftLocked.value&&!minecraftCooldown.value)

const dialog=ref<HTMLDialogElement>()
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
const pending=ref(false)
const mfaEnabled=ref(false),mfaCode=ref('')
async function loadChatNameStyle(){
  if(!site.online||!site.can('game.join'))return
  const seq=++chatNameStyleReq
  const currentUser=user
  chatNameStyleError.value=''
  try{
    const res=await get<{nameStyle:ChatNameStyle}>('/api/chat/name-preference')
    if(seq!==chatNameStyleReq||site.account!==currentUser||!site.user)return
    if(res.nameStyle==='minecraft'||res.nameStyle==='display'){
      site.updateUser({...site.user,chatNameStyle:res.nameStyle})
    }
  }catch{}
}

async function saveChatNameStyle(next:ChatNameStyle){
  if(chatNameStylePending.value||next===chatNameStyle.value||!canEditChatNameStyle.value)return
  chatNameStyleError.value=''
  if(!site.online){
    demoChatNameStyle.value=next
    site.note(t('Настройка сохранена','Preference saved'))
    return
  }
  const currentUser=user
  chatNameStylePending.value=true
  try{
    const res=await post<{nameStyle:ChatNameStyle}>('/api/chat/name-preference',{nameStyle:next})
    if(site.account!==currentUser||!site.user)return
    site.updateUser({...site.user,chatNameStyle:res.nameStyle})
    site.note(t('Настройка сохранена','Preference saved'))
  }catch(cause){
    if(site.account===currentUser)chatNameStyleError.value=errorText(cause)
  }finally{
    chatNameStylePending.value=false
  }
}

onMounted(async()=>{
  if(!site.online)return
  if(site.user?.linked)void site.refreshLook()
  void loadSummary()
  void loadChatNameStyle()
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

function quickMicrosoft(){
  if(user.linked){
    site.page='security'
    return
  }
  if(microsoftLinkDisabled.value){
    site.page='security'
    return
  }
  edit('link')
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
  <div class="profile-layout" :class="{'profile-overview':!isSettings&&overviewView==='overview','profile-stats-screen':!isSettings&&overviewView==='stats'}">
    <Transition name="profile-panel" mode="out-in">
      <div v-if="activeViewKey==='stats'" key="stats" class="profile-stats-view">
        <div class="profile-stats-bar">
          <button type="button" class="secondary" data-action="back-overview" @click="overviewView='overview';loadSummary()">
            <ArrowLeft :size="16" aria-hidden="true"/>{{t('К обзору','Back to overview')}}
          </button>
        </div>
        <PlayerStats v-if="site.online" class="profile-stats"/>
        <p v-else class="profile-empty-note">{{t('Войдите, чтобы увидеть статистику.','Sign in to see your stats.')}}</p>
      </div>

      <div v-else-if="activeViewKey==='overview'" key="overview" class="profile-overview-stack">
        <section class="profile-hero-card" aria-labelledby="profile-hero-title">
          <div class="profile-identity-head">
            <div class="profile-avatar-slot">
              <AvatarControls />
            </div>
            <div class="profile-overview-names">
              <h1 id="profile-hero-title" class="profile-hero-title">
                {{nameParts.accent ? nameParts.lead + ' ' : nameParts.lead}}<span v-if="nameParts.accent">{{nameParts.accent}}</span>
              </h1>
              <p v-if="handle" class="profile-hero-handle">{{handle}}</p>
              <p v-if="summary?.online&&summary.onlineServerName" class="profile-live">
                <span class="profile-live-dot" aria-hidden="true"></span>
                {{t('На сервере','Playing on')}} {{summary.onlineServerName}}
              </p>
            </div>
          </div>
        </section>

        <section class="profile-summary-panel" :aria-label="t('Игровой профиль и статистика','Game profile and stats')">
          <div class="profile-summary-head">
            <h2>{{t('Игровой профиль','Game profile')}}</h2>
            <button v-if="site.online" type="button" class="subtle" data-action="open-stats" @click="overviewView='stats'">
              <BarChart3 :size="15" aria-hidden="true"/>{{t('Статистика','Stats')}}
            </button>
          </div>

          <dl class="profile-facts">
            <div>
              <dt>{{t('Ник Minecraft','Minecraft')}}</dt>
              <dd class="profile-fact-mc" :class="{'is-empty':!minecraftName}">
                <span>{{minecraftName||(minecraftLocked?t('По лицензии Microsoft','Microsoft license'):t('Не указан','Not set'))}}</span>
                <span
                  v-if="minecraftLocked"
                  class="profile-mc-lock"
                  role="img"
                  :aria-label="t('Подтвержден лицензией Microsoft','Verified by Microsoft')"
                  :title="t('Подтвержден лицензией Microsoft','Verified by Microsoft')"
                >
                  <Lock :size="14" aria-hidden="true"/>
                </span>
                <button v-else-if="canEditMinecraft" type="button" class="icon profile-inline-edit" :aria-label="t('Изменить ник Minecraft','Edit Minecraft username')" @click="edit('minecraft')">
                  <Pencil :size="14" aria-hidden="true"/>
                </button>
              </dd>
            </div>
            <div>
              <dt>{{t('Microsoft','Microsoft')}}</dt>
              <dd class="profile-fact-mc">
                <span :class="{'is-empty':!user.linked}">{{user.linked?t('Привязан','Linked'):t('Не привязан','Not linked')}}</span>
                <button type="button" class="subtle profile-inline-link" @click="quickMicrosoft">
                  {{user.linked?t('Настроить','Manage'):t('Привязать','Link')}}
                </button>
              </dd>
            </div>
            <template v-if="site.online">
              <template v-if="summary">
                <div>
                  <dt>{{t('В игре','Playtime')}}</dt>
                  <dd>{{formatDuration(summary.totals.playtimeSec)}}</dd>
                </div>
                <div>
                  <dt>{{t('Сеансы','Sessions')}}</dt>
                  <dd>{{summary.totals.sessionsCount.toLocaleString(site.locale)}}</dd>
                </div>
                <div>
                  <dt>{{t('Достижения','Advancements')}}</dt>
                  <dd>{{summary.totals.achievementsCount.toLocaleString(site.locale)}}</dd>
                </div>
              </template>
              <div v-else-if="summaryError">
                <dt>{{t('Статистика','Stats')}}</dt>
                <dd class="is-empty">{{summaryError}}</dd>
              </div>
              <div v-else>
                <dt>{{t('Статистика','Stats')}}</dt>
                <dd class="is-empty" role="status">{{t('Загрузка…','Loading…')}}</dd>
              </div>
            </template>
          </dl>
        </section>
      </div>

      <div v-else key="settings" class="profile-settings">
        <section class="profile-details" :aria-label="t('Учетная запись','Account')">
          <div class="profile-detail profile-detail-avatar">
            <div>
              <h3>{{t('Аватар','Avatar')}}</h3>
              <p>{{t('Загрузите изображение, обрежьте или выберите лицо скина','Upload an image, crop it, or use your skin face')}}</p>
            </div>
            <div class="profile-avatar-slot">
              <AvatarControls />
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
            <span class="profile-meta">{{t('Неизменяемый','Immutable')}}</span>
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
          <div class="profile-detail profile-detail-choice">
            <div>
              <h3>{{t('Как вас видят в Minecraft','How others see your name in Minecraft')}}</h3>
              <p class="profile-value">{{chatNameStylePreview}}</p>
              <p class="profile-meta">{{t('Меняет только отображение вашего имени. @handle и команды используют ник Minecraft.','Only changes how others see your name. @handle and commands still use your Minecraft username.')}}</p>
              <p v-if="site.online&&!canEditChatNameStyle" class="profile-meta">{{t('Недоступно без доступа к игровой сети.','Unavailable without game network access.')}}</p>
              <p v-if="chatNameStyleError" class="error" role="alert">{{chatNameStyleError}}</p>
            </div>
            <div class="profile-choice-tabs" role="group" :aria-label="t('Как вас видят в Minecraft','How others see your name in Minecraft')">
              <button
                type="button"
                :class="{active:chatNameStyle==='minecraft'}"
                :aria-pressed="chatNameStyle==='minecraft'"
                :disabled="chatNameStylePending||!canEditChatNameStyle"
                @click="saveChatNameStyle('minecraft')"
              >{{t('Ник Minecraft','Minecraft name')}}</button>
              <button
                type="button"
                :class="{active:chatNameStyle==='display'}"
                :aria-pressed="chatNameStyle==='display'"
                :disabled="chatNameStylePending||!canEditChatNameStyle"
                @click="saveChatNameStyle('display')"
              >{{t('Имя MediaChat','Display name')}}</button>
            </div>
          </div>
          <div class="profile-detail">
            <div><h3>UUID сети</h3><p class="profile-uuid">{{user.id}}</p></div>
            <button type="button" class="icon" aria-label="Скопировать UUID" title="Скопировать UUID" @click="copy"><Copy :size="17" aria-hidden="true"/></button>
          </div>
          <div class="profile-detail">
            <div><h3>Электронная почта</h3><p>{{user.email}}</p></div>
            <button type="button" class="secondary" aria-label="Изменить электронную почту" @click="edit('email')">Изменить</button>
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

        <section class="profile-details" aria-label="Способы входа">
          <div class="profile-detail">
            <div>
              <h3 class="profile-detail-label"><Microsoft/>Microsoft</h3>
              <p>{{user.linked?'Аккаунт привязан':'Аккаунт не привязан'}}</p>
              <p v-if="microsoftLinkDisabled">Привязка сейчас недоступна.</p>
            </div>
            <div class="notice-actions">
              <MicrosoftDeviceLink v-if="site.online&&site.config?.microsoft&&!user.linked"/>
              <button type="button" class="secondary" :disabled="microsoftLinkDisabled" @click="edit(user.linked?'unlink':'link')">{{user.linked?'Отвязать':'Привязать'}}</button>
            </div>
          </div>
          <div class="profile-detail"><div><h3>Пароль</h3><p>Для входа по электронной почте</p></div><button type="button" class="secondary" @click="edit('pass')">Сменить пароль</button></div>
        </section>

        <Security v-if="site.online"/>
        <section v-else class="profile-demo-security" aria-label="Безопасность аккаунта">
          <section class="profile-details" aria-labelledby="demo-sessions-title">
            <h2 id="demo-sessions-title">Активные сеансы</h2>
            <div class="profile-detail"><h3>Браузер</h3><span class="profile-session-status">Текущий сеанс</span></div>
            <div v-if="!user.closed" class="profile-detail"><div><h3>Minecraft Java</h3><p>NeoForge 1.21.1</p></div><button type="button" class="secondary" @click="edit('end')">Завершить</button></div>
          </section>
          <section class="profile-details" aria-labelledby="demo-signin-title">
            <h2 id="demo-signin-title">Вход в аккаунт</h2>
            <div class="profile-detail"><p>Выход из MediaChat сохраняет сеанс Minecraft в лаунчере.</p><button type="button" class="secondary" @click="$emit('logout')"><LogOut :size="17" aria-hidden="true"/>Выйти</button></div>
          </section>
        </section>
      </div>
    </Transition>

    <dialog ref="dialog" class="profile-dialog" aria-labelledby="edit-title" @close="entry='';again='';current=''" @cancel="pending&&$event.preventDefault()">
      <div class="spread"><h2 id="edit-title">{{site.online&&action==='end'?'Завершить остальные сеансы?':titles[action]}}</h2><button type="button" class="icon" aria-label="Закрыть" :disabled="pending" @click="dialog?.close()"><X/></button></div>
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
