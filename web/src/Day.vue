<script setup lang="ts">
import {Sun,Moon} from 'lucide-vue-next'
import {useSite} from './store'
const site=useSite()
</script>
<template><button class="switcher" aria-label="Сменить освещение" @click="site.day=!site.day"><component :is="site.day?Moon:Sun" :size="19"/></button></template>
