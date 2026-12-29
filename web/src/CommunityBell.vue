<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { Bell } from 'lucide-vue-next'
import { get } from './api'

const emit=defineEmits<{open:[]}>()
const unread=ref(0)
let timer=0

async function refresh(){
  try{unread.value=(await get<{unread:number}>('/api/notifications')).unread}
  catch{unread.value=0}
}

onMounted(()=>{void refresh();timer=window.setInterval(refresh,30_000)})
onBeforeUnmount(()=>window.clearInterval(timer))
</script>

<template>
  <button class="community-bell" type="button" aria-label="Открыть сообщество и уведомления" :title="unread?`Непрочитанных уведомлений: ${unread}`:'Сообщество и уведомления'" @click="emit('open')">
    <Bell :size="18" aria-hidden="true"/><span v-if="unread" class="community-bell-count" aria-hidden="true">{{ unread>99?'99+':unread }}</span>
  </button>
</template>

<style scoped>
.community-bell{position:relative;display:grid;place-items:center;width:39px;height:39px;flex:none;border:1px solid var(--line);border-radius:11px;background:var(--night);color:var(--text);cursor:pointer}.community-bell:hover{color:var(--accent);border-color:var(--accent)}.community-bell-count{position:absolute;top:-5px;right:-6px;min-width:17px;height:17px;padding:0 4px;display:grid;place-items:center;border:2px solid var(--well);border-radius:20px;background:var(--accent);color:var(--night);font:700 10px/1 system-ui,sans-serif}
</style>
