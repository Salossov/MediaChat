<script setup lang="ts">
import { computed, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { errorText, get, post } from './api'
import { useSite } from './store'
import { formatLocaleDate } from './preferences'

type Notification={id:string,kind:string,text:string,createdAt:string,readAt:string|null}
type NotificationData={notifications:Notification[],unread:number}
const site=useSite()
const emit=defineEmits<{changed:[], 'open-community':[]}>()
const dialog=ref<HTMLDialogElement>()
const data=ref<NotificationData>({notifications:[],unread:0})
const loading=ref(false), busy=ref(false), error=ref('')
const unread=computed(()=>data.value.notifications.filter(item=>!item.readAt))
const read=computed(()=>data.value.notifications.filter(item=>!!item.readAt))
let refreshVersion=0
async function refresh(){
  const version=++refreshVersion
  loading.value=true;error.value=''
  try{const result=await get<NotificationData>('/api/notifications');if(version===refreshVersion){data.value=result;emit('changed')}}
  catch(cause){if(version===refreshVersion)error.value=errorText(cause)}
  finally{if(version===refreshVersion)loading.value=false}
}
function open(){dialog.value?.showModal();void refresh()}
function closeBackdrop(event:MouseEvent){
  const bounds=dialog.value?.getBoundingClientRect()
  if(bounds&&(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom))dialog.value?.close()
}
defineExpose({open})
async function mark(id?:string){
  if(busy.value)return
  busy.value=true;error.value=''
  try{await post(id?'/api/notifications/read':'/api/notifications/read-all',id?{id}:{});await refresh()}
  catch(cause){error.value=errorText(cause)}
  finally{busy.value=false}
}
function label(kind:string){
  if(kind==='chat.dm')return site.t('Личное сообщение','Direct message')
  if(kind==='chat.mention')return site.t('Упоминание','Mention')
  if(kind==='chat.invite')return site.t('Приглашение','Invite')
  if(kind==='admin.announcement')return site.t('Объявление','Announcement')
  if(kind.startsWith('friend.'))return site.t('Друзья','Friends')
  return site.t('Уведомление','Notification')
}
function date(value:string){return formatLocaleDate(value,site.locale,{dateStyle:'medium',timeStyle:'short'})}
function openFriends(){dialog.value?.close();emit('open-community')}
</script>

<template>
  <dialog ref="dialog" class="notification-drawer" aria-labelledby="drawer-title" @click.self="closeBackdrop">
    <header class="drawer-header">
      <div class="drawer-header-start">
        <h2 id="drawer-title">{{site.t('Уведомления','Notifications')}} <span v-if="data.unread">{{ data.unread }}</span></h2>
        <button class="drawer-refresh" type="button" :disabled="loading" @click="refresh">{{site.t('Обновить','Refresh')}}</button>
      </div>
      <button class="drawer-close" type="button" :aria-label="site.t('Закрыть уведомления','Close notifications')" autofocus @click="dialog?.close()"><X :size="20" aria-hidden="true"/></button>
    </header>
    <div v-if="data.unread" class="drawer-toolbar"><button type="button" :disabled="busy" @click="mark()">{{site.t('Прочитать все','Mark all read')}}</button></div>
    <p v-if="error" class="drawer-error" role="alert">{{ error }}</p>
    <p v-if="loading&&!data.notifications.length" class="drawer-empty" role="status">{{site.t('Загрузка','Loading')}}</p>
    <p v-else-if="!data.notifications.length&&!error" class="drawer-empty">{{site.t('Уведомлений пока нет.','No notifications yet.')}}</p>
    <section v-if="unread.length" aria-labelledby="drawer-unread-title">
      <h3 id="drawer-unread-title" class="drawer-section-title">{{site.t('Непрочитанные','Unread')}} <span>{{unread.length}}</span></h3>
      <article v-for="item in unread" :key="item.id" class="drawer-item unread">
        <div class="drawer-content"><strong>{{ label(item.kind) }}</strong><span>{{ item.text }}</span><small>{{ date(item.createdAt) }}</small><div class="drawer-actions"><button type="button" :disabled="busy" @click="mark(item.id)">{{site.t('Прочитать','Mark read')}}</button><button v-if="item.kind==='friend.request'" type="button" @click="openFriends">{{site.t('Открыть запросы','Open requests')}}</button></div></div>
      </article>
    </section>
    <details v-if="read.length" class="drawer-read">
      <summary>{{site.t('Прочитанные','Read')}} <span>{{read.length}}</span></summary>
      <article v-for="item in read" :key="item.id" class="drawer-item">
        <div class="drawer-content"><strong>{{ label(item.kind) }}</strong><span>{{ item.text }}</span><small>{{ date(item.createdAt) }}</small><div v-if="item.kind==='friend.request'" class="drawer-actions"><button type="button" @click="openFriends">{{site.t('Открыть запросы','Open requests')}}</button></div></div>
      </article>
    </details>
  </dialog>
</template>

<style scoped>
.notification-drawer{position:fixed;inset:0 0 0 auto;margin:0;width:min(420px,100%);height:100dvh;max-height:none;max-width:none;padding:24px;border:0;border-left:1px solid var(--line);border-radius:0;background:var(--well);color:var(--text);overflow-y:auto;overscroll-behavior:contain}
.notification-drawer {
  --drawer-offset:translateX(100%);
  transform:var(--drawer-offset);opacity:0;
  transition:transform 240ms var(--ease-out),opacity 200ms var(--ease-out),display 240ms allow-discrete,overlay 240ms allow-discrete;
}
.notification-drawer[open]{transform:none;opacity:1}
.notification-drawer::backdrop{background:var(--backdrop);opacity:0;transition:opacity 200ms var(--ease-out),display 240ms allow-discrete,overlay 240ms allow-discrete}
.notification-drawer[open]::backdrop{opacity:1}
@starting-style{
  .notification-drawer[open]{transform:var(--drawer-offset);opacity:0}
  .notification-drawer[open]::backdrop{opacity:0}
}
.drawer-header,.drawer-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px}
.drawer-header-start{display:flex;align-items:center;gap:12px;min-width:0}
.drawer-header h2{margin:0;font-size:20px;font-weight:600;min-width:0;overflow-wrap:anywhere}
.drawer-header h2 span{color:var(--dim);font-size:13px;font-weight:500;font-variant-numeric:tabular-nums}
.drawer-refresh{flex:none;color:var(--dim);font-size:13px;white-space:nowrap}
.drawer-refresh:hover{color:var(--text)}
.drawer-refresh:disabled{opacity:.5}
.drawer-close{display:grid;flex:none;place-items:center;width:36px;height:36px;border-radius:8px;color:var(--text)}
.drawer-close:hover,.drawer-item:hover{background:var(--surface)}
.notification-drawer:not(:has(.drawer-toolbar)) .drawer-header{padding-bottom:12px;border-bottom:1px solid var(--line)}
.drawer-toolbar{justify-content:flex-end;min-height:44px;border-bottom:1px solid var(--line)}
.drawer-toolbar button{color:var(--dim);font-size:13px}
.drawer-toolbar button:hover{color:var(--text)}
.drawer-empty,.drawer-error{font-size:14px;color:var(--dim)}
.drawer-error{color:var(--error)}
.drawer-item{display:flex;gap:12px;width:100%;padding:16px 8px;border-bottom:1px solid var(--line);text-align:left;color:var(--text);font:inherit}
.drawer-item.unread{border-left:2px solid var(--accent);padding-left:10px}
.drawer-content{display:grid;gap:4px;min-width:0}
.drawer-content strong{font-size:13px;font-weight:600}
.drawer-content span{font-size:14px;overflow-wrap:anywhere}
.drawer-content small{color:var(--dim);font-size:12px;font-variant-numeric:tabular-nums}
.drawer-section-title,.drawer-read summary{margin:0;padding:16px 8px 4px;font-size:13px;font-weight:500;color:var(--dim)}
.drawer-section-title span,.drawer-read summary span{margin-left:4px;font-variant-numeric:tabular-nums}
.drawer-read summary{cursor:pointer;min-height:40px}
.drawer-actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:8px}
.drawer-actions button{color:var(--accent);font:inherit;font-size:13px}
.drawer-actions button:disabled{opacity:.5}
@media(max-width:680px){
  .notification-drawer{
    --drawer-offset:translateY(100%);
    inset:auto 0 0;width:100%;height:auto;max-height:calc(100dvh - env(safe-area-inset-top,0px) - 16px);
    padding:12px 16px calc(16px + env(safe-area-inset-bottom,0px));border:1px solid var(--line);
    border-bottom:0;border-radius:20px 20px 0 0;
  }
  .drawer-close,.drawer-refresh,.drawer-toolbar button,.drawer-actions button{min-height:44px}
  .drawer-close{width:44px}
  .drawer-header-start{gap:8px;flex-wrap:wrap}
}
@media(prefers-reduced-motion:reduce){.notification-drawer{--drawer-offset:none}}
</style>
