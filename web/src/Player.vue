<script setup lang="ts">
import {computed,ref,watch,watchEffect,onUnmounted} from 'vue'
import {Bookmark,ChevronLeft,ChevronRight,Feather,FlipHorizontal2,Pause,Rotate3D,UserRound} from 'lucide-vue-next'
import {Wardrobe,type Look,type Part} from './model'
import Day from './Day.vue'

const DEFAULT_PITCH=8, MIN_PITCH=-35, MAX_PITCH=45
const props=defineProps<{look:Look,part:Part}>()
const angle=ref(0),pitch=ref(DEFAULT_PITCH),spin=ref(false)
const canvas=ref<HTMLCanvasElement>()
const emptyCopy={
  skin:{icon:UserRound,title:'Скин не задан',hint:'Загрузите PNG или привяжите Microsoft'},
  cape:{icon:Bookmark,title:'Плащ не задан',hint:'PNG 2:1 (от 64 × 32 до 1024 × 512)'},
  wings:{icon:Feather,title:'Элитры не заданы',hint:'Загрузите PNG размером 64 × 32'},
} as const
const hasVisual=computed(()=>{
  if(props.look.skin)return true
  if(props.part==='cape')return !!props.look.cape
  if(props.part==='wings')return !!props.look.wings
  return false
})
watch(()=>props.part,p=>{angle.value=p==='skin'?0:164;pitch.value=DEFAULT_PITCH;spin.value=false},{immediate:true})
watchEffect(()=>{
  if(!canvas.value)return
  Wardrobe.draw(canvas.value,props.look,angle.value,props.part,pitch.value)
})
let lastFrame=0,id=0,pointerX=0,pointerY=0
function cycle(time:number){
  angle.value-=Math.min(time-lastFrame,32)*.042
  lastFrame=time
  id=requestAnimationFrame(cycle)
}
watch(spin,on=>{
  if(on){lastFrame=performance.now();id=requestAnimationFrame(cycle)}
  else cancelAnimationFrame(id)
})
onUnmounted(()=>cancelAnimationFrame(id))
function turn(degrees:number){
  if(!hasVisual.value)return
  spin.value=false
  angle.value-=degrees
}
function tilt(degrees:number){
  if(!hasVisual.value)return
  spin.value=false
  pitch.value=Math.max(MIN_PITCH,Math.min(MAX_PITCH,pitch.value+degrees))
}
function start(e:PointerEvent){
  if(!hasVisual.value||!e.isPrimary||e.button!==0)return
  spin.value=false
  canvas.value?.setPointerCapture(e.pointerId)
  pointerX=e.clientX
  pointerY=e.clientY
}
function move(e:PointerEvent){
  if(!canvas.value?.hasPointerCapture(e.pointerId))return
  turn((e.clientX-pointerX)*.9)
  tilt((e.clientY-pointerY)*.45)
  pointerX=e.clientX
  pointerY=e.clientY
}
function resetView(){
  if(!hasVisual.value)return
  spin.value=false
  angle.value=props.part==='skin'?0:164
  pitch.value=DEFAULT_PITCH
}
</script>
<template>
  <div class="stage">
    <Day/>
    <canvas v-show="hasVisual" id="figure" ref="canvas" width="720" height="800" tabindex="0" aria-label="Модель игрока. Перетащите для поворота и наклона или используйте стрелки"
      @pointerdown="start" @pointermove="move" @dblclick="resetView"
      @keydown.left.prevent="turn(-15)" @keydown.right.prevent="turn(15)"
      @keydown.up.prevent="tilt(-10)" @keydown.down.prevent="tilt(10)"/>
    <div v-if="!hasVisual" class="stage-empty" role="status">
      <component :is="emptyCopy[part].icon" :size="48" aria-hidden="true"/>
      <strong>{{emptyCopy[part].title}}</strong>
      <span>{{emptyCopy[part].hint}}</span>
    </div>
    <div v-if="hasVisual" class="spin" role="group" aria-label="Поворот модели">
      <button class="icon" type="button" aria-label="Повернуть влево" title="Повернуть влево" @click="turn(-30)"><ChevronLeft :size="18" aria-hidden="true"/></button>
      <button class="icon" type="button" aria-label="Развернуть" title="Развернуть" @click="turn(180)"><FlipHorizontal2 :size="18" aria-hidden="true"/></button>
      <button class="icon" type="button" :aria-pressed="spin" aria-label="Автоповорот" title="Автоповорот" @click="spin=!spin"><component :is="spin?Pause:Rotate3D" :size="18" aria-hidden="true"/></button>
      <button class="icon" type="button" aria-label="Повернуть вправо" title="Повернуть вправо" @click="turn(30)"><ChevronRight :size="18" aria-hidden="true"/></button>
    </div>
  </div>
</template>
