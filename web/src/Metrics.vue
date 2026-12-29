<script setup lang="ts">
import {computed,onMounted,ref} from 'vue'
import './admin.css'

type Policy={
  enabled:boolean
  intervalSeconds:number
  retentionDays:number
  alertThresholdSessions:number
  alertWindowMinutes:number
  alertCooldownMinutes:number
  updatedAt:string
}
type Me={roleIds:string[]}
type Version={
  version:string
  samples:number
  crashes:number
  distinctSessions:number
  affectedSessions:number
  fps:number|null
  frameMs:number|null
  pingMs:number|null
  cpuPercent:number|null
  memoryMb:number|null
  startupMs:number|null
  joinMs:number|null
  errors:Record<string,number>
  errorsBySessionWindow:Record<string,number>
  alertCategories:string[]
  alert:boolean
  lastSampleAt:string|null
}
type AlertRecord={
  id:string
  version:string
  category:string
  affectedSessions:number
  windowMinutes:number
  createdAt:string
}
type ChartMetric='fps'|'frameMs'|'pingMs'|'cpuPercent'|'memoryMb'|'startupMs'|'joinMs'|'affectedSessions'

const metricOptions:{key:ChartMetric,label:string,suffix:string}[]=[
  {key:'fps',label:'FPS',suffix:'кадр/с'},
  {key:'frameMs',label:'Время кадра',suffix:'мс'},
  {key:'pingMs',label:'Задержка',suffix:'мс'},
  {key:'cpuPercent',label:'ЦП процесса',suffix:'%'},
  {key:'memoryMb',label:'Память JVM',suffix:'МиБ'},
  {key:'startupMs',label:'Запуск',suffix:'мс'},
  {key:'joinMs',label:'Вход',suffix:'мс'},
  {key:'affectedSessions',label:'Сеансы с ошибками',suffix:'сеанс.'}
]
const categoryLabels:Record<string,string>={
  mixin:'Mixin',
  memory:'Память',
  class_missing:'Класс не найден',
  network:'Сеть',
  other:'Другое'
}

const policy=ref<Policy|null>(null)
const versions=ref<Version[]>([])
const alerts=ref<AlertRecord[]>([])
const selectedMetric=ref<ChartMetric>('fps')
const loading=ref(true)
const busy=ref(false)
const error=ref('')
const notice=ref('')
const draft=ref({
  enabled:false,
  intervalSeconds:60,
  retentionDays:30,
  alertThresholdSessions:3,
  alertWindowMinutes:60,
  alertCooldownMinutes:60
})

const activeOption=computed(()=>metricOptions.find(option=>option.key===selectedMetric.value)??metricOptions[0])
const chartRows=computed(()=>{
  const key=selectedMetric.value
  const values=versions.value.map(v=>v[key])
  const max=Math.max(1,...values.filter((val):val is number=>typeof val==='number'&&Number.isFinite(val)&&val>0))
  return versions.value.map(v=>{
    const value=v[key]
    const percent=typeof value==='number'&&Number.isFinite(value)&&value>0?Math.min(100,Math.round(value/max*1000)/10):0
    return {version:v.version,value,percent,alert:v.alert}
  })
})

async function request<T>(path:string,init:RequestInit={}):Promise<T>{
  const response=await fetch(path,{...init,credentials:'same-origin',headers:init.body?{'Content-Type':'application/json',...init.headers}:init.headers})
  const data=await response.json().catch(()=>({}))
  if(!response.ok)throw new Error(typeof data.error==='string'?data.error:`Ошибка запроса (${response.status})`)
  return data as T
}
async function load(){
  loading.value=true
  error.value=''
  try{
    const me=await request<Me>('/api/me')
    if(!me.roleIds.includes('owner'))throw new Error('Этот раздел доступен только владельцу сети.')
    const [p,result]=await Promise.all([
      request<Policy>('/api/metrics/policy'),
      request<{policy:Policy,alerts?:AlertRecord[],versions:Version[]}>('/api/admin/metrics')
    ])
    policy.value=p
    draft.value={
      enabled:p.enabled,
      intervalSeconds:p.intervalSeconds,
      retentionDays:p.retentionDays,
      alertThresholdSessions:p.alertThresholdSessions??3,
      alertWindowMinutes:p.alertWindowMinutes??60,
      alertCooldownMinutes:p.alertCooldownMinutes??60
    }
    versions.value=result.versions
    alerts.value=result.alerts??[]
  }catch(e){
    error.value=e instanceof Error?e.message:'Не удалось загрузить диагностику'
  }finally{
    loading.value=false
  }
}
async function save(){
  busy.value=true
  error.value=''
  notice.value=''
  try{
    const saved=await request<Policy>('/api/metrics/policy',{method:'POST',body:JSON.stringify(draft.value)})
    policy.value=saved
    notice.value='Политика диагностики сохранена'
    await load()
  }catch(e){
    error.value=e instanceof Error?e.message:'Не удалось сохранить политику'
  }finally{
    busy.value=false
  }
}
const format=(value:number|null,suffix:string)=>value===null?'Нет данных':`${value.toLocaleString('ru',{maximumFractionDigits:1})} ${suffix}`
const categoryLabel=(key:string)=>categoryLabels[key]??key
const formatTime=(iso:string|null)=>{
  if(!iso)return 'Нет данных'
  const date=new Date(iso)
  return Number.isNaN(date.getTime())?iso:date.toLocaleString('ru')
}
onMounted(load)
</script>

<template>
  <section class="admin-panel" aria-labelledby="metrics-title">
    <div v-if="loading" class="admin-state" role="status">Загружаем диагностику…</div>
    <template v-else>
      <div v-if="error" class="admin-alert" role="alert">{{ error }}</div>
      <div v-if="notice" class="admin-notice" role="status">{{ notice }}</div>
      <div class="admin-heading">
        <div>
          <h2 id="metrics-title">Диагностика сборки</h2>
          <p>Автоматические показатели отправляются только в доверенной сети и только из управляемой сборки.</p>
        </div>
        <button class="admin-button admin-button-quiet" type="button" @click="load">Обновить</button>
      </div>
      <form class="admin-role-editor" @submit.prevent="save">
        <h3>Политика сети</h3>
        <label class="admin-check"><input v-model="draft.enabled" type="checkbox"> Включить сбор показателей</label>
        <div class="metrics-policy-grid">
          <label class="admin-field">Интервал отправки, секунд<input v-model.number="draft.intervalSeconds" type="number" min="15" max="3600" step="1"></label>
          <label class="admin-field">Хранение, дней<input v-model.number="draft.retentionDays" type="number" min="1" max="90" step="1"></label>
          <label class="admin-field">Порог тревоги, сеансов<input v-model.number="draft.alertThresholdSessions" type="number" min="1" max="1000" step="1"></label>
          <label class="admin-field">Окно тревоги, минут<input v-model.number="draft.alertWindowMinutes" type="number" min="5" max="1440" step="1"></label>
          <label class="admin-field">Пауза уведомлений, минут<input v-model.number="draft.alertCooldownMinutes" type="number" min="5" max="1440" step="1"></label>
        </div>
        <p class="admin-hint">Сохраняются FPS, время кадра, задержка, ЦП и память процесса игры, время запуска и входа, а также только разрешенные категории ошибок из логов управляемой сборки. Личные пути, тексты сообщений, команды и сведения о других приложениях не собираются.</p>
        <button class="admin-button" type="submit" :disabled="busy">{{ busy?'Сохраняем…':'Сохранить политику' }}</button>
      </form>

      <div class="admin-role-editor">
        <div class="admin-heading">
          <div>
            <h3>График по версиям</h3>
            <p>Сравнение средних показателей и затронутых сеансов за окно {{ policy?.alertWindowMinutes ?? 60 }} мин.</p>
          </div>
        </div>
        <div class="metrics-metric-tabs" role="group" aria-label="Показатель для графика">
          <button
            v-for="option in metricOptions"
            :key="option.key"
            type="button"
            class="metrics-pill"
            :class="{active:selectedMetric===option.key}"
            :aria-pressed="selectedMetric===option.key"
            @click="selectedMetric=option.key"
          >
            {{ option.label }}
          </button>
        </div>
        <p v-if="!chartRows.length" class="admin-empty">Данных для графика пока нет.</p>
        <div v-else class="metrics-chart" role="img" :aria-label="`График сравнения версий: ${activeOption.label}`">
          <div v-for="row in chartRows" :key="row.version" class="metrics-chart-row">
            <div class="metrics-chart-label">
              <span>{{ row.version }}</span>
              <span v-if="row.alert" class="admin-system">Тревога</span>
            </div>
            <div class="metrics-chart-track">
              <div
                class="metrics-chart-bar"
                :class="{'metrics-chart-bar-alert':row.alert}"
                :style="{width:row.value===null?'0%':`${row.percent}%`}"
              ></div>
            </div>
            <div class="metrics-chart-value">{{ format(row.value, activeOption.suffix) }}</div>
          </div>
        </div>
      </div>

      <div class="admin-role-editor">
        <div class="admin-heading">
          <div>
            <h3>Уведомления о сбоях</h3>
            <p>Срабатывают при достижении {{ policy?.alertThresholdSessions ?? 3 }} различных сеансов с одной категорией ошибки за {{ policy?.alertWindowMinutes ?? 60 }} мин.</p>
          </div>
        </div>
        <p v-if="!alerts.length" class="admin-empty">Тревог за период хранения не было.</p>
        <ul v-else class="metrics-alert-list">
          <li v-for="entry in alerts" :key="entry.id" class="metrics-alert-item">
            <strong>{{ entry.version }}</strong>
            <span>{{ categoryLabel(entry.category) }}</span>
            <span>{{ entry.affectedSessions }} сеанс. за {{ entry.windowMinutes }} мин.</span>
            <time>{{ formatTime(entry.createdAt) }}</time>
          </li>
        </ul>
      </div>

      <div class="admin-heading">
        <div>
          <h3>Сравнение версий</h3>
          <p>Подробные средние значения и категории ошибок.</p>
        </div>
      </div>
      <p v-if="!versions.length" class="admin-empty">Данных пока нет.</p>
      <div v-else class="admin-file-list">
        <article v-for="item in versions" :key="item.version" class="admin-file-card metrics-version-card">
          <div class="admin-file-meta">
            <h3>{{ item.version }} <span v-if="item.alert" class="admin-system">Тревога</span></h3>
            <p>{{ item.samples }} замеров · {{ item.distinctSessions }} сеансов · {{ item.affectedSessions }} с ошибками в окне · обновлено {{ formatTime(item.lastSampleAt) }}</p>
            <div class="metrics-kv-grid">
              <div><span>Средний FPS:</span> {{ format(item.fps,'кадр/с') }}</div>
              <div><span>Время кадра:</span> {{ format(item.frameMs,'мс') }}</div>
              <div><span>Задержка:</span> {{ format(item.pingMs,'мс') }}</div>
              <div><span>ЦП процесса:</span> {{ format(item.cpuPercent,'%') }}</div>
              <div><span>Память JVM:</span> {{ format(item.memoryMb,'МиБ') }}</div>
              <div><span>Запуск:</span> {{ format(item.startupMs,'мс') }}</div>
              <div><span>Вход:</span> {{ format(item.joinMs,'мс') }}</div>
              <div><span>Всего ошибок:</span> {{ item.crashes }}</div>
            </div>
            <div v-if="Object.keys(item.errors).length" class="metrics-tags">
              <span
                v-for="(count,category) in item.errors"
                :key="category"
                class="metrics-tag"
                :class="{'metrics-tag-alert':item.alertCategories?.includes(String(category))}"
              >
                {{ categoryLabel(String(category)) }}: {{ count }}
                <template v-if="item.errorsBySessionWindow?.[String(category)]"> ({{ item.errorsBySessionWindow[String(category)] }} сеанс.)</template>
              </span>
            </div>
          </div>
        </article>
      </div>
    </template>
  </section>
</template>

<style scoped>
.metrics-policy-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
}

.metrics-metric-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.metrics-pill {
  min-height: 34px;
  padding: 0 12px;
  color: var(--dim);
  background: #25243a;
  border: 1px solid #49475f;
  border-radius: 999px;
  font-size: 13px;
  cursor: pointer;
}

.metrics-pill.active,
.metrics-pill:hover {
  color: #e4d9ff;
  background: #423761;
  border-color: var(--accent);
}

.metrics-chart {
  display: grid;
  gap: 10px;
}

.metrics-chart-row {
  display: grid;
  grid-template-columns: minmax(120px, 180px) minmax(0, 1fr) minmax(95px, 120px);
  align-items: center;
  gap: 12px;
}

.metrics-chart-label {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}

.metrics-chart-track {
  height: 16px;
  background: #111120;
  border: 1px solid #393950;
  border-radius: 999px;
  overflow: hidden;
}

.metrics-chart-bar {
  height: 100%;
  background: var(--accent);
  border-radius: 999px;
}

.metrics-chart-bar-alert {
  background: #e57a8f;
}

.metrics-chart-value {
  text-align: right;
  font-size: 13px;
  color: var(--dim);
  white-space: nowrap;
}

.metrics-alert-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.metrics-alert-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  padding: 10px 12px;
  background: #2b1d28;
  border: 1px solid #814052;
  border-radius: 10px;
  font-size: 13px;
}

.metrics-alert-item time {
  margin-left: auto;
  color: var(--dim);
  font-size: 12px;
}

.metrics-version-card {
  grid-template-columns: minmax(0, 1fr);
}

.metrics-kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 6px 14px;
  margin-top: 10px;
  font-size: 13px;
}

.metrics-kv-grid span {
  color: var(--dim);
}

.metrics-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}

.metrics-tag {
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  background: #25243a;
  color: #ded8f4;
  border: 1px solid #49475f;
}

.metrics-tag-alert {
  background: #642b3b;
  color: #ffd7dd;
  border-color: #914253;
}

@media (max-width: 600px) {
  .metrics-chart-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .metrics-chart-track {
    grid-column: 1 / -1;
    order: 3;
  }
}
</style>
