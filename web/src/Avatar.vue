<script setup lang="ts">
import {computed,ref,watch,watchEffect} from 'vue'
import { Wardrobe,type Look } from './model'
import { siteUrl } from './api'
import defaultFace from './default-player-face.png'

const props=defineProps<{look:Look, url?:string|null, skinUrl?:string|null}>()
const el=ref<HTMLCanvasElement>()
const src=computed(()=>props.url?siteUrl(props.url):null)
const safeSkinUrl=computed(()=>props.skinUrl?siteUrl(props.skinUrl):null)
const hasSkinBitmap=computed(()=>props.look.skin!==null)
const loadedAvatar=ref<string|null>(null)
const avatarReady=computed(()=>Boolean(src.value&&loadedAvatar.value===src.value))
const skinReady=ref(false)
let skinToken=0

watch(src,()=>{loadedAvatar.value=null})
function avatarLoaded(event:Event){
  const image=event.currentTarget as HTMLImageElement
  if(image.src===src.value)loadedAvatar.value=image.src
}
watchEffect(()=>{
  if(el.value&&hasSkinBitmap.value)Wardrobe.tile(el.value,props.look,'skin')
})
watch([safeSkinUrl,hasSkinBitmap,el],()=>{
  const current=++skinToken
  skinReady.value=false
  if(hasSkinBitmap.value||!safeSkinUrl.value||typeof window==='undefined')return
  const img=new Image()
  img.onload=()=>{
    if(current!==skinToken)return
    const canvas=el.value
    const ctx=canvas?.getContext('2d')
    if(!ctx)return
    ctx.imageSmoothingEnabled=false
    ctx.clearRect(0,0,8,8)
    ctx.drawImage(img,8,8,8,8,0,0,8,8)
    if(img.width>=64&&img.height>=32)ctx.drawImage(img,40,8,8,8,0,0,8,8)
    skinReady.value=true
  }
  img.onerror=()=>{if(current===skinToken)skinReady.value=false}
  img.src=safeSkinUrl.value
},{immediate:true})
</script>
<template>
  <span class="avatar-stack" aria-hidden="true">
    <img v-if="src" :key="src" class="avatar-img" :class="{loaded:avatarReady}" :src="src" alt="" @load="avatarLoaded">
    <canvas v-if="hasSkinBitmap||safeSkinUrl" v-show="!avatarReady&&(hasSkinBitmap||skinReady)"
      ref="el" class="avatar-canvas" width="8" height="8"/>
    <img v-if="!avatarReady&&!hasSkinBitmap&&!skinReady" :src="defaultFace" alt="" class="avatar-canvas">
  </span>
</template>
<style scoped>
.avatar-stack{position:relative;display:block;width:100%;height:100%}
.avatar-img{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover;visibility:hidden}
.avatar-img.loaded{visibility:visible}
.avatar-canvas{display:block;width:100%;height:100%;image-rendering:pixelated}
</style>
