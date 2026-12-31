<script setup lang="ts">
import { Info, LogOut, MonitorCheck, UserRound, Shirt, LayoutDashboard, Settings2, Sun, Moon, X, MessageCircle, HardDrive, Clapperboard, Ellipsis, Package, Languages } from 'lucide-vue-next'
import { computed, nextTick, onMounted, ref, shallowRef, watch, type Component } from 'vue'
import './workspace.css'
import './profile.css'
import { sections, onlineSections, sectionLabels, pageLabels, useSite } from './store'
import { errorText } from './api'
import type { Look, Part } from './model'
import Auth from './Auth.vue'
import Account from './Account.vue'
import Brand from './Brand.vue'
import Avatar from './Avatar.vue'
import Closet from './Closet.vue'
import Player from './Player.vue'
import Studio from './Studio.vue'
import Files from './Files.vue'
import Packs from './Packs.vue'
import Messenger from './Messenger.vue'
import CommunityBell from './CommunityBell.vue'
import NotificationDrawer from './NotificationDrawer.vue'
import MicrosoftDeviceLink from './MicrosoftDeviceLink.vue'
import DiskUploads from './DiskUploads.vue'

const Admin=import.meta.glob<{default:Component}>('./Admin.vue',{eager:true})['./Admin.vue']?.default
const Download=import.meta.glob<{default:Component}>('./Download.vue',{eager:true})['./Download.vue']?.default

const site=useSite()
const profileTabs=computed(()=>({
  overview:[site.t('Обзор','Overview'),LayoutDashboard],
  wardrobe:[site.t('Библиотека скинов','Skin library'),Shirt],
  security:[site.t('Настройки','Settings'),Settings2],
}) as const)
type ProfileSection='overview'|'wardrobe'|'security'
const profileSections:ProfileSection[]=['overview','wardrobe','security']
function isProfilePage(page:string|undefined){
  return page==='profile'||profileSections.some(section=>section===page)
}
const profileSection=computed<ProfileSection>(()=>{
  if(site.page==='wardrobe')return 'wardrobe'
  if(site.page==='security'||site.page==='profile')return 'security'
  return 'overview'
})
const current=computed(()=>isProfilePage(site.page)?'profile':site.page)
const stageLook=ref<Look>({...site.account.look})
const stagePart=ref<Part>('skin')
function selectProfileSection(id:ProfileSection){
  site.page=id
}
function onProfileTabKey(event:KeyboardEvent){
  const index=profileSections.indexOf(profileSection.value)
  let next:number
  switch(event.key){
    case 'ArrowRight':next=(index+1)%profileSections.length;break
    case 'ArrowLeft':next=(index+profileSections.length-1)%profileSections.length;break
    case 'Home':next=0;break
    case 'End':next=profileSections.length-1;break
    default:return
  }
  event.preventDefault()
  const id=profileSections[next]
  selectProfileSection(id)
  document.getElementById('profile-tab-'+id)?.focus({preventScroll:true})
}
function onWardrobeLook(next:Look){
  if(site.page==='wardrobe')stageLook.value=next
}
function onWardrobePart(next:Part){
  if(site.page==='wardrobe')stagePart.value=next
}
const source=shallowRef<File>()
const selectedId=ref('')
const packTarget=ref<{id:string,kind:'sticker'|'emoji'}>()
const stickerOriginChannelId=ref<string|null>(null)
const communityBell=ref<InstanceType<typeof CommunityBell>>()
const notificationDrawer=ref<InstanceType<typeof NotificationDrawer>>()
const adminTargetId=ref<string|null>(null)
const noticeDialog=ref<HTMLDialogElement>()
const mobileMenu=ref<HTMLDialogElement>()
const mobileMenuOpen=ref(false)
const deviceErrorDialog=ref<HTMLDialogElement>()
const deviceErrorDismissed=ref(false)

function openNotifications(){notificationDrawer.value?.open()}
function openFriends(){
  site.messengerView='friends'
  site.page='messenger'
}
function openChatFromNotification(payload:{channelId:string;messageId:string|null}){
  site.openChat(payload.channelId,payload.messageId)
}
function openDrive(id:string){adminTargetId.value=id;site.page='files'}
function navigate(id:keyof typeof onlineSections){
  if(id==='files')adminTargetId.value=null
  if(id==='messenger')site.messengerView='chats'
  site.page=id==='profile'?'overview':id
}
watch(()=>site.page,(page,previous)=>{
  if(page==='profile'){
    site.page='security'
    return
  }
  if(page!=='wardrobe'){
    stageLook.value={...site.account.look}
    stagePart.value='skin'
  }
  if(page!=='converter'){source.value=undefined;stickerOriginChannelId.value=null}
  if(page!=='files')adminTargetId.value=null
  if(!(isProfilePage(page)&&isProfilePage(previous)))window.scrollTo(0,0)
},{immediate:true})
watch(()=>site.account.look,look=>{
  if(site.page!=='wardrobe')stageLook.value={...look}
})
watch(()=>site.account.id,()=>{
  source.value=undefined
  selectedId.value=''
  stageLook.value={...site.account.look}
  stagePart.value='skin'
})
function editFile(file:File){
  stickerOriginChannelId.value=null
  source.value=file
  site.page='converter'
}
function stickerFromFile(file:File){
  stickerOriginChannelId.value=null
  source.value=file
  site.page='converter'
}
function stickerFromChat(payload:{file:File;channelId:string}){
  stickerOriginChannelId.value=payload.channelId
  source.value=payload.file
  site.page='converter'
}
function studioAdded(packId:string,kind:'sticker'|'emoji'){
  packTarget.value={id:packId,kind}
  const origin=stickerOriginChannelId.value
  stickerOriginChannelId.value=null
  if(origin)site.openChat(origin)
  else site.page='packs'
}
const logout=ref<HTMLDialogElement>()
const leaving=ref(false), logoutError=ref('')
const canAdmin=computed(()=>site.user?.isOwner||['roles.view','files.manage','reports.view','chat.moderate'].some(site.can))
const navigation=computed<Partial<Record<keyof typeof onlineSections,string>>>(()=>{
  const labels=sectionLabels[site.locale]
  if(!site.online)return {profile:labels.profile,converter:labels.converter}
  if(!site.user)return {converter:labels.converter}
  const result:Partial<Record<keyof typeof onlineSections,string>>={}
  for(const id of Object.keys(onlineSections) as (keyof typeof onlineSections)[]){
    if(id==='messenger'&&!site.can('game.join'))continue
    if(id==='packs'&&!site.can('packs.view'))continue
    if(id==='admin'&&!canAdmin.value)continue
    result[id]=labels[id]
  }
  return result
})
const mobilePrimary=[
  ['profile',UserRound],['messenger',MessageCircle],['files',HardDrive],['converter',Clapperboard],
] as const
const mobileSecondary=[['packs',Package],['admin',Settings2]] as const
const mobileNavigation=computed(()=>mobilePrimary.filter(([id])=>navigation.value[id]))
const mobileMore=computed(()=>mobileSecondary.filter(([id])=>navigation.value[id]))
const hasNotice=computed(()=>Boolean(site.callbackError||site.configError))
const isMicrosoftNotice=computed(()=>Boolean(site.user&&!site.user.linked&&site.config?.microsoft&&site.callbackError.includes('Microsoft')))
const noticeMessage=computed(()=>site.callbackError||site.configError)
const showDeviceError=computed(()=>site.page==='device'&&Boolean(site.deviceError)&&!deviceErrorDismissed.value)
const pageTitle=computed(()=>pageLabels[site.locale][site.page])
const showHeading=computed(()=>!['files','converter','download','messenger','admin','device'].includes(site.page))

function openMobileMenu(){
  mobileMenu.value?.showModal()
  mobileMenuOpen.value=mobileMenu.value?.open===true
}

function dismissMobileBackdrop(event:MouseEvent){
  const bounds=mobileMenu.value?.getBoundingClientRect()
  if(bounds&&event.clientY<bounds.top)mobileMenu.value?.close()
}

watch([hasNotice,noticeDialog],async([open,el])=>{
  if(!el)return
  await nextTick()
  if(open&&!el.open)el.showModal()
  else if(!open&&el.open)el.close()
},{immediate:true})

watch(()=>site.deviceError,value=>{
  if(value)deviceErrorDismissed.value=false
})

watch([showDeviceError,deviceErrorDialog],async([open,el])=>{
  if(!el)return
  await nextTick()
  if(open&&!el.open)el.showModal()
  else if(!open&&el.open)el.close()
},{immediate:true})

function closeNotice(){
  if(site.callbackError)site.callbackError=''
  else if(site.configError)site.configError=''
}
function retryConfig(){
  void site.loadConfig()
}
function closeDeviceError(){
  deviceErrorDismissed.value=true
  deviceErrorDialog.value?.close()
}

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
  <div v-if="site.loading" class="session-loading" role="status"><Brand/><p>{{site.t('Проверяем сеанс','Checking session')}}</p></div>
  <Auth v-else-if="(site.online&&!site.user)||site.page==='login'||site.page==='register'"/>
  <div v-else class="shell" :class="{'online-shell':site.online,'mobile-tab-shell':site.online&&site.user}" :data-view="current" :data-page="site.page">
    <header class="top">
      <Brand/>
      <nav :aria-label="site.t('Основная навигация','Main navigation')">
        <button v-for="(label,id) in navigation" :key="id" :data-action="id" :class="{active:current===id}"
          :aria-current="current===id?'page':undefined" :aria-label="label" @click="navigate(id)">
          <Settings2 v-if="id==='admin'" class="admin-shortcut" :size="18" aria-hidden="true"/>
          <span>{{label}}</span>
        </button>
      </nav>
      <div v-if="!site.online||site.user" class="identity">
        <div class="shell-prefs" role="group" :aria-label="site.t('Язык и тема','Language and theme')">
          <button type="button" class="pref-btn" :aria-label="site.t('Switch to English','Переключить на русский')" :title="site.t('English','Русский')" @click="site.toggleLocale()">
            {{site.locale==='ru'?'EN':'RU'}}
          </button>
          <button type="button" class="pref-btn" :aria-label="site.t(site.theme==='light'?'Темная тема':'Светлая тема',site.theme==='light'?'Dark theme':'Light theme')" :title="site.t(site.theme==='light'?'Темная тема':'Светлая тема',site.theme==='light'?'Dark theme':'Light theme')" @click="site.toggleTheme()">
            <component :is="site.theme==='light'?Moon:Sun" :size="15" aria-hidden="true"/>
          </button>
        </div>
        <CommunityBell v-if="site.online&&site.user" :key="site.user.id" ref="communityBell" @open="openNotifications"/>
        <div class="identity-avatar"><Avatar :look="site.account.look" :url="site.user?.avatarUrl" :skin-url="site.user?.effectiveLook?.skin ?? site.user?.look?.skin"/></div><span>{{site.account.name}}</span>
        <button class="icon shell-sign-out" :aria-label="site.t('Выйти','Sign out')" @click="askLogout"><LogOut :size="19" aria-hidden="true"/></button>
      </div>
      <button v-else class="secondary" @click="site.page=site.microsoftRegistration?'register':'login'">{{site.t('Войти','Sign in')}}</button>
    </header>
    <main>
      <section v-if="site.page==='device'&&site.online&&site.user" class="device-page" aria-labelledby="device-title">
        <div class="device-card">
          <div class="device-card-head">
            <MonitorCheck :size="24" aria-hidden="true"/>
            <h1 id="device-title">{{site.t('Подтвердите вход на устройстве','Approve device sign-in')}}</h1>
          </div>
          <template v-if="site.device">
            <p>{{site.device.kind==='game'
              ?site.t(`Запрос на вход в Minecraft от имени ${site.account.name}. Сверьте код на устройстве.`,`Minecraft sign-in request for ${site.account.name}. Match this code on your device.`)
              :site.t(`Запрос на вход в приложение MediaChat от имени ${site.account.name}. Сверьте код на устройстве.`,`MediaChat desktop sign-in request for ${site.account.name}. Match this code on your device.`)}}</p>
            <p class="device-code">{{site.device.code}}</p>
          </template>
          <p v-else-if="site.deviceLoading" role="status">{{site.t('Проверяем запрос','Checking request')}}</p>
          <p v-else-if="!site.deviceCode">{{site.t('Код подтверждения не найден. Откройте ссылку из приложения или игры снова.','No device code found. Open the link from the app or game again.')}}</p>
          <p v-else-if="site.deviceError">{{site.t('Не удалось проверить запрос на вход.','Could not verify the sign-in request.')}}</p>
          <div class="actions">
            <button type="button" class="secondary" :disabled="site.deviceLoading&&!!site.device" @click="site.dismissDevice()">
              {{site.deviceCode?site.t('Отмена','Cancel'):site.t('В профиль','Back to profile')}}
            </button>
            <button v-if="site.device" type="button" class="primary" :disabled="site.deviceLoading" @click="site.approveDevice()">
              {{site.t('Подтвердить вход','Approve sign-in')}}
            </button>
            <button v-else-if="site.deviceCode" type="button" class="primary" :disabled="site.deviceLoading" @click="deviceErrorDismissed=false;site.loadDevice()">
              {{site.t('Повторить проверку','Retry')}}
            </button>
          </div>
        </div>
      </section>
      <template v-else>
        <div v-if="current==='profile'" class="profile-shell">
          <aside class="profile-stage-pane" :aria-label="site.t('Предпросмотр скина','Skin preview')">
            <Player :look="stageLook" :part="stagePart" :show-theme-toggle="false" :follow-pointer="true"/>
          </aside>
          <section class="profile-content-pane" :aria-label="site.t('Разделы профиля','Profile sections')">
            <div class="profile-pane-header">
              <div class="tabs profile-tabs" role="tablist" :aria-label="site.t('Разделы профиля','Profile sections')" @keydown="onProfileTabKey">
                <button v-for="([label,icon],id) in profileTabs" :key="id" type="button" role="tab" :data-action="id"
                  :id="'profile-tab-'+id" aria-controls="profile-pane" :tabindex="profileSection===id?0:-1"
                  :aria-selected="profileSection===id" :class="{active:profileSection===id}" @click="selectProfileSection(id)">
                  <component :is="icon" :size="17" aria-hidden="true"/><span>{{label}}</span>
                </button>
              </div>
            </div>
            <div id="profile-pane" class="profile-pane-body" role="tabpanel" :aria-labelledby="'profile-tab-'+profileSection">
              <Transition name="profile-panel" mode="out-in">
                <Closet v-if="profileSection==='wardrobe'" key="wardrobe" compact @update:look="onWardrobeLook" @update:part="onWardrobePart"/>
                <Account v-else key="account" @logout="askLogout" @open-download="site.page='download'"/>
              </Transition>
            </div>
          </section>
        </div>
        <template v-else>
          <h1 v-if="showHeading" class="ts-title">{{pageTitle}}</h1>
          <Messenger v-if="site.page==='messenger'&&site.user&&site.can('game.join')" :key="site.user.id" @changed="communityBell?.refresh()" @make-sticker="stickerFromChat"/>
          <p v-else-if="site.page==='messenger'&&site.user" role="alert">{{site.t('Для доступа к чатам нужно разрешение на вход в игру.','Game join permission is required to access chats.')}}</p>
          <Studio v-else-if="site.page==='converter'" :source="source" @saved="selectedId=$event"
                  @added="studioAdded"/>
          <Files v-else-if="site.page==='files'&&site.online" v-model:admin-target-id="adminTargetId" v-model:selected-id="selectedId" @edit="editFile" @sticker="stickerFromFile"/>
          <Packs v-else-if="site.page==='packs'&&site.can('packs.view')"
                 :selected-pack-id="packTarget?.id" :selected-kind="packTarget?.kind"/>
          <template v-else-if="site.page==='admin'&&canAdmin">
            <component :is="Admin" v-if="Admin" @open-drive="openDrive"/>
            <p v-else role="status">{{site.t('Раздел администрирования появится в следующей сборке сайта.','Admin section will appear in the next build.')}}</p>
          </template>
          <component :is="Download" v-else-if="site.page==='download'&&site.online&&site.user&&Download"/>
        </template>
      </template>
    </main>
    <template v-if="site.online&&site.user">
      <nav class="mobile-tab-bar" :aria-label="site.t('Основная навигация','Main navigation')">
        <button v-for="[id,icon] in mobileNavigation" :key="id" type="button" :data-mobile-section="id"
          :aria-current="current===id?'page':undefined" @click="navigate(id)">
          <component :is="icon" :size="21" aria-hidden="true"/>
          <span>{{navigation[id]}}</span>
        </button>
        <button type="button" aria-controls="mobile-menu" aria-haspopup="dialog" :aria-expanded="mobileMenuOpen"
          :class="{active:mobileMore.some(([id])=>current===id)}" @click="openMobileMenu">
          <Ellipsis :size="22" aria-hidden="true"/><span>{{site.t('Еще','More')}}</span>
        </button>
      </nav>
      <dialog id="mobile-menu" ref="mobileMenu" class="mobile-menu" aria-labelledby="mobile-menu-title"
        @click.self="dismissMobileBackdrop" @close="mobileMenuOpen=false">
        <div class="mobile-menu-head">
          <h2 id="mobile-menu-title">{{site.t('Еще','More')}}</h2>
          <button type="button" autofocus class="icon" :aria-label="site.t('Закрыть','Close')" @click="mobileMenu?.close()">
            <X :size="20" aria-hidden="true"/>
          </button>
        </div>
        <div v-if="mobileMore.length" class="mobile-menu-actions">
          <button v-for="[id,icon] in mobileMore" :key="id" type="button" :data-mobile-section="id"
            :aria-current="current===id?'page':undefined" @click="mobileMenu?.close();navigate(id)">
            <component :is="icon" :size="20" aria-hidden="true"/><span>{{navigation[id]}}</span>
          </button>
        </div>
        <div class="mobile-menu-actions">
          <button type="button" @click="site.toggleLocale()">
            <Languages :size="20" aria-hidden="true"/><span>{{site.t('Язык','Language')}}</span>
            <small>{{site.t('Русский','English')}}</small>
          </button>
          <button type="button" @click="site.toggleTheme()">
            <component :is="site.theme==='light'?Sun:Moon" :size="20" aria-hidden="true"/>
            <span>{{site.t('Тема','Theme')}}</span>
            <small>{{site.theme==='light'?site.t('Светлая','Light'):site.t('Темная','Dark')}}</small>
          </button>
          <button type="button" @click="mobileMenu?.close();askLogout()">
            <LogOut :size="20" aria-hidden="true"/><span>{{site.t('Выйти','Sign out')}}</span>
          </button>
        </div>
      </dialog>
    </template>
    <DiskUploads v-if="site.online&&site.user" :key="site.user.id"/>
    <NotificationDrawer v-if="site.online&&site.user" ref="notificationDrawer" @changed="communityBell?.refresh()" @open-community="openFriends" @open-chat="openChatFromNotification"/>
    <dialog ref="noticeDialog" class="modal-dialog" role="alertdialog" aria-labelledby="notice-title" aria-describedby="notice-body" @cancel.prevent="closeNotice">
      <div class="modal-dialog-head">
        <h2 id="notice-title">{{isMicrosoftNotice?site.t('Вход через Microsoft','Microsoft sign-in'):site.t('Ошибка','Error')}}</h2>
        <button type="button" class="icon" :aria-label="site.t('Закрыть','Close')" @click="closeNotice"><X :size="18" aria-hidden="true"/></button>
      </div>
      <p id="notice-body" class="error">{{noticeMessage}}</p>
      <div class="actions">
        <MicrosoftDeviceLink v-if="isMicrosoftNotice"/>
        <button v-if="site.callbackError" type="button" class="secondary" @click="site.callbackError=''">{{site.t('Закрыть','Close')}}</button>
        <button v-else type="button" class="primary" @click="retryConfig">{{site.t('Повторить','Retry')}}</button>
      </div>
    </dialog>
    <dialog ref="deviceErrorDialog" class="modal-dialog" role="alertdialog" aria-labelledby="device-error-title" aria-describedby="device-error-body" @cancel.prevent="closeDeviceError">
      <div class="modal-dialog-head">
        <h2 id="device-error-title">{{site.t('Ошибка входа на устройстве','Device sign-in error')}}</h2>
        <button type="button" class="icon" :aria-label="site.t('Закрыть','Close')" @click="closeDeviceError"><X :size="18" aria-hidden="true"/></button>
      </div>
      <p id="device-error-body" class="error">{{site.deviceError}}</p>
      <div class="actions">
        <button type="button" class="secondary" @click="closeDeviceError">{{site.t('Закрыть','Close')}}</button>
        <button v-if="site.deviceCode" type="button" class="primary" :disabled="site.deviceLoading" @click="closeDeviceError();site.loadDevice()">{{site.t('Повторить','Retry')}}</button>
      </div>
    </dialog>
    <dialog ref="logout" class="modal-dialog" aria-labelledby="logout-title" @cancel="leaving&&$event.preventDefault()">
      <h2 id="logout-title">{{site.t('Выйти из MediaChat?','Sign out of MediaChat?')}}</h2>
      <p>{{site.online
        ?site.t('Будет завершен текущий сеанс в браузере.','Your current browser session will end.')
        :site.t('Вы сможете вернуться по почте или через Microsoft. Сеанс в лаунчере останется активным.','You can sign back in with email or Microsoft. Your launcher session stays active.')}}</p>
      <span class="error" role="alert">{{logoutError}}</span>
      <div class="actions">
        <button type="button" class="subtle" :disabled="leaving" @click="logout?.close()">{{site.t('Отмена','Cancel')}}</button>
        <button type="button" class="primary" :disabled="leaving" @click="signOut">{{site.t('Выйти','Sign out')}}</button>
      </div>
    </dialog>
    <footer>
      <small v-if="!site.online"><Info :size="16" aria-hidden="true"/>{{site.t('Демо-режим. Изменения профиля действуют до обновления страницы.','Demo mode. Profile changes reset on reload.')}}</small>
    </footer>
  </div>
  <div id="toast" role="status">{{site.toast}}</div>
</template>
