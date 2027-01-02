<script setup lang="ts">
import PlayerAvatar from './PlayerAvatar.vue'

withDefaults(defineProps<{
  name: string
  avatarUrl?: string | null
  skinUrl?: string | null
  size?: number
}>(), { size: 32 })
</script>

<template>
  <PlayerAvatar class="msg-avatar" :name="name" :avatar-url="avatarUrl" :skin-url="skinUrl" :size="size" />
</template>
