<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  CheckCircle2,
  ChevronDown,
  Cloud,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  TriangleAlert,
  Upload,
  X,
} from 'lucide-vue-next'
import { useSite } from './store'
import {
  formatTransferBytes,
  formatTransferEta,
  formatTransferSpeed,
  useDiskTransfers,
  type DiskTransferItem,
  type DiskTransferStatus,
} from './disk-transfer'
import './workspace-surfaces.css'

const site = useSite()
const transfers = useDiskTransfers()

const dialogEl = ref<HTMLDialogElement>()
const triggerEl = ref<HTMLButtonElement>()
const dialogState = ref<'closed' | 'open' | 'closing'>('closed')
const isMobile = ref(false)
const reducedMotion = ref(false)

let mobileMql: MediaQueryList | null = null
let motionMql: MediaQueryList | null = null
let openRaf = 0
let closeTimer = 0
let restoreFocusOnClose = false
let backdropPointerDown = false
let activePointerId: number | null = null
let dragStartY = 0
let dragStartOffset = 0
let dragOffset = 0
let dragLastY = 0
let dragLastTime = 0
let dragVelocity = 0
let dragCaptureTarget: HTMLElement | null = null
let dragMoved = false
let triggerTap: { id: number; x: number; y: number } | null = null

const MOBILE_QUERY = '(max-width: 680px)'
const MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const DISMISS_DISTANCE_MAX = 140
const DISMISS_DISTANCE_RATIO = 0.3
const DISMISS_VELOCITY_PX_MS = 0.45

function syncMediaQueries() {
  isMobile.value = Boolean(mobileMql?.matches)
  reducedMotion.value = Boolean(motionMql?.matches)
}

onMounted(() => {
  mobileMql = window.matchMedia(MOBILE_QUERY)
  motionMql = window.matchMedia(MOTION_QUERY)
  syncMediaQueries()
  mobileMql.addEventListener('change', syncMediaQueries)
  motionMql.addEventListener('change', syncMediaQueries)
})

onBeforeUnmount(() => {
  mobileMql?.removeEventListener('change', syncMediaQueries)
  motionMql?.removeEventListener('change', syncMediaQueries)
  clearTimers()
  releaseDragCapture()
  if (dialogEl.value?.open) dialogEl.value.close()
})

function clearTimers() {
  if (openRaf) {
    cancelAnimationFrame(openRaf)
    openRaf = 0
  }
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = 0
  }
}

function resetDialogInlineStyles() {
  const el = dialogEl.value
  if (!el) return
  el.style.transform = ''
  el.style.transition = ''
}

function finishClose() {
  clearTimers()
  const el = dialogEl.value
  resetDialogInlineStyles()
  if (el?.open) el.close()
  dialogState.value = 'closed'
  if (restoreFocusOnClose) {
    restoreFocusOnClose = false
    void nextTick(() => {
      if (transfers.showFloating) triggerEl.value?.focus()
    })
  }
}

function startOpen() {
  const el = dialogEl.value
  if (!el || !site.online || !site.user) return
  clearTimers()
  restoreFocusOnClose = false
  if (el.open) {
    // Interrupted mid-close: retarget transition directly back to open unless actively dragging.
    if (activePointerId === null) resetDialogInlineStyles()
    dialogState.value = 'open'
    return
  }
  resetDialogInlineStyles()
  dialogState.value = 'closed'
  el.showModal()
  void el.offsetHeight
  openRaf = requestAnimationFrame(() => {
    openRaf = 0
    if (transfers.panelOpen && el.open) {
      dialogState.value = 'open'
    }
  })
}

function startClose(options: { immediate?: boolean; fromDrag?: boolean; restoreFocus?: boolean } = {}) {
  const el = dialogEl.value
  clearTimers()
  restoreFocusOnClose = Boolean(options.restoreFocus)
  if (!el || !el.open) {
    resetDialogInlineStyles()
    dialogState.value = 'closed'
    return
  }
  if (options.immediate || reducedMotion.value) {
    finishClose()
    return
  }
  if (options.fromDrag) {
    dialogState.value = 'closing'
    el.style.transition = 'transform 240ms cubic-bezier(0.32, 0.72, 0, 1), opacity 200ms cubic-bezier(0.32, 0.72, 0, 1)'
    el.style.transform = 'translate3d(0, 100%, 0)'
    closeTimer = window.setTimeout(finishClose, 260)
    return
  }
  resetDialogInlineStyles()
  dialogState.value = 'closing'
  closeTimer = window.setTimeout(finishClose, isMobile.value ? 260 : 200)
}

function onDialogTransitionEnd(event: TransitionEvent) {
  if (event.target !== dialogEl.value || event.propertyName !== 'transform') return
  if (dialogState.value === 'closing') finishClose()
}

function minimize(fromDrag = false) {
  if (!transfers.panelOpen && dialogState.value !== 'open') return
  restoreFocusOnClose = true
  transfers.minimizePanel()
  startClose({ fromDrag, restoreFocus: true })
}

function onDialogCancel(event: Event) {
  event.preventDefault()
  minimize(false)
}

function isOutsideDialog(event: MouseEvent | PointerEvent): boolean {
  const el = dialogEl.value
  if (!el) return false
  const rect = el.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

function onDialogPointerDown(event: PointerEvent) {
  backdropPointerDown = event.target === dialogEl.value && isOutsideDialog(event)
}

function onDialogClick(event: MouseEvent) {
  const shouldClose = backdropPointerDown && event.target === dialogEl.value && isOutsideDialog(event)
  backdropPointerDown = false
  if (shouldClose) minimize(false)
}

function startTriggerTap(event: PointerEvent) {
  if (event.pointerType === 'touch' && event.isPrimary) {
    triggerTap = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }
}

function finishTriggerTap(event: PointerEvent) {
  const tap = triggerTap
  if (!tap || tap.id !== event.pointerId) return
  triggerTap = null
  if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > 12) return
  if (!triggerEl.value?.contains(document.elementFromPoint(event.clientX, event.clientY))) return
  // Chromium can suppress the click immediately after a swipe closes a native dialog.
  requestAnimationFrame(() => {
    if (triggerEl.value?.isConnected && !transfers.panelOpen) transfers.openPanel()
  })
}

function currentTranslateY(el: HTMLElement): number {
  const raw = getComputedStyle(el).transform
  if (!raw || raw === 'none') return 0
  try {
    return new DOMMatrixReadOnly(raw).m42
  } catch {
    return 0
  }
}

function releaseDragCapture() {
  if (dragCaptureTarget && activePointerId !== null) {
    try {
      if (dragCaptureTarget.hasPointerCapture(activePointerId)) {
        dragCaptureTarget.releasePointerCapture(activePointerId)
      }
    } catch {}
  }
  dragCaptureTarget = null
  activePointerId = null
}

function onSheetPointerDown(event: PointerEvent) {
  if (!isMobile.value || activePointerId !== null) return
  if (event.button !== 0 && event.pointerType === 'mouse') return
  const target = event.target as HTMLElement | null
  if (target?.closest('button, a, input, select, textarea, [data-no-drag]')) return
  const el = dialogEl.value
  if (!el || !el.open) return

  // Allow catching the drawer mid-close or mid-snap-back seamlessly.
  const interrupted = dialogState.value === 'closing'
  if (interrupted) {
    clearTimers()
    restoreFocusOnClose = false
    dialogState.value = 'open'
    transfers.openPanel()
  }

  const startOffset = currentTranslateY(el)
  activePointerId = event.pointerId
  dragStartY = event.clientY
  dragStartOffset = startOffset
  dragOffset = startOffset
  dragLastY = event.clientY
  dragLastTime = performance.now()
  dragVelocity = 0
  dragMoved = false

  el.style.transition = 'none'
  el.style.transform = `translate3d(0, ${startOffset}px, 0)`

  const captureEl = event.currentTarget as HTMLElement
  dragCaptureTarget = captureEl
  try {
    captureEl.setPointerCapture(event.pointerId)
  } catch {}
}

function onSheetPointerMove(event: PointerEvent) {
  if (activePointerId !== event.pointerId) return
  const el = dialogEl.value
  if (!el) return

  const rawDelta = event.clientY - dragStartY
  const total = dragStartOffset + rawDelta
  // 1:1 tracking downward; gentle rubber-band resistance upward past rest.
  dragOffset = total >= 0 ? total : -Math.sqrt(-total) * 2.5
  if (Math.abs(rawDelta) > 4) dragMoved = true

  const now = performance.now()
  const dt = now - dragLastTime
  if (dt >= 8) {
    const inst = (event.clientY - dragLastY) / dt
    dragVelocity = dragVelocity * 0.4 + inst * 0.6
    dragLastY = event.clientY
    dragLastTime = now
  }

  el.style.transform = `translate3d(0, ${dragOffset}px, 0)`
}

function onSheetPointerEnd(event: PointerEvent) {
  if (activePointerId !== event.pointerId) return
  const el = dialogEl.value
  const offset = dragOffset
  const velocity = dragVelocity
  const moved = dragMoved
  releaseDragCapture()
  dragOffset = 0
  dragVelocity = 0
  dragMoved = false

  if (!el || !el.open) return
  if (!moved) {
    resetDialogInlineStyles()
    return
  }

  const height = Math.max(1, el.getBoundingClientRect().height)
  const threshold = Math.min(DISMISS_DISTANCE_MAX, height * DISMISS_DISTANCE_RATIO)
  const shouldDismiss = event.type !== 'pointercancel'
    && (offset > threshold || (offset > 24 && velocity > DISMISS_VELOCITY_PX_MS))

  if (shouldDismiss) {
    minimize(true)
    return
  }

  if (reducedMotion.value) {
    resetDialogInlineStyles()
    return
  }

  // Snap back cleanly along the same drawer curve; cleared once settled.
  el.style.transition = 'transform 240ms cubic-bezier(0.32, 0.72, 0, 1)'
  el.style.transform = 'translate3d(0, 0, 0)'
  closeTimer = window.setTimeout(() => {
    closeTimer = 0
    if (activePointerId === null && dialogState.value === 'open') {
      resetDialogInlineStyles()
    }
  }, 260)
}

watch(
  () => transfers.panelOpen,
  (open) => {
    if (open) void nextTick(startOpen)
    else if (dialogState.value === 'open') startClose({ restoreFocus: restoreFocusOnClose })
  },
  { immediate: true },
)

watch(
  () => (site.online ? site.user?.id ?? null : null),
  () => {
    releaseDragCapture()
    startClose({ immediate: true, restoreFocus: false })
  },
  { flush: 'sync' },
)

watch(
  () => transfers.hasItems,
  (has) => {
    if (!has && dialogEl.value?.open) {
      startClose({ immediate: true, restoreFocus: false })
    }
  },
)

function itemLoaded(item: DiskTransferItem): number {
  if (item.status === 'completed') return item.size
  if (item.status === 'uploading' || item.status === 'finishing') {
    return Math.min(item.size, Math.max(item.confirmed, item.sent))
  }
  return Math.min(item.size, item.confirmed)
}

function itemPercent(item: DiskTransferItem): number {
  if (item.status === 'completed') return 100
  if (item.size <= 0) return item.status === 'finishing' ? 100 : 0
  return Math.min(100, Math.floor((itemLoaded(item) / item.size) * 100))
}

function itemRatio(item: DiskTransferItem): number {
  return Math.max(0, Math.min(1, itemPercent(item) / 100))
}

function statusLabel(status: DiskTransferStatus, cancelling = false): string {
  if (cancelling) return site.t('Отменяем…', 'Cancelling…')
  switch (status) {
    case 'queued':
      return site.t('В очереди', 'Queued')
    case 'uploading':
      return site.t('Загрузка', 'Uploading')
    case 'retrying':
      return site.t('Восстанавливаем соединение', 'Reconnecting')
    case 'finishing':
      return site.t('Сохраняем файл', 'Saving file')
    case 'paused':
      return site.t('На паузе', 'Paused')
    case 'error':
      return site.t('Ошибка', 'Error')
    case 'completed':
      return site.t('Готово', 'Completed')
  }
}

function itemMeta(item: DiskTransferItem): string {
  const bytes = `${formatTransferBytes(itemLoaded(item), site.locale)} / ${formatTransferBytes(item.size, site.locale)}`
  const parts = [statusLabel(item.status, item.cancelling), `${itemPercent(item)}%`, bytes]
  if (item.status === 'uploading' && item.speedBps > 0) {
    parts.push(formatTransferSpeed(item.speedBps, site.locale))
    const eta = formatTransferEta(item.etaSeconds, site.locale)
    if (eta) parts.push(eta)
  }
  return parts.join(' · ')
}

function canPause(item: DiskTransferItem): boolean {
  return !item.cancelling && (item.status === 'queued' || item.status === 'uploading' || item.status === 'retrying')
}

function canResume(item: DiskTransferItem): boolean {
  return !item.cancelling && (item.status === 'paused' || item.status === 'error')
}

function canCancel(item: DiskTransferItem): boolean {
  return !item.cancelling && item.status !== 'finishing' && item.status !== 'completed'
}

const multipleUploads = computed(() => transfers.items.length > 1)
const canPauseAll = computed(() => multipleUploads.value && transfers.items.some(canPause))
const canResumeAll = computed(() => multipleUploads.value && transfers.items.some(canResume))

const panelTitle = computed(() => {
  const total = transfers.items.length
  if (total < 2) return site.t('Загрузки', 'Uploads')
  if (transfers.summaryState === 'completed') {
    return site.t(`Загружено: ${total}`, `Uploaded: ${total}`)
  }
  if (transfers.summaryState === 'paused') {
    return site.t(`Загрузки на паузе (${total})`, `Uploads paused (${total})`)
  }
  if (transfers.summaryState === 'error') {
    return site.t(`Требуется внимание (${transfers.errorCount})`, `Needs attention (${transfers.errorCount})`)
  }
  const current = Math.min(total, transfers.completedCount + 1)
  return site.t(`Загрузка ${current} из ${total}`, `Uploading ${current} of ${total}`)
})

const summaryMeta = computed(() => {
  const bytes = `${formatTransferBytes(transfers.loadedBytes, site.locale)} / ${formatTransferBytes(transfers.totalBytes, site.locale)}`
  const parts = [`${transfers.percent}%`, bytes]
  if (transfers.summaryState === 'uploading' && transfers.totalSpeedBps > 0) {
    parts.push(formatTransferSpeed(transfers.totalSpeedBps, site.locale))
  } else if (transfers.summaryState === 'retrying') {
    parts.push(site.t('Повтор соединения', 'Reconnecting'))
  } else if (transfers.summaryState === 'finishing') {
    parts.push(site.t('Сохраняем…', 'Saving…'))
  } else if (transfers.summaryState === 'paused') {
    parts.push(site.t('На паузе', 'Paused'))
  } else if (transfers.summaryState === 'error') {
    parts.push(site.t('Ошибка', 'Error'))
  } else if (transfers.summaryState === 'completed') {
    parts.push(site.t('Готово', 'Done'))
  }
  return parts.join(' · ')
})

const floatingLabel = computed(() => {
  const total = transfers.items.length
  if (transfers.summaryState === 'completed') {
    return site.t(`Загружено: ${total}`, `Uploaded: ${total}`)
  }
  if (transfers.summaryState === 'error') {
    return site.t(`Ошибка загрузки · ${transfers.errorCount}`, `Upload error · ${transfers.errorCount}`)
  }
  if (transfers.summaryState === 'paused') {
    return site.t(`На паузе · ${transfers.percent}%`, `Paused · ${transfers.percent}%`)
  }
  if (transfers.summaryState === 'retrying') {
    return site.t(`Повтор · ${transfers.percent}%`, `Retrying · ${transfers.percent}%`)
  }
  if (transfers.summaryState === 'finishing') {
    return site.t(`Сохраняем · ${transfers.percent}%`, `Saving · ${transfers.percent}%`)
  }
  return total > 1
    ? site.t(`Загрузка ${Math.min(total, transfers.completedCount + 1)}/${total} · ${transfers.percent}%`, `Uploading ${Math.min(total, transfers.completedCount + 1)}/${total} · ${transfers.percent}%`)
    : site.t(`Загрузка · ${transfers.percent}%`, `Uploading · ${transfers.percent}%`)
})

const floatingSub = computed(() => {
  if (transfers.summaryState === 'uploading' && transfers.totalSpeedBps > 0) {
    return formatTransferSpeed(transfers.totalSpeedBps, site.locale)
  }
  if (transfers.summaryState === 'completed') {
    return site.t('Открыть список', 'View files')
  }
  if (transfers.summaryState === 'error') {
    return site.t('Открыть для повтора', 'Open to retry')
  }
  return `${formatTransferBytes(transfers.loadedBytes, site.locale)} / ${formatTransferBytes(transfers.totalBytes, site.locale)}`
})

const overallRatio = computed(() => Math.max(0, Math.min(1, transfers.percent / 100)))
</script>

<template>
  <Transition name="upload-fab">
    <div v-if="transfers.showFloating" class="upload-fab-wrap">
      <button
        ref="triggerEl"
        type="button"
        class="upload-fab"
        :class="`state-${transfers.summaryState}`"
        :aria-label="site.t(`Открыть панель загрузок: ${floatingLabel}`, `Open uploads panel: ${floatingLabel}`)"
        :title="site.t('Открыть панель загрузок', 'Open uploads panel')"
        @pointerdown="startTriggerTap"
        @pointerup="finishTriggerTap"
        @pointercancel="triggerTap=null"
        @click="transfers.openPanel()"
      >
        <span class="upload-fab-icon" aria-hidden="true">
          <LoaderCircle
            v-if="transfers.summaryState === 'uploading' || transfers.summaryState === 'retrying' || transfers.summaryState === 'finishing'"
            class="upload-spin"
            :size="18"
          />
          <Pause v-else-if="transfers.summaryState === 'paused'" :size="18" />
          <TriangleAlert v-else-if="transfers.summaryState === 'error'" :size="18" />
          <CheckCircle2 v-else :size="18" />
        </span>
        <span class="upload-fab-copy">
          <strong>{{ floatingLabel }}</strong>
          <small>{{ floatingSub }}</small>
          <span
            class="upload-bar upload-fab-bar"
            role="progressbar"
            :aria-label="site.t('Общий прогресс загрузки', 'Overall upload progress')"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="transfers.percent"
          >
            <span class="upload-bar-fill" :style="{ transform: `scaleX(${overallRatio})` }" />
          </span>
        </span>
      </button>
      <button
        v-if="!transfers.hasPending"
        type="button"
        class="upload-fab-dismiss"
        :aria-label="site.t('Скрыть завершенные загрузки', 'Dismiss completed uploads')"
        :title="site.t('Скрыть', 'Dismiss')"
        @click="transfers.clearCompleted()"
      >
        <X :size="16" aria-hidden="true" />
      </button>
    </div>
  </Transition>

  <dialog
    ref="dialogEl"
    class="upload-dialog"
    :data-state="dialogState"
    aria-labelledby="disk-uploads-title"
    :aria-describedby="multipleUploads?'disk-uploads-summary':undefined"
    @cancel="onDialogCancel"
    @pointerdown="onDialogPointerDown"
    @click="onDialogClick"
    @transitionend="onDialogTransitionEnd"
  >
    <div
      class="upload-sheet-chrome"
      @pointerdown="onSheetPointerDown"
      @pointermove="onSheetPointerMove"
      @pointerup="onSheetPointerEnd"
      @pointercancel="onSheetPointerEnd"
    >
      <div class="upload-handle" aria-hidden="true">
        <span />
      </div>

      <header class="upload-head">
        <div class="upload-head-main">
          <span class="upload-head-badge" :class="`state-${transfers.summaryState}`" aria-hidden="true">
            <LoaderCircle
              v-if="transfers.summaryState === 'uploading' || transfers.summaryState === 'retrying' || transfers.summaryState === 'finishing'"
              class="upload-spin"
              :size="18"
            />
            <Pause v-else-if="transfers.summaryState === 'paused'" :size="18" />
            <TriangleAlert v-else-if="transfers.summaryState === 'error'" :size="18" />
            <CheckCircle2 v-else-if="transfers.summaryState === 'completed'" :size="18" />
            <Upload v-else :size="18" />
          </span>
          <div class="upload-head-text">
            <h2 id="disk-uploads-title">{{ panelTitle }}</h2>
            <p v-if="multipleUploads" id="disk-uploads-summary">{{ summaryMeta }}</p>
          </div>
        </div>
        <div class="upload-head-actions" data-no-drag>
          <button
            v-if="canPauseAll"
            type="button"
            class="upload-icon-btn"
            :aria-label="site.t('Приостановить все загрузки', 'Pause all uploads')"
            :title="site.t('Пауза для всех', 'Pause all')"
            @click="transfers.pauseAll()"
          >
            <Pause :size="18" aria-hidden="true" />
          </button>
          <button
            v-else-if="canResumeAll"
            type="button"
            class="upload-icon-btn"
            :aria-label="site.t('Продолжить все загрузки', 'Resume all uploads')"
            :title="site.t('Продолжить все', 'Resume all')"
            @click="transfers.resumeAll()"
          >
            <Play :size="18" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="upload-icon-btn"
            autofocus
            :aria-label="site.t('Свернуть панель загрузок', 'Minimize uploads panel')"
            :title="site.t('Свернуть', 'Minimize')"
            @click="minimize(false)"
          >
            <ChevronDown :size="20" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div v-if="multipleUploads" class="upload-overall">
        <div
          class="upload-bar"
          :class="`state-${transfers.summaryState}`"
          role="progressbar"
          :aria-label="site.t('Общий прогресс очереди загрузок', 'Overall upload queue progress')"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="transfers.percent"
        >
          <span class="upload-bar-fill" :style="{ transform: `scaleX(${overallRatio})` }" />
        </div>
      </div>
    </div>

    <div class="upload-list-scroll">
      <ul v-if="transfers.items.length" class="upload-list">
        <li
          v-for="item in transfers.items"
          :key="item.id"
          class="upload-row"
          :class="`state-${item.status}`"
        >
          <div class="upload-row-body">
            <div class="upload-row-top">
              <strong :title="item.name">{{ item.name }}</strong>
              <span v-if="item.shared" class="upload-scope" :title="site.t('Общий диск', 'Shared drive')">
                <Cloud :size="12" aria-hidden="true" />
                {{ site.t('Общий', 'Shared') }}
              </span>
            </div>

            <div
              class="upload-bar"
              :class="`state-${item.status}`"
              role="progressbar"
              :aria-label="site.t(`Прогресс загрузки ${item.name}`, `Upload progress for ${item.name}`)"
              aria-valuemin="0"
              aria-valuemax="100"
              :aria-valuenow="itemPercent(item)"
            >
              <span class="upload-bar-fill" :style="{ transform: `scaleX(${itemRatio(item)})` }" />
            </div>

            <small class="upload-row-meta">{{ itemMeta(item) }}</small>
            <small v-if="item.error" class="upload-row-error" role="alert">{{ item.error }}</small>
          </div>

          <div class="upload-row-actions">
            <button
              v-if="canPause(item)"
              type="button"
              class="upload-icon-btn"
              :aria-label="site.t(`Приостановить загрузку ${item.name}`, `Pause upload ${item.name}`)"
              :title="site.t('Пауза', 'Pause')"
              @click="transfers.pauseItem(item.id)"
            >
              <Pause :size="18" aria-hidden="true" />
            </button>
            <button
              v-else-if="canResume(item)"
              type="button"
              class="upload-icon-btn"
              :aria-label="item.status === 'error'
                ? site.t(`Повторить загрузку ${item.name}`, `Retry upload ${item.name}`)
                : site.t(`Продолжить загрузку ${item.name}`, `Resume upload ${item.name}`)"
              :title="item.status === 'error' ? site.t('Повторить', 'Retry') : site.t('Продолжить', 'Resume')"
              @click="transfers.resumeItem(item.id)"
            >
              <RotateCcw v-if="item.status === 'error'" :size="18" aria-hidden="true" />
              <Play v-else :size="18" aria-hidden="true" />
            </button>
            <span
              v-else-if="item.status === 'finishing' || item.cancelling"
              class="upload-icon-btn static"
              aria-hidden="true"
            >
              <LoaderCircle class="upload-spin" :size="18" />
            </span>

            <button
              v-if="canCancel(item)"
              type="button"
              class="upload-icon-btn danger"
              :aria-label="site.t(`Отменить загрузку ${item.name}`, `Cancel upload ${item.name}`)"
              :title="site.t('Отменить', 'Cancel')"
              @click="transfers.cancelItem(item.id)"
            >
              <X :size="18" aria-hidden="true" />
            </button>
            <button
              v-else-if="item.status === 'completed'"
              type="button"
              class="upload-icon-btn"
              :aria-label="site.t(`Убрать ${item.name} из списка`, `Remove ${item.name} from list`)"
              :title="site.t('Убрать из списка', 'Remove from list')"
              @click="transfers.removeItem(item.id)"
            >
              <X :size="18" aria-hidden="true" />
            </button>
          </div>
        </li>
      </ul>
    </div>

    <footer v-if="multipleUploads && transfers.completedCount > 0" class="upload-foot">
      <button type="button" class="upload-foot-btn" @click="transfers.clearCompleted()">
        <Trash2 :size="15" aria-hidden="true" />
        {{ site.t('Очистить завершенные', 'Clear completed') }}
      </button>
    </footer>
  </dialog>
</template>

<style scoped>
.upload-fab-wrap {
  position: fixed;
  inset-inline-end: max(16px, env(safe-area-inset-right, 0px));
  inset-block-end: max(16px, env(safe-area-inset-bottom, 0px));
  z-index: 30;
  display: flex;
  align-items: stretch;
  gap: 6px;
  max-width: min(340px, calc(100vw - 24px));
}

.upload-fab {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 56px;
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--well);
  color: var(--text);
  box-shadow: 0 10px 28px rgb(0 0 0 / 28%);
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 12px;
  text-align: left;
  touch-action: manipulation;
  transition:
    transform 160ms cubic-bezier(0.23, 1, 0.32, 1),
    background-color 150ms ease,
    border-color 150ms ease;
}

.upload-fab:active {
  transform: scale(0.97);
}
.upload-fab > * { pointer-events:none }

.upload-fab.state-error {
  border-color: var(--error-line);
}

.upload-fab.state-completed {
  border-color: var(--active-line);
}

.upload-fab-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--active);
  color: var(--workspace-accent-text);
}

.upload-fab.state-error .upload-fab-icon {
  background: var(--error-bg);
  color: var(--error);
}

.upload-fab.state-paused .upload-fab-icon {
  background: var(--warn-bg);
  color: var(--warn);
}

.upload-fab-copy {
  display: grid;
  gap: 3px;
  min-width: 0;
  flex: 1 1 auto;
}

.upload-fab-copy strong {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}

.upload-fab-copy small {
  font-size: 12px;
  line-height: 1.2;
  color: var(--dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}

.upload-fab-bar {
  margin-top: 4px;
}

.upload-fab-dismiss {
  flex: none;
  min-width: 44px;
  min-height: 44px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--well);
  color: var(--dim);
  box-shadow: 0 10px 28px rgb(0 0 0 / 28%);
  display: grid;
  place-items: center;
  touch-action: manipulation;
  transition:
    transform 140ms cubic-bezier(0.23, 1, 0.32, 1),
    background-color 150ms ease,
    color 150ms ease;
}

.upload-fab-dismiss:active {
  transform: scale(0.95);
}

/* Native dialog modal (desktop) */
.upload-dialog {
  padding: 0;
  width: min(560px, calc(100vw - 32px));
  max-width: none;
  max-height: min(76dvh, 640px);
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--well);
  color: var(--text);
  box-shadow: 0 18px 56px rgb(0 0 0 / 34%);
  overflow: hidden;
  opacity: 0;
  transform: translate3d(0, 8px, 0) scale(0.96);
  transform-origin: center;
  transition:
    opacity 180ms cubic-bezier(0.23, 1, 0.32, 1),
    transform 220ms cubic-bezier(0.23, 1, 0.32, 1);
}

.upload-dialog[open] {
  display: flex;
  flex-direction: column;
}

.upload-dialog[data-state='open'] {
  opacity: 1;
  transform: translate3d(0, 0, 0) scale(1);
}

.upload-dialog[data-state='closing'] {
  opacity: 0;
  transform: translate3d(0, 6px, 0) scale(0.96);
  transition-duration: 180ms;
}

.upload-dialog::backdrop {
  background: var(--backdrop);
  backdrop-filter: none;
  opacity: 0;
  transition: opacity 220ms cubic-bezier(0.23, 1, 0.32, 1);
}

.upload-dialog[data-state='open']::backdrop {
  opacity: 1;
}

.upload-dialog[data-state='closing']::backdrop {
  opacity: 0;
  transition-duration: 180ms;
}

.upload-sheet-chrome {
  flex: none;
  background: var(--well);
}

.upload-handle {
  display: none;
}

.upload-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 16px 12px 12px 18px;
}

.upload-head-main {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1 1 auto;
}

.upload-head-badge {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: var(--active);
  color: var(--workspace-accent-text);
}

.upload-head-badge.state-error {
  background: var(--error-bg);
  color: var(--error);
}

.upload-head-badge.state-paused {
  background: var(--warn-bg);
  color: var(--warn);
}

.upload-head-text {
  min-width: 0;
  flex: 1 1 auto;
}

.upload-head-text h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  line-height: 1.25;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}

.upload-head-text p {
  margin: 2px 0 0;
  font-size: 13px;
  color: var(--dim);
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.upload-head-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.upload-overall {
  padding: 0 18px 14px;
  border-bottom: 1px solid var(--line);
}

.upload-bar {
  position: relative;
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}

.upload-bar-fill {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
  transform-origin: left center;
  transform: scaleX(0);
  transition: transform 140ms linear;
}

.upload-bar.state-error .upload-bar-fill {
  background: var(--error);
}

.upload-bar.state-paused .upload-bar-fill,
.upload-bar.state-retrying .upload-bar-fill {
  background: var(--warn);
}

.upload-list-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}

.upload-list {
  list-style: none;
  margin: 0;
  padding: 6px 0;
}

.upload-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 10px 12px 18px;
}

.upload-row + .upload-row {
  border-top: 1px solid color-mix(in srgb, var(--line) 55%, transparent);
}

.upload-row-body {
  display: grid;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.upload-row-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.upload-row-top strong {
  font-size: 14px;
  font-weight: 550;
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.upload-scope {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--control-bg);
  color: var(--dim);
  font-size: 11px;
  font-weight: 550;
  line-height: 1.25;
}

.upload-row-meta {
  font-size: 12px;
  line-height: 1.35;
  color: var(--dim);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.upload-row-error {
  font-size: 12px;
  line-height: 1.35;
  color: var(--error);
  overflow-wrap: anywhere;
}

.upload-row-actions {
  display: flex;
  align-items: center;
  gap: 0;
  flex: none;
}

.upload-icon-btn {
  display: grid;
  place-items: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0;
  border-radius: 10px;
  color: var(--dim);
  background: transparent;
  transition:
    transform 140ms cubic-bezier(0.23, 1, 0.32, 1),
    background-color 150ms ease,
    color 150ms ease;
}

.upload-icon-btn.static {
  cursor: default;
  color: var(--workspace-accent-text);
}

.upload-icon-btn:active:not(.static):enabled {
  transform: scale(0.95);
}

.upload-icon-btn:focus-visible,
.upload-fab:focus-visible,
.upload-fab-dismiss:focus-visible,
.upload-foot-btn:focus-visible {
  outline: 2px solid var(--workspace-accent-text);
  outline-offset: 2px;
}

.upload-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 8px 14px;
  border-top: 1px solid var(--line);
  background: var(--well);
}

.upload-foot-btn {
  min-height: 40px;
  padding: 0 12px;
  border-radius: 9px;
  color: var(--dim);
  font-size: 13px;
  font-weight: 550;
  gap: 7px;
  transition:
    transform 140ms cubic-bezier(0.23, 1, 0.32, 1),
    background-color 150ms ease,
    color 150ms ease;
}

.upload-foot-btn:active {
  transform: scale(0.97);
}

.upload-spin {
  animation: upload-rotate 900ms linear infinite;
}

@keyframes upload-rotate {
  to {
    transform: rotate(360deg);
  }
}

/* Floating widget transition */
.upload-fab-enter-active {
  transition:
    opacity 200ms cubic-bezier(0.23, 1, 0.32, 1),
    transform 200ms cubic-bezier(0.23, 1, 0.32, 1);
}

.upload-fab-leave-active {
  transition:
    opacity 160ms cubic-bezier(0.23, 1, 0.32, 1),
    transform 160ms cubic-bezier(0.23, 1, 0.32, 1);
}

.upload-fab-enter-from,
.upload-fab-leave-to {
  opacity: 0;
  transform: translate3d(0, 12px, 0) scale(0.97);
}

@media (hover: hover) and (pointer: fine) {
  .upload-fab:hover {
    background: var(--surface);
    border-color: var(--active-line);
  }

  .upload-fab-dismiss:hover {
    background: var(--surface);
    color: var(--text);
  }

  .upload-icon-btn:hover:not(.static):enabled {
    background: var(--control-hover);
    color: var(--text);
  }

  .upload-icon-btn.danger:hover:enabled {
    background: var(--error-bg);
    color: var(--error);
  }

  .upload-foot-btn:hover {
    background: var(--control-hover);
    color: var(--text);
  }
}

/* Mobile bottom drawer */
@media (max-width: 680px) {
  .upload-fab-wrap {
    inset-inline: auto max(12px, env(safe-area-inset-right, 0px));
    inset-block-end: calc(var(--mobile-bar-height, 0px) + 10px);
    width:min(240px,calc(100vw - 24px));
    max-width:none;
  }

  .upload-dialog {
    inset: auto 0 0 0;
    margin: 0;
    width: 100%;
    max-width: none;
    max-height: min(86dvh, 680px);
    border-inline: 0;
    border-bottom: 0;
    border-radius: 18px 18px 0 0;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    opacity: 1;
    transform: translate3d(0, 100%, 0);
    transition: transform 320ms cubic-bezier(0.32, 0.72, 0, 1);
  }

  .upload-dialog[data-state='open'] {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }

  .upload-dialog[data-state='closing'] {
    opacity: 1;
    transform: translate3d(0, 100%, 0);
    transition: transform 240ms cubic-bezier(0.32, 0.72, 0, 1);
  }

  .upload-dialog::backdrop {
    transition: opacity 280ms cubic-bezier(0.32, 0.72, 0, 1);
  }

  .upload-dialog[data-state='closing']::backdrop {
    transition-duration: 240ms;
  }

  .upload-sheet-chrome {
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .upload-handle {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 28px;
    padding: 10px 0 2px;
    cursor: grab;
  }

  .upload-handle span {
    width: 38px;
    height: 4px;
    border-radius: 999px;
    background: var(--line);
  }

  .upload-head {
    padding: 6px 8px 12px 16px;
  }

  .upload-overall {
    padding: 0 16px 12px;
  }

  .upload-row {
    padding: 12px 6px 12px 16px;
  }

  .upload-foot {
    padding: 8px 12px 10px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .upload-dialog,
  .upload-dialog[data-state='closing'],
  .upload-dialog::backdrop,
  .upload-fab-enter-active,
  .upload-fab-leave-active {
    transform: none !important;
    transition: opacity 120ms ease !important;
  }

  .upload-spin {
    animation: none;
  }
}
</style>
