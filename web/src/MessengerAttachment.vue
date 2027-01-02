<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ExternalLink, ImageOff, Sparkles } from 'lucide-vue-next'
import { webUrl } from './api'
import { vPlayerVolume } from './playerVolume'
import { useSite } from './store'
import {
  chatImageUrl,
  chatPackItemUrl,
  type ChatMediaAttachment,
  type ChatSendMedia,
} from './messengerApi'

const site = useSite()

const props = defineProps<{
  channelId: string
  messageId?: string
  attachment?: ChatMediaAttachment | null
  pendingMedia?: ChatSendMedia | null
  previewImageUrl?: string | null
  previewImageName?: string | null
}>()

const emit = defineEmits<{
  'open-image': [payload: { url: string; name: string }]
}>()

const broken = ref(false)
watch(() => [props.attachment, props.pendingMedia, props.previewImageUrl], () => { broken.value = false })

const safeLink = computed(() => {
  if (props.attachment?.kind === 'link') {
    const parsed = webUrl(props.attachment.url)
    return parsed?.protocol === 'https:' ? parsed.href : null
  }
  if (props.pendingMedia?.kind === 'link') {
    const parsed = webUrl(props.pendingMedia.url)
    return parsed?.protocol === 'https:' ? parsed.href : null
  }
  return null
})

const imageUrl = computed(() => {
  if (props.attachment?.kind === 'image') return chatImageUrl(props.attachment.mediaId)
  if (props.pendingMedia?.kind === 'image') return chatImageUrl(props.pendingMedia.mediaId)
  return props.previewImageUrl ?? null
})

const isVideo = computed(() =>
  props.attachment?.kind === 'image' && props.attachment.mime.startsWith('video/')
)

const imageName = computed(() => {
  if (props.attachment?.kind === 'image') return props.attachment.name
  return props.previewImageName || site.t('Изображение', 'Image')
})

const packAttachment = computed(() => {
  if (props.attachment && (props.attachment.kind === 'pack_sticker' || props.attachment.kind === 'pack_emoji')) {
    return {
      kind: props.attachment.kind,
      itemId: props.attachment.itemId,
      label: props.attachment.itemName || (props.attachment.kind === 'pack_sticker' ? site.t('Стикер', 'Sticker') : site.t('Эмодзи', 'Emoji')),
      packName: props.attachment.packName,
      url: chatPackItemUrl(props.attachment.itemId, props.channelId, props.messageId || undefined),
    }
  }
  if (props.pendingMedia && (props.pendingMedia.kind === 'pack_sticker' || props.pendingMedia.kind === 'pack_emoji')) {
    return {
      kind: props.pendingMedia.kind,
      itemId: props.pendingMedia.itemId,
      label: props.pendingMedia.kind === 'pack_sticker' ? site.t('Стикер', 'Sticker') : site.t('Эмодзи', 'Emoji'),
      packName: '',
      url: chatPackItemUrl(props.pendingMedia.itemId),
    }
  }
  return null
})

const stickerCode = computed(() => {
  if (props.attachment?.kind === 'sticker') return props.attachment.code
  if (props.pendingMedia?.kind === 'sticker') return props.pendingMedia.code
  return null
})

function openImage() {
  if (!imageUrl.value || broken.value) return
  emit('open-image', { url: imageUrl.value, name: imageName.value })
}
</script>

<template>
  <button
    v-if="imageUrl && !broken && !isVideo"
    type="button"
    class="messenger-attach-image-btn"
    :aria-label="site.t(`Открыть изображение ${imageName}`, `Open image ${imageName}`)"
    @click="openImage"
  >
    <img
      :src="imageUrl"
      :alt="imageName"
      loading="lazy"
      decoding="async"
      @error="broken = true"
    >
  </button>
  <div v-else-if="imageUrl && !broken && isVideo" class="messenger-attach-image-btn">
    <video
      v-player-volume
      :src="imageUrl"
      :aria-label="imageName"
      controls
      preload="metadata"
      @error="broken = true"
    />
  </div>
  <span v-else-if="imageUrl && broken" class="messenger-attach-sticker">
    <ImageOff :size="15" aria-hidden="true" />
    <span>{{ site.t('Медиа недоступно', 'Media unavailable') }}</span>
  </span>

  <div
    v-if="packAttachment"
    class="messenger-attach-pack"
    :class="{ 'is-emoji': packAttachment.kind === 'pack_emoji' }"
  >
    <img
      v-if="!broken"
      :src="packAttachment.url"
      :alt="packAttachment.label"
      loading="lazy"
      decoding="async"
      @error="broken = true"
    >
    <span v-else class="messenger-attach-sticker">
      <ImageOff :size="15" aria-hidden="true" />
      <span>{{ packAttachment.label }}</span>
    </span>
    <span v-if="packAttachment.packName" class="messenger-attach-caption">
      {{ packAttachment.packName }}
    </span>
  </div>

  <span v-if="stickerCode" class="messenger-attach-sticker">
    <Sparkles :size="15" aria-hidden="true" />
    <span>{{ site.t('Стикер', 'Sticker') }} #{{ stickerCode.replace('sticker/', '') }}</span>
  </span>

  <a
    v-if="safeLink"
    :href="safeLink"
    target="_blank"
    rel="noopener noreferrer nofollow"
    class="messenger-attach-link"
  >
    <ExternalLink :size="15" aria-hidden="true" />
    <span>{{ attachment?.kind === 'link' ? attachment.name : (pendingMedia?.kind === 'link' && pendingMedia.name ? pendingMedia.name : safeLink) }}</span>
  </a>
</template>
