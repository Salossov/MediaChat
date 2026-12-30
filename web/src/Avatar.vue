<script setup lang="ts">
import {computed,ref,watch,watchEffect} from 'vue'
import {UserRound} from 'lucide-vue-next'
import { Wardrobe,type Look } from './model'
import { siteUrl } from './api'
const props=defineProps<{look:Look, url?:string|null}>()
const el=ref<HTMLCanvasElement>()
const src=computed(()=>props.url?siteUrl(props.url):null)
const hasSkin=computed(()=>props.look.skin!==null)
const broken=ref(false)
watch(src,()=>{broken.value=false})
watchEffect(()=>{ if(el.value&&hasSkin.value)Wardrobe.tile(el.value,props.look,'skin') })
</script>
<template>
  <img v-if="src&&!broken" :src="src" alt="" @error="broken=true">
  <canvas v-else-if="hasSkin" ref="el" width="8" height="8" aria-hidden="true"/>
  <div v-else class="avatar-empty" aria-hidden="true"><UserRound :size="18"/></div>
</template>
<style scoped>
.avatar-empty{display:inline-grid;place-items:center;width:100%;height:100%;color:var(--dim);background:var(--night)}
</style>
