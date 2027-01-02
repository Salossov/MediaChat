<script setup lang="ts">
import {computed, onMounted, ref, watch} from 'vue'
import {siteUrl} from './api'
import defaultFace from './default-player-face.png'

const props=withDefaults(defineProps<{
  name:string
  avatarUrl?:string|null
  skinUrl?:string|null
  size?:number
}>(),{
  avatarUrl:null,
  skinUrl:null,
  size:24,
})

const SKIN_PATH_RE=/\/api\/looks\/[^/]+\/skin(?:[?#]|$)/
const canvas=ref<HTMLCanvasElement>()
const ready=ref(false)
const loadedAvatar=ref<string|null>(null)

const safeAvatar=computed(()=>{
  if(!props.avatarUrl||typeof window==='undefined')return null
  const url=siteUrl(props.avatarUrl)
  if(!url||SKIN_PATH_RE.test(url))return null
  return url
})

const effectiveSkin=computed(()=>{
  if(props.skinUrl)return props.skinUrl
  if(props.avatarUrl&&SKIN_PATH_RE.test(props.avatarUrl))return props.avatarUrl
  return null
})

const showAvatarImg=computed(()=>Boolean(safeAvatar.value&&loadedAvatar.value===safeAvatar.value))

function avatarLoaded(event:Event){
  const image=event.currentTarget as HTMLImageElement
  if(image.src===safeAvatar.value)loadedAvatar.value=image.src
}

let token=0

function draw(){
  const current=++token
  ready.value=false
  const rawSkin=effectiveSkin.value
  if(!rawSkin||typeof window==='undefined')return
  let url:URL
  try{url=new URL(rawSkin,window.location.origin)}catch{return}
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

watch(safeAvatar,()=>{loadedAvatar.value=null})
onMounted(draw)
watch(effectiveSkin,draw)
</script>

<template>
  <span class="player-avatar" :style="{width:`${size}px`,height:`${size}px`}" aria-hidden="true">
    <img v-if="safeAvatar" :key="safeAvatar" :src="safeAvatar" alt="" loading="lazy" decoding="async"
      class="player-avatar-image" :class="{loaded:showAvatarImg}" @load="avatarLoaded">
    <canvas v-show="!showAvatarImg&&ready" ref="canvas" width="8" height="8" />
    <img v-if="!showAvatarImg&&!ready" :src="defaultFace" alt="" class="player-avatar-default">
  </span>
</template>

<style scoped>
.player-avatar{position:relative;display:inline-grid;flex:0 0 auto;place-items:center;overflow:hidden;border:1px solid color-mix(in srgb,var(--line),transparent 25%);border-radius:6px;color:#fff;font-size:12px;font-weight:600;line-height:1}
.player-avatar img{display:block;width:100%;height:100%;object-fit:cover}
.player-avatar-image{position:absolute;inset:0;visibility:hidden}
.player-avatar-image.loaded{visibility:visible}
.player-avatar canvas,.player-avatar .player-avatar-default{display:block;width:100%;height:100%;image-rendering:pixelated}
</style>
