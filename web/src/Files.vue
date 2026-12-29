<script setup lang="ts">
import {computed,ref,nextTick,onMounted,onUnmounted,watch} from 'vue'
import {HardDrive,Users,Clock3,Star,Trash2,Folder,FolderPlus,FolderOpen,Upload,Search,LayoutGrid,List,Link2,Download,Copy,File as FileIcon,Music,Film,PenLine,MoveRight,RefreshCw,ChevronRight,X,LoaderCircle,UserPlus,Undo2,Scissors,ArrowLeft,Image as ImageIcon,Cloud} from 'lucide-vue-next'
import {useSite} from './store'
import {editorFile,uploadFile,errorText,get,post,siteUrl,webUrl,publishWaterMedia,type FileItem} from './api'
import './files.css'

type Role='viewer'|'editor'
type Item={id:string,name:string,parentId:string|null,ownerId:string,ownerName:string,createdAt:string,starred:boolean,trashedAt:string|null,access:Role|'owner',grants:{id:string,name:string,role:Role}[]}
type DriveFile=FileItem&Item
type Disk={files:DriveFile[],folders:Item[],quota:number,used:number}
const sections={mine:['Мой диск',HardDrive],shared:['Доступные мне',Users],recent:['Недавние',Clock3],stars:['Избранное',Star],links:['По ссылке',Link2],trash:['Корзина',Trash2]} as const
const titles={create:'Новая папка',rename:'Переименовать',move:'Переместить',access:'Управление доступом',trash:'В корзину',purge:'Удалить навсегда',preview:'Просмотр'}
const site=useSite()
const selectedId=defineModel<string>('selectedId',{required:true})
const emit=defineEmits<{edit:[file:File]}>()
const disk=ref<Disk>(),scope=ref<keyof typeof sections>('mine'),folder=ref<string|null>(null)
const query=ref(''),filter=ref('all'),type=ref('all'),sort=ref('newest'),grid=ref(false)
const busy=ref(false),error=ref(''),status=ref(''),dragging=ref(false),previewError=ref(false)
const ids=ref<string[]>([]),dialog=ref<HTMLDialogElement>(),mode=ref<keyof typeof titles>('create')
const entry=ref(''),role=ref<Role>('viewer'),destination=ref<string|null>(null),modalError=ref('')
const dialogInput=ref<HTMLInputElement>(),inspector=ref<HTMLElement>()
let disposed=false
onUnmounted(()=>{disposed=true})
const isFile=(item:Item):item is DriveFile=>'mime' in item
const all=computed<Item[]>(()=>[...disk.value?.folders??[],...disk.value?.files??[]])
const index=computed(()=>new Map(all.value.map(i=>[i.id,i])))
const active=computed(()=>folder.value?index.value.get(folder.value):null)
const inTrash=computed(()=>scope.value==='trash')
const canAdd=computed(()=>!inTrash.value&&site.can('files.upload')&&active.value?.access!=='viewer'&&(!!folder.value||scope.value==='mine'))
const onlyOwned=computed(()=>chosen.value.every(i=>i.access==='owner'))
const personal=computed(()=>current.value?.access==='owner')
const chosen=computed(()=>ids.value.map(id=>index.value.get(id)).filter((i):i is Item=>!!i))
const current=computed(()=>chosen.value.length===1?chosen.value[0]:null)
const file=computed(()=>current.value&&isFile(current.value)?current.value:null)
const url=computed(()=>file.value&&siteUrl(file.value.url))
const link=computed(()=>file.value?.shareUrl&&webUrl(file.value.shareUrl)?.href)
const allStars=computed(()=>chosen.value.every(i=>i.starred))
const allowEdit=computed(()=>file.value&&file.value.size<=64*1024**2&&(/^(image|audio|video)\//.test(file.value.mime)||/\.(mp4|avi|mkv|webm)$/i.test(file.value.name)))
function path(id:string|null){
  const chain:Item[]=[],seen=new Set<string>()
  while(id&&!seen.has(id)){
    const item=index.value.get(id)
    if(!item)break
    chain.unshift(item)
    seen.add(id)
    id=item.parentId
  }
  return chain
}
const crumbs=computed(()=>path(folder.value))
const inherited=(i:Item)=>path(i.parentId).some(p=>p.access!=='owner'||p.grants.length>0)
const places=computed(()=>disk.value?.folders.filter(i=>!i.trashedAt&&i.access!=='viewer'&&!path(i.id).some(f=>ids.value.includes(f.id)))??[])
const fmt=new Intl.DateTimeFormat('ru',{day:'numeric',month:'short',year:'numeric'})
const bytes=(n:number)=>{const unit=n>=1024**3?3:n>=1024**2?2:n>=1024?1:0;return (n/1024**unit).toLocaleString('ru',{maximumFractionDigits:1})+' '+['Б','КиБ','МиБ','ГиБ'][unit]}
const kind=(item:Item)=>isFile(item)?item.mime.split('/')[0]:'folder'
const shared=(item:Item)=>!!(isFile(item)&&(item.shareUrl||item.waterUri))
const recentKey='mediachat.recent.'+site.user?.id
function readRecent():Map<string,string>{
  try{return new Map(JSON.parse(localStorage.getItem(recentKey)??'[]'))}
  catch{return new Map()}
}
const opened=ref(readRecent())
function recordOpen(id:string){
  const history=readRecent()
  history.delete(id)
  history.set(id,new Date().toISOString())
  try{localStorage.setItem(recentKey,JSON.stringify([...history].slice(-200)))}catch{}
}
function itemDate(i:Item){
  if(scope.value==='recent')return opened.value.get(i.id)??i.createdAt
  return i.trashedAt||i.createdAt
}
const icon=(item:Item)=>({image:ImageIcon,folder:Folder,video:Film,audio:Music}[kind(item)]??FileIcon)
const visible=computed(()=>{
  const term=query.value.trim().toLocaleLowerCase('ru')
  const rows=all.value.filter(i=>{
    if(!!i.trashedAt!==inTrash.value)return false
    if(term&&!i.name.toLocaleLowerCase('ru').includes(term))return false
    if(type.value!=='all'&&kind(i)!==type.value)return false
    if(filter.value==='shared'&&!shared(i))return false
    if(filter.value==='private'&&(shared(i)||i.grants.length||i.access!=='owner'||inherited(i)))return false
    if(folder.value)return term?path(i.parentId).some(p=>p.id===folder.value):i.parentId===folder.value
    const parent=i.parentId?index.value.get(i.parentId):null
    switch(scope.value){
      case 'trash':return term||!parent?.trashedAt||parent.trashedAt!==i.trashedAt
      case 'mine':return i.access==='owner'&&(term||!parent||!!parent.trashedAt)
      case 'shared':return i.access!=='owner'&&(term||!parent||parent.access==='owner')
      case 'stars':return i.starred
      case 'links':return shared(i)
      case 'recent':return isFile(i)
    }
  })
  return rows.sort((a,b)=>{
    if(isFile(a)!==isFile(b))return isFile(a)?1:-1
    if(sort.value==='name')return a.name.localeCompare(b.name,'ru',{numeric:true})
    if(sort.value==='size'&&isFile(a)&&isFile(b))return b.size-a.size
    return itemDate(b).localeCompare(itemDate(a))
  })
})
const full=computed(()=>visible.value.length>0&&ids.value.length===visible.value.length)
function select(items:string[]){
  ids.value=items
  selectedId.value=items.length===1?items[0]:''
}
watch(visible,rows=>{
  const shown=new Set(rows.map(i=>i.id))
  if(ids.value.some(id=>!shown.has(id)))select(ids.value.filter(id=>shown.has(id)))
})
watch(current,()=>{previewError.value=false})
function choose(i:Item,toggle=false){
  if(!toggle&&isFile(i)&&!inTrash.value)recordOpen(i.id)
  select(toggle?(ids.value.includes(i.id)?ids.value.filter(id=>id!==i.id):[...ids.value,i.id]):[i.id])
  if(!toggle&&window.matchMedia('(max-width:950px)').matches)void nextTick(()=>inspector.value?.scrollIntoView({block:'nearest'}))
}
function go(section:keyof typeof sections,id:string|null=null){
  scope.value=section;folder.value=id
  query.value='';filter.value=type.value='all';select([])
  if(section==='recent'){
    opened.value=readRecent()
    sort.value='newest'
  }
}
function open(i:Item){
  if(isFile(i)){if(!inTrash.value){choose(i);show('preview')}}
  else go(scope.value,i.id)
}
async function refresh(focus?:string){
  const result=await get<Disk>('/api/drive')
  if(disposed)return
  disk.value=result
  if(folder.value&&!active.value)go('mine')
  if(focus){
    const target=index.value.get(focus)
    if(target){
      const parent=target.parentId&&index.value.get(target.parentId)
      go(target.trashedAt?'trash':target.access==='owner'?'mine':'shared',parent?parent.id:null)
      select([target.id])
    }
  }
}
async function run(fn:()=>Promise<void>){
  if(busy.value)return
  busy.value=true;error.value=modalError.value=''
  try{await fn()}catch(e){
    if(dialog.value?.open)modalError.value=errorText(e)
    else error.value=errorText(e)
  }finally{busy.value=false;status.value=''}
}
onMounted(()=>{
  try{grid.value=localStorage.getItem('drive-view')==='grid'}catch{}
  void run(()=>refresh(selectedId.value))
})
function changeView(value:boolean){
  grid.value=value
  try{localStorage.setItem('drive-view',value?'grid':'list')}catch{}
}
function show(task:typeof mode.value){
  mode.value=task;entry.value=task==='rename'?current.value?.name??'':''
  role.value='viewer';destination.value=null;modalError.value=''
  dialog.value?.showModal()
  void nextTick(()=>{dialogInput.value?.focus();dialogInput.value?.select()})
}
function action(op:'star'|'restore'|'trash'|'rename'|'move'|'purge'|'create',target=destination.value){
  return run(async()=>{
    const selection=[...ids.value]
    if(op==='create'){
      const created=await post<Item>('/api/drive/folders',{name:entry.value.trim(),parentId:folder.value})
      dialog.value?.close()
      await refresh(created.id)
    }else{
      await post('/api/drive/action',{action:op,ids:selection,name:entry.value.trim(),parentId:target,starred:!allStars.value})
      dialog.value?.close()
      if(!['star','rename'].includes(op))select([])
      await refresh()
      if(op==='move')site.note('Перемещено в «'+(target?index.value.get(target)?.name:'Мой диск')+'»')
    }
  })
}
function submit(){
  const op=mode.value
  if(op==='access')return grant(entry.value.trim(),role.value)
  if(op!=='preview')return action(op)
}
function grant(name:string,value:Role|null){
  return run(async()=>{
    await post('/api/drive/access',{id:current.value?.id,name,role:value})
    entry.value=''
    await refresh()
  })
}
function toggleLink(){
  const item=file.value
  if(item)void run(async()=>{
    await post('/api/files/'+item.id+'/share',{enabled:!item.shareUrl})
    await refresh()
  })
}
function toggleWater(){
  const item=file.value
  if(item)void run(async()=>{
    await publishWaterMedia(item.id,!item.waterUri)
    await refresh()
  })
}
async function copy(value=link.value){
  if(!value)return
  try{await navigator.clipboard.writeText(value);site.note('Ссылка скопирована')}
  catch{site.note('Выделите ссылку и скопируйте вручную.')}
}
function edit(){
  const item=file.value
  if(item)void run(async()=>{
    status.value='Открываем файл…'
    const source=await editorFile(item)
    if(!disposed&&item.id===current.value?.id)emit('edit',source)
  })
}
function upload(incoming:File[]){
  if(!incoming.length||!canAdd.value)return
  const destination=folder.value
  void run(async()=>{
    let last=''
    const failed:string[]=[]
    for(const [i,f] of incoming.entries()){
      if(disposed)return
      status.value='Загружаем '+(i+1)+' из '+incoming.length+' · '+f.name
      try{last=(await uploadFile(f,destination)).id}catch(e){failed.push(f.name+' – '+errorText(e))}
    }
    await refresh(last)
    if(failed.length)error.value=failed.join(' ')
  })
}
function pick(e:Event){
  const el=e.target as HTMLInputElement
  upload(Array.from(el.files??[]));el.value=''
}
function startDrag(e:DragEvent,i:Item){
  if(!ids.value.includes(i.id))choose(i)
  e.dataTransfer?.setData('application/x-mediachat-drive',i.id)
}
function drop(e:DragEvent,i?:Item){
  dragging.value=false
  if(e.dataTransfer?.files.length){upload(Array.from(e.dataTransfer.files));return}
  if(i&&!isFile(i)&&!i.trashedAt&&i.access!=='viewer'&&onlyOwned.value&&ids.value.includes(e.dataTransfer?.getData('application/x-mediachat-drive')??''))void action('move',i.id)
}
</script>
<template>
  <div class="drive" :class="{dragging}" @dragover.prevent="dragging=canAdd&&!!$event.dataTransfer?.types.includes('Files')"
    @dragleave="!($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node)&& (dragging=false)" @drop.prevent="drop($event)">
    <aside class="drive-rail" aria-label="Разделы диска">
      <label v-if="site.can('files.upload')" class="primary ts-button drive-upload" :class="{muted:!canAdd||busy}">
        <Upload :size="18"/>Загрузить
        <input id="files-upload" type="file" aria-label="Загрузить файлы" multiple :disabled="!canAdd||busy" @change="pick">
      </label>
      <div class="drive-places">
        <button v-for="([label,glyph],key) in sections" :key="key" :aria-pressed="scope===key" :data-drive="key" @click="go(key)">
          <component :is="glyph" :size="18"/>{{label}}
        </button>
      </div>
      <div v-if="disk" class="drive-capacity">
        <span><Cloud :size="17"/>Хранилище</span>
        <progress :value="disk.used" :max="disk.quota||1" aria-label="Занято на диске"/>
        <small>{{bytes(disk.used)}} из {{bytes(disk.quota)}}</small>
      </div>
    </aside>
    <section class="drive-work" aria-label="Содержимое диска">
      <div class="drive-searchbar">
        <label><Search :size="19"/><input v-model="query" type="search" aria-label="Поиск файлов" :placeholder="folder?'Поиск в папке':'Поиск в разделе'"></label>
        <button v-if="canAdd" class="secondary" :disabled="busy" @click="show('create')"><FolderPlus :size="17"/>Новая папка</button>
        <button class="icon" aria-label="Обновить диск" title="Обновить" :disabled="busy" @click="run(()=>refresh())"><RefreshCw :size="17"/></button>
      </div>
      <div class="drive-heading">
        <h1 class="ts-title" v-if="!folder">{{sections[scope][0]}}</h1>
        <div v-else class="drive-path">
          <button class="icon" aria-label="Назад" @click="go(scope,crumbs.at(-2)?.id??null)"><ArrowLeft :size="18"/></button>
          <button @click="go(scope)">{{sections[scope][0]}}</button>
          <template v-for="node in crumbs" :key="node.id"><ChevronRight :size="15"/><button :title="node.name" @click="go(scope,node.id)">{{node.name}}</button></template>
        </div>
        <div class="drive-view">
          <button class="icon" :aria-pressed="!grid" aria-label="Список" title="Список" @click="changeView(false)"><List :size="18"/></button>
          <button class="icon" :aria-pressed="grid" aria-label="Сетка" title="Сетка" @click="changeView(true)"><LayoutGrid :size="17"/></button>
        </div>
      </div>
      <div v-if="error" class="drive-error" role="alert">{{error}}<button class="icon" aria-label="Скрыть ошибку" @click="error=''"><X :size="17"/></button></div>
      <p v-if="status" role="status" class="drive-status"><LoaderCircle class="animate-spin" :size="17"/>{{status}}</p>
      <div class="drive-actions" v-if="ids.length">
        <button class="icon" aria-label="Снять выделение" @click="select([])"><X :size="18"/></button>
        <strong>Выбрано {{ids.length}}</strong>
        <template v-if="!inTrash">
          <button :disabled="busy" :title="allStars?'Убрать из избранного':'В избранное'" :aria-label="allStars?'Убрать из избранного':'В избранное'" @click="action('star')"><Star :size="17" :fill="allStars?'currentColor':'none'"/></button>
          <button v-if="current&&current.access!=='viewer'" :disabled="busy" title="Переименовать" aria-label="Переименовать" @click="show('rename')"><PenLine :size="17"/></button>
          <button v-if="personal" :disabled="busy" title="Открыть доступ" aria-label="Открыть доступ" @click="show('access')"><UserPlus :size="18"/></button>
          <button v-if="onlyOwned" :disabled="busy" @click="show('move')" aria-label="Переместить" title="Переместить"><MoveRight :size="18"/><span>Переместить</span></button>
          <button v-if="onlyOwned" :disabled="busy" @click="show('trash')" aria-label="В корзину" title="В корзину"><Trash2 :size="17"/></button>
        </template>
        <template v-else>
          <button :disabled="busy" @click="action('restore')" aria-label="Восстановить" title="Восстановить"><Undo2 :size="18"/>Восстановить</button>
          <button :disabled="busy" @click="show('purge')" title="Удалить навсегда" aria-label="Удалить навсегда"><Trash2 :size="17"/></button>
        </template>
      </div>
      <div class="drive-filters">
        <select v-model="type" aria-label="Фильтр по типу"><option value="all">Все типы</option><option value="folder">Папки</option><option value="image">Изображения</option><option value="video">Видео</option><option value="audio">Аудио</option></select>
        <select v-if="!inTrash" v-model="filter" aria-label="Фильтр по доступу"><option value="all">Любой доступ</option><option value="private">Личные</option><option value="shared">По ссылке</option></select>
        <select v-model="sort" aria-label="Сортировка файлов"><option value="newest">Сначала новые</option><option value="name">По имени</option><option value="size">По размеру</option></select>
      </div>
      <div v-if="!disk" class="files-empty" role="status">{{error?'Не удалось открыть диск':'Загружаем файлы…'}}</div>
      <div v-else-if="!visible.length" class="files-empty">
        <FolderOpen :size="54" :stroke-width="1.25"/>
        <h2>{{query||filter!=='all'||type!=='all'?'Ничего не найдено':inTrash?'Корзина пуста':scope==='shared'?'Пока нет общих файлов':scope==='stars'?'Избранное пусто':'Здесь пока пусто'}}</h2>
        <button v-if="query||filter!=='all'||type!=='all'" class="link" @click="query='';filter=type='all'">Сбросить фильтры</button>
        <p v-else-if="canAdd">Перетащите файлы сюда или создайте папку.</p>
        <p v-else-if="scope==='stars'">Отметьте файлы звездой, чтобы быстро находить их здесь.</p>
      </div>
      <div v-else class="drive-body" :class="{'with-detail':current&&!inTrash}">
        <div class="drive-collection">
          <div class="drive-columns">
            <input type="checkbox" aria-label="Выбрать все" :checked="full" :indeterminate="!!ids.length&&!full" @change="select(full?[]:visible.map(i=>i.id))">
            <span>{{grid?'Объектов':'Название'}} · {{visible.length}}</span>
            <template v-if="!grid"><span class="drive-date">{{inTrash?'Удалено':'Добавлено'}}</span><span class="drive-size">Размер</span></template>
          </div>
          <div class="drive-entries" :class="{tiles:grid}">
            <div v-for="i in visible" :key="i.id" class="drive-entry" :class="{picked:ids.includes(i.id)}"
              :draggable="i.access==='owner'&&!inTrash&&!busy" @dragstart="startDrag($event,i)" @dragover.prevent @drop.prevent.stop="drop($event,i)">
              <input type="checkbox" :aria-label="'Выбрать '+i.name" :checked="ids.includes(i.id)" @change="choose(i,true)">
              <button class="drive-item" :data-file-id="isFile(i)?i.id:undefined" :data-folder-id="!isFile(i)?i.id:undefined"
                :aria-pressed="ids.includes(i.id)" :title="i.name" @click="choose(i,$event.ctrlKey||$event.metaKey||$event.shiftKey)" @dblclick="open(i)" @keydown.enter.prevent="open(i)" @keydown.f2.prevent="!busy&&!inTrash&&i.access!=='viewer'&&(choose(i),show('rename'))">
                <span class="drive-thumb" :class="kind(i)">
                  <img v-if="!inTrash&&isFile(i)&&kind(i)==='image'" :src="siteUrl(i.url)" alt="" loading="lazy" draggable="false">
                  <component v-else :is="icon(i)" :size="grid?42:21" :fill="isFile(i)?'none':'currentColor'" :stroke-width="1.5"/>
                </span>
                <span class="drive-name"><strong>{{i.name}}</strong><small v-if="i.access!=='owner'">{{i.ownerName}}</small></span>
                <Star v-if="i.starred" class="favorite" :size="14" fill="currentColor"/><Link2 v-if="shared(i)" :size="15"/><Users v-if="i.grants.length" :size="15"/>
              </button>
              <span v-if="!grid" class="drive-date">{{fmt.format(new Date(itemDate(i)))}}</span>
              <span v-if="!grid" class="drive-size">{{isFile(i)?bytes(i.size):''}}</span>
              <button class="icon drive-open" :aria-label="'Открыть '+i.name" :title="'Открыть '+i.name" v-if="!inTrash||!isFile(i)" @click="open(i)"><ChevronRight :size="18"/></button>
            </div>
          </div>
        </div>
        <aside v-if="current&&!inTrash" class="drive-detail" ref="inspector" aria-label="Сведения">
          <div class="spread"><h2>{{current.name}}</h2><button class="icon" aria-label="Закрыть сведения" @click="select([])"><X :size="17"/></button></div>
          <div class="drive-preview">
            <button v-if="!file" @click="open(current)"><FolderOpen :size="51"/>Открыть папку</button>
            <button v-else-if="url&&kind(file)==='image'&&!previewError" @click="show('preview')" aria-label="Увеличить изображение"><img :src="url" :alt="file.name" @error="previewError=true"></button>
            <video v-else-if="url&&kind(file)==='video'&&!previewError" :src="url" controls preload="metadata" @error="previewError=true"/>
            <audio v-else-if="url&&kind(file)==='audio'&&!previewError" :src="url" controls preload="metadata" @error="previewError=true"/>
            <span v-else>Предпросмотр недоступен</span>
          </div>
          <div class="drive-meta"><span>Владелец</span><strong>{{current.ownerName}}</strong><span>Ваш доступ</span><strong>{{ {owner:'Владелец',viewer:'Просмотр',editor:'Редактор'}[current.access]}}</strong>
            <template v-if="file"><span>Размер</span><strong>{{bytes(file.size)}}</strong></template>
          </div>
          <button v-if="allowEdit" class="primary" :disabled="busy" @click="edit"><Scissors :size="17"/>Открыть в редакторе</button>
          <a v-if="file&&url" class="secondary" :href="url" :download="file.name"><Download :size="16"/>Скачать</a>
          <button v-if="personal" class="secondary" :disabled="busy" @click="show('access')"><Users :size="16"/>Управление доступом</button>
          <button v-if="file&&personal&&(site.can('files.share')||link)" class="link" :disabled="busy" @click="toggleLink"><Link2 :size="16"/>{{link?'Отключить ссылку':'Включить ссылку'}}</button>
          <small v-if="link&&file?.waterUri">Отключение прямой ссылки также отзовет ссылку WaterMedia.</small>
          <div v-if="link" class="drive-link"><a :href="link" target="_blank" rel="noopener noreferrer">{{link}}</a><button class="icon" aria-label="Скопировать ссылку" @click="copy()"><Copy :size="17"/></button></div>
          <template v-if="file&&personal&&(site.can('files.share')||file.waterUri)">
            <button type="button" class="link" :disabled="busy" @click="toggleWater"><Link2 :size="16"/>{{file.waterUri?'Отозвать ссылку WaterMedia':'Опубликовать для WaterMedia'}}</button>
            <small v-if="!file.waterUri">После публикации файл доступен всем, у кого есть ссылка WaterMedia.</small>
            <div v-else class="drive-link"><code style="overflow-wrap:anywhere;user-select:all">{{file.waterUri}}</code><button class="icon" aria-label="Скопировать ссылку WaterMedia" @click="copy(file.waterUri)"><Copy :size="17"/></button></div>
          </template>
        </aside>
      </div>
    </section>
    <div v-if="dragging" class="drive-drop"><Upload/>Перетащите файлы сюда</div>
    <dialog ref="dialog" :class="{'drive-lightbox':mode==='preview'}" @close="mode='create'" @cancel="busy&&$event.preventDefault()" aria-labelledby="drive-dialog">
      <div class="spread"><h2 id="drive-dialog">{{mode==='preview'?file?.name:titles[mode]}}</h2><button class="icon" aria-label="Закрыть" :disabled="busy" @click="dialog?.close()"><X :size="19"/></button></div>
      <template v-if="mode==='preview'&&file&&url">
        <img v-if="kind(file)==='image'" :src="url" :alt="file.name">
        <video v-else-if="kind(file)==='video'" :src="url" controls/>
        <audio v-else-if="kind(file)==='audio'" :src="url" controls/>
        <a class="link" :href="url" :download="file.name"><Download :size="17"/>Скачать</a>
      </template>
      <form v-else @submit.prevent="submit">
        <label v-if="mode==='create'||mode==='rename'">Название<input ref="dialogInput" v-model="entry" required maxlength="180" placeholder="Название"></label>
        <template v-else-if="mode==='access'&&current">
          <p>{{current.name}}</p>
          <small v-if="inherited(current)">Часть прав унаследована от папки. Изменить их можно в настройках доступа к этой папке.</small>
          <label v-if="site.can('files.share')">Ник игрока<input ref="dialogInput" v-model="entry" required maxlength="16" placeholder="Введите ник"></label>
          <label v-if="site.can('files.share')">Права<select v-model="role"><option value="viewer">Просмотр</option><option value="editor">Редактор</option></select></label>
          <small v-else>Выдача доступа отключена. Ранее выданные права можно отозвать.</small>
          <small>{{role==='viewer'?'Можно смотреть и скачивать.':'Можно также переименовывать объекты и добавлять файлы в папку.'}} {{!file?'Права распространяются на содержимое папки.':''}}</small>
          <div class="drive-grant" v-for="g in current.grants" :key="g.id">
            <strong>{{g.name}}</strong><select :aria-label="'Права '+g.name" :value="g.role" :disabled="busy" @change="grant(g.name,($event.target as HTMLSelectElement).value as Role)"><option value="viewer">Просмотр</option><option value="editor">Редактор</option></select>
            <button type="button" class="icon" :aria-label="'Отозвать доступ '+g.name" :disabled="busy" @click="grant(g.name,null)"><X :size="16"/></button>
          </div>
        </template>
        <label v-else-if="mode==='move'">Куда переместить<select v-model="destination"><option :value="null">Мой диск</option><option v-for="p in places" :key="p.id" :value="p.id">{{path(p.id).map(f=>f.name).join(' / ')}} {{p.access==='editor'?'('+p.ownerName+')':''}}</option></select><small>Пользователи с доступом к папке увидят ее содержимое.</small></label>
        <template v-else><p>{{chosen.map(i=>i.name).join(', ')}}</p><p>{{mode==='trash'?'Прямые ссылки и выданные права будут отозваны. Объекты можно восстановить из корзины.':'Объекты и содержимое папок будут удалены без возможности восстановления.'}}</p></template>
        <span v-if="modalError" role="alert" class="error">{{modalError}}</span>
        <div class="actions"><button type="button" class="subtle" :disabled="busy" @click="dialog?.close()">{{mode==='access'?'Готово':'Отмена'}}</button>
          <button v-if="mode!=='access'||site.can('files.share')" class="primary" :class="{danger:mode==='purge'}" :disabled="busy">{{mode==='access'?'Предоставить доступ':mode==='create'?'Создать':titles[mode]}}</button>
        </div>
      </form>
    </dialog>
  </div>
</template>
