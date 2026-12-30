<script setup lang="ts">
import { computed, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { errorText, get, post } from './api'

type Notification={id:string,kind:string,text:string,createdAt:string,readAt:string|null}
type NotificationData={notifications:Notification[],unread:number}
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
  if(kind==='chat.dm')return 'Личное сообщение'
  if(kind==='chat.mention')return 'Упоминание'
  if(kind==='chat.invite')return 'Приглашение'
  if(kind==='admin.announcement')return 'Объявление'
  if(kind.startsWith('friend.'))return 'Друзья'
  return 'Уведомление'
}
function date(value:string){return new Date(value).toLocaleString('ru',{dateStyle:'medium',timeStyle:'short'})}
function community(){dialog.value?.close();emit('open-community')}
</script>

<template>
  <dialog ref="dialog" class="notification-drawer" aria-labelledby="drawer-title" @click.self="closeBackdrop">
    <header class="drawer-header"><div class="drawer-header-start"><h2 id="drawer-title">Уведомления <span v-if="data.unread">{{ data.unread }}</span></h2><button class="drawer-refresh" type="button" :disabled="loading" @click="refresh">Обновить</button></div><button class="drawer-close" type="button" aria-label="Закрыть уведомления" autofocus @click="dialog?.close()"><X :size="20"/></button></header>
    <div v-if="data.unread" class="drawer-toolbar"><button type="button" :disabled="busy" @click="mark()">Прочитать все</button></div>
    <p v-if="error" class="drawer-error" role="alert">{{ error }}</p>
    <p v-if="loading&&!data.notifications.length" class="drawer-empty" role="status">Загрузка…</p>
    <p v-else-if="!data.notifications.length&&!error" class="drawer-empty">Уведомлений пока нет.</p>
    <section v-if="unread.length" aria-labelledby="drawer-unread-title">
      <h3 id="drawer-unread-title" class="drawer-section-title">Непрочитанные <span>{{unread.length}}</span></h3>
      <article v-for="item in unread" :key="item.id" class="drawer-item unread">
        <span class="drawer-dot" aria-hidden="true"></span><div class="drawer-content"><strong>{{ label(item.kind) }}</strong><span>{{ item.text }}</span><small>{{ date(item.createdAt) }}</small><div class="drawer-actions"><button type="button" :disabled="busy" @click="mark(item.id)">Прочитать</button><button v-if="item.kind==='friend.request'" type="button" @click="community">Открыть запросы</button></div></div>
      </article>
    </section>
    <details v-if="read.length" class="drawer-read">
      <summary>Прочитанные <span>{{read.length}}</span></summary>
      <article v-for="item in read" :key="item.id" class="drawer-item">
        <span class="drawer-dot" aria-hidden="true"></span><div class="drawer-content"><strong>{{ label(item.kind) }}</strong><span>{{ item.text }}</span><small>{{ date(item.createdAt) }}</small><div v-if="item.kind==='friend.request'" class="drawer-actions"><button type="button" @click="community">Открыть запросы</button></div></div>
      </article>
    </details>
  </dialog>
</template>

<style scoped>
.notification-drawer{position:fixed;inset:0 0 0 auto;margin:0;width:min(420px,100%);height:100dvh;max-height:none;max-width:none;padding:24px;border:0;border-left:1px solid var(--line);border-radius:0;background:var(--well);color:var(--text);overflow-y:auto}
.notification-drawer::backdrop{background:#0009}
.drawer-header,.drawer-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px}.drawer-header-start{display:flex;align-items:center;gap:14px;min-width:0}.drawer-header h2{margin:0;font-size:20px;min-width:0;overflow-wrap:anywhere}.drawer-header h2 span{color:var(--dim);font-size:13px}.drawer-refresh{flex:none;color:var(--dim);font-size:13px;white-space:nowrap}.drawer-refresh:hover{color:var(--text)}.drawer-refresh:disabled{opacity:.5}.drawer-close{display:grid;flex:none;place-items:center;width:40px;height:40px;border-radius:8px;color:var(--text)}.drawer-close:hover,.drawer-item:hover{background:var(--surface)}
.notification-drawer:not(:has(.drawer-toolbar)) .drawer-header{padding-bottom:12px;border-bottom:1px solid var(--line)}
.drawer-toolbar{justify-content:flex-end;min-height:48px;border-bottom:1px solid var(--line)}.drawer-toolbar button{color:var(--dim);font-size:13px}.drawer-toolbar button:hover{color:var(--text)}.drawer-empty,.drawer-error{font-size:14px;color:var(--dim)}.drawer-error{color:#ffd7dd}
.drawer-item{display:flex;gap:12px;width:100%;padding:16px 4px;border-bottom:1px solid var(--line);text-align:left;color:var(--text);font:inherit}.drawer-dot{width:8px;height:8px;flex:none;margin-top:6px;border:1px solid var(--dim);border-radius:50%}.unread .drawer-dot{border-color:var(--accent);background:var(--accent)}.drawer-content{display:grid;gap:4px;min-width:0}.drawer-content strong{font-size:13px}.drawer-content span{font-size:14px;overflow-wrap:anywhere}.drawer-content small{color:var(--dim);font-size:12px}
.drawer-section-title,.drawer-read summary{margin:0;padding:16px 4px 4px;font-size:13px;font-weight:600;color:var(--dim)}.drawer-section-title span,.drawer-read summary span{margin-left:4px}.drawer-read summary{cursor:pointer;min-height:44px}.drawer-actions{display:flex;flex-wrap:wrap;gap:12px;margin-top:6px}.drawer-actions button{color:var(--accent);font:inherit;font-size:13px}.drawer-actions button:disabled{opacity:.5}
</style>
