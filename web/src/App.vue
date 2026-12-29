<script setup lang="ts">
import { Download, Info, LogOut, MonitorCheck, UserRound, Shirt, ShieldCheck, Settings2 } from 'lucide-vue-next'
import { computed, onMounted, ref, shallowRef, watch, type Component } from 'vue'
import './workspace.css'
import { sections, onlineSections, pages, useSite } from './store'
import { errorText } from './api'
import Auth from './Auth.vue'
import Account from './Account.vue'
import Brand from './Brand.vue'
import Avatar from './Avatar.vue'
import Closet from './Closet.vue'
import Studio from './Studio.vue'
import Files from './Files.vue'
import Packs from './Packs.vue'
import Microsoft from './Microsoft.vue'
import Community from './Community.vue'
import CommunityBell from './CommunityBell.vue'

const Admin=import.meta.glob<{default:Component}>('./Admin.vue',{eager:true})['./Admin.vue']?.default

const site=useSite()
const profileTabs={profile:['Данные',UserRound],wardrobe:['Гардероб',Shirt],security:['Безопасность',ShieldCheck]} as const
const current=computed(()=>site.page in profileTabs?'profile':site.page)
const source=shallowRef<File>()
const selectedId=ref('')
watch(()=>site.page,page=>{
  if(page!=='converter')source.value=undefined
  window.scrollTo(0,0)
})
watch(()=>site.account.id,()=>{source.value=undefined;selectedId.value=''})
function editFile(file:File){
  source.value=file
  site.page='converter'
}
const logout=ref<HTMLDialogElement>()
const leaving=ref(false), logoutError=ref('')
const canAdmin=computed(()=>site.user?.roleIds.includes('owner')||['roles.view','files.manage','reports.view','chat.moderate'].some(site.can))
const navigation=computed<Partial<typeof onlineSections>>(()=>{
  if(!site.online)return sections
  if(!site.user)return {converter:sections.converter}
  const {packs,admin,...available}=onlineSections
  return {...available,...(site.can('packs.view')?{packs}:{}),...(canAdmin.value?{admin}:{})}
})

onMounted(site.init)

function askLogout(){
  logoutError.value=''
  logout.value?.showModal()
}

async function signOut(){
  if(leaving.value)return
  if(!site.online){site.page='login';return}
  leaving.value=true
  logoutError.value=''
  try{await site.signOut()}
  catch(error){logoutError.value=errorText(error)}
  finally{leaving.value=false}
}
</script>
<template>
  <div v-if="site.loading" class="session-loading" role="status"><Brand/><p>Проверяем сеанс…</p></div>
  <Auth v-else-if="site.page==='login'||site.page==='register'"/>
  <div v-else class="shell" :class="{'online-shell':site.online}" :data-view="current">
    <header class="top">
      <Brand/>
      <nav aria-label="Личный кабинет">
        <button v-for="(label,id) in navigation" :key="id" :data-action="id" :class="{active:current===id}"
          :aria-current="current===id?'page':undefined" :aria-label="label" @click="site.page=id">
          <Settings2 v-if="id==='admin'" class="admin-shortcut" :size="18" aria-hidden="true"/>
          <span>{{label}}</span>
        </button>
      </nav>
      <div v-if="!site.online||site.user" class="identity">
        <CommunityBell v-if="site.online&&site.user" :key="site.user.id" @open="site.page='community'"/>
        <Avatar :look="site.account.look"/><span>{{site.account.name}}</span>
        <button class="icon" aria-label="Выйти" @click="askLogout"><LogOut :size="19"/></button>
      </div>
      <button v-else class="secondary" @click="site.page=site.microsoftRegistration?'register':'login'">Войти</button>
    </header>
    <main>
      <div v-if="site.callbackError||site.configError" class="online-notice session-notice">
        <p class="error" role="alert">{{site.callbackError||site.configError}}</p>
        <button v-if="site.callbackError" class="secondary" @click="site.callbackError=''">Закрыть</button>
        <button v-else class="secondary" @click="site.loadConfig()">Повторить подключение</button>
      </div>
      <section v-if="site.online&&site.user&&site.deviceCode" class="online-notice session-notice" aria-labelledby="device-title">
        <MonitorCheck :size="25"/>
        <div>
          <h2 id="device-title">Подтвердите вход на устройстве</h2>
          <p v-if="site.device">Запрос на вход{{site.device.kind==='game'?' в Minecraft':' в приложение MediaChat'}} от имени {{site.account.name}}. Сверьте код на устройстве.</p>
          <p v-if="site.device" class="device-code">{{site.device.code}}</p>
          <p v-if="site.deviceLoading&&!site.device" role="status">Проверяем запрос…</p>
          <span v-if="site.deviceError" class="error" role="alert">{{site.deviceError}}</span>
        </div>
        <div class="notice-actions">
          <button type="button" class="secondary" :disabled="site.deviceLoading&&!!site.device" @click="site.dismissDevice()">Отмена</button>
          <button v-if="site.device" type="button" class="primary" :disabled="site.deviceLoading" @click="site.approveDevice()">Подтвердить вход</button>
          <button v-else-if="site.deviceError" type="button" class="primary" :disabled="site.deviceLoading" @click="site.loadDevice()">Повторить проверку</button>
        </div>
      </section>
      <section v-else-if="site.online&&site.offerLicense&&!site.user?.linked" class="online-notice session-notice" aria-labelledby="license-title">
        <Microsoft/>
        <div><h2 id="license-title">Подтвердите лицензию Minecraft Java</h2><p>{{site.config?.microsoft?'Привяжите аккаунт Microsoft, чтобы использовать лицензию в MediaChat.':'Проверка через Microsoft пока недоступна.'}}</p></div>
        <div class="notice-actions"><button class="secondary" @click="site.offerLicense=false">Пропустить</button><button v-if="site.config?.microsoft" class="primary" @click="site.microsoft('link')">Привязать Microsoft</button></div>
      </section>
      <div v-if="current==='profile'" class="profile-heading">
        <h1>Профиль</h1>
        <div class="tabs profile-tabs" role="group" aria-label="Разделы профиля">
          <button v-for="([label,icon],id) in profileTabs" :key="id" :data-action="id==='profile'?'details':id"
            :aria-pressed="site.page===id" :class="{active:site.page===id}" @click="site.page=id">
            <component :is="icon" :size="17"/>{{label}}
          </button>
        </div>
      </div>
      <h1 v-else-if="site.page!=='files'&&site.page!=='converter'" class="ts-title">{{pages[site.page]}}</h1>
      <Closet v-if="site.page==='wardrobe'"/>
      <Community v-else-if="site.page==='community'&&site.user" :key="site.user.id"/>
      <Studio v-else-if="site.page==='converter'" :source="source" @saved="selectedId=$event"/>
      <Files v-else-if="site.page==='files'&&site.online" v-model:selected-id="selectedId" @edit="editFile"/>
      <Packs v-else-if="site.page==='packs'&&site.can('packs.view')"/>
      <template v-else-if="site.page==='admin'&&canAdmin">
        <component :is="Admin" v-if="Admin"/>
        <p v-else role="status">Раздел администрирования появится в следующей сборке сайта.</p>
      </template>
      <Account v-else @logout="askLogout"/>
    </main>
    <dialog ref="logout" aria-labelledby="logout-title" @cancel="leaving&&$event.preventDefault()">
      <h2 id="logout-title">Выйти из MediaChat?</h2>
      <p>{{site.online?'Будет завершен текущий сеанс в браузере.':'Вы сможете вернуться по почте или через Microsoft. Сеанс в лаунчере останется активным.'}}</p>
      <span class="error" role="alert">{{logoutError}}</span>
      <div class="actions"><button class="subtle" :disabled="leaving" @click="logout?.close()">Отмена</button><button class="primary" :disabled="leaving" @click="signOut">Выйти</button></div>
    </dialog>
    <footer>
      <small v-if="!site.online"><Info :size="16"/>Демо-режим. Изменения профиля действуют до обновления страницы.</small>
      <a v-else-if="site.config?.desktop" class="link online-button" href="/download/MediaChat.exe" download><Download :size="17"/>Скачать MediaChat</a>
    </footer>
  </div>
  <div id="toast" role="status">{{site.toast}}</div>
</template>
