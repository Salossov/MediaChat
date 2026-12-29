<script setup lang="ts">
import {onMounted,ref} from 'vue'
import {Copy,LogOut,X,Check} from 'lucide-vue-next'
import { useSite } from './store'
import { errorText, get, post, type User } from './api'
import Player from './Player.vue'
import Microsoft from './Microsoft.vue'
import Security from './Security.vue'
import Field from './Field.vue'
import './profile.css'
const site=useSite()
defineEmits<{logout:[]}>()
const user=site.account
const dialog=ref<HTMLDialogElement>()
const titles={nick:'Изменить ник',email:'Изменить почту',pass:'Сменить пароль',link:'Привязать Microsoft',unlink:'Отвязать Microsoft',end:'Завершить сеанс'}
const action=ref<keyof typeof titles>('nick')
const entry=ref(''),error=ref(''),again=ref(''),current=ref('')
const pending=ref(false)
const mfaEnabled=ref(false),mfaCode=ref('')
onMounted(async()=>{if(site.online){try{mfaEnabled.value=(await get<{enabled:boolean}>('/api/security')).enabled}catch{}}})
function edit(key:keyof typeof titles){
  if(site.online&&key==='link'){site.microsoft('link');return}
  action.value=key
  entry.value=key==='nick'?user.name:key==='email'?user.email:''
  error.value=''
  again.value=''
  current.value=''
  mfaCode.value=''
  dialog.value?.showModal()
}
async function save(){
  if(pending.value)return
  const key=action.value
  if(key==='pass'&&entry.value!==again.value){error.value='Пароли не совпадают.';return}
  if(site.online){
    pending.value=true
    error.value=''
    try{
      let updated:User
      if(key==='unlink')updated=await post<User>('/api/unlink')
      else if(key==='end')updated=await post<User>('/api/revoke')
      else if(key==='nick')updated=await post<User>('/api/profile',{name:entry.value.trim()})
      else if(key==='email')updated=await post<User>('/api/profile',{email:entry.value.trim().toLowerCase(),currentPassword:current.value,code:mfaCode.value.trim()})
      else updated=await post<User>('/api/profile',{password:entry.value,currentPassword:current.value,code:mfaCode.value.trim()})
      if(site.account!==user)return
      site.updateUser(updated)
      dialog.value?.close()
      site.note(key==='end'?'Остальные сеансы завершены':'Профиль обновлен')
    }catch(cause){error.value=errorText(cause)}
    finally{pending.value=false}
    return
  }
  const name=key==='nick'?entry.value:user.name
  const email=key==='email'?entry.value:user.email
  error.value=site.conflict(name,email,user.id)
  if(error.value)return
  user.name=name
  user.email=email
  if(key==='link'||key==='unlink')user.linked=key==='link'
  if(key==='end')user.closed=true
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
  <div class="dashboard profile-layout">
    <Player :look="user.look" part="skin"/>
    <section v-if="site.page==='profile'" class="info">
      <div class="profile-identity">
        <div class="profile-name-row"><div><h2>{{user.name}}</h2><p>Игровой ник в сети MediaChat</p></div></div>
        <div class="profile-quick-actions">
          <button class="primary" @click="site.page='wardrobe'"><span>Открыть гардероб</span></button>
          <button class="secondary" @click="edit('nick')">Изменить ник</button>
          <button class="secondary" aria-label="Скопировать UUID" @click="copy"><Copy :size="18"/><span>Скопировать UUID</span></button>
        </div>
      </div>
      <div class="profile-details">
      <div class="group profile-detail">
        <div><small>Постоянный UUID сети</small><div class="value">{{user.id}}</div></div>
      </div>
      <div class="group profile-detail"><div><strong>Электронная почта</strong><p>{{user.email}}</p></div><button class="secondary" @click="edit('email')">Изменить</button></div>
      <div class="group profile-detail">
        <div class="spread"><div><strong class="row"><Microsoft/>Microsoft</strong>
          <p v-if="user.linked" class="badge"><Check :size="16"/>Minecraft Java подтверждена</p><p v-else>Аккаунт не привязан</p></div>
          <button class="secondary" :disabled="site.online&&!user.linked&&!site.config?.microsoft" @click="edit(user.linked?'unlink':'link')">{{user.linked?'Отвязать':'Привязать'}}</button></div>
        <small v-if="site.online&&!user.linked&&!site.config?.microsoft">Вход через Microsoft пока недоступен.</small>
        <small>На других серверах остаются ваши ник, UUID и скин из лаунчера Minecraft.</small>
      </div>
      </div>
    </section>
    <Security v-else-if="site.page==='security'&&site.online"/>
    <section v-else class="info">
      <div class="group"><div class="spread"><div><h3>Пароль</h3><p>Для входа по электронной почте</p></div><button class="secondary" @click="edit('pass')">Сменить пароль</button></div></div>
      <div class="group"><h3>Устройства</h3>
        <div class="spread"><div><strong>Браузер</strong><small v-if="!site.online">Windows</small></div><span class="badge">Текущий сеанс</span></div>
        <div v-if="site.online" class="spread"><div><strong>Другие сеансы MediaChat</strong><small>В игре и приложении потребуется войти снова</small></div><button class="secondary" @click="edit('end')">Завершить сеансы</button></div>
        <div v-else-if="!user.closed" class="spread"><div><strong>Minecraft Java</strong><small>NeoForge 1.21.1</small></div><button class="secondary" @click="edit('end')">Завершить</button></div>
        <small v-if="!site.online">Выход из MediaChat сохраняет сессию Minecraft в лаунчере.</small>
      </div>
      <button class="secondary" @click="$emit('logout')"><LogOut :size="19"/>Выйти из аккаунта</button>
    </section>
    <dialog ref="dialog" aria-labelledby="edit-title" @close="entry='';again='';current=''" @cancel="pending&&$event.preventDefault()">
      <div class="spread"><h2 id="edit-title">{{site.online&&action==='end'?'Завершить остальные сеансы?':titles[action]}}</h2><button class="icon" aria-label="Закрыть" :disabled="pending" @click="dialog?.close()"><X/></button></div>
      <form @submit.prevent="save">
        <p v-if="action==='end'">{{site.online?'Для доступа к MediaChat в игре и приложении нужно будет войти снова.':'Игра потеряет доступ к MediaChat до следующего входа.'}}</p>
        <p v-else-if="action==='unlink'">После отвязки войти можно будет по почте и паролю. UUID сети, предметы и история сохранятся.</p>
        <p v-else-if="action==='link'">Демонстрация привязки лицензии. UUID сети, предметы и история сохранятся.</p>
        <template v-else><p v-if="!site.online">Данные изменятся только в этой вкладке.</p>
          <Field v-if="site.online&&(action==='email'||action==='pass')" id="current-password" kind="pass" label="Текущий пароль" autocomplete="current-password" :min-length="1" v-model="current"/>
          <label v-if="site.online&&mfaEnabled&&(action==='email'||action==='pass')" class="account-mfa-label" for="account-mfa-code">Код приложения или MFA восстановления</label>
          <input v-if="site.online&&mfaEnabled&&(action==='email'||action==='pass')" id="account-mfa-code" v-model="mfaCode" class="account-mfa-input" autocomplete="one-time-code" maxlength="32" required>
          <Field :key="action" v-model="entry" :kind="action" :autocomplete="site.online?{nick:'nickname',email:'email',pass:'new-password'}[action]:undefined" :label="{nick:'Игровой ник',email:'Электронная почта',pass:'Новый пароль'}[action]"/></template>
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
