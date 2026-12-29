<script setup lang="ts">
import {ref,shallowRef,computed,watch,onMounted,onUnmounted} from 'vue'
import {Sticker,Plus,Type,Music2,Layers,Play,Pause,SkipBack,SkipForward,FolderOpen,Upload,Download,CloudUpload,LoaderCircle,RotateCw,FlipHorizontal2,Undo2,ChevronLeft,ChevronRight,Clapperboard,Save,FolderClock,X,SlidersHorizontal,ImagePlus,Maximize2,Menu,Scissors,Images} from 'lucide-vue-next'
import {useSite} from './store'
import {uploadFile,errorText,get,editorFile,type FileItem} from './api'
import {renderProject} from './render'
import {clamp,time,round,newClip,defaults,inspect,renderData,type Asset,type Clip,type Lane} from './cut'
import MovieMonitor from './MovieMonitor.vue'
import CutTracks from './CutTracks.vue'
import Converter from './Converter.vue'
import './cut.css'
const props=defineProps<{source?:File}>()
const emit=defineEmits<{saved:[id:string]}>()
const site=useSite()
const quick=ref(!!props.source?.type.startsWith('image/'))
const quickFile=shallowRef<File|undefined>(quick.value?props.source:undefined)
const input=ref<HTMLInputElement>(),disk=ref<HTMLDialogElement>(),delivery=ref<HTMLDialogElement>()
const diskFiles=ref<FileItem[]>([]),diskSearch=ref('')
const matchingFiles=computed(()=>diskFiles.value.filter(f=>f.name.toLowerCase().includes(diskSearch.value.toLowerCase())))
const assets=shallowRef<Asset[]>([])
const items=ref<Clip[]>([])
const selected=ref(''),head=ref(0),playing=ref(false)
const name=ref('Новый проект'),ratio=ref('16:9'),resolution=ref(720),fps=ref(30)
const busy=ref(''),error=ref(''),saved=ref(''),rendered=shallowRef<File>(),download=ref('')
const controls=ref<'main'|'color'>('main')
const sheet=ref<'bin'|'properties'|'menu'|''>('')
const soundInput=ref<HTMLInputElement>()
function toggleSheet(next:typeof sheet.value){
  pause()
  sheet.value=sheet.value===next?'':next
}
function mobileText(){
  add()
  sheet.value='properties'
  requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('.cut-inspector textarea')?.focus())
}
const duration=computed(()=>round(Math.max(0,...items.value.map(c=>c.at+c.duration))))
const width=computed(()=>ratio.value==='16:9'?resolution.value*16/9:resolution.value)
const height=computed(()=>ratio.value==='9:16'?resolution.value*16/9:resolution.value)
const selectedClip=computed(()=>items.value.find(i=>i.id===selected.value))
const source=(c:Clip)=>assets.value.find(a=>a.id===c.source)
const visual=(c:Clip)=>c.lane==='video'||c.lane==='layer'
const hasPicture=computed(()=>items.value.some(visual))
const ordered=computed(()=>items.value.slice().sort((a,b)=>['video','layer','text','audio'].indexOf(a.lane)-['video','layer','text','audio'].indexOf(b.lane)||a.at-b.at))
const splittable=computed(()=>{const c=selectedClip.value;return !!c&&head.value>=c.at+.04&&head.value<=c.at+c.duration-.04})
const history=ref<string[]>([]),future=ref<string[]>([])
let frame=0,controller=new AbortController()
function pause(){playing.value=false;cancelAnimationFrame(frame)}
function seek(t:number){pause();head.value=round(clamp(t,0,duration.value))}
function play(){
  if(playing.value){pause();return}
  if(!duration.value)return
  if(head.value>=duration.value-.005)head.value=0
  const origin=performance.now()-head.value*1000
  playing.value=true
  function loop(now:number){
    if(!playing.value)return
    const t=(now-origin)/1000
    if(t>=duration.value){pause();head.value=duration.value;return}
    head.value=t;frame=requestAnimationFrame(loop)
  }
  frame=requestAnimationFrame(loop)
}
function invalidate(){
  if(download.value)URL.revokeObjectURL(download.value)
  download.value='';rendered.value=undefined;saved.value=''
}
watch([items,fps,ratio,resolution,name],invalidate,{deep:true})
watch(duration,d=>{if(head.value>d)seek(d)})
watch(quick,()=>{pause();sheet.value=''})
const snapshot=()=>JSON.stringify({items:items.value,selected:selected.value,head:head.value})
function remember(){
  pause()
  const before=snapshot()
  if(history.value.at(-1)!==before)history.value.push(before)
  if(history.value.length>80)history.value.shift()
  future.value=[]
}
function undo(redo=false){
  const from=redo?future:history,to=redo?history:future
  const state=from.value.pop()
  if(!state)return
  pause();to.value.push(snapshot())
  const parsed=JSON.parse(state)
  items.value=parsed.items;selected.value=parsed.selected;head.value=parsed.head
}
function select(id:string){selected.value=id;controls.value='main'}
function edit(id:string,patch:Partial<Clip>){
  const c=items.value.find(i=>i.id===id)
  if(c)Object.assign(c,patch)
}
function change(patch:Partial<Clip>){remember();edit(selected.value,patch)}
function add(a?:Asset,lane:Lane=a?.kind==='audio'?'audio':a?'video':'text',at?:number){
  if((a?.kind==='audio'&&lane!=='audio')||(a&&a.kind!=='audio'&&!['video','layer'].includes(lane)))return
  const pos=at??(lane==='video'?Math.max(0,...items.value.filter(i=>i.lane==='video').map(i=>i.at+i.duration)):head.value)
  if(pos>=1800){error.value='Максимальная длина проекта 30 минут.';return}
  sheet.value=''
  remember()
  const clip=newClip(lane,round(pos),a)
  clip.duration=Math.min(clip.duration,1800-clip.at)
  if(lane==='text'&&duration.value>pos)clip.duration=Math.min(clip.duration,duration.value-pos)
  items.value.push(clip);select(clip.id);seek(clip.at)
}
function drop(id:string,lane:Lane,t:number){
  const asset=assets.value.find(a=>a.id===id)
  if(asset)add(asset,lane,t)
}
function split(){
  const c=selectedClip.value
  if(!c||!splittable.value)return
  remember()
  const left=round(head.value-c.at)
  const right={...c,id:crypto.randomUUID(),at:round(head.value),start:round(c.start+left*c.speed),duration:round(c.duration-left)}
  c.duration=left;items.value.push(right);select(right.id)
}
function duplicate(){
  const c=selectedClip.value
  if(!c||c.at+2*c.duration>1800)return
  remember()
  const next={...c,id:crypto.randomUUID(),at:round(c.at+c.duration)}
  items.value.push(next);select(next.id);seek(next.at)
}
function remove(){
  if(!selectedClip.value)return
  remember();items.value=items.value.filter(c=>c.id!==selected.value);select('')
}
function speed(c:Clip,value:number){
  change({duration:round(Math.max(.04,Math.min(1800-c.at,c.duration*c.speed/value))),speed:value});seek(c.at)
}
function numeric(c:Clip,key:'at'|'start'|'duration',e:Event){
  const field=e.target as HTMLInputElement
  const value=Number(field.value)
  const a=source(c)
  const length=!a||a.kind==='image'?1800:a.duration
  if(key==='at')change({at:round(clamp(value,0,1800-c.duration))})
  if(key==='start')change({start:round(clamp(value,0,Math.max(0,length-c.duration*c.speed)))})
  if(key==='duration')change({duration:round(clamp(value,.04,Math.min(1800-c.at,(length-c.start)/c.speed)))})
  field.value=String(c[key]);seek(c.at)
}
async function load(files:File[],auto=true){
  if(!files.length||busy.value)return
  pause();error.value='';controller=new AbortController()
  for(const file of files){
    if(controller.signal.aborted)break
    busy.value='Импорт · '+file.name
    try{
      const a=await inspect(file,controller.signal)
      assets.value=[...assets.value,a]
      if(auto)add(a)
    }catch(e){if(!controller.signal.aborted)error.value=file.name+' · '+errorText(e)}
  }
  busy.value=''
}
function incoming(e:Event){
  const el=e.target as HTMLInputElement
  void load(Array.from(el.files??[]));el.value=''
}
async function showDisk(){
  pause();diskSearch.value='';error.value=''
  try{
    const data=await get<{files:FileItem[]}>('/api/drive')
    diskFiles.value=data.files.filter(f=>!(f as FileItem&{trashedAt?:string}).trashedAt&&/^(video|image|audio)\//.test(f.mime))
    disk.value?.showModal()
  }catch(e){error.value=errorText(e)}
}
async function fromDisk(f:FileItem){
  disk.value?.close()
  try{await load([await editorFile(f)])}catch(e){error.value=errorText(e)}
}
async function render(){
  if(!hasPicture.value||busy.value)return
  error.value='';pause();invalidate()
  controller=new AbortController()
  busy.value='Подготовка дорожек'
  try{
    const job=await renderData(ordered.value,assets.value,width.value,height.value,fps.value)
    const result=await renderProject(job,msg=>busy.value=msg,controller.signal)
    const filename=(name.value.trim().replace(/[^\p{L}\p{N} _.-]/gu,'_')||'Монтаж')+'.mp4'
    rendered.value=new File([result],filename,{type:'video/mp4'})
    download.value=URL.createObjectURL(result)
  }catch(e){if(!controller.signal.aborted)error.value=errorText(e)}
  finally{busy.value=''}
}
async function saveCopy(){
  if(!rendered.value||busy.value)return
  busy.value='Сохранение на диск'
  try{const item=await uploadFile(rendered.value);saved.value=item.id;emit('saved',item.id)}
  catch(e){error.value=errorText(e)}
  finally{busy.value=''}
}
function sticker(file?:File){pause();quickFile.value=file;quick.value=true;delivery.value?.close()}
const localKey=()=>site.user?.id||'offline'
async function localDraft(open:boolean){
  if(busy.value)return
  pause();error.value=''
  controller=new AbortController()
  const key=localKey()
  busy.value=open?'Открытие проекта':'Сохранение проекта'
  try{
    const db=await new Promise<IDBDatabase>((resolve,reject)=>{
      const r=indexedDB.open('mediachat-edit',1)
      r.onupgradeneeded=()=>r.result.createObjectStore('drafts')
      r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)
    })
    const tx=db.transaction('drafts',open?'readonly':'readwrite')
    const store=tx.objectStore('drafts')
    const req=open?store.get(key):store.put({name:name.value,ratio:ratio.value,fps:fps.value,resolution:resolution.value,clips:JSON.stringify(items.value),assets:assets.value.map(a=>({id:a.id,file:a.file}))},key)
    db.close()
    await new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)})
    if(!open){site.note('Проект сохранен в этом браузере');return}
    const data=req.result
    if(!data)throw Error('В этом браузере пока нет сохраненного проекта.')
    const next:Asset[]=[]
    try{
      for(const a of data.assets)next.push({...await inspect(a.file,controller.signal),id:a.id})
    }catch(e){for(const a of next)URL.revokeObjectURL(a.url);throw e}
    for(const a of assets.value)URL.revokeObjectURL(a.url)
    assets.value=next;items.value=JSON.parse(data.clips)
    name.value=data.name;ratio.value=data.ratio;fps.value=data.fps;resolution.value=data.resolution
    select(items.value[0]?.id??'');seek(0);history.value=[];future.value=[]
  }catch(e){error.value=errorText(e)}
  finally{busy.value=''}
}
function keys(e:KeyboardEvent){
  if(e.key==='Escape'&&sheet.value){sheet.value='';return}
  if(quick.value||busy.value||delivery.value?.open||disk.value?.open||(e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]'))return
  const ctrl=e.ctrlKey||e.metaKey
  if(ctrl&&e.code==='KeyZ')undo(e.shiftKey)
  else if(ctrl&&e.code==='KeyD')duplicate()
  else if(ctrl&&e.code==='KeyS')void localDraft(false)
  else if(e.code==='Space')play()
  else if(e.code==='KeyS'&&!ctrl)split()
  else if(e.key==='Delete')remove()
  else if(e.key==='ArrowRight'||e.key==='ArrowLeft')seek(head.value+(e.key==='ArrowLeft'?-1:1)/fps.value)
  else return
  e.preventDefault()
}
function paste(e:ClipboardEvent){if(!quick.value&&e.clipboardData?.files.length){e.preventDefault();void load(Array.from(e.clipboardData.files))}}
onMounted(()=>{window.addEventListener('keydown',keys);window.addEventListener('paste',paste);if(props.source&&!quick.value)void load([props.source])})
onUnmounted(()=>{pause();controller.abort();invalidate();for(const a of assets.value)URL.revokeObjectURL(a.url);window.removeEventListener('keydown',keys);window.removeEventListener('paste',paste)})
const adjustments={brightness:'Яркость',contrast:'Контраст',saturation:'Насыщенность'}
</script>
<template>
  <div class="cut-title" :class="{'cut-menu-open':sheet==='menu'}">
    <button v-if="!quick" class="cut-mobile-only" aria-label="Меню редактора" :aria-expanded="sheet==='menu'" @click="toggleSheet('menu')"><X v-if="sheet==='menu'"/><Menu v-else/></button>
    <div class="cut-modes">
      <button :aria-pressed="!quick" data-action="movie-mode" @click="quick=false"><Clapperboard/>Монтаж</button>
      <button :aria-pressed="quick" data-action="sticker-mode" @click="quick=true"><Sticker/>Стикеры и эмодзи</button>
    </div>
    <template v-if="!quick">
      <input v-model="name" aria-label="Название проекта" maxlength="70" class="cut-project">
      <button title="Открыть последний проект в браузере" :disabled="!!busy" @click="localDraft(true)"><FolderClock/></button>
      <button title="Сохранить проект в браузере (Ctrl+S)" :disabled="!!busy||!items.length" @click="localDraft(false)"><Save/></button>
      <button class="cut-export" :disabled="!!busy||!hasPicture" @click="pause();error='';delivery?.showModal()"><Upload/>Экспорт</button>
    </template>
  </div>
  <Converter v-if="quick" :source="quickFile" @saved="emit('saved',$event)"/>
  <div v-else class="cut" :data-sheet="sheet" @dragover.prevent @drop.prevent="load(Array.from($event.dataTransfer?.files??[]))">
    <div v-if="sheet" class="cut-shade" @click="sheet=''"></div>
    <aside class="cut-bin">
      <div class="cut-bar"><strong>Медиатека</strong><small>{{assets.length}}</small><div class="cut-flex"/>
        <button title="Добавить текст" @click="add()"><Type/></button>
        <button v-if="site.user" title="Добавить с диска MediaChat" @click="showDisk"><FolderOpen/></button>
        <button class="cut-mobile-only" title="Закрыть медиатеку" @click="sheet=''"><X/></button>
      </div>
      <input hidden ref="input" type="file" multiple aria-label="Медиа для монтажа" accept=".mp4,.mov,.webm,.mkv,.avi,.m4v,.png,.jpg,.jpeg,.webp,.avif,.mp3,.wav,.m4a,.ogg,.flac,.aac" @change="incoming">
      <div class="cut-library">
        <button class="cut-import" :disabled="!!busy" @click="input?.click()"><Plus/>Импорт медиа</button>
        <p v-if="!assets.length" class="cut-empty-list">Перетащите видео, фото или звук в редактор.</p>
        <article v-for="a in assets" :key="a.id" draggable="true" @dragstart="$event.dataTransfer?.setData('asset',a.id)" :title="a.file.name">
          <button class="cut-thumb" aria-label="Добавить на дорожку" @click="add(a)">
            <img v-if="a.thumbs.length" :src="a.thumbs[0]" draggable="false"><Music2 v-else/>
            <small v-if="a.kind!=='image'">{{time(a.duration).slice(0,5)}}</small><Plus/>
          </button>
          <div><span>{{a.file.name}}</span><button v-if="a.kind!=='audio'" title="Наложить поверх видео" @click="add(a,'layer')"><Layers/></button></div>
        </article>
      </div>
    </aside>
    <section class="cut-player">
      <div class="cut-bar"><strong>Просмотр</strong><div class="cut-flex"/>
        <select v-model="ratio" aria-label="Соотношение сторон"><option>16:9</option><option>9:16</option><option>1:1</option></select>
        <button title="На весь экран" @click="($event.currentTarget as HTMLElement).closest('.cut-player')?.requestFullscreen()"><Maximize2/></button>
      </div>
      <div class="cut-stage">
        <MovieMonitor v-if="items.length" :items="ordered" :selected="selected" :assets="assets" :width="width" :height="height"
          :head="Math.max(0,Math.min(head,duration-.001))" :playing="playing" @begin="remember" @move="(x,y)=>edit(selected,{x,y})" @error="error=$event"/>
        <button v-else class="cut-empty-stage" @click="input?.click()"><ImagePlus/><strong>Добавьте первый клип</strong><span>Выбрать файлы на компьютере</span></button>
        <div v-if="busy&&!delivery?.open" class="cut-busy" role="status"><LoaderCircle class="animate-spin"/>{{busy}}<button title="Отменить" @click="controller.abort()"><X/></button></div>
      </div>
      <div class="cut-playback">
        <output>{{time(head)}}</output>
        <button title="К началу" @click="seek(0)"><SkipBack/></button>
        <button title="Предыдущий кадр" @click="seek(head-1/fps)"><ChevronLeft/></button>
        <button :title="playing?'Пауза':'Пуск'" class="cut-play" :disabled="!duration" @click="play"><Pause v-if="playing"/><Play v-else/></button>
        <button title="Следующий кадр" @click="seek(head+1/fps)"><ChevronRight/></button>
        <button title="К концу" @click="seek(duration)"><SkipForward/></button>
        <output>{{time(duration)}}</output>
      </div>
    </section>
    <aside class="cut-inspector">
      <div class="cut-bar"><SlidersHorizontal/><strong>{{selectedClip?'Свойства':'Проект'}}</strong><div class="cut-flex"/>
        <button v-if="selectedClip" class="cut-deselect" title="Параметры проекта" @click="select('')"><Clapperboard/></button>
        <button class="cut-mobile-only" title="Закрыть свойства" @click="sheet=''"><X/></button>
      </div>
      <div class="cut-fields" v-if="selectedClip" :key="selected">
        <div class="cut-asset-name">{{source(selectedClip)?.file.name||'Текстовый слой'}}</div>
        <div v-if="visual(selectedClip)" class="cut-modes">
          <button :aria-pressed="controls==='main'" @click="controls='main'">Клип</button>
          <button :aria-pressed="controls==='color'" @click="controls='color'">Цвет</button>
        </div>
        <template v-if="controls==='color'&&visual(selectedClip)">
          <label v-for="(label,k) in adjustments" :key="k">{{label}}<output>{{Math.round(selectedClip[k]*100)}}%</output>
            <input type="range" min="0" max="2" step=".01" v-model.number="selectedClip[k]" @pointerdown="remember" @keydown="remember">
          </label>
          <button @click="change({brightness:1,saturation:1,contrast:1})"><Undo2/>Сбросить цвет</button>
        </template>
        <template v-else>
          <template v-if="selectedClip.lane==='text'">
            <textarea v-model="selectedClip.text" maxlength="300" aria-label="Текст титра" @focus="remember"/>
            <label>Цвет текста<input type="color" v-model="selectedClip.color" @pointerdown="remember"></label>
            <label>Размер шрифта<output>{{selectedClip.font}}%</output><input type="range" min="2" max="32" v-model.number="selectedClip.font" @pointerdown="remember" @keydown="remember"></label>
          </template>
          <template v-if="visual(selectedClip)">
            <div class="cut-transform">
              <button :aria-pressed="selectedClip.fill" @click="change({fill:!selectedClip.fill})">{{selectedClip.fill?'Заполнение':'Вписать'}}</button>
              <button title="Повернуть" @click="change({rotation:(selectedClip.rotation+90)%360})"><RotateCw/></button>
              <button title="Отразить" :aria-pressed="selectedClip.flip" @click="change({flip:!selectedClip.flip})"><FlipHorizontal2/></button>
              <button title="Сбросить кадр" @click="change({...defaults})"><Undo2/></button>
            </div>
            <label>Масштаб<output>{{Math.round(selectedClip.zoom*100)}}%</output><input type="range" min=".1" max="3" step=".01" v-model.number="selectedClip.zoom" @pointerdown="remember" @keydown="remember"></label>
          </template>
          <template v-if="source(selectedClip)?.kind==='video'">
            <label>Скорость<select :value="selectedClip.speed" @change="speed(selectedClip,Number(($event.target as HTMLSelectElement).value))">
              <option v-for="v in [.5,.75,1,1.25,1.5,2]" :value="v">{{v}}×</option></select></label>
          </template>
          <label v-if="['video','audio'].includes(source(selectedClip)?.kind||'')">Громкость<output>{{Math.round(selectedClip.volume*100)}}%</output><input type="range" min="0" max="1" step=".01" v-model.number="selectedClip.volume" @pointerdown="remember" @keydown="remember"></label>
          <div class="cut-positions">
            <label>Позиция, с<input type="number" step=".01" min="0" :value="selectedClip.at" @change="numeric(selectedClip,'at',$event)"></label>
            <label>Длина, с<input type="number" step=".01" min=".04" :value="selectedClip.duration" @change="numeric(selectedClip,'duration',$event)"></label>
          </div>
          <label v-if="['video','audio'].includes(source(selectedClip)?.kind||'')">Отступ в исходнике, с<input type="number" min="0" step=".01" :value="selectedClip.start" @change="numeric(selectedClip,'start',$event)"></label>
        </template>
      </div>
      <div class="cut-fields" v-else>
        <label>Разрешение<select v-model="resolution"><option v-for="v in [360,540,720,1080]" :value="v">{{v}}p</option></select></label>
        <label>Частота<select v-model="fps"><option v-for="v in [24,25,30,50,60]" :value="v">{{v}} к/с</option></select></label>
        <label>Размер кадра<output>{{width}} × {{height}}</output></label>
        <label>Контейнер<output>MP4</output></label>
        <label>Видео / звук<output>H.264 / AAC</output></label>
        <button class="cut-import" @click="add()"><Type/>Добавить текст</button>
      </div>
    </aside>
    <CutTracks :items="items" :assets="assets" :head="head" :duration="duration" :selected="selected" :playing="playing"
      :undoable="!!history.length" :redoable="!!future.length" :splittable="splittable"
      @select="select" @seek="seek" @begin="remember" @edit="edit" @drop="drop" @split="split" @remove="remove" @duplicate="duplicate" @undo="undo()" @redo="undo(true)"/>
    <div class="cut-dock" role="toolbar" aria-label="Инструменты монтажа">
      <button @click="toggleSheet('bin')"><Images/>Медиа</button>
      <button @click="soundInput?.click()"><Music2/>Звук</button>
      <button @click="mobileText"><Type/>Текст</button>
      <button :disabled="!splittable" @click="split"><Scissors/>Разрезать</button>
      <button @click="toggleSheet('properties')"><SlidersHorizontal/>Свойства</button>
      <input ref="soundInput" hidden type="file" accept=".mp3,.wav,.m4a,.ogg,.flac,.aac" multiple @change="incoming">
    </div>
    <div v-if="error&&!delivery?.open" class="cut-warning" role="alert">{{error}}<button @click="error=''"><X/></button></div>
    <dialog ref="disk" class="cut-dialog">
      <div class="cut-bar"><strong>Диск MediaChat</strong><div class="cut-flex"/><button title="Закрыть" @click="disk?.close()"><X/></button></div>
      <input v-model="diskSearch" placeholder="Поиск по имени">
      <p v-if="!matchingFiles.length">Доступных медиафайлов нет.</p>
      <button class="cut-file" v-for="f in matchingFiles" @click="fromDisk(f)"><Plus/>{{f.name}}</button>
    </dialog>
    <dialog @close="delivery?.querySelector('video')?.pause()" ref="delivery" class="cut-dialog" @cancel="busy&&$event.preventDefault()">
      <div class="cut-bar"><strong>Экспорт видео</strong><div class="cut-flex"/><button title="Закрыть" :disabled="!!busy" @click="delivery?.close()"><X/></button></div>
      <div class="cut-fields">
        <label>Разрешение<select v-model="resolution" :disabled="!!busy"><option v-for="v in [360,540,720,1080]" :value="v">{{v}}p</option></select></label>
        <label>Частота<select v-model="fps" :disabled="!!busy"><option v-for="v in [24,25,30,50,60]" :value="v">{{v}} к/с</option></select></label>
        <p>{{width}} × {{height}} · {{time(duration)}} · MP4 · H.264 / AAC</p>
        <small>Монтаж выполняется в браузере. На диск попадет только сохраненная копия.</small>
        <p v-if="error" role="alert" class="error">{{error}}</p>
        <template v-if="busy"><span role="status">{{busy}}</span><button v-if="!rendered" @click="controller.abort()">Остановить экспорт</button></template>
        <template v-else-if="rendered">
          <video :src="download" controls playsinline preload="metadata"/>
          <a class="cut-export" :href="download" :download="rendered.name"><Download/>Скачать MP4 · {{(rendered.size/1048576).toFixed(2)}} МиБ</a>
          <button v-if="site.can('files.upload')" :disabled="!!saved" @click="saveCopy"><CloudUpload/>{{saved?'Копия сохранена':'Сохранить копию на диске'}}</button>
          <button @click="sticker(rendered)"><Sticker/>Открыть в редакторе стикеров</button>
        </template>
        <button v-else class="cut-export" @click="render">Создать MP4</button>
      </div>
    </dialog>
  </div>
</template>
