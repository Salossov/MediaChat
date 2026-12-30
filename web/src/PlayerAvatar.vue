<script setup lang="ts">
import {computed, onMounted, ref, watch} from 'vue'

const props=withDefaults(defineProps<{name:string,skinUrl?:string|null,size?:number}>(),{skinUrl:null,size:24})
const canvas=ref<HTMLCanvasElement>()
const ready=ref(false)
const hue=computed(()=>{
  let hash=0
  for(const char of props.name)hash=(hash*31+char.charCodeAt(0))|0
  return ((hash%360)+360)%360
})
const initial=computed(()=>props.name.trim().slice(0,1).toLocaleUpperCase()||'?')
let token=0

function draw(){
  const current=++token
  ready.value=false
  if(!props.skinUrl||typeof window==='undefined')return
  let url:URL
  try{url=new URL(props.skinUrl,window.location.origin)}catch{return}
  if(url.origin!==window.location.origin)return
  const img=new Image()
  img.onload=()=>{
    if(current!==token)return
    const el=canvas.value
    const ctx=el?.getContext('2d')
    if(!ctx)return
    ctx.imageSmoothingEnabled=false
    ctx.clearRect(0,0,8,8)
    ctx.drawImage(img,8,8,8,8,0,0,8,8)
    if(img.width>=64&&img.height>=32)ctx.drawImage(img,40,8,8,8,0,0,8,8)
    ready.value=true
  }
  img.onerror=()=>{if(current===token)ready.value=false}
  img.src=url.href
}

onMounted(draw)
watch(()=>props.skinUrl,draw)
</script>

<template>
  <span class="player-avatar" :style="{width:`${size}px`,height:`${size}px`,backgroundColor:`hsl(${hue} 42% 34%)`}" aria-hidden="true">
    <canvas v-show="ready" ref="canvas" width="8" height="8" />
    <span v-if="!ready">{{initial}}</span>
  </span>
</template>

<style scoped>
.player-avatar{display:inline-grid;flex:0 0 auto;place-items:center;overflow:hidden;border:1px solid color-mix(in srgb,var(--line),transparent 25%);border-radius:5px;color:#fff;font-size:12px;font-weight:700;line-height:1}
.player-avatar canvas{display:block;width:100%;height:100%;image-rendering:pixelated}
</style>
