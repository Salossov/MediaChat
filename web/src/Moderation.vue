<script setup lang="ts">
import {computed,onMounted,ref} from 'vue'
import {get,post,errorText} from './api'
import {Search,ShieldCheck} from 'lucide-vue-next'
defineProps<{owner:boolean}>()
const measures={warning:'Предупреждение',mute:'Запрет чата',ban:'Блокировка входа'}
type Case={id:string,player:string,reason:string,createdAt:string}
type Complaint=Case&{reporter:string,resolved:string|null,resolution:string|null}
type Sanction=Case&{moderator:string,kind:keyof typeof measures,untilAt:string|null,revoked:string|null,revokedName:string|null}
const history=ref<{complaints:Complaint[],sanctions:Sanction[]}>({complaints:[],sanctions:[]})
const pending=computed(()=>history.value.complaints.filter(c=>!c.resolved))
const filter=ref(''),name=ref(''),reason=ref(''),kind=ref<keyof typeof measures>('warning'),minutes=ref(60)
const decision=ref<Record<string,string>>({}),busy=ref(false),error=ref(''),notice=ref('')
const date=(v:string)=>new Date(v).toLocaleString('ru',{dateStyle:'short',timeStyle:'short'})
const expired=(s:Sanction)=>!!s.untilAt&&Date.parse(s.untilAt)<=Date.now()
async function load(){
  history.value=await get('/api/admin/moderation?name='+encodeURIComponent(filter.value))
}
async function run(path?:string,data?:object){
  if(busy.value)return
  busy.value=true
  error.value=notice.value=''
  try{
    if(path){
      await post('/api/admin/'+path,data)
      notice.value='Решение сохранено. Игрок получил уведомление.'
      if(path==='moderation'){name.value=reason.value='';kind.value='warning'}
    }
    await load()
  }catch(e){error.value=errorText(e)}
  finally{busy.value=false}
}
function issue(){
  const duration=kind.value==='warning'?'':minutes.value?' на '+minutes.value+' мин':' без срока'
  if(window.confirm(measures[kind.value]+duration+' для '+name.value+'?'))
    void run('moderation',{name:name.value,kind:kind.value,minutes:minutes.value,reason:reason.value})
}
onMounted(()=>run())
</script>
<template>
  <section class="admin-panel moderation">
    <div class="admin-heading">
      <h2>Модерация</h2>
      <form class="lookup" @submit.prevent="run()">
        <input v-model.trim="filter" type="search" aria-label="Поиск по нику" maxlength="16" placeholder="Все игроки" @search="run()">
        <button class="admin-button" :disabled="busy"><Search :size="16"/> Найти</button>
      </form>
    </div>
    <p v-if="error" class="admin-alert" role="alert">{{error}}</p>
    <p v-if="notice" class="admin-notice" role="status">{{notice}}</p>
    <div class="columns">
      <section>
        <h3>Открытые жалобы · {{pending.length}}</h3>
        <p v-if="!pending.length" class="admin-empty">{{busy?'Загрузка…':'Нет жалоб на рассмотрении'}}</p>
        <article v-for="item in pending" :key="item.id">
          <strong>{{item.reporter}} → {{item.player}}</strong>
          <small>{{date(item.createdAt)}}</small>
          <p>{{item.reason}}</p>
          <form @submit.prevent="run('complaints/'+item.id+'/resolve',{resolution:decision[item.id]})">
            <label>Ответ автору<input v-model.trim="decision[item.id]" required minlength="3" maxlength="400"></label>
            <div class="lookup">
              <button class="admin-button" :disabled="busy">Закрыть жалобу</button>
              <button type="button" class="admin-text-button" @click="name=item.player;reason=item.reason.slice(0,500)">Заполнить форму</button>
            </div>
          </form>
        </article>
      </section>
      <form class="issue" @submit.prevent="issue">
        <h3>Принять меры</h3>
        <label>Ник<input v-model.trim="name" required maxlength="16" placeholder="Игрок"></label>
        <label>Действие<select v-model="kind"><option value="warning">Предупреждение</option><option value="mute">Запрет чата</option><option v-if="owner" value="ban">Блокировка входа</option></select></label>
        <label v-if="kind!=='warning'">Срок<select v-model.number="minutes"><option :value="15">15 минут</option><option :value="60">Час</option><option :value="1440">Сутки</option><option :value="10080">Неделя</option><option :value="0">Бессрочно</option></select></label>
        <label>Причина<textarea v-model.trim="reason" minlength="3" maxlength="500" rows="2" required></textarea></label>
        <button class="admin-button" :disabled="busy"><ShieldCheck :size="17"/> Применить</button>
      </form>
    </div>
    <h3>История решений</h3>
    <p v-if="!history.sanctions.length" class="admin-empty">История пуста</p>
    <article v-for="s in history.sanctions" :key="s.id">
      <strong>{{s.player}} · {{measures[s.kind]}}</strong>
      <small>{{date(s.createdAt)}} · {{s.moderator}}</small>
      <p>{{s.reason}}</p>
      <small v-if="s.revoked">Отменил {{s.revokedName}} · {{date(s.revoked)}}</small>
      <small v-else-if="expired(s)">Срок истек</small>
      <div v-else class="lookup">
        <span>{{s.untilAt?'До '+date(s.untilAt):s.kind==='warning'?'Доставлено':'Бессрочно'}}</span>
        <button class="admin-text-button" :disabled="busy" @click="run('moderation/'+s.id+'/revoke')">Отменить</button>
      </div>
    </article>
    <details><summary>Закрытые жалобы</summary>
      <article v-for="c in history.complaints.filter(c=>c.resolved)" :key="c.id"><strong>{{c.reporter}} → {{c.player}}</strong><p>{{c.reason}}</p><small>{{c.resolution}}</small></article>
    </details>
  </section>
</template>
<style scoped>
.moderation,.moderation form,.moderation label,.moderation article,.moderation .columns{display:grid;gap:12px;min-width:0}
.moderation .columns{grid-template-columns:1.5fr 1fr;gap:24px;align-items:start}
.moderation h3{margin:0 0 8px;font-size:16px}
.moderation article{border-top:1px solid var(--admin-border);padding:16px 0;overflow-wrap:anywhere;gap:7px}
.moderation p{margin:0}
.moderation label,.moderation small{color:var(--dim);font-size:13px;gap:5px}
.moderation :is(input,textarea,select){border-radius:8px;border:1px solid var(--admin-border);background:var(--admin-panel-soft);padding:10px;color:var(--text);min-width:0;font:inherit;width:100%}
.moderation .lookup{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.moderation .lookup input{flex:1;min-width:120px}
.moderation .issue{border-left:1px solid var(--admin-border);padding-left:24px}
.moderation summary{cursor:pointer}
@media(max-width:720px){.moderation .columns{grid-template-columns:1fr}.moderation .issue{border:0;padding:0}.moderation .admin-heading{align-items:stretch;flex-direction:column}}
</style>
