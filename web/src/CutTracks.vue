<script setup lang="ts">
import {computed,ref,onMounted,onUnmounted,watch} from 'vue'
import {Film,Layers,Type,Music2,ZoomIn,ZoomOut,Magnet,Copy,Scissors,Trash2,Undo2,Redo2,GripHorizontal} from 'lucide-vue-next'
import {clamp,round,time,type Clip,type Asset,type Lane} from './cut'
const p=defineProps<{items:Clip[],assets:Asset[],head:number,duration:number,selected:string,playing:boolean,undoable:boolean,redoable:boolean,splittable:boolean}>()
const emit=defineEmits<{seek:[t:number],select:[id:string],begin:[],edit:[id:string,props:Partial<Clip>],split:[],duplicate:[],remove:[],undo:[],redo:[],drop:[id:string,lane:Lane,at:number]}>()
const tracks={text:['Текст',Type],layer:['Слой',Layers],video:['Видео',Film],audio:['Звук',Music2]} as const
const viewport=ref<HTMLDivElement>(),strip=ref<HTMLDivElement>()
const width=ref(800),zoom=ref(1),snap=ref(true)
const span=computed(()=>Math.max(p.duration*1.04,8))
const labelWidth=computed(()=>width.value<610?46:90)
const px=computed(()=>Math.max(1,width.value-labelWidth.value)*zoom.value/span.value)
const tick=computed(()=>[.1,.2,.5,1,2,5,10,15,30,60,120,300,600].find(t=>t*px.value>70)??600)
const source=(c:Clip)=>p.assets.find(a=>a.id===c.source)
const observer=new ResizeObserver(([e])=>width.value=e.contentRect.width)
onMounted(()=>observer.observe(viewport.value!))
onUnmounted(()=>observer.disconnect())
watch(()=>p.head,t=>{
  const v=viewport.value
  if(!v||drag)return
  if(t*px.value>v.scrollLeft+width.value-labelWidth.value-8||t*px.value<v.scrollLeft)v.scrollLeft=Math.max(0,t*px.value-40)
})
let drag:{mode:string,clip:Clip,x:number,scale:number,moved:boolean}|undefined
let pointer:number|undefined
function locate(x:number){return round(clamp((x-strip.value!.getBoundingClientRect().left)/px.value,0,1800))}
function start(e:PointerEvent,c?:Clip,mode='move'){
  if(e.button!==0||pointer!==undefined||(e.pointerType==='touch'&&mode==='move'))return
  const el=e.currentTarget as HTMLElement
  pointer=e.pointerId
  el.setPointerCapture(e.pointerId)
  if(!c){emit('seek',locate(e.clientX));return}
  drag={mode,clip:{...c},x:e.clientX,scale:px.value,moved:false}
  emit('select',c.id)
  emit('seek',clamp(locate(e.clientX),c.at,c.at+c.duration-.001))
}
function move(e:PointerEvent){
  if(pointer!==e.pointerId||!(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId))return
  if(!drag){emit('seek',locate(e.clientX));return}
  const {mode,clip:c,x,scale}=drag
  if(!drag.moved){
    if(Math.abs(e.clientX-x)<2)return
    drag.moved=true;emit('begin')
  }
  const delta=(e.clientX-x)/scale
  const end=c.at+c.duration
  const peers=p.items.filter(i=>i.lane===c.lane&&i.id!==c.id)
  const points=[0,...p.items.filter(i=>i.id!==c.id).flatMap(i=>[i.at,i.at+i.duration])]
  const align=(v:number)=>snap.value?points.find(n=>Math.abs(n-v)*scale<6)??v:v
  const a=source(c)
  const bounded=!!a&&a.kind!=='image'
  if(mode==='left'){
    const at=round(clamp(align(c.at+delta),Math.max(0,bounded?c.at-c.start/c.speed:0),end-.04))
    emit('edit',c.id,{at,start:bounded?round(Math.max(0,c.start+(at-c.at)*c.speed)):0,duration:round(end-at)})
  }else if(mode==='right'){
    const max=bounded?(a!.duration-c.start)/c.speed:1800-c.at
    emit('edit',c.id,{duration:round(clamp(align(end+delta)-c.at,.04,Math.min(max,1800-c.at)))})
  }else{
    let at=align(c.at+delta)
    if(at===c.at+delta)at=align(at+c.duration)-c.duration
    if(snap.value)for(const peer of peers)if(Math.abs(peer.at+peer.duration-at)*scale<6)at=peer.at+peer.duration
    emit('edit',c.id,{at:round(clamp(at,0,1800-c.duration))})
  }
}
function stop(e:PointerEvent){
  if(e.pointerId!==pointer)return
  drag=undefined
  pointer=undefined
}
function tap(e:MouseEvent,c?:Clip){
  const keyboard=e.detail===0
  if(!keyboard&&(e as PointerEvent).pointerType!=='touch')return
  if(!c){if(!keyboard)emit('seek',locate(e.clientX));return}
  emit('select',c.id)
  emit('seek',keyboard?c.at:clamp(locate(e.clientX),c.at,c.at+c.duration-.001))
}
function dropAsset(e:DragEvent,lane:Lane){
  const id=e.dataTransfer?.getData('asset')
  if(!id)return
  e.preventDefault()
  e.stopPropagation()
  emit('drop',id,lane,locate(e.clientX))
}
function scrollTrack(e:KeyboardEvent,direction:number){
  e.preventDefault()
  viewport.value?.scrollBy({left:direction*(e.shiftKey?160:40)})
}
function tiles(c:Clip){
  const a=source(c)
  if(!a?.thumbs.length)return []
  const n=Math.max(1,Math.min(100,Math.ceil(c.duration*px.value/76)))
  return Array.from({length:n},(_,i)=>a.thumbs[a.duration>0?Math.min(a.thumbs.length-1,Math.floor((c.start+c.duration*c.speed*i/n)/a.duration*a.thumbs.length)):0])
}
</script>
<template>
  <section class="cut-timeline" aria-label="Шкала времени">
    <div class="cut-commands">
      <button title="Отменить (Ctrl+Z)" :disabled="!undoable" @click="emit('undo')"><Undo2/></button>
      <button title="Повторить (Ctrl+Shift+Z)" :disabled="!redoable" @click="emit('redo')"><Redo2/></button><i/>
      <button class="cut-split" title="Разрезать по курсору (S)" :disabled="!splittable" @click="emit('split')"><Scissors/><span>Разрезать</span></button>
      <button title="Дублировать" :disabled="!selected" @click="emit('duplicate')"><Copy/></button>
      <button title="Удалить с дорожки" :disabled="!selected" @click="emit('remove')"><Trash2/></button>
      <div class="cut-flex"/>
      <button title="Привязка к границам" :aria-pressed="snap" @click="snap=!snap"><Magnet/></button><i/>
      <button title="Уменьшить шкалу" :disabled="zoom<=1" @click="zoom=Math.max(1,zoom/2)"><ZoomOut/></button>
      <button class="cut-scale" title="Вписать проект в окно" @click="zoom=1">{{zoom}}×</button>
      <button title="Увеличить шкалу" :disabled="zoom>=128" @click="zoom*=2"><ZoomIn/></button>
    </div>
    <div class="cut-scroll" ref="viewport" tabindex="0" role="group" aria-label="Дорожки монтажа"
      @keydown.left.self.stop="scrollTrack($event,-1)" @keydown.right.self.stop="scrollTrack($event,1)">
      <div class="cut-track-labels"><small>{{time(head)}}</small><div v-for="([label,icon],lane) in tracks" :key="lane" :title="label"><component :is="icon"/><span>{{label}}</span></div></div>
      <div class="cut-lines" ref="strip" :style="{width:span*px+'px'}" @pointerdown="start($event)" @pointermove="move" @lostpointercapture="stop" @click="tap($event)">
        <div class="cut-ticks" :style="{backgroundSize:tick*px/5+'px 5px'}">
          <small v-for="i in Math.ceil(span/tick)" :key="i" :style="{left:(i-1)*tick*px+'px'}">{{time((i-1)*tick).slice(0,tick<1?8:5)}}</small>
        </div>
        <div v-for="(_,lane) in tracks" :key="lane" class="cut-line" :data-track="lane"
          @dragover.prevent @drop="dropAsset($event,lane)">
          <button v-for="c in items.filter(i=>i.lane===lane)" :key="c.id" class="cut-clip" :aria-pressed="selected===c.id"
            :title="(lane==='text'?c.text:source(c)?.file.name)+' · '+time(c.duration)"
            :style="{left:c.at*px+'px',width:Math.max(5,c.duration*px)+'px'}"
            @click.stop="tap($event,c)" @pointerdown.stop="start($event,c)" @pointermove.stop="move">
            <div v-if="lane==='video'||lane==='layer'" class="cut-strip"><img v-for="(url,k) in tiles(c)" :key="k" :src="url" alt="" draggable="false"></div>
            <svg v-if="lane==='audio'" viewBox="0 0 640 40" preserveAspectRatio="none" class="wave"><path :d="source(c)?.wave" stroke="currentColor" fill="none"/></svg>
            <span>{{lane==='text'?c.text:source(c)?.file.name}}</span>
            <b class="cut-trim cut-trim-start" title="Обрезать начало" @pointerdown.stop="start($event,c,'left')" @pointermove.stop="move" @click.stop/>
            <b class="cut-trim cut-trim-end" title="Обрезать конец" @pointerdown.stop="start($event,c,'right')" @pointermove.stop="move" @click.stop/>
            <b v-if="selected===c.id&&c.duration*px>=48" class="cut-clip-grip" title="Переместить клип" @pointerdown.stop="start($event,c,'grip')" @pointermove.stop="move" @click.stop><GripHorizontal/></b>
          </button>
        </div>
        <div class="cut-head" :style="{left:head*px+'px'}"/>
      </div>
    </div>
  </section>
</template>
