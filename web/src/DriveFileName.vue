<script setup lang="ts">
import {computed} from 'vue'

const props=defineProps<{name:string;file?:boolean}>()
const split=computed(()=>{
  const dot=props.file?props.name.lastIndexOf('.'):-1
  if(dot<1||dot===props.name.length-1)return props.name.length
  const stem=Array.from(props.name.slice(0,dot))
  return stem.slice(0,Math.max(1,stem.length-5)).join('').length
})
</script>

<template>
  <span class="drive-filename" :title="name"><span>{{name.slice(0,split)}}</span><span v-if="split<name.length">{{name.slice(split)}}</span></span>
</template>

<style scoped>
.drive-filename{display:flex;min-width:0;max-width:100%;white-space:nowrap;overflow:hidden}
.drive-filename>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis}
.drive-filename>span+span{flex:none;max-width:65%;overflow:hidden;text-overflow:ellipsis}
</style>
