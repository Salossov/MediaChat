<script setup lang="ts">
import {ref,watch,onBeforeUnmount,onMounted,computed} from 'vue'
import {caption,clamp,type Clip,type Asset} from './cut'

const p=defineProps<{assets:Asset[],items:Clip[],selected:string,playing:boolean,head:number,width:number,height:number}>()
const emit=defineEmits<{move:[x:number,y:number],begin:[],error:[message:string]}>()
const canvas=ref<HTMLCanvasElement>()
const media=new Map<string,HTMLVideoElement|HTMLImageElement>()
const active=computed(()=>p.items.filter(c=>p.head>=c.at && p.head<c.at+c.duration))
const movable=computed(()=>!p.playing&&active.value.find(item=>item.id===p.selected&&item.lane!=='audio'))
let drag:{x:number,y:number,ox:number,oy:number}|undefined

function release(el:HTMLVideoElement|HTMLImageElement){
  if(el instanceof HTMLVideoElement){el.pause();el.removeAttribute('src');el.load()}
  el.onload=null
}
function sync(){
  const needed=new Set(active.value.map(c=>c.id))
  for(const [id,el] of media)if(!needed.has(id)){release(el);media.delete(id)}
  for(const c of active.value){
    const src=p.assets.find(a=>a.id===c.source)
    if(!src)continue
    let el=media.get(c.id)
    if(!el){
      if(src.kind==='image'){el=new Image();el.onload=paint}
      else{
        el=document.createElement('video');el.playsInline=true;el.preload='auto'
        el.onseeked=paint;el.onloadeddata=paint
      }
      el.src=src.url
      media.set(c.id,el)
    }
    if(el instanceof HTMLVideoElement){
      const target=clamp(c.start+(p.head-c.at)*c.speed,0,Math.max(0,src.duration-.001))
      if(Math.abs(el.currentTime-target)>(p.playing?.12:.0005))el.currentTime=target
      el.volume=c.volume;el.muted=c.volume===0;el.playbackRate=c.speed
      if(p.playing&&el.paused)void el.play().catch(e=>{if(e.name!=='AbortError')emit('error','Не удалось запустить воспроизведение. Нажмите «Пуск» еще раз.')})
      else if(!p.playing&&!el.paused)el.pause()
    }
  }
  paint()
}
function paint(){
  const ctx=canvas.value?.getContext('2d')
  if(!ctx)return
  const w=p.width,h=p.height
  ctx.fillStyle='#000';ctx.fillRect(0,0,w,h)
  for(const c of active.value){
    if(c.lane==='text'){caption(ctx,c);continue}
    const el=media.get(c.id)
    if(!el||c.lane==='audio')continue
    const a=el instanceof HTMLVideoElement?el.videoWidth:el.naturalWidth
    const b=el instanceof HTMLVideoElement?el.videoHeight:el.naturalHeight
    if(!a||!b||(el instanceof HTMLVideoElement&&el.readyState<2))continue
    const rotated=c.rotation%180!==0
    const scale=(c.fill?Math.max:Math.min)(w/(rotated?b:a),h/(rotated?a:b))*c.zoom
    ctx.save()
    ctx.translate((c.x+.5)*w,(c.y+.5)*h)
    ctx.scale(c.flip?-1:1,1);ctx.rotate(c.rotation*Math.PI/180)
    ctx.filter='brightness('+c.brightness+') contrast('+c.contrast+') saturate('+c.saturation+')'
    ctx.drawImage(el,-a*scale/2,-b*scale/2,a*scale,b*scale)
    ctx.restore()
  }
}
function begin(e:PointerEvent){
  const c=movable.value
  if(!c||e.button!==0)return
  canvas.value?.setPointerCapture(e.pointerId)
  drag={x:e.clientX,y:e.clientY,ox:c.x,oy:c.y}
  emit('begin')
}
function move(e:PointerEvent){
  if(!drag||!canvas.value?.hasPointerCapture(e.pointerId))return
  const r=canvas.value.getBoundingClientRect()
  emit('move',clamp(drag.ox+(e.clientX-drag.x)/r.width,-.5,.5),clamp(drag.oy+(e.clientY-drag.y)/r.height,-.5,.5))
}
watch(()=>[p.items,p.head,p.playing,p.width,p.height],sync,{deep:true,flush:'post'})
onMounted(sync)
onBeforeUnmount(()=>{for(const el of media.values())release(el);media.clear()})
</script>
<template>
  <canvas ref="canvas" class="cut-monitor" :width="width" :height="height" :style="{aspectRatio:width+'/'+height}"
    role="img" aria-label="Предпросмотр монтажа" :data-movable="!!movable" @pointerdown="begin" @pointermove="move" @lostpointercapture="drag=undefined"/>
</template>
