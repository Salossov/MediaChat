<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { Bell } from 'lucide-vue-next'
import { get } from './api'
import { useSite } from './store'

const site=useSite()
const emit=defineEmits<{open:[]}>()
const unread=ref(0)
let timer=0
let version=0

async function refresh(){
  const request=++version
  try{const result=await get<{unread:number}>('/api/notifications');if(request===version)unread.value=result.unread}
  catch{}
}

defineExpose({refresh})
onMounted(()=>{void refresh();timer=window.setInterval(refresh,30_000)})
onBeforeUnmount(()=>window.clearInterval(timer))
</script>

<template>
  <button
    class="community-bell"
    type="button"
    :aria-label="unread?site.t(`Открыть уведомления, непрочитанных: ${unread}`,`Open notifications, unread: ${unread}`):site.t('Открыть уведомления','Open notifications')"
    :title="unread?site.t(`Непрочитанных: ${unread}`,`Unread: ${unread}`):site.t('Уведомления','Notifications')"
    @click="emit('open')"
  >
    <Bell :size="18" aria-hidden="true"/><span v-if="unread" class="community-bell-count" aria-hidden="true">{{ unread>99?'99+':unread }}</span>
  </button>
</template>

<style scoped>
.community-bell{position:relative;display:grid;place-items:center;width:36px;height:36px;flex:none;border:1px solid var(--line);border-radius:8px;background:var(--control-bg);color:var(--text);cursor:pointer}
.community-bell:hover{color:var(--accent);border-color:var(--accent);background:var(--control-hover)}
.community-bell-count{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;padding:0 4px;display:grid;place-items:center;border:2px solid var(--well);border-radius:16px;background:var(--accent);color:var(--ink);font-size:10px;font-weight:600;line-height:1}
</style>
