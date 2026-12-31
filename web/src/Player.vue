<script setup lang="ts">
import {computed,onMounted,onUnmounted,ref,watch,watchEffect} from 'vue'
import {Bookmark,ChevronLeft,ChevronRight,Feather,FlipHorizontal2,Pause,Rotate3D,UserRound} from 'lucide-vue-next'
import {Wardrobe,type Look,type Part} from './model'
import Day from './Day.vue'

const DEFAULT_PITCH=8, MIN_PITCH=-35, MAX_PITCH=45, DRAG_THRESHOLD=8
const MAX_HEAD_YAW=32, MAX_HEAD_PITCH=20, HEAD_EPS=0.05
const props=withDefaults(defineProps<{look:Look,part:Part,showThemeToggle?:boolean,followPointer?:boolean}>(),{showThemeToggle:true,followPointer:false})
const angle=ref(0),pitch=ref(DEFAULT_PITCH),spin=ref(false)
const stage=ref<HTMLDivElement>()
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
const hasSkin=computed(()=>!!props.look.skin)

let headYaw=0,headPitch=0,targetHeadYaw=0,targetHeadPitch=0
let headRafId=0,lastHeadFrame=0
let lastPointerX:number|null=null,lastPointerY:number|null=null
let finePointer=false,reducedMotion=false
let hoverMedia:MediaQueryList|null=null,motionMedia:MediaQueryList|null=null
let trackingListenersOn=false

function drawScene(){
  if(!canvas.value)return
  Wardrobe.draw(
    canvas.value,
    props.look,
    angle.value,
    props.part,
    pitch.value,
    Math.abs(headYaw)>1e-3||Math.abs(headPitch)>1e-3?{yaw:headYaw,pitch:headPitch}:undefined,
  )
}

function clamp(value:number,min:number,max:number){
  return Math.max(min,Math.min(max,value))
}

function wrapDeg(deg:number){
  return ((deg%360)+540)%360-180
}

function stopHeadRaf(){
  if(headRafId){
    cancelAnimationFrame(headRafId)
    headRafId=0
  }
}

function resetHeadImmediate(){
  stopHeadRaf()
  headYaw=0
  headPitch=0
  targetHeadYaw=0
  targetHeadPitch=0
  drawScene()
}

function headStep(time:number){
  headRafId=0
  const dt=lastHeadFrame?Math.min(time-lastHeadFrame,64):16
  lastHeadFrame=time
  const alpha=1-Math.exp(-dt*0.012)
  headYaw+=(targetHeadYaw-headYaw)*alpha
  headPitch+=(targetHeadPitch-headPitch)*alpha
  const done=Math.abs(targetHeadYaw-headYaw)<HEAD_EPS&&Math.abs(targetHeadPitch-headPitch)<HEAD_EPS
  if(done){
    headYaw=targetHeadYaw
    headPitch=targetHeadPitch
  }
  drawScene()
  if(!done){
    headRafId=requestAnimationFrame(headStep)
  }else{
    lastHeadFrame=0
  }
}

function setHeadTarget(yaw:number,tilt:number){
  targetHeadYaw=yaw
  targetHeadPitch=tilt
  if(reducedMotion){
    if(headYaw!==0||headPitch!==0){
      headYaw=0
      headPitch=0
      drawScene()
    }
    stopHeadRaf()
    return
  }
  if(Math.abs(targetHeadYaw-headYaw)<HEAD_EPS&&Math.abs(targetHeadPitch-headPitch)<HEAD_EPS){
    if(headYaw!==targetHeadYaw||headPitch!==targetHeadPitch){
      headYaw=targetHeadYaw
      headPitch=targetHeadPitch
      drawScene()
    }
    stopHeadRaf()
    return
  }
  if(!headRafId){
    lastHeadFrame=performance.now()
    headRafId=requestAnimationFrame(headStep)
  }
}

function canTrack(){
  return props.followPointer&&finePointer&&!reducedMotion&&hasSkin.value&&props.part==='skin'&&!spin.value&&activePointerId===null
}

function pointInsideStage(clientX:number,clientY:number,target:EventTarget|null){
  const el=stage.value
  if(!el)return false
  if(target instanceof Node&&el.contains(target))return true
  const rect=el.getBoundingClientRect()
  return clientX>=rect.left&&clientX<=rect.right&&clientY>=rect.top&&clientY<=rect.bottom
}

function updateHeadFromPointer(clientX:number,clientY:number,target:EventTarget|null=null){
  if(!canTrack()||!canvas.value){
    setHeadTarget(0,0)
    return
  }
  if(pointInsideStage(clientX,clientY,target)){
    setHeadTarget(0,0)
    return
  }
  const rect=canvas.value.getBoundingClientRect()
  if(rect.width<=0||rect.height<=0){
    setHeadTarget(0,0)
    return
  }
  // Head center sits at y = -12 inside the 40-unit model height (20% from canvas top).
  const headX=rect.left+rect.width*0.5
  const headY=rect.top+rect.height*0.2
  const dx=clientX-headX
  const dy=clientY-headY
  const refDist=Math.max(260,Math.min(window.innerWidth,window.innerHeight)*0.45)
  const worldYaw=-Math.atan2(dx,refDist)*(180/Math.PI)
  const worldPitch=Math.atan2(dy,refDist)*(180/Math.PI)
  const bodyYaw=wrapDeg(angle.value)
  const facing=Math.cos((bodyYaw*Math.PI)/180)
  const weight=clamp((facing-0.15)/0.5,0,1)
  if(weight<=0){
    setHeadTarget(0,0)
    return
  }
  const relYaw=wrapDeg(worldYaw-bodyYaw)
  const relPitch=worldPitch-(pitch.value-DEFAULT_PITCH)*0.5
  setHeadTarget(
    clamp(relYaw,-MAX_HEAD_YAW,MAX_HEAD_YAW)*weight,
    clamp(relPitch,-MAX_HEAD_PITCH,MAX_HEAD_PITCH)*weight,
  )
}

function onWindowPointerMove(e:PointerEvent){
  if(e.pointerType==='touch')return
  lastPointerX=e.clientX
  lastPointerY=e.clientY
  updateHeadFromPointer(e.clientX,e.clientY,e.target)
}

function onPointerLeaveWindow(){
  lastPointerX=null
  lastPointerY=null
  setHeadTarget(0,0)
}

function syncTrackingListeners(){
  const active=props.followPointer&&finePointer&&!reducedMotion
  if(active===trackingListenersOn)return
  trackingListenersOn=active
  if(active){
    window.addEventListener('pointermove',onWindowPointerMove,{passive:true})
    window.addEventListener('blur',onPointerLeaveWindow)
    document.documentElement.addEventListener('pointerleave',onPointerLeaveWindow)
  }else{
    window.removeEventListener('pointermove',onWindowPointerMove)
    window.removeEventListener('blur',onPointerLeaveWindow)
    document.documentElement.removeEventListener('pointerleave',onPointerLeaveWindow)
    lastPointerX=null
    lastPointerY=null
    resetHeadImmediate()
  }
}

function syncMediaQueries(){
  finePointer=hoverMedia?hoverMedia.matches:false
  reducedMotion=motionMedia?motionMedia.matches:false
  syncTrackingListeners()
  if(!canTrack())resetHeadImmediate()
}

onMounted(()=>{
  if(typeof window==='undefined'||typeof window.matchMedia!=='function')return
  hoverMedia=window.matchMedia('(hover: hover) and (pointer: fine)')
  motionMedia=window.matchMedia('(prefers-reduced-motion: reduce)')
  hoverMedia.addEventListener('change',syncMediaQueries)
  motionMedia.addEventListener('change',syncMediaQueries)
  syncMediaQueries()
})

watch(()=>props.part,p=>{
  angle.value=p==='skin'?0:164
  pitch.value=DEFAULT_PITCH
  spin.value=false
  resetHeadImmediate()
},{immediate:true})

watch(()=>[props.followPointer,hasSkin.value],()=>{
  syncTrackingListeners()
  if(!canTrack())resetHeadImmediate()
  else if(lastPointerX!==null&&lastPointerY!==null)updateHeadFromPointer(lastPointerX,lastPointerY)
})

watch([angle,pitch],()=>{
  if(!canTrack()){
    if(headYaw!==0||headPitch!==0)setHeadTarget(0,0)
    return
  }
  if(lastPointerX!==null&&lastPointerY!==null)updateHeadFromPointer(lastPointerX,lastPointerY)
})

watchEffect(drawScene)

let lastFrame=0,id=0,startX=0,startY=0,pointerX=0,pointerY=0
let activePointerId:number|null=null
let dragMode:'none'|'pending'|'horizontal'|'free'='none'
function cycle(time:number){
  angle.value-=Math.min(time-lastFrame,32)*.042
  lastFrame=time
  id=requestAnimationFrame(cycle)
}
watch(spin,on=>{
  if(on){
    setHeadTarget(0,0)
    lastFrame=performance.now()
    id=requestAnimationFrame(cycle)
  }else{
    cancelAnimationFrame(id)
    if(lastPointerX!==null&&lastPointerY!==null&&canTrack())updateHeadFromPointer(lastPointerX,lastPointerY)
  }
})
onUnmounted(()=>{
  cancelAnimationFrame(id)
  stopHeadRaf()
  if(trackingListenersOn){
    window.removeEventListener('pointermove',onWindowPointerMove)
    window.removeEventListener('blur',onPointerLeaveWindow)
    document.documentElement.removeEventListener('pointerleave',onPointerLeaveWindow)
    trackingListenersOn=false
  }
  hoverMedia?.removeEventListener('change',syncMediaQueries)
  motionMedia?.removeEventListener('change',syncMediaQueries)
  hoverMedia=null
  motionMedia=null
})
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
  if(!hasVisual.value||!e.isPrimary)return
  if(e.pointerType!=='touch'&&e.button!==0)return
  activePointerId=e.pointerId
  startX=pointerX=e.clientX
  startY=pointerY=e.clientY
  if(e.pointerType==='touch'){
    dragMode='pending'
    return
  }
  dragMode='free'
  spin.value=false
  setHeadTarget(0,0)
  canvas.value?.setPointerCapture(e.pointerId)
}
function move(e:PointerEvent){
  if(activePointerId!==e.pointerId)return
  if(dragMode==='pending'){
    const dx=e.clientX-startX
    const dy=e.clientY-startY
    if(Math.hypot(dx,dy)<DRAG_THRESHOLD)return
    if(Math.abs(dx)>=Math.abs(dy)*1.15){
      dragMode='horizontal'
      spin.value=false
      canvas.value?.setPointerCapture(e.pointerId)
      pointerX=e.clientX
      pointerY=e.clientY
    }else{
      dragMode='none'
      activePointerId=null
      return
    }
  }
  if(dragMode==='none'||!canvas.value?.hasPointerCapture(e.pointerId))return
  turn((e.clientX-pointerX)*.9)
  if(dragMode==='free')tilt((e.clientY-pointerY)*.45)
  pointerX=e.clientX
  pointerY=e.clientY
}
function stop(e:PointerEvent){
  if(activePointerId!==e.pointerId)return
  if(canvas.value?.hasPointerCapture(e.pointerId))canvas.value.releasePointerCapture(e.pointerId)
  activePointerId=null
  dragMode='none'
}
function resetView(){
  if(!hasVisual.value)return
  spin.value=false
  angle.value=props.part==='skin'?0:164
  pitch.value=DEFAULT_PITCH
  resetHeadImmediate()
}
</script>
<template>
  <div ref="stage" class="stage">
    <Day v-if="showThemeToggle"/>
    <canvas v-show="hasVisual" id="figure" ref="canvas" width="720" height="800" tabindex="0" aria-label="Модель игрока. Перетащите для поворота и наклона или используйте стрелки"
      @pointerdown="start" @pointermove="move" @pointerup="stop" @pointercancel="stop" @lostpointercapture="stop" @dblclick="resetView"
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