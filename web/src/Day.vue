<script setup lang="ts">
import {Sun,Moon} from 'lucide-vue-next'
import {useSite} from './store'
const site=useSite()
</script>
<template>
  <button
    type="button"
    class="switcher"
    :aria-label="site.t(site.theme==='light'?'Включить темную тему':'Включить светлую тему',site.theme==='light'?'Switch to dark theme':'Switch to light theme')"
    :title="site.t(site.theme==='light'?'Темная тема':'Светлая тема',site.theme==='light'?'Dark theme':'Light theme')"
    @click="site.toggleTheme()"
  >
    <component :is="site.theme==='light'?Moon:Sun" :size="18" aria-hidden="true"/>
  </button>
</template>
