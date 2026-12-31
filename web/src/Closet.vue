<script setup lang="ts">
import {computed,nextTick,onMounted,onUnmounted,ref,watch} from 'vue'
import {Shirt,Bookmark,Feather,Upload,Check,Download,Ban,Undo2,UserRound,RefreshCw,History} from 'lucide-vue-next'
import Player from './Player.vue'
import Preview from './Preview.vue'
import EntityPicker from './EntityPicker.vue'
import {isValidCapeDimensions,Wardrobe,type Look,type Part,type Custom} from './model'
import {useSite} from './store'
import {errorText,get,lookImage,type SkinHistoryItem,type SkinHistoryPage} from './api'

type Entry={label:string,choice:Custom|null,detail?:string}

const HISTORY_PAGE_SIZE=12
const props=withDefaults(defineProps<{compact?:boolean}>(),{compact:false})
const emit=defineEmits<{'update:look':[look:Look],'update:part':[part:Part]}>()
const site=useSite()
const user=site.account
const look=ref({...user.look})
const customThin=ref(site.user?.look.thin??(user.look.skin?.kind==='custom'?user.look.thin:false))
const parts={skin:['Скины',Shirt],cape:['Плащи',Bookmark],wings:['Элитры',Feather]} as const
const emptyLabels:Record<Part,string>={skin:'Скин не задан',cape:'Плащ не задан',wings:'Элитры не заданы'}
const noneLabels:Record<Part,string>={skin:'Не задан',cape:'Без плаща',wings:'Без элитр'}
const part=ref<Part>('skin')
const error=ref(''), over=ref(false)
const pending=ref(false), reading=ref(false)

const historyItems=ref<SkinHistoryItem[]>([])
const historyCursor=ref<string|null>(null)
const historyLoading=ref(false)
const historyError=ref('')
const historyPendingId=ref<string|null>(null)
const historyBitmaps=new Map<string,Custom>()
const historyThumbErrors=ref<Record<string,boolean>>({})
const historyCanvases=new Map<string,HTMLCanvasElement>()
const selectedHistoryId=ref<string|null>(null)
let historyReqSeq=0
let historyPickSeq=0
let disposed=false

const officialChoice=computed(()=>user.files[part.value].find(choice=>choice.kind==='official')??null)
const officialSkinChoice=computed(()=>user.files.skin.find(choice=>choice.kind==='official')??null)
const officialThin=computed(()=>Boolean(site.user?.officialLook?.thin))
const choices=computed<Entry[]>(()=>{
  const list:Entry[]=[]
  const official=officialChoice.value
  if(official){
    list.push({label:official.name,choice:official,detail:'Лицензия Microsoft'})
  }else{
    list.push({label:noneLabels[part.value],choice:null})
  }
  for(const choice of user.files[part.value]){
    if(choice.kind==='official')continue
    list.push({label:choice.name,choice,detail:'Загруженный PNG'})
  }
  return list
})
const selected=computed<Entry>(()=>{
  if(part.value==='skin'&&selectedHistoryId.value&&look.value.skin?.kind==='custom'){
    const entry=historyBitmaps.get(selectedHistoryId.value)
    if(entry&&look.value.skin===entry){
      return {label:entry.name,choice:entry,detail:'Из истории'}
    }
  }
  return choices.value.find(c=>c.choice===look.value[part.value])
    ??choices.value[0]
    ??{label:emptyLabels[part.value],choice:null}
})
const isCustomSkin=computed(()=>look.value.skin?.kind==='custom')
const isOfficialSkin=computed(()=>look.value.skin?.kind==='official')
const skinPicker=ref('')
const skinOptions=computed(()=>choices.value.map(({label,detail},index)=>({
  value:String(index),
  label,
  detail,
})))
const height=computed(()=>part.value==='skin'?64:32)
const sizeHint=computed(()=>part.value==='cape'?'PNG 2:1 от 64 × 32 до 1024 × 512, до 1 МБ':'64 × '+height.value+', до 1 МБ')
const resetLabel=computed(()=>officialChoice.value?'К лицензии':'Сбросить')
const canReset=computed(()=>{
  const base=officialChoice.value
  if(look.value[part.value]!==base)return true
  if(part.value==='skin'){
    const baseThin=base?officialThin.value:false
    return look.value.thin!==baseThin
  }
  return false
})
let version=0
watch(look,value=>{
  if(props.compact)emit('update:look',{...value})
},{deep:true,immediate:true})
watch(part,value=>{
  error.value='';version++;reading.value=false
  if(props.compact)emit('update:part',value)
},{immediate:true})
watch([selected,choices,part],()=>{
  if(part.value!=='skin'){skinPicker.value='';return}
  const index=choices.value.indexOf(selected.value)
  skinPicker.value=index>=0?String(index):''
},{immediate:true})
watch(()=>user.look,saved=>{
  look.value={...saved}
  customThin.value=site.user?.look.thin??(saved.skin?.kind==='custom'?saved.thin:false)
  selectedHistoryId.value=null
})
watch(()=>site.user?.id,()=>{
  clearHistoryState()
  if(site.online&&site.user)void loadHistory(true)
})
onMounted(()=>{
  if(site.online&&site.user?.linked)void site.refreshLook()
  if(site.online&&site.user)void loadHistory(true)
})
onUnmounted(()=>{
  disposed=true
  version++
  historyReqSeq++
  historyPickSeq++
  clearHistoryState()
})

function isBitmapReferenced(image:ImageBitmap){
  if(site.account.look.skin?.image===image||look.value.skin?.image===image)return true
  return site.account.files.skin.some(choice=>choice.image===image)
}
function closeHistoryBitmap(id:string){
  const entry=historyBitmaps.get(id)
  if(!entry)return
  historyBitmaps.delete(id)
  if(!isBitmapReferenced(entry.image)){
    entry.image.close()
  }
}
function clearHistoryState(){
  for(const id of Array.from(historyBitmaps.keys()))closeHistoryBitmap(id)
  historyItems.value=[]
  historyCursor.value=null
  historyError.value=''
  historyPendingId.value=null
  historyThumbErrors.value={}
  selectedHistoryId.value=null
  historyCanvases.clear()
}
function setHistoryCanvas(id:string,el:unknown){
  if(el instanceof HTMLCanvasElement){
    historyCanvases.set(id,el)
    drawHistoryThumb(id)
  }else{
    historyCanvases.delete(id)
  }
}
function drawHistoryThumb(id:string){
  const canvas=historyCanvases.get(id)
  const entry=historyBitmaps.get(id)
  if(!canvas||!entry)return
  Wardrobe.tile(canvas,{skin:entry,cape:null,wings:null,thin:false},'skin')
}
async function ensureHistoryBitmap(item:SkinHistoryItem):Promise<Custom>{
  const cached=historyBitmaps.get(item.id)
  if(cached)return cached
  const image=await lookImage(item.url)
  if(disposed){
    image.close()
    throw new Error('Закрыто')
  }
  const existing=historyBitmaps.get(item.id)
  if(existing){
    image.close()
    return existing
  }
  const entry:Custom={name:'Скин из истории',image,source:item.url,kind:'custom'}
  historyBitmaps.set(item.id,entry)
  return entry
}
async function loadHistoryThumbs(items:SkinHistoryItem[],seq:number){
  await Promise.allSettled(items.map(async item=>{
    try{
      await ensureHistoryBitmap(item)
      if(disposed||seq!==historyReqSeq)return
      if(historyThumbErrors.value[item.id]){
        const next={...historyThumbErrors.value}
        delete next[item.id]
        historyThumbErrors.value=next
      }
      await nextTick()
      drawHistoryThumb(item.id)
    }catch{
      if(disposed||seq!==historyReqSeq)return
      historyThumbErrors.value={...historyThumbErrors.value,[item.id]:true}
    }
  }))
}
async function loadHistory(reset=false){
  if(!site.online||!site.user)return
  if(!reset&&(historyLoading.value||!historyCursor.value))return
  const seq=++historyReqSeq
  const userId=site.user.id
  const cursor=reset?null:historyCursor.value
  historyLoading.value=true
  historyError.value=''
  try{
    const qs=new URLSearchParams({limit:String(HISTORY_PAGE_SIZE)})
    if(cursor)qs.set('before',cursor)
    const page=await get<SkinHistoryPage>('/api/look/history?'+qs.toString())
    if(disposed||seq!==historyReqSeq||site.user?.id!==userId)return
    if(reset){
      const keep=new Set(page.items.map(item=>item.id))
      for(const id of Array.from(historyBitmaps.keys())){
        if(!keep.has(id))closeHistoryBitmap(id)
      }
      historyItems.value=page.items
      historyThumbErrors.value={}
    }else{
      const seen=new Set(historyItems.value.map(item=>item.id))
      historyItems.value=historyItems.value.concat(page.items.filter(item=>!seen.has(item.id)))
    }
    historyCursor.value=page.nextCursor
    void loadHistoryThumbs(page.items,seq)
  }catch(cause){
    if(disposed||seq!==historyReqSeq||site.user?.id!==userId)return
    historyError.value=errorText(cause)
  }finally{
    if(!disposed&&seq===historyReqSeq)historyLoading.value=false
  }
}
async function pickHistory(item:SkinHistoryItem){
  if(pending.value||site.lookLoading)return
  const token=++historyPickSeq
  error.value=''
  historyPendingId.value=item.id
  try{
    const entry=await ensureHistoryBitmap(item)
    if(disposed||token!==historyPickSeq)return
    selectedHistoryId.value=item.id
    customThin.value=item.thin
    look.value.skin=entry
    look.value.thin=item.thin
    await nextTick()
    drawHistoryThumb(item.id)
  }catch(cause){
    if(!disposed&&token===historyPickSeq)error.value=errorText(cause)
  }finally{
    if(!disposed&&token===historyPickSeq)historyPendingId.value=null
  }
}
function formatHistoryDate(iso:string){
  const ts=Date.parse(iso)
  if(!Number.isFinite(ts))return ''
  return new Date(ts).toLocaleString('ru',{dateStyle:'short',timeStyle:'short'})
}

function applyChoice(targetPart:Part,choice:Custom|null){
  if(targetPart==='skin')selectedHistoryId.value=null
  look.value[targetPart]=choice
  if(targetPart==='skin'){
    look.value.thin=choice?.kind==='custom'
      ?customThin.value
      :(choice?.kind==='official'?officialThin.value:false)
  }
}
function setCustomThin(value:boolean){
  customThin.value=value
  if(isCustomSkin.value)look.value.thin=value
}
function pickSkin(value:string){
  const entry=choices.value[Number(value)]
  if(part.value==='skin'&&entry)applyChoice('skin',entry.choice)
}
function resetPart(){
  applyChoice(part.value,officialChoice.value)
  if(part.value==='skin'&&!officialSkinChoice.value)customThin.value=false
}
function cancel(){
  historyPickSeq++
  historyPendingId.value=null
  selectedHistoryId.value=null
  look.value={...user.look}
  customThin.value=site.user?.look.thin??(user.look.skin?.kind==='custom'?user.look.thin:false)
  error.value=''
}
async function refreshOfficial(){
  if(site.lookRefreshing||pending.value)return
  error.value=''
  const updated=await site.refreshLook()
  site.note(updated?'Образ из Microsoft обновлен':'Изменений в образе Microsoft нет')
}
async function load(file?:File){
  over.value=false
  if(!file||pending.value||site.lookLoading)return
  const token=++version
  error.value=''
  reading.value=true
  try{
    if(file.size>1024*1024)throw Error('Размер файла превышает 1 МБ.')
    const data=new DataView(await file.slice(0,24).arrayBuffer())
    if(data.byteLength<24||data.getUint32(0)!==0x89504e47||data.getUint32(4)!==0x0d0a1a0a)throw Error('Выберите текстуру PNG.')
    const width=data.getUint32(16),texHeight=data.getUint32(20)
    if(part.value==='cape'){
      if(!isValidCapeDimensions(width,texHeight))throw Error('Нужен PNG 2:1 от 64 × 32 до 1024 × 512 пикселей.')
    }else if(width!==64||texHeight!==height.value){
      throw Error('Нужен PNG размером 64 × '+height.value+' пикселей.')
    }
    const image=await createImageBitmap(file)
    if(token!==version){image.close();return}
    const choice:Custom={name:file.name.replace(/\.png$/i,''),image,kind:'custom'}
    user.files[part.value].push(choice)
    applyChoice(part.value,choice)
  }catch(e){if(token===version)error.value=e instanceof Error?e.message:'Ошибка чтения PNG.'}
  finally{if(token===version)reading.value=false}
}
function select(e:Event){
  const input=e.target as HTMLInputElement
  load(input.files?.[0])
  input.value=''
}
function download(){
  const image=Wardrobe.texture(look.value,part.value)
  if(!image)return
  const canvas=document.createElement('canvas')
  canvas.width=image.width
  canvas.height=image.height
  canvas.getContext('2d')!.drawImage(image,0,0)
  const link=document.createElement('a')
  link.download=selected.value.label+'.png'
  link.href=canvas.toDataURL()
  link.click()
}
async function save(){
  if(pending.value||reading.value||site.lookLoading||site.lookError)return
  const draft={
    ...look.value,
    thin:look.value.skin?.kind==='custom'?customThin.value:look.value.thin
  }
  if(!site.online){
    user.look={...draft}
    site.note('Образ сохранен в этой вкладке')
    return
  }
  error.value=''
  pending.value=true
  try{
    await site.saveLook(draft)
    selectedHistoryId.value=null
    site.note('Образ сохранен')
    void loadHistory(true)
  }catch(cause){error.value=errorText(cause)}
  finally{pending.value=false}
}
</script>
<template>
  <div class="closet" :class="{'closet-compact':compact}">
    <Player v-if="!compact" :look="look" :part="part"/>
    <section class="grid gap-5 min-w-0">
      <div v-if="site.lookLoading||site.lookError" class="online-notice" role="status">
        <p>{{site.lookError||'Загружаем сохраненный образ…'}}</p>
        <button v-if="site.lookError" class="secondary" @click="site.restoreLook()">Повторить загрузку</button>
      </div>
      <fieldset class="closet-fields grid min-w-0" :disabled="pending||site.lookLoading" aria-label="Настройка образа">
      <div class="tabs" role="group" aria-label="Тип текстуры">
        <button v-for="([label,icon],k) in parts" :key="k" :class="{active:part===k}" :aria-pressed="part===k" :data-action="'part-'+k" @click="part=k">
          <component :is="icon" :size="17" aria-hidden="true"/>{{label}}
        </button>
      </div>
      <div v-if="part==='skin'&&skinOptions.length>1" class="skin-search">
        <label for="closet-skin">Поиск скина</label>
        <EntityPicker id="closet-skin" v-model="skinPicker" :options="skinOptions" @change="pickSkin"/>
      </div>
      <div class="closet-selection">
        <h3>{{selected.label}}</h3>
        <div class="closet-selection-actions">
          <button v-if="site.online&&site.user?.linked" type="button" class="subtle" :disabled="site.lookRefreshing" @click="refreshOfficial">
            <RefreshCw :size="15" :class="{'animate-spin':site.lookRefreshing}" aria-hidden="true"/>Обновить из Microsoft
          </button>
          <button v-if="selected.choice" type="button" class="secondary" @click="download"><Download :size="16" aria-hidden="true"/>Скачать PNG</button>
        </div>
      </div>
      <div class="gallery" role="group" :aria-label="parts[part][0]">
        <button v-for="({label,choice},i) in choices" :key="i" :class="{picked:choice===look[part]}" :title="label" :aria-pressed="choice===look[part]" @click="applyChoice(part,choice)">
          <Check v-if="choice===look[part]" class="mark" :size="15" aria-hidden="true"/>
          <component :is="part==='skin'?UserRound:Ban" v-if="choice===null" class="blank" :size="36" aria-hidden="true"/>
          <Preview v-else :part="part" :look="{...look,[part]:choice,thin:part==='skin'?(choice.kind==='official'?officialThin:customThin):look.thin}"/>
          <span class="truncate w-full">{{label}}</span>
        </button>
      </div>
      <div v-if="part==='skin'">
        <div v-if="isCustomSkin" class="options" role="group" aria-label="Модель рук">
          <button type="button" :class="{active:!look.thin}" :aria-pressed="!look.thin" @click="setCustomThin(false)">Обычные руки</button>
          <button type="button" :class="{active:look.thin}" :aria-pressed="look.thin" @click="setCustomThin(true)">Тонкие руки</button>
        </div>
        <p v-else-if="isOfficialSkin" class="hint">Модель рук определяется лицензионным скином ({{look.thin?'тонкие':'обычные'}}).</p>
        <p v-else class="hint">{{site.online&&site.user?.linked?'Лицензионный скин еще не загружен. Можно загрузить свой PNG или повторить обновление.':'Загрузите скин PNG или привяжите Microsoft в настройках.'}}</p>
      </div>
      <p v-else class="hint">{{part==='cape'?'Плащ виден, когда элитры сняты.':'Текстура применяется к надетым элитрам. Сам предмет нужно получить в игре.'}}</p>
      <div>
        <label class="upload" :class="{over}" @dragover.prevent="over=true" @dragleave="over=false" @drop.prevent="load($event.dataTransfer?.files[0])">
          <Upload :size="20" aria-hidden="true"/><span>Выберите PNG или перетащите сюда<span class="hint">{{sizeHint}}</span></span>
          <input type="file" accept=".png,image/png" aria-label="Загрузить PNG" @change="select">
        </label>
        <span class="error" role="alert">{{error}}</span>
      </div>
      <section v-if="site.online&&part==='skin'" class="skin-history" aria-labelledby="skin-history-title">
        <div class="skin-history-head">
          <h4 id="skin-history-title"><History :size="15" aria-hidden="true"/>История скинов</h4>
          <span v-if="historyItems.length" class="hint">{{historyItems.length}}{{historyCursor?'+':''}} сохр.</span>
        </div>
        <div v-if="historyError" class="skin-history-status" role="alert">
          <span class="error">{{historyError}}</span>
          <button type="button" class="subtle" :disabled="historyLoading" @click="loadHistory(true)">Повторить</button>
        </div>
        <p v-else-if="historyLoading&&!historyItems.length" class="hint" role="status">Загружаем историю скинов…</p>
        <p v-else-if="!historyItems.length" class="hint">Сохраненные пользовательские скины появятся здесь после первого сохранения.</p>
        <div v-if="historyItems.length" class="skin-history-grid" role="group" aria-label="История пользовательских скинов">
          <button
            v-for="item in historyItems"
            :key="item.id"
            type="button"
            class="skin-history-item"
            :class="{picked:selectedHistoryId===item.id,active:item.active&&selectedHistoryId!==item.id}"
            :aria-pressed="selectedHistoryId===item.id"
            :disabled="historyPendingId===item.id"
            :title="formatHistoryDate(item.lastUsedAt)"
            @click="pickHistory(item)"
          >
            <Check v-if="selectedHistoryId===item.id" class="mark" :size="14" aria-hidden="true"/>
            <span class="skin-history-thumb">
              <UserRound v-if="historyThumbErrors[item.id]" :size="20" aria-hidden="true"/>
              <canvas v-else :ref="el=>setHistoryCanvas(item.id,el)" width="8" height="8" aria-hidden="true"/>
            </span>
            <span class="skin-history-meta">{{item.thin?'Тонкие':'Обычные'}}</span>
            <span v-if="selectedHistoryId===item.id" class="skin-history-badge">Выбран</span>
            <span v-else-if="item.active" class="skin-history-badge is-active">Текущий</span>
          </button>
        </div>
        <div v-if="historyCursor" class="skin-history-more">
          <button type="button" class="secondary" :disabled="historyLoading" @click="loadHistory(false)">
            {{historyLoading?'Загружаем…':'Показать еще'}}
          </button>
        </div>
      </section>
      <div class="actions">
        <button type="button" class="subtle mr-auto" :disabled="!canReset" @click="resetPart"><Undo2 :size="16" aria-hidden="true"/>{{resetLabel}}</button>
        <button type="button" class="secondary" @click="cancel">Отмена</button>
        <button type="button" class="primary" data-action="save" :disabled="reading||!!site.lookError" @click="save">{{pending?'Сохраняем…':'Сохранить'}}</button>
      </div>
      </fieldset>
    </section>
  </div>
</template>
