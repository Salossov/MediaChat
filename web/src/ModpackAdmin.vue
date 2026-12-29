<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Archive, ArrowDownToLine, Check, ChevronLeft, ChevronRight, CircleAlert, FilePlus2, FileText, FolderOpen, GitBranch, History, Layers3, LoaderCircle, PackageCheck, Plus, RefreshCw, RotateCcw, Search, Send, Trash2, Upload, UserMinus, UserPlus, Users, X } from 'lucide-vue-next'
import './modpack.css'

type Channel='stable'|'test'
type Issue={severity:'error'|'warning',path:string,message:string}
type Update={versionId:string,version:string,sha512:string,downloadUrl:string}
type Item={id:string,path:string,filename:string,kind:'mod'|'config'|'resourcepack'|'shader'|'other',source:'upload'|'modrinth'|'manual',sourceUrl?:string,modrinthUrl?:string,url?:string,projectId?:string,versionId?:string,sha256:string,sha512:string,size:number,updatedAt:string,updateAvailable?:Update}
type ChannelSummary={channel:Channel,activeReleaseId:string|null,version:string|null,revision:number|null,fileCount:number,totalSize:number,note:string,updatedAt:string|null,updatedBy:string|null,updatedByName:string|null,isCurrentDraft:boolean}
type ReleaseSummary={id:string,channel:Channel,version:string,revision:number,note:string,fileCount:number,totalSize:number,createdAt:string,createdBy:string|null,createdByName:string|null,active:boolean}
type AccessEntry={userId:string,name:string,email:string,linked:boolean,channel:Channel,updatedAt:string,updatedBy:string|null}
type PlayerHit={id:string,name:string,email:string,linked:boolean,channel:Channel}
type Draft={version:string,revision:number,status:'draft'|'published',items:Item[],issues:Issue[],bundled?:boolean,channels?:{stable:ChannelSummary,test:ChannelSummary},releases?:ReleaseSummary[],testAccess?:AccessEntry[]}
type SearchVersion={versionId:string,version:string,sha512:string,downloadUrl:string}
type SearchHit={projectId:string,title:string,description:string,iconUrl?:string,downloads:number,versions:SearchVersion[]}
const draft=ref<Draft>(), loading=ref(true), busy=ref(false), status=ref(''), error=ref(''), notice=ref('')
const query=ref(''), filter=ref('all'), page=ref(0), replace=ref(false), results=ref<SearchHit[]>([])
const searching=ref(false), adding=ref(''), importInput=ref<HTMLInputElement>(), fileInput=ref<HTMLInputElement>()
const localFile=ref<File>(), filePath=ref('')
const selectedVersions=ref<Record<string,string>>({})
const uploadProgress=ref<number|null>(null)
const publishChannel=ref<Channel>('stable'), releaseNote=ref('')
const releaseFilter=ref<'all'|Channel>('all'), confirmRollbackId=ref('')
const playerQuery=ref(''), playerResults=ref<PlayerHit[]>([]), searchingPlayers=ref(false), playersLoaded=ref(false)
const visible=computed(()=>draft.value?.items.filter(item=>{
  if(filter.value!=='all'&&item.kind!==filter.value)return false
  const term=query.value.trim().toLocaleLowerCase('ru')
  return !term||(item.path+' '+item.filename+' '+item.source).toLocaleLowerCase('ru').includes(term)
})??[])
const pageSize=100, pageCount=computed(()=>Math.max(1,Math.ceil(visible.value.length/pageSize)))
const pageItems=computed(()=>visible.value.slice(page.value*pageSize,(page.value+1)*pageSize))
const updates=computed(()=>draft.value?.items.filter(item=>item.updateAvailable).length??0)
const stableChannel=computed(()=>draft.value?.channels?.stable??null)
const testChannel=computed(()=>draft.value?.channels?.test??null)
const filteredReleases=computed(()=>(draft.value?.releases??[]).filter(item=>releaseFilter.value==='all'||item.channel===releaseFilter.value))
const testAccess=computed(()=>draft.value?.testAccess??[])
const testUserIds=computed(()=>new Set(testAccess.value.map(item=>item.userId)))
watch([query,filter],()=>{page.value=0;results.value=[]})
watch(pageCount,n=>{page.value=Math.min(page.value,n-1)})
const bytes=(value:number)=>{
  if(value<1024)return value+' Б'
  const units=['КиБ','МиБ','ГиБ','ТиБ'];let amount=value/1024,index=0
  while(amount>=1024&&index<units.length-1){amount/=1024;index++}
  return amount.toLocaleString('ru',{maximumFractionDigits:1})+' '+units[index]
}
const formatDate=(value:string|null)=>{
  if(!value)return '-'
  const date=new Date(value)
  if(Number.isNaN(date.getTime()))return value
  return date.toLocaleString('ru',{dateStyle:'short',timeStyle:'short'})
}
async function request<T>(route:string,init:RequestInit={}):Promise<T>{
  const headers=init.body instanceof FormData?init.headers:{'Content-Type':'application/json',...init.headers}
  const response=await fetch(route,{...init,credentials:'same-origin',headers})
  const body=await response.json().catch(()=>({}))
  if(!response.ok)throw Error(typeof body.error==='string'?body.error:'Ошибка запроса '+response.status)
  return body as T
}
function upload<T>(route:string,form:FormData):Promise<T>{
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest()
    xhr.open('POST',route)
    xhr.withCredentials=true
    xhr.upload.onprogress=event=>{if(event.lengthComputable)uploadProgress.value=Math.floor(event.loaded/event.total*100)}
    xhr.onerror=()=>reject(Error('Не удалось передать архив'))
    xhr.onload=()=>{
      let body:Record<string,unknown>
      try{body=JSON.parse(xhr.responseText||'{}')}
      catch{reject(Error('Сервер вернул некорректный ответ'));return}
      if(xhr.status<200||xhr.status>=300)reject(Error(typeof body.error==='string'?body.error:'Ошибка запроса '+xhr.status))
      else resolve(body as T)
    }
    xhr.send(form)
  })
}
async function load(){
  loading.value=true;error.value=''
  try{draft.value=await request<Draft>('/api/pack/admin')}
  catch(e){error.value=e instanceof Error?e.message:'Не удалось загрузить черновик'}
  finally{loading.value=false}
}
async function action<T>(label:string,operation:()=>Promise<T>):Promise<T|null>{
  if(busy.value)return null
  busy.value=true;status.value=label;error.value=''
  try{return await operation()}
  catch(e){error.value=e instanceof Error?e.message:'Ошибка операции';return null}
  finally{busy.value=false;status.value=''}
}
async function importArchive(event:Event){
  const input=event.target as HTMLInputElement
  const file=input.files?.[0];if(!file)return
  const form=new FormData();form.append('file',file);form.append('mode',replace.value?'replace':'merge')
  uploadProgress.value=0
  const next=await action('Импортирую сборку…',()=>upload<Draft>('/api/pack/admin/import',form))
  uploadProgress.value=null
  if(next){draft.value=next;notice.value='Архив импортирован'}
  input.value=''
}
async function uploadLocal(event:Event){
  const input=event.target as HTMLInputElement
  const file=input.files?.[0];if(!file)return
  localFile.value=file
  filePath.value=(/\.jar$/i.test(file.name)?'mods/':/\.zip$/i.test(file.name)?'resourcepacks/':'config/')+file.name
  input.value=''
}
async function addLocal(){
  if(!localFile.value)return
  const clean=filePath.value.replaceAll('\\','/').replace(/^\/+/, '')
  const parts=clean.split('/')
  const component=/^[\p{L}\p{N}_+.,() \[\]-]+$/u
  const safe=parts.every(part=>part&&part!=='.'&&part!=='..'&&component.test(part))
  const valid=safe&&((parts[0]==='mods'&&parts.length===2&&/\.jar$/i.test(clean))
    ||((parts[0]==='config'||parts[0]==='defaultconfigs')&&parts.length>=2&&/\.(toml|json|cfg|properties|yml|yaml|txt)$/i.test(clean))
    ||((parts[0]==='resourcepacks'||parts[0]==='shaderpacks')&&parts.length===2&&/\.zip$/i.test(clean)))
  if(!valid){error.value='Путь должен указывать на mods/*.jar, config/, defaultconfigs/, resourcepacks/*.zip или shaderpacks/*.zip';return}
  const form=new FormData();form.append('file',localFile.value);form.append('path',clean)
  uploadProgress.value=0
  const next=await action('Загружаю файл…',()=>upload<Draft>('/api/pack/admin/item',form))
  uploadProgress.value=null
  if(next){draft.value=next;localFile.value=undefined;notice.value='Файл добавлен'}
}
async function searchModrinth(){
  if(query.value.trim().length<2){error.value='Введите хотя бы два символа';return}
  searching.value=true;error.value=''
  try{
    results.value=(await request<{hits:SearchHit[]}>('/api/pack/admin/search?q='+encodeURIComponent(query.value.trim()))).hits
    if(!results.value.length)notice.value='Совместимых модов не найдено.'
    for(const hit of results.value)selectedVersions.value[hit.projectId]??=hit.versions[0]?.versionId??''
  }
  catch(e){error.value=e instanceof Error?e.message:'Поиск Modrinth не удался'}
  finally{searching.value=false}
}
async function addMod(hit:SearchHit){
  adding.value=hit.projectId
  const version=hit.versions.find(item=>item.versionId===selectedVersions.value[hit.projectId])
  if(!version){error.value='Выберите версию мода';adding.value='';return}
  const next=await action('Добавляю с Modrinth…',()=>request<Draft>('/api/pack/admin/item',{method:'POST',body:JSON.stringify({
    projectId:hit.projectId,versionId:version.versionId,kind:'mod',url:version.downloadUrl,sha512:version.sha512,
    path:draft.value?.items.find(i=>i.projectId===hit.projectId)?.path||'mods/'+hit.projectId+'.jar'
  })}))
  if(next){draft.value=next;notice.value=hit.title+' добавлен';query.value='';results.value=[];filter.value='all'}
  adding.value=''
}
async function remove(item:Item){
  const next=await action('Удаляю файл…',()=>request<Draft>('/api/pack/admin/item/'+encodeURIComponent(item.id),{method:'DELETE'}))
  if(next)draft.value=next
}
async function checkUpdates(){
  const result=await action('Сверяю версии и хеши…',()=>request<{checked:number,verified?:number,updates:Item[]}>('/api/pack/admin/update/check',{method:'POST',body:'{}'}))
  if(result){
    await load()
    const verified=result.verified??result.checked
    notice.value='Проверено '+verified+' из '+result.checked+'. Доступно обновлений '+result.updates.length+'.'
    if(verified<result.checked)notice.value+=' Modrinth не ответил для части модов. Повторите проверку позже.'
  }
}
async function update(item:Item){
  const next=await action('Обновляю '+item.filename+'…',()=>request<Draft>('/api/pack/admin/item/'+encodeURIComponent(item.id)+'/update',{method:'POST',body:'{}'}))
  if(next)draft.value=next
}
async function publish(){
  if(!draft.value?.version?.trim()){error.value='Укажите версию перед публикацией';return}
  if(draft.value.issues.some(issue=>issue.severity==='error')){error.value='Исправьте ошибки проверки до публикации';return}
  const channel=publishChannel.value
  const version=draft.value.version.trim()
  const next=await action('Публикую сборку в '+channel+'…',()=>request<Draft>('/api/pack/admin/publish',{method:'POST',body:JSON.stringify({version,channel,note:releaseNote.value.trim()})}))
  if(next){draft.value=next;releaseNote.value='';confirmRollbackId.value='';notice.value='Сборка '+version+' опубликована в канал '+channel}
}
async function rollback(release:ReleaseSummary){
  const next=await action('Откатываю '+release.channel+' на '+release.version+'…',()=>request<Draft>('/api/pack/admin/rollback',{method:'POST',body:JSON.stringify({channel:release.channel,releaseId:release.id})}))
  confirmRollbackId.value=''
  if(next)notice.value='Канал '+release.channel+' переключен на версию '+release.version
  if(next)draft.value=next
}
async function findPlayers(){
  searchingPlayers.value=true;error.value=''
  try{
    const q=playerQuery.value.trim()
    const path=q?'/api/pack/admin/players?q='+encodeURIComponent(q):'/api/pack/admin/players'
    playerResults.value=(await request<{players:PlayerHit[]}>(path)).players
    playersLoaded.value=true
  }catch(e){error.value=e instanceof Error?e.message:'Не удалось загрузить список игроков'}
  finally{searchingPlayers.value=false}
}
async function setPlayerChannel(userId:string,name:string,channel:Channel){
  const next=await action(channel==='test'?'Выдаю доступ к test…':'Возвращаю в stable…',()=>request<Draft>('/api/pack/admin/access',{method:'POST',body:JSON.stringify({userId,channel})}))
  if(next){
    draft.value=next
    notice.value=channel==='test'?'Игрок '+name+' переведен в канал test':'Игрок '+name+' возвращен в канал stable'
  }
}
onMounted(load)
</script>

<template>
  <section class="pack-admin" aria-label="Управление клиентской сборкой">
    <div v-if="loading" class="pack-state" role="status"><LoaderCircle class="pack-spin"/>Загружаю черновик сборки…</div>
    <div v-else-if="error&&!draft" class="pack-state pack-error" role="alert">{{error}}<button class="pack-button" @click="load">Повторить</button></div>
    <template v-else-if="draft">
      <header class="pack-head"><div><h2>Клиентская сборка</h2><p>NeoForge для Minecraft 1.21.1 · Общий черновик сети</p></div><span class="pack-state-chip" :class="draft.status"><i></i>{{draft.status==='draft'?'Черновик':'Опубликована'}}</span></header>
      <div v-if="notice" class="pack-toast" role="status"><Check :size="16"/>{{notice}}<button aria-label="Скрыть" @click="notice=''"><X :size="15"/></button></div>
      <div v-if="error" class="pack-toast error" role="alert"><CircleAlert :size="16"/>{{error}}<button aria-label="Скрыть" @click="error=''"><X :size="15"/></button></div>
      <div class="pack-overview">
        <article class="pack-stat"><PackageCheck/><div><strong>{{draft.items.length.toLocaleString('ru')}}</strong><span>файлов</span></div></article>
        <article class="pack-stat"><RefreshCw/><div><strong>{{updates.toLocaleString('ru')}}</strong><span>обновлений</span></div></article>
        <article class="pack-stat"><CircleAlert/><div><strong>{{draft.issues.length.toLocaleString('ru')}}</strong><span>замечаний</span></div></article>
        <label class="pack-version"><span>Версия сборки</span><input v-model.trim="draft.version" aria-label="Версия сборки" placeholder="Например 0.4.0"></label>
      </div>
      <div class="pack-actions">
        <input ref="importInput" type="file" hidden accept=".zip,.mrpack" @change="importArchive">
        <input ref="fileInput" type="file" hidden accept=".jar,.toml,.json,.cfg,.properties,.yml,.yaml,.txt,.zip" @change="uploadLocal">
        <button class="pack-button" :disabled="busy" @click="importInput?.click()"><Archive :size="17"/>Импорт ZIP или .mrpack</button>
        <label class="pack-replace"><input v-model="replace" type="checkbox">Заменить весь черновик</label>
        <span class="pack-merge-hint">{{replace?'Импорт заменит текущий черновик.':'При импорте совпадающие пути обновляются.'}} {{draft.bundled?'MediaChat.jar добавится при публикации.':''}}</span>
        <button class="pack-button quiet" :disabled="busy" @click="fileInput?.click()"><FilePlus2 :size="17"/>Добавить файл</button>
        <button class="pack-button quiet" :disabled="busy" @click="checkUpdates"><RefreshCw :size="16"/>Проверить обновления</button>
        <div class="pack-publish-group">
          <select v-model="publishChannel" class="pack-channel-select" aria-label="Канал публикации">
            <option value="stable">stable</option>
            <option value="test">test</option>
          </select>
          <input v-model="releaseNote" class="pack-note-input" maxlength="240" aria-label="Заметка к релизу" placeholder="Заметка к релизу">
          <button class="pack-button publish" :disabled="busy||!draft.items.length" @click="publish"><Send :size="16"/>Опубликовать в {{publishChannel}}</button>
        </div>
      </div>
      <form v-if="localFile" class="pack-import-preview" @submit.prevent="addLocal">
        <div><strong>{{localFile.name}}</strong><span>{{bytes(localFile.size)}}</span></div>
        <label>Путь в сборке<input v-model.trim="filePath" required placeholder="mods/example.jar"></label>
        <button class="pack-button small" :disabled="busy"><Upload :size="15"/>Добавить</button>
        <button class="pack-icon-button" type="button" aria-label="Отмена" @click="localFile=undefined"><X :size="16"/></button>
      </form>
      <section v-if="draft.issues.length" class="pack-issues" aria-label="Проверка сборки">
        <div class="pack-section-title"><h3>Проверка сборки</h3><span>{{draft.issues.length}} замечаний</span></div>
        <article v-for="(issue,index) in draft.issues" :key="index" class="pack-issue" :class="issue.severity"><CircleAlert :size="16"/><code>{{issue.path}}</code><span>{{issue.message}}</span></article>
      </section>
      <section v-if="stableChannel||testChannel" class="pack-channels" aria-label="Каналы релизов и доступ">
        <div class="pack-section-title">
          <div><h3>Каналы релизов</h3><span>Игроки по умолчанию получают stable. Загрузчик получает назначенный канал автоматически.</span></div>
        </div>
        <div class="pack-channel-grid">
          <article v-for="ch in [stableChannel,testChannel].filter((c):c is ChannelSummary=>!!c)" :key="ch.channel" class="pack-channel-card" :class="[ch.channel,{selected:publishChannel===ch.channel}]">
            <div class="pack-channel-head">
              <span class="pack-channel-badge" :class="ch.channel"><GitBranch :size="14"/>{{ch.channel}}</span>
              <span class="pack-channel-status">{{ch.version?(ch.isCurrentDraft?'Совпадает с черновиком':'Активен'):'Не опубликован'}}</span>
            </div>
            <strong class="pack-channel-version">{{ch.version||(ch.channel==='test'?'Используется stable':'Файлы с диска')}}</strong>
            <p v-if="ch.note" class="pack-channel-note">{{ch.note}}</p>
            <div class="pack-channel-meta">
              <template v-if="ch.version">
                <span>{{ch.fileCount}} файлов · {{bytes(ch.totalSize)}}</span>
                <span>Ревизия {{ch.revision}} · {{formatDate(ch.updatedAt)}}</span>
                <span v-if="ch.updatedByName">Автор: {{ch.updatedByName}}</span>
              </template>
              <span v-else-if="ch.channel==='test'">Пока нет активного релиза. Игроки с доступом к test получают stable.</span>
              <span v-else>Пока нет опубликованного релиза stable.</span>
            </div>
            <button class="pack-button quiet small" type="button" :disabled="publishChannel===ch.channel" @click="publishChannel=ch.channel">{{publishChannel===ch.channel?'Выбран для публикации':'Выбрать для публикации'}}</button>
          </article>
        </div>

        <div class="pack-channel-subgrid">
          <div class="pack-releases-box">
            <div class="pack-section-title">
              <div class="pack-inline-title"><History :size="16"/><h3>История релизов</h3><span>{{filteredReleases.length}}</span></div>
              <select v-model="releaseFilter" class="pack-channel-select" aria-label="Фильтр релизов">
                <option value="all">Все каналы</option>
                <option value="stable">stable</option>
                <option value="test">test</option>
              </select>
            </div>
            <div v-if="!filteredReleases.length" class="pack-empty compact">Релизы пока не публиковались.</div>
            <div v-else class="pack-release-list">
              <article v-for="rel in filteredReleases" :key="rel.id" class="pack-release-row" :class="{active:rel.active}">
                <div class="pack-release-main">
                  <div class="pack-release-title">
                    <span class="pack-channel-badge" :class="rel.channel">{{rel.channel}}</span>
                    <strong>{{rel.version}}</strong>
                    <span v-if="rel.active" class="pack-active-pill">Активен</span>
                  </div>
                  <div class="pack-release-meta">
                    <span>{{rel.fileCount}} файлов · {{bytes(rel.totalSize)}}</span>
                    <span>{{formatDate(rel.createdAt)}}</span>
                    <span v-if="rel.createdByName">{{rel.createdByName}}</span>
                  </div>
                  <p v-if="rel.note" class="pack-release-note">{{rel.note}}</p>
                </div>
                <div class="pack-release-actions">
                  <template v-if="!rel.active">
                    <template v-if="confirmRollbackId===rel.id">
                      <button class="pack-button small publish" type="button" :disabled="busy" @click="rollback(rel)">Подтвердить</button>
                      <button class="pack-button quiet small" type="button" :disabled="busy" @click="confirmRollbackId=''">Отмена</button>
                    </template>
                    <button v-else class="pack-button quiet small" type="button" :disabled="busy" @click="confirmRollbackId=rel.id"><RotateCcw :size="14"/>Откатить</button>
                  </template>
                </div>
              </article>
            </div>
          </div>

          <div class="pack-access-box">
            <div class="pack-section-title">
              <div class="pack-inline-title"><Users :size="16"/><h3>Доступ к test</h3><span>{{testAccess.length}}</span></div>
            </div>
            <form class="pack-player-search" @submit.prevent="findPlayers">
              <label class="pack-search"><Search :size="15"/><input v-model="playerQuery" type="search" placeholder="Ник или почта игрока" aria-label="Поиск игрока для канала test"></label>
              <button class="pack-button quiet small" type="submit" :disabled="searchingPlayers">{{searchingPlayers?'Поиск…':'Найти'}}</button>
            </form>
            <div v-if="playersLoaded" class="pack-player-results">
              <div v-if="!playerResults.length" class="pack-empty compact">Игроки не найдены.</div>
              <article v-for="player in playerResults" :key="player.id" class="pack-access-row">
                <div>
                  <strong>{{player.name}}</strong>
                  <span>{{player.email}}{{player.linked?' · Minecraft привязан':''}}</span>
                </div>
                <button v-if="testUserIds.has(player.id)" class="pack-button quiet small" type="button" :disabled="busy" @click="setPlayerChannel(player.id,player.name,'stable')"><UserMinus :size="14"/>В stable</button>
                <button v-else class="pack-button small" type="button" :disabled="busy" @click="setPlayerChannel(player.id,player.name,'test')"><UserPlus :size="14"/>Выдать test</button>
              </article>
            </div>
            <div class="pack-access-list">
              <div class="pack-access-label">Назначены на test</div>
              <div v-if="!testAccess.length" class="pack-empty compact">Пока никто не добавлен. Все игроки получают stable.</div>
              <article v-for="entry in testAccess" :key="entry.userId" class="pack-access-row active">
                <div>
                  <strong>{{entry.name}}</strong>
                  <span>{{entry.email}} · {{formatDate(entry.updatedAt)}}</span>
                </div>
                <button class="pack-button quiet small" type="button" :disabled="busy" @click="setPlayerChannel(entry.userId,entry.name,'stable')"><UserMinus :size="14"/>В stable</button>
              </article>
            </div>
          </div>
        </div>
      </section>
      <section class="pack-files" aria-label="Файлы черновика сборки">
        <div class="pack-section-title"><div><h3>Состав сборки</h3><span>{{visible.length.toLocaleString('ru')}} файлов</span></div></div>
        <div class="pack-file-tools">
          <label class="pack-search"><Search :size="17"/><input v-model="query" type="search" placeholder="Имя файла или мода на Modrinth" aria-label="Поиск в сборке" @keydown.enter.prevent="searchModrinth"></label>
          <select v-model="filter" aria-label="Фильтр файлов"><option value="all">Все типы</option><option value="mod">Моды</option><option value="config">Настройки</option><option value="resourcepack">Наборы ресурсов</option><option value="shader">Шейдеры</option><option value="other">Другое</option></select>
          <button class="pack-button quiet small" :disabled="searching||!query.trim()" @click="searchModrinth"><Search :size="15"/>{{searching?'Поиск…':'Modrinth'}}</button>
        </div>
        <div v-if="results.length" class="pack-results"><h3>Результаты Modrinth</h3><article v-for="hit in results" :key="hit.projectId"><Layers3 :size="20" aria-hidden="true"/><div><strong>{{hit.title}}</strong><span>{{hit.description}} · {{hit.downloads.toLocaleString('ru')}} загрузок</span></div><select v-model="selectedVersions[hit.projectId]" :aria-label="'Версия мода '+hit.title"><option v-for="version in hit.versions" :key="version.versionId" :value="version.versionId">{{version.version}}</option></select><button class="pack-button small" :disabled="busy||!!adding||!hit.versions.length" @click="addMod(hit)"><Plus :size="15"/>{{adding===hit.projectId?'Добавляю…':'Добавить'}}</button></article></div>
        <div class="pack-list-head"><span>Файл и расположение</span><span>Источник и контрольная сумма</span><span>Размер</span><span>Действия</span></div>
        <div v-if="!pageItems.length" class="pack-empty"><FolderOpen :size="22"/><span>{{query?'По запросу ничего не найдено':'Черновик пустой. Импортируйте сборку или добавьте файлы.'}}</span></div>
        <article v-for="item in pageItems" :key="item.id" class="pack-file">
          <div class="pack-file-name"><span class="pack-file-icon"><FileText v-if="item.kind==='config'"/><Layers3 v-else/></span><div><strong :title="item.path">{{item.filename}}</strong><code :title="item.path">{{item.path}}</code></div></div>
          <div class="pack-source"><a v-if="item.modrinthUrl||item.sourceUrl" :href="item.modrinthUrl||item.sourceUrl" target="_blank" rel="noopener noreferrer">{{item.source==='modrinth'?'Modrinth':'Источник'}}</a><span v-else>{{item.source==='modrinth'?'Modrinth':item.source==='upload'?'Загрузка':'Вручную'}}</span><code :title="item.sha512">SHA-512 {{item.sha512.slice(0,12)}}</code></div>
          <span class="pack-size">{{bytes(item.size)}}</span>
          <div class="pack-file-actions"><button v-if="item.updateAvailable" class="pack-button small update" :disabled="busy" :title="'Обновить до '+item.updateAvailable.version" @click="update(item)"><ArrowDownToLine :size="15"/>Обновить</button><span v-else class="pack-current">{{item.modrinthUrl?'Зеркало готово':'На сервере'}}</span><button class="pack-icon-button danger" :aria-label="'Удалить '+item.filename" :disabled="busy" @click="remove(item)"><Trash2 :size="16"/></button></div>
        </article>
        <footer class="pack-pagination"><span>Показано {{pageItems.length}} из {{visible.length}} · Страница {{page+1}} из {{pageCount}}</span><div><button class="pack-icon-button" aria-label="Предыдущая страница" :disabled="page===0" @click="page--"><ChevronLeft :size="17"/></button><button class="pack-icon-button" aria-label="Следующая страница" :disabled="page+1>=pageCount" @click="page++"><ChevronRight :size="17"/></button></div></footer>
      </section>
      <div v-if="busy" class="pack-progress" role="status"><span v-if="uploadProgress===null" class="pack-progress-bar"></span><span v-else class="pack-progress-fill" :style="{width:uploadProgress+'%'}"></span><LoaderCircle class="pack-spin"/>{{status}}<strong v-if="uploadProgress!==null">{{uploadProgress}}%</strong></div>
    </template>
  </section>
</template>
