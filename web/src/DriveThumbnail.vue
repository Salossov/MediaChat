<script setup lang="ts">
import {computed,ref,watch,onMounted,onUnmounted} from 'vue'
import {File as FileIcon,Film,Folder,Image as ImageIcon,Music} from 'lucide-vue-next'
import {siteUrl} from './api'

const props=withDefaults(defineProps<{
  kind:string
  url?:string
  size?:number
  active?:boolean
}>(),{size:21})
const source=computed(()=>props.url?siteUrl(props.url):undefined)
const revision=ref(0)
function refreshPreview(event:Event){
  if((event as CustomEvent<string>).detail===source.value)revision.value++
}
onMounted(()=>window.addEventListener('mediachat-preview',refreshPreview))
onUnmounted(()=>window.removeEventListener('mediachat-preview',refreshPreview))
const poster=computed(()=>{
  if(!source.value||!['image','video'].includes(props.kind))return
  const url=new URL(source.value)
  url.searchParams.set('preview','1')
  if(revision.value)url.searchParams.set('revision',String(revision.value))
  return url.href
})
const icons={folder:Folder,image:ImageIcon,video:Film,audio:Music}
const icon=computed(()=>icons[props.kind as keyof typeof icons]??FileIcon)
const ready=ref(false)
const posterFailed=ref(false)
const live=ref(false)
watch(poster,()=>{ready.value=false;posterFailed.value=false})
watch([source,()=>props.active],()=>{live.value=false})
</script>

<template>
  <span :class="['drive-thumbnail',kind]" aria-hidden="true">
    <component :is="icon" v-if="!ready&&!live" :size="size" :fill="kind==='folder'?'currentColor':'none'" :stroke-width="1.5"/>
    <img v-if="poster&&!posterFailed" class="drive-thumbnail-poster" :class="{ready}" :src="poster"
      alt="" loading="lazy" decoding="async" draggable="false" @load="ready=true" @error="posterFailed=true">
    <video v-if="active&&source&&kind==='video'" class="drive-thumbnail-live" :class="{ready:live}" :src="source"
      autoplay muted loop playsinline @playing="live=true" @error="live=false"/>
    <img v-else-if="active&&source&&kind==='image'" class="drive-thumbnail-live" :class="{ready:live}" :src="source"
      alt="" decoding="async" draggable="false" @load="live=true">
  </span>
</template>

<style scoped>
.drive-thumbnail{display:grid;place-items:center;position:relative;overflow:hidden}
.drive-thumbnail img,.drive-thumbnail video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;opacity:0}
.drive-thumbnail .ready{opacity:1}
</style>
