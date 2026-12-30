<script setup lang="ts">
import {ref,watch,watchEffect,onUnmounted} from 'vue'
import {ChevronLeft, ChevronRight, Rotate3D, Pause, FlipHorizontal2} from 'lucide-vue-next'
import {Wardrobe,type Look,type Part} from './model'
import Day from './Day.vue'

const DEFAULT_PITCH=8, MIN_PITCH=-35, MAX_PITCH=45
const props=defineProps<{look:Look,part:Part}>()
const angle=ref(0),pitch=ref(DEFAULT_PITCH),spin=ref(false)
const canvas=ref<HTMLCanvasElement>()
watch(()=>props.part,p=>{angle.value=p==='skin'?0:164;pitch.value=DEFAULT_PITCH;spin.value=false},{immediate:true})
watchEffect(()=>{ if(canvas.value)Wardrobe.draw(canvas.value,props.look,angle.value,props.part,pitch.value) })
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
  spin.value=false
  angle.value-=degrees
}
function tilt(degrees:number){
  spin.value=false
  pitch.value=Math.max(MIN_PITCH,Math.min(MAX_PITCH,pitch.value+degrees))
}
function start(e:PointerEvent){
  if(!e.isPrimary||e.button!==0)return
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
  spin.value=false
  angle.value=props.part==='skin'?0:164
  pitch.value=DEFAULT_PITCH
}
</script>
<template>
  <div class="stage">
    <Day/>
    <canvas id="figure" ref="canvas" width="720" height="800" tabindex="0" aria-label="Модель игрока. Перетащите для поворота и наклона или используйте стрелки"
      @pointerdown="start" @pointermove="move" @dblclick="resetView"
      @keydown.left.prevent="turn(-15)" @keydown.right.prevent="turn(15)"
      @keydown.up.prevent="tilt(-10)" @keydown.down.prevent="tilt(10)"/>
    <div class="spin" role="group" aria-label="Поворот модели">
      <button class="icon" type="button" aria-label="Повернуть влево" title="Повернуть влево" @click="turn(-30)"><ChevronLeft :size="18" aria-hidden="true"/></button>
      <button class="icon" type="button" aria-label="Развернуть" title="Развернуть" @click="turn(180)"><FlipHorizontal2 :size="18" aria-hidden="true"/></button>
      <button class="icon" type="button" :aria-pressed="spin" aria-label="Автоповорот" title="Автоповорот" @click="spin=!spin"><component :is="spin?Pause:Rotate3D" :size="18" aria-hidden="true"/></button>
      <button class="icon" type="button" aria-label="Повернуть вправо" title="Повернуть вправо" @click="turn(30)"><ChevronRight :size="18" aria-hidden="true"/></button>
    </div>
  </div>
</template>
