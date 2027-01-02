<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {ChevronRight,ClipboardList,Download,Monitor,Pickaxe,Search,UserRound} from 'lucide-vue-next'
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
const listError=ref(''),detailError=ref(''),listLoading=ref(true),loading=ref(false),sending=ref(false)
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
const errorLabels=computed<Record<string,string>>(()=>({
  mixin:'Mixin',memory:t('Память','Memory'),class_missing:t('Класс не найден','Class missing'),
  network:t('Сеть','Network'),other:t('Другое','Other'),
}))
const time=(value:string)=>new Date(value).toLocaleString(site.locale,{dateStyle:'short',timeStyle:'short'})
const number=(value:number)=>value.toLocaleString(site.locale,{maximumFractionDigits:1})
watch([query,()=>props.refresh],([q],_,onCleanup)=>{
  let valid=true
  listLoading.value=true
  const timeout=window.setTimeout(async()=>{
    listError.value=''
    try{
      const result=await get<{players:Player[]}>('/api/admin/metrics/players?q='+encodeURIComponent(q))
      if(valid)players.value=result.players
    }catch(error){if(valid)listError.value=errorText(error)}
    finally{if(valid)listLoading.value=false}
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
    <aside class="metrics-card metrics-player-index" :aria-label="t('Игроки','Players')">
      <label class="admin-field metrics-player-search">
        <span class="admin-sr-only">{{t('Найти игрока','Find a player')}}</span>
        <Search :size="16" aria-hidden="true" />
        <input v-model="query" type="search" :placeholder="t('Найти игрока','Find a player')" maxlength="40">
      </label>
      <p v-if="listError" class="metrics-player-empty" role="alert">{{listError}}</p>
      <p v-else-if="listLoading&&!players.length" class="metrics-player-empty" role="status">{{t('Загрузка…','Loading…')}}</p>
      <p v-else-if="!players.length" class="metrics-player-empty">{{t('Игроки не найдены','No players found')}}</p>
      <ul v-else class="metrics-player-list" :aria-busy="listLoading">
        <li v-for="player in players" :key="player.id">
          <button type="button" class="metrics-player" :aria-pressed="selected?.id===player.id" @click="selected=player">
            <span>
              <strong>{{player.name}}</strong>
              <time v-if="player.lastSampleAt" :datetime="player.lastSampleAt">{{time(player.lastSampleAt)}}</time>
              <small v-else>{{t('Нет замеров','No samples')}}</small>
            </span>
            <ChevronRight :size="14" aria-hidden="true" />
          </button>
        </li>
      </ul>
    </aside>
    <div v-if="selected" class="metrics-player-detail">
      <section class="metrics-card">
        <div class="metrics-player-heading">
          <UserRound :size="18" aria-hidden="true" />
          <h3>{{selected.name}}</h3>
          <span v-if="groups.size" class="admin-count">{{groups.size}} {{t('устр.','devices')}}</span>
        </div>
        <p v-if="detailError" role="alert">{{detailError}}</p>
        <p v-if="loading" role="status">{{t('Загрузка…','Loading…')}}</p>
        <p v-else-if="!groups.size" class="admin-empty">{{t('Показателей пока нет','No metrics yet')}}</p>
        <details v-for="[key,samples] in groups" :key="key" class="metrics-device-group" open>
          <summary>
            <ChevronRight :size="14" aria-hidden="true" />
            {{key==='legacy'?t('Без привязки устройства','Unlinked device'):t('Компьютер','Computer')+' '+key.slice(0,8)}}
          </summary>
          <div v-for="sample in samples" :key="sample.client" class="metrics-device">
            <header>
              <component :is="sample.client==='desktop'?Monitor:Pickaxe" :size="15" aria-hidden="true" />
              <strong>{{sample.client==='desktop'?'MediaChat Windows':'Minecraft'}}</strong>
              <span>{{sample.version}}</span>
              <time :datetime="sample.createdAt">{{time(sample.createdAt)}}</time>
            </header>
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
            <ul v-if="sample.errors.length" class="metrics-device-errors" :aria-label="t('Ошибки','Errors')">
              <li v-for="category in sample.errors" :key="category" class="adm-chip danger">{{errorLabels[category]??category}}</li>
            </ul>
          </div>
        </details>
      </section>
      <section class="metrics-card">
        <div class="admin-heading">
          <h3>{{t('Журнал Minecraft','Minecraft log')}}</h3>
          <button type="button" class="admin-button" :disabled="sending||loading||pending" @click="requestLog">
            <ClipboardList :size="15" aria-hidden="true" />
            {{pending?t('Ожидает игрока','Awaiting player'):t('Запросить журнал','Request log')}}
          </button>
        </div>
        <ul v-if="requests.length" class="metrics-request-list">
          <li v-for="item in requests" :key="item.id">
            <time :datetime="item.createdAt">{{time(item.createdAt)}}</time>
            <a v-if="item.sentAt" class="admin-button admin-button-quiet"
               :href="'/api/admin/metrics/diagnostics/'+item.id">
              <Download :size="15" aria-hidden="true" />{{t('Скачать журнал','Download log')}}
            </a>
            <span v-else>{{t('Ожидает подтверждения','Awaiting approval')}}</span>
          </li>
        </ul>
      </section>
    </div>
    <div v-else class="admin-empty metrics-player-placeholder">{{t('Выберите игрока, чтобы увидеть его устройства','Select a player to see their devices')}}</div>
  </div>
</template>

<style scoped>
.metrics-player-layout{display:grid;grid-template-columns:minmax(190px,255px) minmax(0,1fr);gap:16px;align-items:start}
.metrics-player-index,.metrics-player-detail{display:grid;gap:10px;min-width:0}
.metrics-card{display:grid;gap:12px;min-width:0;padding:16px;background:var(--adm-surface-raised);border:1px solid var(--adm-line);border-radius:var(--adm-radius-md)}
.metrics-card h3{margin:0;font-size:15px;font-weight:600}
.metrics-player-index{padding:9px;overflow:hidden}
.metrics-player-search{position:relative}
.metrics-player-search svg{position:absolute;inset-inline-start:11px;top:50%;transform:translateY(-50%);color:var(--adm-text-2);pointer-events:none}
.metrics-player-search input{padding-inline-start:34px}
.metrics-player-list{display:grid;gap:2px;max-height:65vh;overflow:auto;margin:0;padding:0;list-style:none}
.metrics-player-empty{padding:4px 8px}
.metrics-player{display:flex;width:100%;min-width:0;align-items:center;justify-content:space-between;gap:6px;text-align:start;padding:7px 8px;border:1px solid transparent;border-radius:var(--adm-radius-sm);background:transparent;color:inherit;cursor:pointer}
.metrics-player span{display:grid;gap:2px;min-width:0}
.metrics-player strong,.metrics-player-heading h3{min-width:0;overflow-wrap:anywhere}
.metrics-player :is(time,small,svg),.metrics-device time{font-size:12px;color:var(--adm-text-2)}
.metrics-player>svg{flex:none}
.metrics-player:hover{background:var(--adm-surface-hover)}
.metrics-player[aria-pressed=true]{background:var(--adm-accent-soft);border-color:var(--adm-accent-line);color:var(--adm-accent-text)}
.metrics-player-heading{display:flex;align-items:center;gap:8px}
.metrics-player-heading .admin-count{margin-inline-start:auto}
.metrics-player-placeholder{align-self:stretch}
.metrics-device-group{border-block-start:1px solid var(--adm-line)}
.metrics-device-group summary{display:flex;align-items:center;gap:7px;cursor:pointer;padding:9px 0;list-style:none;color:var(--adm-text-2)}
.metrics-device-group summary::-webkit-details-marker{display:none}
.metrics-device-group[open] summary svg{transform:rotate(90deg)}
.metrics-device{padding:10px 0 12px 21px}
.metrics-device + .metrics-device{border-block-start:1px solid var(--adm-line)}
.metrics-device header,.metrics-request-list li{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.metrics-device header time{margin-inline-start:auto}
.metrics-device dl{display:grid;grid-template-columns:minmax(0,1fr) minmax(70px,max-content);gap:5px 12px;margin:8px 0 0}
.metrics-device dt{color:var(--adm-text-2)}
.metrics-device dd{margin:0;text-align:end;font-variant-numeric:tabular-nums}
.metrics-device-errors{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0 0;padding:0;list-style:none}
.metrics-request-list{padding:0;margin:0;list-style:none}
.metrics-request-list li{justify-content:space-between;padding:8px 0;border-block-start:1px solid var(--adm-line)}
@media(max-width:680px){.metrics-player-layout{grid-template-columns:1fr}.metrics-player-list{max-height:210px}.metrics-device{padding-inline-start:0}}
</style>
