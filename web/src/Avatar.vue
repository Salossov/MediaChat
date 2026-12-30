<script setup lang="ts">
import {computed,ref,watch,watchEffect} from 'vue'
import {UserRound} from 'lucide-vue-next'
import { Wardrobe,type Look } from './model'
import { siteUrl } from './api'

const props=defineProps<{look:Look, url?:string|null, skinUrl?:string|null}>()
const el=ref<HTMLCanvasElement>()
const src=computed(()=>props.url?siteUrl(props.url):null)
const safeSkinUrl=computed(()=>props.skinUrl?siteUrl(props.skinUrl):null)
const hasSkinBitmap=computed(()=>props.look.skin!==null)
const broken=ref(false)
const skinReady=ref(false)
let skinToken=0

watch(src,()=>{broken.value=false})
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
  <img v-if="src&&!broken" class="avatar-img" :src="src" alt="" @error="broken=true">
  <canvas v-else-if="hasSkinBitmap" ref="el" class="avatar-canvas" width="8" height="8" aria-hidden="true"/>
  <template v-else-if="safeSkinUrl">
    <canvas v-show="skinReady" ref="el" class="avatar-canvas" width="8" height="8" aria-hidden="true"/>
    <div v-if="!skinReady" class="avatar-empty" aria-hidden="true"><UserRound :size="18"/></div>
  </template>
  <div v-else class="avatar-empty" aria-hidden="true"><UserRound :size="18"/></div>
</template>
<style scoped>
.avatar-img{display:block;width:100%;height:100%;object-fit:cover}
.avatar-canvas{display:block;width:100%;height:100%;image-rendering:pixelated}
.avatar-empty{display:inline-grid;place-items:center;width:100%;height:100%;color:var(--dim);background:var(--night)}
</style>
