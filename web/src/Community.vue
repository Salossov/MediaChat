<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Bell, Check, Circle, Send, Shield, ShieldOff, UserMinus, UserPlus } from 'lucide-vue-next'
import { errorText, get, post, type User } from './api'
import PlayerStats from './PlayerStats.vue'

type Person={id:string,name:string,online?:boolean}
type CommunityData={friends:Person[],incoming:Person[],outgoing:Person[],blocks:Person[]}
type Notification={id:string,kind:string,text:string,createdAt:string,readAt:string|null}
type NotificationData={notifications:Notification[],unread:number}

const communityData=ref<CommunityData>({friends:[],incoming:[],outgoing:[],blocks:[]})
const notifications=ref<NotificationData>({notifications:[],unread:0})
const me=ref<User|null>(null)
const nickname=ref('')
const announcement=ref('')
const complaintName=ref(''),complaintReason=ref('')
async function reportPlayer(){
  await action('/api/complaints',{name:complaintName.value,reason:complaintReason.value},'Жалоба отправлена модератору')
  if(!error.value){complaintName.value='';complaintReason.value=''}
}
const busy=ref(false)
const loading=ref(true)
const error=ref('')
const notice=ref('')
const unread= computed(()=>notifications.value.unread)

async function refresh(){
  loading.value=true
  error.value=''
  try{
    const [friends,notices,user]=await Promise.all([
      get<CommunityData>('/api/community'),get<NotificationData>('/api/notifications'),get<User>('/api/me')
    ])
    communityData.value=friends
    notifications.value=notices
    me.value=user
  }catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}

async function action(path:string,data:object,message:string){
  if(busy.value)return
  busy.value=true;error.value='';notice.value=''
  try{await post(path,data);notice.value=message;await refresh()}
  catch(cause){error.value=errorText(cause)}
  finally{busy.value=false}
}

async function addFriend(){
  const name=nickname.value.trim()
  if(!name)return
  await action('/api/community/request',{nickname:name},'Запрос отправлен')
  nickname.value=''
}

async function publish(){
  const text=announcement.value.trim()
  if(!text)return
  await action('/api/community/announce',{text},'Объявление опубликовано')
  announcement.value=''
}

async function markRead(item:Notification){
  if(item.readAt)return
  await action('/api/notifications/read',{id:item.id},'')
}

async function readAll(){await action('/api/notifications/read-all',{},'')}
function date(value:string){return new Date(value).toLocaleString('ru',{dateStyle:'medium',timeStyle:'short'})}
function label(kind:string){
  if(kind==='chat.dm')return 'Личное сообщение'
  if(kind==='chat.mention')return 'Упоминание'
  if(kind==='chat.invite')return 'Приглашение'
  if(kind==='admin.announcement')return 'Объявление'
  if(kind.startsWith('friend.'))return 'Друзья'
  return 'Уведомление'
}

onMounted(refresh)
</script>

<template>
  <div class="community-page">
    <section class="community-card community-actions">
      <div class="community-title"><div><p class="community-eyebrow">Сообщество</p><h2>Друзья</h2></div><button class="community-refresh" type="button" :disabled="loading" @click="refresh">Обновить</button></div>
      <form class="community-add" @submit.prevent="addFriend">
        <label for="friend-nickname">Добавить по нику</label>
        <div><input id="friend-nickname" v-model="nickname" maxlength="16" autocomplete="off" placeholder="Ник игрока"><button class="community-button" type="submit" :disabled="busy||!nickname.trim()"><UserPlus :size="16"/>Добавить</button></div>
      </form>
      <details class="community-section">
        <summary>Пожаловаться на игрока</summary>
        <form class="community-add" @submit.prevent="reportPlayer">
          <label for="subject">Ник игрока</label>
          <input id="subject" v-model.trim="complaintName" maxlength="16" required>
          <label for="complaint">Что произошло</label>
          <textarea id="complaint" v-model.trim="complaintReason" minlength="4" maxlength="600" required></textarea>
          <button class="community-button" :disabled="busy">Отправить жалобу</button>
        </form>
      </details>
      <p v-if="error" class="community-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="community-notice" role="status">{{ notice }}</p>

      <div class="community-section">
        <h3>Ваши друзья <span>{{ communityData.friends.length }}</span></h3>
        <p v-if="!communityData.friends.length" class="community-empty">Здесь появятся принятые запросы в друзья.</p>
        <article v-for="friend in communityData.friends" :key="friend.id" class="community-person">
          <div class="community-person-name"><Circle :size="10" :class="friend.online?'is-online':'is-offline'"/><strong>{{ friend.name }}</strong><small>{{ friend.online?'В игре':'Не в сети' }}</small></div>
          <div class="community-person-actions"><button type="button" :disabled="busy" aria-label="Удалить из друзей" title="Удалить из друзей" @click="action('/api/community/remove',{userId:friend.id},'Друг удален')"><UserMinus :size="16"/></button><button type="button" :disabled="busy" aria-label="Заблокировать" title="Заблокировать" @click="action('/api/community/block',{userId:friend.id},'Игрок заблокирован')"><Shield :size="16"/></button></div>
        </article>
      </div>

      <div class="community-section">
        <h3>Входящие запросы <span>{{ communityData.incoming.length }}</span></h3>
        <p v-if="!communityData.incoming.length" class="community-empty">Новых запросов нет.</p>
        <article v-for="person in communityData.incoming" :key="person.id" class="community-person">
          <strong>{{ person.name }}</strong><div class="community-person-actions"><button type="button" class="community-accept" :disabled="busy" @click="action('/api/community/accept',{userId:person.id},'Теперь вы друзья')"><Check :size="16"/>Принять</button><button type="button" :disabled="busy" @click="action('/api/community/decline',{userId:person.id},'Запрос отклонен')">Отклонить</button></div>
        </article>
      </div>

      <div v-if="communityData.outgoing.length" class="community-section">
        <h3>Отправленные запросы <span>{{ communityData.outgoing.length }}</span></h3>
        <article v-for="person in communityData.outgoing" :key="person.id" class="community-person"><strong>{{ person.name }}</strong><small>Ожидает ответа</small></article>
      </div>
      <div v-if="communityData.blocks.length" class="community-section">
        <h3>Заблокированные</h3>
        <article v-for="person in communityData.blocks" :key="person.id" class="community-person"><strong>{{ person.name }}</strong><button type="button" :disabled="busy" @click="action('/api/community/unblock',{userId:person.id},'Блокировка снята')"><ShieldOff :size="16"/>Разблокировать</button></article>
      </div>
    </section>

    <section class="community-card community-notifications">
      <div class="community-title"><div><p class="community-eyebrow">Центр событий</p><h2><Bell :size="21"/> Уведомления <span v-if="unread" class="community-count">{{ unread }}</span></h2></div><button v-if="unread" class="community-refresh" type="button" :disabled="busy" @click="readAll">Прочитать все</button></div>
      <p v-if="!notifications.notifications.length" class="community-empty">Уведомлений пока нет.</p>
      <button v-for="item in notifications.notifications" :key="item.id" type="button" class="community-notification" :class="{unread:!item.readAt}" :aria-label="label(item.kind)+': '+item.text" @click="markRead(item)">
        <span class="community-notification-mark" aria-hidden="true"><span v-if="!item.readAt"></span></span><span class="community-notification-content"><strong>{{ label(item.kind) }}</strong><span>{{ item.text }}</span><small>{{ date(item.createdAt) }}</small></span>
      </button>
      <form v-if="me?.roleIds.includes('owner')" class="community-announce" @submit.prevent="publish">
        <label for="community-announcement">Объявление для всех игроков</label><textarea id="community-announcement" v-model="announcement" maxlength="500" rows="3" placeholder="Текст объявления"></textarea><button class="community-button" type="submit" :disabled="busy||!announcement.trim()"><Send :size="15"/>Опубликовать</button>
      </form>
    </section>

    <PlayerStats />
  </div>
</template>

<style scoped>
.community-page{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(300px,.9fr);gap:18px;align-items:start;color:var(--text)}
.community-card{min-width:0;padding:20px;background:var(--well);border:1px solid var(--line);border-radius:15px}
.community-actions{grid-row:span 2}.community-title,.community-title h2,.community-person,.community-person-name,.community-person-actions{display:flex;align-items:center;gap:10px}.community-title,.community-person{justify-content:space-between}.community-title h2{margin:0;font-size:20px}.community-title h2 svg{color:var(--accent)}
.community-eyebrow{margin:0 0 4px;color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.08em}.community-refresh,.community-person-actions button,.community-person>button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 10px;border:1px solid var(--line);border-radius:9px;background:var(--night);color:var(--text);font:inherit;font-size:12px;cursor:pointer}.community-refresh:hover,.community-person-actions button:hover,.community-person>button:hover{border-color:var(--accent)}
.community-add{display:grid;gap:7px;margin:20px 0 8px}.community-add label,.community-announce label{font-size:13px;font-weight:650}.community-add>div{display:flex;gap:8px}.community-add input,.community-announce textarea{width:100%;min-width:0;padding:10px 12px;border:1px solid var(--line);border-radius:9px;background:var(--night);color:var(--text);font:inherit}.community-add input:focus,.community-announce textarea:focus{outline:2px solid var(--accent);outline-offset:1px}.community-button,.community-accept{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:38px;padding:0 13px;border:0;border-radius:9px;background:var(--accent);color:var(--night);font:inherit;font-size:13px;font-weight:700;white-space:nowrap;cursor:pointer}.community-button:disabled,.community-person-actions button:disabled,.community-refresh:disabled{opacity:.55;cursor:default}
.community-section{display:grid;gap:8px;margin-top:22px}.community-section h3{display:flex;justify-content:space-between;align-items:center;margin:0;font-size:14px}.community-section h3 span,.community-count{padding:2px 8px;border-radius:20px;background:var(--active);color:var(--accent);font-size:11px}.community-person{min-height:46px;padding:7px 10px;border:1px solid var(--line);border-radius:10px;background:var(--night)}.community-person-name{min-width:0}.community-person-name strong{overflow-wrap:anywhere}.community-person small,.community-empty{color:var(--dim);font-size:12px}.community-person-name small{margin-left:auto}.community-person-actions{gap:6px}.community-person-actions .is-online{fill:var(--accent);color:var(--accent)}.community-person-actions .is-offline{fill:var(--dim);color:var(--dim)}.community-accept{min-height:32px}.community-empty{margin:8px 0;padding:14px;text-align:center;border:1px dashed var(--line);border-radius:9px}.community-error,.community-notice{margin:10px 0 0;padding:9px 11px;border-radius:8px;font-size:13px}.community-error{color:#ffd7dd;background:#552532}.community-notice{color:var(--accent);background:var(--active)}
.community-notifications{display:grid;gap:10px}.community-notification{display:flex;gap:11px;width:100%;padding:12px;text-align:left;border:1px solid var(--line);border-radius:10px;background:var(--night);color:var(--text);font:inherit;cursor:pointer}.community-notification.unread{border-color:#516b62;background:#172520}.community-notification-mark{width:9px;height:9px;flex:none;margin-top:5px;border:1px solid var(--dim);border-radius:50%}.community-notification.unread .community-notification-mark{border-color:var(--accent);background:var(--accent)}.community-notification-content{display:grid;gap:4px;min-width:0}.community-notification-content strong{font-size:12px;color:var(--accent)}.community-notification-content span{font-size:13px;overflow-wrap:anywhere}.community-notification-content small{color:var(--dim);font-size:11px}.community-announce{display:grid;gap:9px;margin-top:14px;padding-top:15px;border-top:1px solid var(--line)}.community-announce textarea{resize:vertical}.community-announce .community-button{justify-self:end}.community-count{font-size:12px}
@media(max-width:760px){.community-page{grid-template-columns:minmax(0,1fr)}.community-actions{grid-row:auto}}
@media(max-width:450px){.community-card{padding:15px}.community-person{align-items:flex-start;flex-wrap:wrap}.community-person-name{flex-wrap:wrap}.community-person-name small{margin-left:0}.community-add>div{flex-direction:column}.community-add .community-button{align-self:flex-end}}
</style>
