<script setup lang="ts">
import {ref,watch,watchEffect,onUnmounted} from 'vue'
import {ChevronLeft, ChevronRight, Rotate3D, Pause, FlipHorizontal2} from 'lucide-vue-next'
import {Wardrobe,type Look,type Part} from './model'
import Day from './Day.vue'

const props=defineProps<{look:Look,part:Part}>()
const angle=ref(22),spin=ref(false)
const canvas=ref<HTMLCanvasElement>()
watch(()=>props.part,p=>{angle.value=p==='skin'?22:164;spin.value=false},{immediate:true})
watchEffect(()=>{ if(canvas.value)Wardrobe.draw(canvas.value,props.look,angle.value,props.part) })
let last=0,id=0
function cycle(time:number){
  angle.value+=(time-last)*.042
  last=time
  id=requestAnimationFrame(cycle)
}
watch(spin,on=>{
  if(on){last=performance.now();id=requestAnimationFrame(cycle)}
  else cancelAnimationFrame(id)
})
onUnmounted(()=>cancelAnimationFrame(id))
function start(e:PointerEvent){
  spin.value=false
  canvas.value?.setPointerCapture(e.pointerId)
  last=e.clientX
}
function move(e:PointerEvent){
  if(!canvas.value?.hasPointerCapture(e.pointerId))return
  angle.value+=(e.clientX-last)*.9
  last=e.clientX
}
</script>
<template>
  <div class="stage">
    <Day/>
    <canvas id="figure" ref="canvas" width="720" height="800" tabindex="0" aria-label="Модель игрока. Вращайте мышью или стрелками"
      @pointerdown="start" @pointermove="move" @keydown.left.prevent="angle-=15" @keydown.right.prevent="angle+=15"/>
    <div class="spin">
      <button class="icon" aria-label="Повернуть влево" @click="angle-=30"><ChevronLeft/></button>
      <button class="icon" aria-label="Развернуть" title="Развернуть" @click="angle+=180"><FlipHorizontal2 :size="21"/></button>
      <button class="icon" :aria-pressed="spin" aria-label="Автоповорот" title="Автоповорот" @click="spin=!spin"><component :is="spin?Pause:Rotate3D" :size="21"/></button>
      <button class="icon" aria-label="Повернуть вправо" @click="angle+=30"><ChevronRight/></button>
    </div>
  </div>
</template>
