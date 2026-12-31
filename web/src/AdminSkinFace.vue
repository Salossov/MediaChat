<script setup lang="ts">
import PlayerAvatar from './PlayerAvatar.vue'

withDefaults(defineProps<{
  name: string
  avatarUrl?: string | null
  skinUrl?: string | null
  size?: number
}>(), { size: 28 })
</script>

<template>
  <PlayerAvatar class="adm-face" :name="name" :avatar-url="avatarUrl" :skin-url="skinUrl" :size="size" />
</template>
