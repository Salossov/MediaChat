<script setup lang="ts">
import {ref,watchEffect} from 'vue'
import { Wardrobe,type Look } from './model'
const props=defineProps<{look:Look}>()
const el=ref<HTMLCanvasElement>()
watchEffect(()=>{ if(el.value)Wardrobe.tile(el.value,props.look,'skin') })
</script>
<template><canvas ref="el" width="8" height="8" aria-hidden="true"/></template>
