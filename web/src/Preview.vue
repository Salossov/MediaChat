<script setup lang="ts">
import {ref, watchEffect} from 'vue'
import {Wardrobe, type Part, type Look} from './model'
const props=defineProps<{look:Look,part:Part}>()
const canvas=ref<HTMLCanvasElement>()
watchEffect(()=>{if(canvas.value)Wardrobe.draw(canvas.value,props.look,props.part==='skin'?18:168,props.part)})
</script>
<template><canvas ref="canvas" width="216" height="240" aria-hidden="true"/></template>
