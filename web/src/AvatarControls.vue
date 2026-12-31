<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { Camera, Check, Minus, Plus, RotateCcw, ScanFace, UserRound, X } from 'lucide-vue-next'
import { useSite } from './store'
import { errorText, post, siteUrl, type User } from './api'
import Avatar from './Avatar.vue'

// Keep demo avatars shared across overview and settings views without modifying store.ts.
const demoAvatars = ref<Record<string, string | null>>({})

const VIEW_SIZE = 280
const EXPORT_SIZE = 256
const MIN_ZOOM = 1
const MAX_ZOOM = 4
const ZOOM_STEP = 0.02
const MAX_INPUT_BYTES = 5 * 1024 * 1024
const MAX_INPUT_DIMENSION = 8192
const MAX_DATA_URL_LENGTH = 2_400_000
const ACCEPTED_MIME = /^image\/(png|jpe?g|webp)$/

const site = useSite()
const t = site.t

const fileInput = ref<HTMLInputElement>()
const cropDialog = ref<HTMLDialogElement>()
const cropCanvas = ref<HTMLCanvasElement>()

const pending = ref(false)
const pendingAction = ref<'upload' | 'reset' | null>(null)
const error = ref('')
const cropError = ref('')

const cropOpen = ref(false)
const zoom = ref(MIN_ZOOM)
const offsetX = ref(0)
const offsetY = ref(0)
const cropMeta = ref<{ width: number; height: number } | null>(null)

let cropBitmap: ImageBitmap | null = null
const activePointers = new Map<number, { x: number; y: number }>()
let lastPinchDist = 0
let lastPinchCenter: { x: number; y: number } | null = null

const account = computed(() => site.account)
const profile = computed(() => site.user)

const avatarSrc = computed(() => {
  if (!site.online) return demoAvatars.value[account.value.id] ?? null
  const raw = profile.value?.avatarUrl
  return raw ? siteUrl(raw) ?? null : null
})

const effectiveSkinUrl = computed(() => {
  if (!site.online) return null
  const raw = profile.value?.effectiveLook?.skin ?? profile.value?.look?.skin ?? profile.value?.officialLook?.skin
  return raw ? siteUrl(raw) ?? null : null
})

const hasCustomAvatar = computed(() => Boolean(avatarSrc.value))
const hasSkin = computed(() => Boolean(account.value.look.skin || effectiveSkinUrl.value))

const skinButtonUnavailable = computed(() => !hasSkin.value)
const skinButtonAlreadyActive = computed(() => hasSkin.value && !hasCustomAvatar.value)
const skinButtonAriaDisabled = computed(() => skinButtonUnavailable.value || skinButtonAlreadyActive.value || pending.value)

const skinButtonTitle = computed(() => {
  if (skinButtonUnavailable.value) return t('Скин не задан', 'No skin set')
  if (skinButtonAlreadyActive.value) return t('Уже используется лицо скина', 'Already using skin face')
  return t('Использовать лицо скина', 'Use skin face')
})

const skinButtonHint = computed(() => {
  if (skinButtonUnavailable.value) return t('Скин не задан', 'No skin set')
  if (skinButtonAlreadyActive.value) return t('Лицо скина активно', 'Skin face active')
  return ''
})

const zoomPercent = computed(() => `${Math.round(zoom.value * 100)}%`)

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function getLayoutMetrics(targetSize = VIEW_SIZE, z = zoom.value) {
  if (!cropBitmap) return null
  const baseScale = Math.max(targetSize / cropBitmap.width, targetSize / cropBitmap.height)
  const scale = baseScale * z
  const drawW = cropBitmap.width * scale
  const drawH = cropBitmap.height * scale
  const maxX = Math.max(0, (drawW - targetSize) / 2)
  const maxY = Math.max(0, (drawH - targetSize) / 2)
  return { drawW, drawH, maxX, maxY }
}

function clampOffsets(nextX = offsetX.value, nextY = offsetY.value, nextZoom = zoom.value) {
  const metrics = getLayoutMetrics(VIEW_SIZE, nextZoom)
  if (!metrics) {
    offsetX.value = 0
    offsetY.value = 0
    return
  }
  offsetX.value = clamp(nextX, -metrics.maxX, metrics.maxX)
  offsetY.value = clamp(nextY, -metrics.maxY, metrics.maxY)
}

function renderCropToCanvas(canvas: HTMLCanvasElement, logicalSize: number, dpr = 1) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const pixelSize = Math.round(logicalSize * dpr)
  if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
    canvas.width = pixelSize
    canvas.height = pixelSize
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, logicalSize, logicalSize)
  if (!cropBitmap) return
  const metrics = getLayoutMetrics(VIEW_SIZE, zoom.value)
  if (!metrics) return
  const ratio = logicalSize / VIEW_SIZE
  const dw = metrics.drawW * ratio
  const dh = metrics.drawH * ratio
  const dx = (logicalSize - dw) / 2 + offsetX.value * ratio
  const dy = (logicalSize - dh) / 2 + offsetY.value * ratio
  const pixelArt = Math.max(cropBitmap.width, cropBitmap.height) <= 64
  ctx.imageSmoothingEnabled = !pixelArt
  if (!pixelArt) ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(cropBitmap, dx, dy, dw, dh)
}

function drawPreview() {
  const canvas = cropCanvas.value
  if (!canvas) return
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
  renderCropToCanvas(canvas, VIEW_SIZE, dpr)
}

watch([zoom, offsetX, offsetY], () => {
  if (cropOpen.value) drawPreview()
})

function setZoom(next: number, anchorX = 0, anchorY = 0) {
  const clampedZoom = clamp(next, MIN_ZOOM, MAX_ZOOM)
  if (Math.abs(clampedZoom - zoom.value) < 1e-4) return
  const scaleRatio = clampedZoom / zoom.value
  // Keep the point under the cursor/pinch anchored while zooming.
  const nextX = (offsetX.value - anchorX) * scaleRatio + anchorX
  const nextY = (offsetY.value - anchorY) * scaleRatio + anchorY
  zoom.value = clampedZoom
  clampOffsets(nextX, nextY, clampedZoom)
}

function resetCrop() {
  zoom.value = MIN_ZOOM
  offsetX.value = 0
  offsetY.value = 0
}

function releaseCropBitmap() {
  activePointers.clear()
  lastPinchDist = 0
  lastPinchCenter = null
  if (cropBitmap) {
    cropBitmap.close()
    cropBitmap = null
  }
  cropMeta.value = null
}

function closeCropDialog() {
  if (cropDialog.value?.open) {
    cropDialog.value.close()
  } else {
    cropOpen.value = false
    cropError.value = ''
    releaseCropBitmap()
  }
}

function onDialogClose() {
  cropOpen.value = false
  cropError.value = ''
  releaseCropBitmap()
}

function onDialogCancel(event: Event) {
  if (pending.value) event.preventDefault()
}

watch(() => account.value.id, () => {
  error.value = ''
  cropError.value = ''
  closeCropDialog()
})

onUnmounted(() => {
  releaseCropBitmap()
})

function openPicker() {
  if (pending.value) return
  error.value = ''
  fileInput.value?.click()
}

async function onFilePick(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  error.value = ''
  cropError.value = ''

  if (!ACCEPTED_MIME.test(file.type)) {
    error.value = t('Выберите изображение PNG, JPEG или WebP.', 'Choose a PNG, JPEG, or WebP image.')
    return
  }
  if (file.size > MAX_INPUT_BYTES) {
    error.value = t('Размер изображения превышает 5 МБ.', 'Image size exceeds 5 MB.')
    return
  }

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    error.value = t('Не удалось прочитать изображение. Выберите другой файл.', 'Could not read image. Choose another file.')
    return
  }

  if (bitmap.width < 1 || bitmap.height < 1 || bitmap.width > MAX_INPUT_DIMENSION || bitmap.height > MAX_INPUT_DIMENSION) {
    bitmap.close()
    error.value = t(
      `Размер изображения должен быть не больше ${MAX_INPUT_DIMENSION} × ${MAX_INPUT_DIMENSION}.`,
      `Image dimensions must not exceed ${MAX_INPUT_DIMENSION} × ${MAX_INPUT_DIMENSION}.`,
    )
    return
  }

  releaseCropBitmap()
  cropBitmap = bitmap
  cropMeta.value = { width: bitmap.width, height: bitmap.height }
  resetCrop()
  cropOpen.value = true

  await nextTick()
  if (cropDialog.value && !cropDialog.value.open) {
    cropDialog.value.showModal()
  }
  drawPreview()
  cropCanvas.value?.focus()
}

function getCanvasRelativeOffset(clientX: number, clientY: number) {
  const rect = cropCanvas.value?.getBoundingClientRect()
  if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 }
  const ratio = VIEW_SIZE / rect.width
  return {
    x: (clientX - (rect.left + rect.width / 2)) * ratio,
    y: (clientY - (rect.top + rect.height / 2)) * ratio,
  }
}

function pointerScaleFactor() {
  const rect = cropCanvas.value?.getBoundingClientRect()
  return rect && rect.width > 0 ? VIEW_SIZE / rect.width : 1
}

function onCropPointerDown(event: PointerEvent) {
  if (!cropBitmap || !cropCanvas.value) return
  if (event.pointerType !== 'touch' && event.button !== 0) return
  cropCanvas.value.setPointerCapture(event.pointerId)
  activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (activePointers.size === 2) {
    const [a, b] = [...activePointers.values()]
    lastPinchDist = Math.hypot(b!.x - a!.x, b!.y - a!.y)
    lastPinchCenter = getCanvasRelativeOffset((a!.x + b!.x) / 2, (a!.y + b!.y) / 2)
  }
}

function onCropPointerMove(event: PointerEvent) {
  const prev = activePointers.get(event.pointerId)
  if (!prev || !cropBitmap) return
  activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })

  if (activePointers.size === 2) {
    const [a, b] = [...activePointers.values()]
    const dist = Math.hypot(b!.x - a!.x, b!.y - a!.y)
    const center = getCanvasRelativeOffset((a!.x + b!.x) / 2, (a!.y + b!.y) / 2)
    if (lastPinchDist > 0) {
      setZoom(zoom.value * (dist / lastPinchDist), center.x, center.y)
    }
    if (lastPinchCenter) {
      clampOffsets(
        offsetX.value + (center.x - lastPinchCenter.x),
        offsetY.value + (center.y - lastPinchCenter.y),
      )
    }
    lastPinchDist = dist
    lastPinchCenter = center
    return
  }

  if (activePointers.size === 1) {
    const factor = pointerScaleFactor()
    const dx = (event.clientX - prev.x) * factor
    const dy = (event.clientY - prev.y) * factor
    clampOffsets(offsetX.value + dx, offsetY.value + dy)
  }
}

function onCropPointerUp(event: PointerEvent) {
  if (!activePointers.has(event.pointerId)) return
  if (cropCanvas.value?.hasPointerCapture(event.pointerId)) {
    cropCanvas.value.releasePointerCapture(event.pointerId)
  }
  activePointers.delete(event.pointerId)
  if (activePointers.size < 2) {
    lastPinchDist = 0
    lastPinchCenter = null
  }
}

function onCropWheel(event: WheelEvent) {
  if (!cropBitmap) return
  const anchor = getCanvasRelativeOffset(event.clientX, event.clientY)
  const delta = event.deltaY < 0 ? 0.14 : -0.14
  setZoom(zoom.value + delta, anchor.x, anchor.y)
}

function onCropKeydown(event: KeyboardEvent) {
  if (!cropBitmap) return
  const step = event.shiftKey ? 24 : 10
  if (event.key === 'ArrowLeft') { event.preventDefault(); clampOffsets(offsetX.value + step, offsetY.value) }
  else if (event.key === 'ArrowRight') { event.preventDefault(); clampOffsets(offsetX.value - step, offsetY.value) }
  else if (event.key === 'ArrowUp') { event.preventDefault(); clampOffsets(offsetX.value, offsetY.value + step) }
  else if (event.key === 'ArrowDown') { event.preventDefault(); clampOffsets(offsetX.value, offsetY.value - step) }
  else if (event.key === '+' || event.key === '=') { event.preventDefault(); setZoom(zoom.value + 0.15) }
  else if (event.key === '-') { event.preventDefault(); setZoom(zoom.value - 0.15) }
  else if (event.key === '0') { event.preventDefault(); resetCrop() }
}

function onZoomInput(event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) setZoom(value)
}

function exportCroppedAvatar(): string {
  if (!cropBitmap) throw new Error(t('Изображение не выбрано.', 'No image selected.'))
  const canvas = document.createElement('canvas')
  renderCropToCanvas(canvas, EXPORT_SIZE, 1)
  const pixelArt = Math.max(cropBitmap.width, cropBitmap.height) <= 64
  if (pixelArt) {
    const png = canvas.toDataURL('image/png')
    if (png.length <= MAX_DATA_URL_LENGTH) return png
  }
  const webp = canvas.toDataURL('image/webp', 0.9)
  let out = webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/png')
  if (out.length > MAX_DATA_URL_LENGTH) {
    const compact = canvas.toDataURL('image/webp', 0.72)
    out = compact.startsWith('data:image/webp') ? compact : canvas.toDataURL('image/jpeg', 0.85)
  }
  if (out.length > MAX_DATA_URL_LENGTH) {
    throw new Error(t('Изображение слишком большое. Выберите файл поменьше.', 'Image is too large. Choose a smaller file.'))
  }
  return out
}

async function applyAvatar(data: string | null, action: 'upload' | 'reset'): Promise<boolean> {
  if (pending.value) return false
  error.value = ''
  if (action === 'upload') cropError.value = ''

  if (!site.online) {
    demoAvatars.value = { ...demoAvatars.value, [account.value.id]: data }
    site.note(data ? t('Аватар обновлен', 'Avatar updated') : t('Аватар сброшен к лицу скина', 'Avatar reset to skin face'))
    return true
  }

  const target = account.value
  pending.value = true
  pendingAction.value = action
  try {
    const updated = await post<User>('/api/profile/avatar', { data })
    if (site.account !== target) return false
    site.updateUser(updated)
    site.note(data ? t('Аватар обновлен', 'Avatar updated') : t('Аватар сброшен к лицу скина', 'Avatar reset to skin face'))
    return true
  } catch (cause) {
    if (site.account === target) {
      const msg = errorText(cause)
      if (action === 'upload') cropError.value = msg
      else error.value = msg
    }
    return false
  } finally {
    pending.value = false
    pendingAction.value = null
  }
}

async function saveCrop() {
  if (pending.value) return
  cropError.value = ''
  let data: string
  try {
    data = exportCroppedAvatar()
  } catch (cause) {
    cropError.value = errorText(cause)
    return
  }
  const ok = await applyAvatar(data, 'upload')
  if (ok) closeCropDialog()
}

async function useSkinFace() {
  if (pending.value) return
  error.value = ''
  if (skinButtonUnavailable.value) {
    error.value = t('Скин не задан. Загрузите скин в гардеробе.', 'No skin set. Upload a skin in the wardrobe.')
    return
  }
  if (skinButtonAlreadyActive.value) {
    site.note(t('Уже используется лицо скина', 'Already using skin face'))
    return
  }
  // Resetting avatarUrl to null makes the server and <Avatar> track the active skin head automatically.
  await applyAvatar(null, 'reset')
}
</script>

<template>
  <div class="avatar-ctrl">
    <input
      ref="fileInput"
      class="avatar-ctrl-input"
      type="file"
      accept="image/png,image/jpeg,image/webp"
      :aria-label="t('Выбрать изображение для аватара', 'Choose avatar image')"
      @change="onFilePick"
    >

    <div class="avatar-ctrl-row">
      <button
        type="button"
        class="avatar-ctrl-main"
        :disabled="pending"
        :aria-busy="pending && pendingAction === 'upload'"
        :aria-label="hasCustomAvatar ? t('Сменить аватар', 'Change avatar') : t('Загрузить аватар', 'Upload avatar')"
        :title="hasCustomAvatar ? t('Сменить аватар', 'Change avatar') : t('Загрузить аватар', 'Upload avatar')"
        @click="openPicker"
      >
        <span class="avatar-ctrl-frame">
          <Avatar :look="account.look" :url="avatarSrc" :skin-url="effectiveSkinUrl"/>
        </span>
        <span class="avatar-ctrl-badge" aria-hidden="true">
          <Camera :size="14"/>
        </span>
      </button>

      <div class="avatar-ctrl-side">
        <button
          type="button"
          class="avatar-ctrl-skin-btn secondary"
          :class="{ 'is-unavailable': skinButtonUnavailable, 'is-active': skinButtonAlreadyActive }"
          :aria-label="t('Использовать лицо скина', 'Use skin face')"
          :aria-disabled="skinButtonAriaDisabled ? 'true' : undefined"
          :aria-pressed="skinButtonAlreadyActive ? 'true' : undefined"
          :aria-busy="pending && pendingAction === 'reset'"
          :title="skinButtonTitle"
          @click.stop="useSkinFace"
        >
          <Check v-if="skinButtonAlreadyActive" :size="15" aria-hidden="true"/>
          <UserRound v-else-if="skinButtonUnavailable" :size="15" aria-hidden="true"/>
          <ScanFace v-else :size="15" aria-hidden="true"/>
          <span>{{ t('Лицо скина', 'Skin face') }}</span>
        </button>
        <span v-if="skinButtonHint" class="avatar-ctrl-hint">{{ skinButtonHint }}</span>
      </div>
    </div>

    <p v-if="error" class="avatar-ctrl-error error" role="alert">{{ error }}</p>

    <dialog
      ref="cropDialog"
      class="profile-dialog avatar-crop-dialog"
      aria-labelledby="avatar-crop-title"
      @close="onDialogClose"
      @cancel="onDialogCancel"
    >
      <div class="spread avatar-crop-head">
        <h2 id="avatar-crop-title">{{ t('Кадрирование аватара', 'Crop avatar') }}</h2>
        <button
          type="button"
          class="icon"
          :aria-label="t('Закрыть', 'Close')"
          :disabled="pending"
          @click="closeCropDialog"
        >
          <X :size="18" aria-hidden="true"/>
        </button>
      </div>

      <p class="avatar-crop-desc">
        {{ t('Перетащите изображение и подберите масштаб.', 'Drag the image to reposition and adjust zoom.') }}
      </p>

      <div class="avatar-crop-stage">
        <canvas
          ref="cropCanvas"
          class="avatar-crop-canvas"
          tabindex="0"
          :aria-label="t('Область кадрирования аватара. Перетащите мышью или пальцем, используйте стрелки и плюс или минус для масштаба', 'Avatar crop area. Drag with mouse or touch, or use arrow keys and plus or minus to zoom')"
          @pointerdown="onCropPointerDown"
          @pointermove="onCropPointerMove"
          @pointerup="onCropPointerUp"
          @pointercancel="onCropPointerUp"
          @lostpointercapture="onCropPointerUp"
          @wheel.prevent="onCropWheel"
          @keydown="onCropKeydown"
        />
        <span class="avatar-crop-grid" aria-hidden="true"/>
      </div>

      <div class="avatar-crop-zoom">
        <button
          type="button"
          class="icon"
          :aria-label="t('Уменьшить масштаб', 'Zoom out')"
          :disabled="pending || zoom <= MIN_ZOOM"
          @click="setZoom(zoom - 0.15)"
        >
          <Minus :size="16" aria-hidden="true"/>
        </button>
        <input
          class="avatar-crop-slider"
          type="range"
          :min="MIN_ZOOM"
          :max="MAX_ZOOM"
          :step="ZOOM_STEP"
          :value="zoom"
          :disabled="pending"
          :aria-label="t('Масштаб', 'Zoom')"
          @input="onZoomInput"
        >
        <button
          type="button"
          class="icon"
          :aria-label="t('Увеличить масштаб', 'Zoom in')"
          :disabled="pending || zoom >= MAX_ZOOM"
          @click="setZoom(zoom + 0.15)"
        >
          <Plus :size="16" aria-hidden="true"/>
        </button>
        <span class="avatar-crop-zoom-val">{{ zoomPercent }}</span>
        <button
          type="button"
          class="icon"
          :aria-label="t('Сбросить кадрирование', 'Reset crop')"
          :title="t('Сбросить кадрирование', 'Reset crop')"
          :disabled="pending || (zoom === MIN_ZOOM && offsetX === 0 && offsetY === 0)"
          @click="resetCrop"
        >
          <RotateCcw :size="15" aria-hidden="true"/>
        </button>
      </div>

      <p v-if="cropMeta" class="avatar-crop-meta">
        {{ cropMeta.width }} × {{ cropMeta.height }} → {{ EXPORT_SIZE }} × {{ EXPORT_SIZE }}
      </p>

      <p v-if="cropError" class="avatar-crop-error error" role="alert">{{ cropError }}</p>

      <div class="actions avatar-crop-actions">
        <button type="button" class="subtle" :disabled="pending" @click="closeCropDialog">
          {{ t('Отмена', 'Cancel') }}
        </button>
        <button type="button" class="primary" :disabled="pending" :aria-busy="pending && pendingAction === 'upload'" @click="saveCrop">
          {{ pending && pendingAction === 'upload' ? t('Сохранение…', 'Saving…') : t('Сохранить', 'Save') }}
        </button>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.avatar-ctrl {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.avatar-ctrl-input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  clip-path: inset(50%);
}

.avatar-ctrl-row {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  min-width: 0;
  max-width: 100%;
}

.avatar-ctrl-main {
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 14px;
  background: transparent;
  cursor: pointer;
  touch-action: manipulation;
  user-select: none;
  -webkit-user-select: none;
  transition: transform 110ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    opacity 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.avatar-ctrl-main:active:enabled {
  transform: scale(0.97);
}

.avatar-ctrl-main:disabled {
  cursor: wait;
  opacity: 0.65;
}

.avatar-ctrl-frame {
  display: grid;
  place-items: center;
  width: 88px;
  height: 88px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--control-bg);
  transition: border-color 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.avatar-ctrl-frame :deep(.avatar-img),
.avatar-ctrl-frame :deep(.avatar-canvas) {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.avatar-ctrl-frame :deep(.avatar-canvas) {
  image-rendering: pixelated;
}

.avatar-ctrl-badge {
  position: absolute;
  top: -5px;
  right: -5px;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 999px;
  border: 2px solid var(--well);
  background: var(--control-bg);
  color: var(--text);
  transition: background-color 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.avatar-ctrl-side {
  display: grid;
  justify-items: start;
  gap: 4px;
  min-width: 0;
}

.avatar-ctrl-skin-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 5px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--control-bg);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  font-weight: 550;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  box-shadow: none;
  transition: opacity 150ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    transform 150ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    background-color 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    border-color 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
    color 140ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

.avatar-ctrl-skin-btn.is-active {
  color: var(--accent-text);
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 45%, var(--line));
}

.avatar-ctrl-skin-btn.is-unavailable {
  color: var(--dim);
  opacity: 0.85;
}

.avatar-ctrl-skin-btn[aria-disabled='true'] {
  cursor: default;
}

.avatar-ctrl-hint {
  color: var(--dim);
  font-size: 12px;
  line-height: 1.3;
  transition: opacity 150ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
}

@media (min-width: 621px) and (hover: hover) and (pointer: fine) {
  .avatar-ctrl-side {
    position: absolute;
    left: 0;
    bottom: -12px;
    z-index: 3;
    opacity: 0;
    transform: translateY(4px);
    pointer-events: none;
    transition: opacity 150ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1)),
      transform 150ms var(--ease-out, cubic-bezier(0.23, 1, 0.32, 1));
  }

  .avatar-ctrl-skin-btn {
    box-shadow: 0 4px 12px rgb(0 0 0 / 26%);
  }

  .avatar-ctrl-hint {
    display: none;
  }

  .avatar-ctrl-row:hover .avatar-ctrl-side,
  .avatar-ctrl-row:focus-within .avatar-ctrl-side,
  .avatar-ctrl-side:focus-within {
    opacity: 1;
    transform: none;
    pointer-events: auto;
  }

  .avatar-ctrl-main:hover:enabled .avatar-ctrl-frame {
    border-color: var(--accent);
  }

  .avatar-ctrl-main:hover:enabled .avatar-ctrl-badge {
    background: var(--accent);
    color: var(--ink, #fff);
  }

  .avatar-ctrl-skin-btn:not([aria-disabled='true']):hover {
    background: var(--control-hover);
    border-color: var(--accent);
  }
}

@media (max-width: 620px), (hover: none), (pointer: coarse) {
  .avatar-ctrl-side {
    position: static;
    opacity: 1;
    transform: none;
    pointer-events: auto;
  }

  .avatar-ctrl-skin-btn {
    min-height: 44px;
    padding: 8px 14px;
    font-size: 14px;
  }
}

.avatar-ctrl-error {
  margin: 0;
  font-size: 13px;
  line-height: 1.4;
}

/* Crop dialog */
.avatar-crop-dialog {
  width: min(380px, calc(100% - 24px));
  padding: 20px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--well);
  color: var(--text);
}

.avatar-crop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.avatar-crop-head h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.avatar-crop-desc {
  margin: 6px 0 14px;
  color: var(--dim);
  font-size: 13px;
  line-height: 1.4;
}

.avatar-crop-stage {
  position: relative;
  width: min(280px, 100%);
  aspect-ratio: 1 / 1;
  margin-inline: auto;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--night);
}

.avatar-crop-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}

.avatar-crop-canvas:active {
  cursor: grabbing;
}

.avatar-crop-canvas:focus-visible {
  outline: 2px solid var(--accent-text);
  outline-offset: -3px;
}

.avatar-crop-grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    linear-gradient(to right, transparent calc(33.33% - 0.5px), rgb(255 255 255 / 16%) 33.33%, transparent calc(33.33% + 0.5px), transparent calc(66.66% - 0.5px), rgb(255 255 255 / 16%) 66.66%, transparent calc(66.66% + 0.5px)),
    linear-gradient(to bottom, transparent calc(33.33% - 0.5px), rgb(255 255 255 / 16%) 33.33%, transparent calc(33.33% + 0.5px), transparent calc(66.66% - 0.5px), rgb(255 255 255 / 16%) 66.66%, transparent calc(66.66% + 0.5px));
}

.avatar-crop-zoom {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto 46px auto;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
}

.avatar-crop-zoom .icon {
  min-width: 34px;
  min-height: 34px;
  border-radius: 8px;
}

.avatar-crop-slider {
  width: 100%;
  accent-color: var(--accent);
}

.avatar-crop-zoom-val {
  color: var(--dim);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.avatar-crop-meta {
  margin: 8px 0 0;
  color: var(--dim);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.avatar-crop-error {
  margin: 10px 0 0;
  font-size: 13px;
  line-height: 1.4;
}

.avatar-crop-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.avatar-crop-actions button {
  min-height: 36px;
  padding: 6px 14px;
  border-radius: 8px;
}

@media (max-width: 620px) {
  .avatar-ctrl-row {
    display: inline-grid;
    justify-items: center;
    gap: 6px;
  }

  .avatar-ctrl-skin-btn {
    padding-inline: 8px;
    font-size: 12px;
  }

  .avatar-ctrl-hint {
    max-width: 18ch;
    text-align: center;
  }

  .avatar-crop-zoom .icon,
  .avatar-crop-actions button,
  .avatar-crop-head .icon {
    min-height: 44px;
  }

  .avatar-crop-zoom .icon,
  .avatar-crop-head .icon {
    min-width: 44px;
    width: 44px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .avatar-ctrl-main,
  .avatar-ctrl-frame,
  .avatar-ctrl-badge,
  .avatar-ctrl-side,
  .avatar-ctrl-skin-btn,
  .avatar-ctrl-hint {
    transition-duration: 0.01ms !important;
  }

  .avatar-ctrl-main:active:enabled {
    transform: none;
  }
}
</style>
