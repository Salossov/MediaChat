<script setup lang="ts">
import {computed,ref,watch,watchEffect} from 'vue'
import { Wardrobe,type Look } from './model'
import { siteUrl } from './api'
const props=defineProps<{look:Look, url?:string|null}>()
const el=ref<HTMLCanvasElement>()
const src=computed(()=>props.url?siteUrl(props.url):null)
const broken=ref(false)
watch(src,()=>{broken.value=false})
watchEffect(()=>{ if(el.value)Wardrobe.tile(el.value,props.look,'skin') })
</script>
<template>
  <img v-if="src&&!broken" :src="src" alt="" @error="broken=true">
  <canvas v-else ref="el" width="8" height="8" aria-hidden="true"/>
</template>
