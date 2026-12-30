<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {get,post,errorText} from './api'
import {useSite} from './store'

type Player={id:string,name:string,lastSampleAt:string|null}
type Device={deviceId:string|null,client:'desktop'|'game',version:string,createdAt:string,values:Record<string,number>,errors:string[]}
type LogRequest={id:string,createdAt:string,expiresAt:string,sentAt:string|null}
const props=defineProps<{refresh:number}>()
const site=useSite()
const t=site.t
const query=ref(''),selected=ref<Player>(),players=ref<Player[]>([])
const deviceSamples=ref<Device[]>([]),requests=ref<LogRequest[]>([])
const listError=ref(''),detailError=ref(''),loading=ref(false),sending=ref(false)
const groups=computed(()=>{
  const grouped=new Map<string,Device[]>()
  for(const sample of deviceSamples.value){
    const key=sample.deviceId??'legacy'
    const rows=grouped.get(key)
    if(rows)rows.push(sample)
    else grouped.set(key,[sample])
  }
  return grouped
})
const pending=computed(()=>requests.value.some(item=>!item.sentAt&&Date.parse(item.expiresAt)>Date.now()))
const labels=computed<Record<string,[string,string]>>(()=>({
  fps:['FPS',''],frameMs:[t('Кадр','Frame time'),'ms'],pingMs:[t('Задержка','Ping'),'ms'],
  cpuPercent:[t('ЦП процесса','Process CPU'),'%'],physicalRamMb:[t('Объем ОЗУ','Installed RAM'),'MiB'],
  logicalCpuCount:[t('Логические ядра','Logical cores'),''],jvmUsedMb:[t('Память JVM','JVM memory'),'MiB'],
  jvmMaxMb:[t('Лимит JVM','JVM limit'),'MiB'],desktopWorkingSetMb:[t('Память клиента','Desktop memory'),'MiB'],
  startupMs:[t('Запуск','Startup'),'ms'],joinMs:[t('Вход','Join'),'ms'],
}))
const time=(value:string)=>new Date(value).toLocaleString(site.locale,{dateStyle:'short',timeStyle:'short'})
const number=(value:number)=>value.toLocaleString(site.locale,{maximumFractionDigits:1})
watch([query,()=>props.refresh],([q],_,onCleanup)=>{
  let valid=true
  const timeout=window.setTimeout(async()=>{
    listError.value=''
    try{
      const result=await get<{players:Player[]}>('/api/admin/metrics/players?q='+encodeURIComponent(q))
      if(valid)players.value=result.players
    }catch(error){if(valid)listError.value=errorText(error)}
  },q?160:0)
  onCleanup(()=>{valid=false;clearTimeout(timeout)})
},{immediate:true})
let detailVersion=0
async function loadDetails(){
  const id=selected.value?.id
  if(!id)return
  const version=++detailVersion
  loading.value=true
  detailError.value=''
  try{
    const response=await get<{devices:Device[],requests:LogRequest[]}>('/api/admin/metrics/players?userId='+encodeURIComponent(id))
    if(version===detailVersion){deviceSamples.value=response.devices;requests.value=response.requests}
  }catch(error){if(version===detailVersion)detailError.value=errorText(error)}
  finally{if(version===detailVersion)loading.value=false}
}
watch(()=>selected.value?.id,()=>{
  deviceSamples.value=[];requests.value=[]
  void loadDetails()
},{flush:'sync'})
watch(()=>props.refresh,()=>void loadDetails())
async function requestLog(){
  const userId=selected.value?.id
  if(!userId||sending.value)return
  sending.value=true
  detailError.value=''
  try{
    await post('/api/admin/metrics/diagnostics',{userId})
    if(selected.value?.id===userId)await loadDetails()
  }catch(error){if(selected.value?.id===userId)detailError.value=errorText(error)}
  finally{sending.value=false}
}
</script>

<template>
  <div class="metrics-player-layout">
    <aside class="metrics-card metrics-player-list">
      <label class="admin-field">{{t('Игроки','Players')}}
        <input v-model="query" type="search" :placeholder="t('Найти игрока','Find a player')" maxlength="40">
      </label>
      <p v-if="listError" role="alert">{{listError}}</p>
      <button v-for="player in players" :key="player.id" type="button" class="metrics-player"
              :aria-pressed="selected?.id===player.id" @click="selected=player">
        <strong>{{player.name}}</strong><small v-if="player.lastSampleAt">{{time(player.lastSampleAt)}}</small>
      </button>
    </aside>
    <div v-if="selected" class="metrics-player-detail">
      <section class="metrics-card">
        <h3>{{selected.name}}</h3>
        <p v-if="detailError" role="alert">{{detailError}}</p>
        <p v-if="loading" role="status">{{t('Загрузка…','Loading…')}}</p>
        <p v-else-if="!groups.size">{{t('Показателей пока нет','No metrics yet')}}</p>
        <details v-for="[key,samples] in groups" :key="key" open>
          <summary>{{key==='legacy'?t('Без привязки устройства','Unlinked device'):t('Компьютер','Computer')+' '+key.slice(0,8)}}</summary>
          <div v-for="sample in samples" :key="sample.client" class="metrics-device">
            <header><strong>{{sample.client==='desktop'?'MediaChat Windows':'Minecraft'}}</strong>
              <span>{{sample.version}}</span><time :datetime="sample.createdAt">{{time(sample.createdAt)}}</time></header>
            <dl>
              <template v-if="sample.values.osMajor&&sample.values.osBuild">
                <dt>Windows</dt><dd>{{sample.values.osMajor}} ({{sample.values.osBuild}})</dd>
              </template>
              <template v-for="(label,metric) in labels" :key="metric">
                <template v-if="sample.values[metric]!=null">
                  <dt>{{label[0]}}</dt><dd>{{number(sample.values[metric])}} {{label[1]}}</dd>
                </template>
              </template>
            </dl>
          </div>
        </details>
      </section>
      <section class="metrics-card">
        <div class="admin-heading">
          <h3>{{t('Журнал Minecraft','Minecraft log')}}</h3>
          <button type="button" class="admin-button" :disabled="sending||loading||pending" @click="requestLog">
            {{pending?t('Ожидает игрока','Awaiting player'):t('Запросить журнал','Request log')}}
          </button>
        </div>
        <ul v-if="requests.length" class="metrics-request-list">
          <li v-for="item in requests" :key="item.id">
            <time :datetime="item.createdAt">{{time(item.createdAt)}}</time>
            <a v-if="item.sentAt" class="admin-button admin-button-quiet"
               :href="'/api/admin/metrics/diagnostics/'+item.id">{{t('Скачать журнал','Download log')}}</a>
            <span v-else>{{t('Ожидает подтверждения','Awaiting approval')}}</span>
          </li>
        </ul>
      </section>
    </div>
    <div v-else class="admin-empty">{{t('Выберите игрока','Select a player')}}</div>
  </div>
</template>

<style scoped>
.metrics-player-layout{display:grid;grid-template-columns:minmax(200px,260px) minmax(0,1fr);gap:16px;align-items:start}
.metrics-player-list,.metrics-player-detail{display:grid;gap:8px;min-width:0}
.metrics-card{display:grid;gap:12px;min-width:0;padding:16px;background:var(--adm-surface-raised);border:1px solid var(--adm-line);border-radius:var(--adm-radius-md)}
.metrics-card h3{margin:0;font-size:15px;font-weight:600}
.metrics-player-list{max-height:70vh;overflow:auto}
.metrics-player{display:grid;gap:4px;text-align:start;padding:8px 12px;border:1px solid transparent;border-radius:8px;background:transparent;color:inherit;cursor:pointer}
.metrics-player:hover,.metrics-player[aria-pressed=true]{background:var(--panel);border-color:var(--line)}
.metrics-device{border-block-start:1px solid var(--line);padding:12px 0}
.metrics-device header,.metrics-request-list li{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.metrics-device header time{margin-inline-start:auto}
.metrics-device dl{display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:4px 12px;margin:12px 0 0}
.metrics-device dd{margin:0;text-align:end;font-variant-numeric:tabular-nums}
.metrics-request-list{padding:0;margin:0;list-style:none}
.metrics-request-list li{justify-content:space-between;padding-top:8px}
.metrics-card summary{cursor:pointer;padding:8px 0}
@media(max-width:680px){.metrics-player-layout{grid-template-columns:1fr}.metrics-player-list{max-height:240px}}
</style>
