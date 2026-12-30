<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Check, Circle, Flag, RefreshCw, Send, Shield, ShieldOff, UserMinus, UserPlus, X } from 'lucide-vue-next'
import { errorText, get, post, type User } from './api'
import PlayerStats from './PlayerStats.vue'
import PlayerAvatar from './PlayerAvatar.vue'
import EntityPicker from './EntityPicker.vue'

type Person={id:string,name:string,online?:boolean,avatarUrl?:string|null}
type CommunityData={friends:Person[],incoming:Person[],outgoing:Person[],blocks:Person[]}

const communityData=ref<CommunityData>({friends:[],incoming:[],outgoing:[],blocks:[]})
const emit=defineEmits<{changed:[]}>()
const friendDialog=ref<HTMLDialogElement>()
const reportDialog=ref<HTMLDialogElement>()
const me=ref<User|null>(null)
const nickname=ref('')
const players=ref<Person[]>([])
const avatarByName=computed(()=>{
  const map=new Map<string,string|null>()
  for(const person of players.value){
    map.set(person.name.toLowerCase(),person.avatarUrl??null)
  }
  return map
})
const suggestions=computed(()=>{
  const {friends,incoming,outgoing,blocks}=communityData.value
  const names=new Map<string,Person>()
  for(const person of [...players.value,...friends,...incoming,...outgoing,...blocks]){
    const key=person.name.toLowerCase()
    if(!names.has(key))names.set(key,person)
  }
  return [...names.values()].map(({name,avatarUrl})=>({value:name,label:name,avatarUrl:avatarUrl??avatarByName.value.get(name.toLowerCase())??null}))
})
const announcement=ref('')
const complaintName=ref(''),complaintReason=ref('')
const busy=ref(false)
const loading=ref(true)
const loaded=ref(false)
const error=ref('')
const dialogError=ref('')
const notice=ref('')

watch(nickname,value=>{if(value.length>16)nickname.value=value.slice(0,16)})
watch(complaintName,value=>{if(value.length>16)complaintName.value=value.slice(0,16)})

function avatarOf(person:Person){
  return person.avatarUrl??avatarByName.value.get(person.name.toLowerCase())??null
}

function backdropClose(event:MouseEvent,dialog:HTMLDialogElement|undefined,close:()=>void){
  if(busy.value||!dialog||event.target!==dialog)return
  const rect=dialog.getBoundingClientRect()
  if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)close()
}

function openFriendDialog(){
  dialogError.value='';error.value='';notice.value=''
  if(friendDialog.value&&!friendDialog.value.open)friendDialog.value.showModal()
}
function closeFriendDialog(){
  friendDialog.value?.close()
  dialogError.value=''
}
function openReportDialog(){
  dialogError.value='';error.value='';notice.value=''
  if(reportDialog.value&&!reportDialog.value.open)reportDialog.value.showModal()
}
function closeReportDialog(){
  reportDialog.value?.close()
  dialogError.value=''
}

async function refresh(){
  loading.value=true
  error.value=''
  try{
    const [friends,user]=await Promise.all([
      get<CommunityData>('/api/community'),get<User>('/api/me')
    ])
    communityData.value=friends
    me.value=user
    if(user.permissions.includes('game.join')){
      try{players.value=(await get<{players:Person[]}>('/api/chat/players')).players}
      catch{players.value=[]}
    }else players.value=[]
  }catch(cause){error.value=errorText(cause)}
  finally{loading.value=false;loaded.value=true}
}

async function action(path:string,data:object,message:string,inDialog=false){
  if(busy.value)return false
  busy.value=true
  if(inDialog)dialogError.value='';else error.value=''
  notice.value=''
  try{await post(path,data);notice.value=message;await refresh();emit('changed');return true}
  catch(cause){
    const msg=errorText(cause)
    if(inDialog)dialogError.value=msg;else error.value=msg
    return false
  }finally{busy.value=false}
}

async function addFriend(){
  const name=nickname.value.trim()
  if(!name)return
  if(await action('/api/community/request',{nickname:name},'Запрос отправлен',true)){
    nickname.value='';closeFriendDialog()
  }
}

async function reportPlayer(){
  const name=complaintName.value.trim()
  if(!name)return
  if(await action('/api/complaints',{name,reason:complaintReason.value},'Жалоба отправлена модератору',true)){
    complaintName.value='';complaintReason.value='';closeReportDialog()
  }
}

async function publish(){
  const text=announcement.value.trim()
  if(!text)return
  if(await action('/api/community/announce',{text},'Объявление опубликовано')){
    announcement.value=''
  }
}

onMounted(refresh)
</script>

<template>
  <div class="community-page">
    <div class="community-top" :class="{'is-owner':me?.isOwner}">
      <section class="community-card community-friends">
        <header class="community-head">
          <div class="community-title">
            <h2>Друзья</h2>
            <p class="community-subtitle">
              Друзей: {{ communityData.friends.length }} · Входящих: {{ communityData.incoming.length }}
            </p>
          </div>
          <div class="community-controls">
            <button class="community-button" type="button" @click="openFriendDialog">
              <UserPlus :size="15" aria-hidden="true"/>Добавить друга
            </button>
            <button class="community-secondary" type="button" @click="openReportDialog">
              <Flag :size="15" aria-hidden="true"/>Пожаловаться на игрока
            </button>
            <button class="community-secondary" type="button" :disabled="loading" @click="refresh">
              <RefreshCw :size="14" aria-hidden="true"/>Обновить
            </button>
          </div>
        </header>

        <p v-if="error" class="community-error" role="alert">{{ error }}</p>
        <p v-if="notice" class="community-notice" role="status">{{ notice }}</p>

        <p v-if="loading && !loaded" class="community-empty community-loading" role="status">Загружаем список друзей…</p>

        <div v-else class="community-lists">
          <div class="community-section">
            <h3>Ваши друзья <span>{{ communityData.friends.length }}</span></h3>
            <p v-if="!communityData.friends.length" class="community-empty">Здесь появятся принятые запросы в друзья.</p>
            <article v-for="friend in communityData.friends" :key="friend.id" class="community-person">
              <div class="community-person-name">
                <PlayerAvatar :name="friend.name" :skin-url="avatarOf(friend)" :size="32"/>
                <div class="community-person-meta">
                  <strong>{{ friend.name }}</strong>
                  <small class="community-presence">
                    <Circle :size="8" :class="friend.online?'is-online':'is-offline'" aria-hidden="true"/>
                    {{ friend.online?'В игре':'Не в сети' }}
                  </small>
                </div>
              </div>
              <div class="community-person-actions">
                <button class="community-icon-action" type="button" :disabled="busy" aria-label="Удалить из друзей" title="Удалить из друзей" @click="action('/api/community/remove',{userId:friend.id},'Друг удален')">
                  <UserMinus :size="15" aria-hidden="true"/>
                </button>
                <button class="community-icon-action is-danger" type="button" :disabled="busy" aria-label="Заблокировать" title="Заблокировать" @click="action('/api/community/block',{userId:friend.id},'Игрок заблокирован')">
                  <Shield :size="15" aria-hidden="true"/>
                </button>
              </div>
            </article>
          </div>

          <div class="community-side-sections">
            <div class="community-section">
              <h3>Входящие запросы <span>{{ communityData.incoming.length }}</span></h3>
              <p v-if="!communityData.incoming.length" class="community-empty">Новых запросов нет.</p>
              <article v-for="person in communityData.incoming" :key="person.id" class="community-person">
                <div class="community-person-name">
                  <PlayerAvatar :name="person.name" :skin-url="avatarOf(person)" :size="30"/>
                  <div class="community-person-meta">
                    <strong>{{ person.name }}</strong>
                    <small>Хочет добавить вас в друзья</small>
                  </div>
                </div>
                <div class="community-person-actions">
                  <button type="button" class="community-accept" :disabled="busy" @click="action('/api/community/accept',{userId:person.id},'Теперь вы друзья')">
                    <Check :size="15" aria-hidden="true"/>Принять
                  </button>
                  <button class="community-secondary compact" type="button" :disabled="busy" @click="action('/api/community/decline',{userId:person.id},'Запрос отклонен')">Отклонить</button>
                </div>
              </article>
            </div>

            <div v-if="communityData.outgoing.length" class="community-section">
              <h3>Отправленные запросы <span>{{ communityData.outgoing.length }}</span></h3>
              <article v-for="person in communityData.outgoing" :key="person.id" class="community-person">
                <div class="community-person-name">
                  <PlayerAvatar :name="person.name" :skin-url="avatarOf(person)" :size="30"/>
                  <div class="community-person-meta">
                    <strong>{{ person.name }}</strong>
                    <small>Ожидает ответа</small>
                  </div>
                </div>
              </article>
            </div>

            <div v-if="communityData.blocks.length" class="community-section">
              <h3>Заблокированные <span>{{ communityData.blocks.length }}</span></h3>
              <article v-for="person in communityData.blocks" :key="person.id" class="community-person">
                <div class="community-person-name">
                  <PlayerAvatar :name="person.name" :skin-url="avatarOf(person)" :size="30"/>
                  <strong>{{ person.name }}</strong>
                </div>
                <button class="community-secondary compact" type="button" :disabled="busy" @click="action('/api/community/unblock',{userId:person.id},'Блокировка снята')">
                  <ShieldOff :size="15" aria-hidden="true"/>Разблокировать
                </button>
              </article>
            </div>
          </div>
        </div>

        <dialog ref="friendDialog" class="community-dialog" aria-labelledby="friend-dialog-title" @cancel.prevent="!busy && closeFriendDialog()" @click="backdropClose($event, friendDialog, closeFriendDialog)">
          <header class="community-dialog-head">
            <h2 id="friend-dialog-title">Добавить друга</h2>
            <button class="community-dialog-close" type="button" :disabled="busy" aria-label="Закрыть окно" @click="closeFriendDialog">
              <X :size="17" aria-hidden="true"/>
            </button>
          </header>
          <form class="community-add" @submit.prevent="addFriend">
            <label for="friend-nickname">Ник игрока</label>
            <EntityPicker id="friend-nickname" v-model="nickname" :options="suggestions" placeholder="Введите ник игрока" free-text required/>
            <p v-if="dialogError" class="community-error" role="alert">{{ dialogError }}</p>
            <div class="community-dialog-actions">
              <button class="community-secondary" type="button" :disabled="busy" @click="closeFriendDialog">Отмена</button>
              <button class="community-button" type="submit" :disabled="busy||!nickname.trim()">Отправить запрос</button>
            </div>
          </form>
        </dialog>

        <dialog ref="reportDialog" class="community-dialog" aria-labelledby="report-dialog-title" @cancel.prevent="!busy && closeReportDialog()" @click="backdropClose($event, reportDialog, closeReportDialog)">
          <header class="community-dialog-head">
            <h2 id="report-dialog-title">Пожаловаться на игрока</h2>
            <button class="community-dialog-close" type="button" :disabled="busy" aria-label="Закрыть окно" @click="closeReportDialog">
              <X :size="17" aria-hidden="true"/>
            </button>
          </header>
          <form class="community-add" @submit.prevent="reportPlayer">
            <label for="subject">Ник игрока</label>
            <EntityPicker id="subject" v-model="complaintName" :options="suggestions" placeholder="Введите ник игрока" free-text required/>
            <label for="complaint">Что произошло</label>
            <textarea id="complaint" v-model.trim="complaintReason" minlength="4" maxlength="600" rows="4" placeholder="Опишите ситуацию (от 4 символов)" required></textarea>
            <p v-if="dialogError" class="community-error" role="alert">{{ dialogError }}</p>
            <div class="community-dialog-actions">
              <button class="community-secondary" type="button" :disabled="busy" @click="closeReportDialog">Отмена</button>
              <button class="community-button" type="submit" :disabled="busy">Отправить жалобу</button>
            </div>
          </form>
        </dialog>
      </section>

      <section v-if="me?.isOwner" class="community-card community-announce-card" aria-label="Объявления">
        <form class="community-announce" @submit.prevent="publish">
          <div class="community-announce-head">
            <label for="community-announcement">Объявление для всех игроков</label>
            <span>{{ announcement.length }}/500</span>
          </div>
          <textarea id="community-announcement" v-model="announcement" maxlength="500" rows="4" placeholder="Напишите объявление, которое увидят все игроки…"></textarea>
          <button class="community-button" type="submit" :disabled="busy||!announcement.trim()">
            <Send :size="15" aria-hidden="true"/>Опубликовать
          </button>
        </form>
      </section>
    </div>

    <PlayerStats />
  </div>
</template>

<style scoped>
.community-page{display:grid;grid-template-columns:minmax(0,1fr);gap:24px;min-width:0;color:var(--text)}
.community-top{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;align-items:start;min-width:0}
.community-top.is-owner{grid-template-columns:minmax(0,1.55fr) minmax(290px,.85fr)}
.community-card{min-width:0;padding:20px;background:var(--well);border:1px solid var(--line);border-radius:14px}
.community-friends{container:community / inline-size}
.community-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;padding-bottom:16px;border-bottom:1px solid var(--line)}
.community-title{display:grid;gap:3px;min-width:0}
.community-title h2{margin:0;font-size:19px;font-weight:600;line-height:1.2}
.community-subtitle{margin:0;color:var(--dim);font-size:13px;font-variant-numeric:tabular-nums}
.community-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.community-lists{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin-top:16px;align-items:start}
.community-side-sections{display:grid;gap:20px;min-width:0}
.community-section{display:grid;gap:8px;min-width:0}
.community-section h3{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:0;font-size:14px;font-weight:600}
.community-section h3 span{color:var(--dim);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
.community-person{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:54px;padding:9px 12px;border:1px solid var(--line);border-radius:10px;background:var(--night)}
.community-person-name{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 120px}
.community-person-name strong{font-size:14px;font-weight:600;overflow-wrap:anywhere}
.community-person-meta{display:grid;gap:2px;min-width:0}
.community-person-meta small,.community-empty{color:var(--dim);font-size:12px}
.community-presence{display:inline-flex;align-items:center;gap:5px}
.community-presence .is-online{fill:var(--accent);color:var(--accent)}
.community-presence .is-offline{fill:var(--dim);color:var(--dim)}
.community-person-actions{display:flex;align-items:center;gap:6px;flex:none}
.community-button,.community-person-actions .community-accept{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:36px;padding:0 12px;border:0;border-radius:8px;background:var(--accent);color:var(--ink);font:inherit;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer}
.community-button:hover:enabled,.community-person-actions .community-accept:hover:enabled{background:#acf1d7}
.community-secondary,.community-icon-action{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 12px;border:1px solid var(--line);border-radius:8px;background:var(--night);color:var(--text);font:inherit;font-size:13px;font-weight:500;white-space:nowrap;cursor:pointer}
.community-secondary.compact{min-height:32px;padding:0 10px;font-size:12px}
.community-person-actions .community-accept{min-height:32px;padding:0 10px;font-size:12px}
.community-icon-action{width:34px;min-height:34px;padding:0;color:var(--dim)}
.community-secondary:hover:enabled,.community-icon-action:hover:enabled{background:var(--surface);color:var(--text)}
.community-icon-action.is-danger:hover:enabled{color:#ffd7dd;border-color:#8a4152;background:#3a1f28}
.community-button:disabled,.community-secondary:disabled,.community-icon-action:disabled,.community-person-actions button:disabled{opacity:.5;cursor:default}
.community-empty{margin:0;padding:18px 14px;text-align:center;border:1px dashed var(--line);border-radius:10px;background:var(--night);font-size:13px}
.community-loading{margin-top:16px}
.community-error,.community-notice{margin:14px 0 0;padding:10px 12px;border-radius:8px;font-size:13px;overflow-wrap:anywhere}
.community-error{color:#ffd7dd;background:#552532;border:1px solid #8a4152}
.community-notice{color:var(--accent);background:var(--active);border:1px solid #2f5b4d}
.community-announce{display:grid;gap:10px;margin:0}
.community-announce-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.community-announce-head label,.community-add label{font-size:13px;font-weight:600;color:var(--text)}
.community-announce-head span{color:var(--dim);font-size:12px;font-variant-numeric:tabular-nums;flex:none}
.community-announce textarea,.community-add textarea{width:100%;min-width:0;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--night);color:var(--text);font:inherit;font-size:14px;resize:vertical}
.community-announce textarea:focus-visible,.community-add textarea:focus-visible,.community-add :deep(input[role=combobox]:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
.community-announce .community-button{justify-self:end}
.community-dialog{width:min(440px,calc(100% - 24px));max-width:none;max-height:calc(100dvh - 32px);padding:20px;margin:auto;border:1px solid var(--line);border-radius:12px;background:var(--well);color:var(--text);box-shadow:none;overflow:visible}
.community-dialog::backdrop{background:rgb(0 0 0 / 60%);backdrop-filter:none}
.community-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
.community-dialog-head h2{margin:0;font-size:18px;font-weight:600;line-height:1.25}
.community-dialog-close{display:grid;place-items:center;width:32px;height:32px;flex:none;border:0;border-radius:8px;background:transparent;color:var(--dim);cursor:pointer}
.community-dialog-close:hover:enabled{background:var(--surface);color:var(--text)}
.community-add{display:grid;gap:10px;margin:0}
.community-add :deep(input[role=combobox]){width:100%;min-width:0;min-height:40px;padding:8px 36px 8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--night);color:var(--text);font:inherit;font-size:14px}
.community-add :deep(input[role=combobox].has-avatar){padding-left:42px}
.community-add .community-error{margin-top:2px}
.community-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:6px}
@media(max-width:960px){.community-top.is-owner{grid-template-columns:minmax(0,1fr)}}
@container community (max-width:680px){.community-lists{grid-template-columns:minmax(0,1fr)}}
@media(max-height:520px){.community-dialog{overflow-y:auto}}
@media(max-width:480px){
  .community-card{padding:16px}
  .community-person{flex-wrap:wrap;align-items:center}
  .community-person-actions{margin-left:auto}
  .community-controls{width:100%}
  .community-controls button{flex:1 1 auto}
}
</style>
