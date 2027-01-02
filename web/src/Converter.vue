<script setup lang="ts">
import { computed, ref, reactive, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { Sticker, Smile, Download, RefreshCw, ShieldCheck, ArrowRight, LoaderCircle, Film, Undo2, FolderOpen, CloudUpload, ImagePlus, Check, Move, Lock, Unlock, ChevronDown, Upload, X, PackagePlus } from 'lucide-vue-next'
import './workspace-surfaces.css'
import './editor.css'
import Timeline from './Timeline.vue'
import FrameTools from './FrameTools.vue'
import { useSite } from './store'
import { errorText, editorFile, get, post, uploadFile, type Pack } from './api'
import DriveFilePicker from './DriveFilePicker.vue'
import type { DrivePickerAccept, DrivePickerFile } from './drivePicker'
import {
  ASPECT_PRESETS,
  EMOTE_LIMITS,
  adjustLinkedDimension,
  fitAspectWithin,
  fitWithin,
  presetAspectRatio,
  previewBoxSize,
  resolveKindSwitch,
  validateDimensions,
  type AspectPreset,
  type EmoteKind,
} from './mediaDimensions'
declare global { var mediaWorkerSource: string }
import type { Media, Reply, Options, Request } from './media'

const props = defineProps<{ source?: File }>()
const emit = defineEmits<{ saved: [id: string]; added: [packId: string, kind: EmoteKind] }>()
const site = useSite()

type Output = { url: string, filename: string, blob: Blob, count: number }
type PlayCacheKey = { start: number, seconds: number, fps: number }
type SectionKey = 'type' | 'frame' | 'dimensions' | 'playback' | 'export'

const formats = ['webp', 'avif', 'png'] as const
const kinds = { sticker: ['Стикер', Sticker], emoji: ['Эмодзи', Smile] } as const
const kind = ref<EmoteKind>('sticker')
const limits = computed(() => EMOTE_LIMITS[kind.value])
const sizes = computed(() => limits.value.presets)
const original = { zoom: 1, rotation: 0, flip: false, panX: 0, panY: 0, fill: false }
const opts = reactive<Required<Omit<Options, 'kind'>>>({
  ...original,
  size: 256,
  width: 256,
  height: 256,
  format: 'webp',
  animated: false,
  start: 0,
  seconds: 2,
  fps: 12,
  quality: 82,
})
const sizeCustomized = ref(false)
const aspectPreset = ref<AspectPreset>('1:1')
const lockAspect = ref(true)
const draftWidth = ref('256')
const draftHeight = ref('256')
const sizeNotice = ref('')
const sections = reactive<Record<SectionKey, boolean>>({
  type: true,
  frame: true,
  dimensions: true,
  playback: true,
  export: true,
})

const input = ref<HTMLInputElement>()
const canvas = ref<HTMLCanvasElement>()
const mini = ref<HTMLCanvasElement>()
const timelineRef = ref<InstanceType<typeof Timeline>>()

const info = ref<Media>()
const file = ref<File>()
const result = ref<Output>()
const status = ref('')
const error = ref('')
const over = ref(false)
const saving = ref(false)
const saved = ref(false)
const uploadedFileId = ref('')
const addedPack = ref<{ id: string; name: string; kind: EmoteKind } | null>(null)
const sourceDialog = ref<HTMLDialogElement>()
const sourceOver = ref(false)
const packDialog = ref<HTMLDialogElement>()
const packList = ref<Pack[]>([])
const packLoading = ref(false)
const packAdding = ref(false)
const packError = ref('')
const targetPackId = ref('')
const packItemName = ref('')
const creatingPack = ref(false)
const newPackName = ref('')
const driveOpen = ref(false)
const driveBusy = ref(false)
const driveError = ref('')
let sourceOutsidePress = false
let packOutsidePress = false
const estimatedBytes = ref<number>()
let estimateId = 0
const exceedsPackLimit = computed(() => (result.value?.blob.size ?? 0) > limits.value.maxMiB * 1024 ** 2)
const canAddToPack = computed(() =>
  !exceedsPackLimit.value && site.online && !!site.user && site.can('packs.view') && site.can('files.upload')
)
function isPackEditable(pack: Pack) {
  if (typeof pack.canEdit === 'boolean') return pack.canEdit
  const owned = pack.ownerId === site.user?.id
  const canManage = site.can('packs.manage') || (owned && site.can('packs.create'))
  return canManage && (!pack.official || site.can('packs.official'))
}
const matchingPacks = computed(() =>
  packList.value.filter(pack => pack.kind === kind.value && isPackEditable(pack))
)
const CONVERTER_DRIVE_ACCEPT: DrivePickerAccept = {
  mimes: ['image/png', 'image/apng', 'image/webp', 'image/avif', 'image/jpeg', 'video/mp4', 'video/x-matroska', 'video/x-msvideo'],
  extensions: ['avif', 'webp', 'png', 'apng', 'jpg', 'jpeg', 'mp4', 'mkv', 'avi'],
  maxBytes: 64 * 1024 * 1024,
  hint: 'PNG, APNG, WebP, AVIF, JPEG, MP4, MKV, AVI, до 64 МиБ. Файл остается приватным.',
}

const playhead = ref(0)
const playing = ref(false)
const playLoading = ref(false)
const stripBusy = ref(false)

const locked = computed(() => !!status.value || saving.value)
const duration = computed(() => info.value?.duration || 0)
const maxStart = computed(() => Math.max(0, Math.floor((duration.value - .1) * 100) / 100))
const maxLength = computed(() => Math.max(.1, Math.min(limits.value.seconds, Math.floor((duration.value - opts.start) * 100) / 100)))
const animated = computed(() => opts.animated && duration.value > 0)
const count = computed(() => animated.value ? Math.max(1, Math.round(opts.fps * opts.seconds)) : 1)
const dimCheck = computed(() => validateDimensions(opts.width, opts.height, kind.value, count.value))
const tooBig = computed(() => !dimCheck.value.valid)
const previewDims = computed(() => previewBoxSize(opts.width, opts.height, 384))
const isPresetSize = (n: number) => opts.width === n && opts.height === n
const boardStyle = computed(() => file.value ? { aspectRatio: `${previewDims.value.width} / ${previewDims.value.height}` } : undefined)
const outputMeta = computed(() => `${opts.width} × ${opts.height} px · ${count.value} ${count.value === 1 ? 'кадр' : count.value < 5 ? 'кадра' : 'кадров'}`)

let worker: Worker | undefined
let bitmap: ImageBitmap | undefined
let activeFrame: ImageBitmap | undefined
let activeNaturalAspect = false

let reqSeq = 0
let latestPreviewId = 0
let scrubInFlight = false
let pendingScrubTime: number | null = null

let stripToken = 0
let playToken = 0
let playFrames: ImageBitmap[] = []
let playFps = 12
let playCacheKey: PlayCacheKey | null = null
let rafId = 0
let playOriginMs = 0

function bytes(n: number) { return n < 1048576 ? (n / 1024).toFixed(1) + ' КиБ' : (n / 1048576).toFixed(1) + ' МиБ' }
function round2(n: number) { return Math.round(n * 100) / 100 }
function clamp(v: number, lo: number, hi: number) { return Math.max(lo, Math.min(hi, v)) }

function clearPlayFrames() {
  stopLoop()
  playToken++
  playLoading.value = false
  for (const frame of playFrames) frame?.close()
  playFrames = []
  playCacheKey = null
  activeFrame = undefined
  activeNaturalAspect = false
  worker?.postMessage({ cancelPlay: true } satisfies Request)
}

function stopLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
  playing.value = false
}

function stopPlayback() {
  const wasPlaying = playing.value || playLoading.value
  stopLoop()
  if (playLoading.value) {
    clearPlayFrames()
  }
  if (wasPlaying) {
    activeFrame = undefined
    activeNaturalAspect = false
    paint()
  }
}

function clear() {
  if (result.value) URL.revokeObjectURL(result.value.url)
  result.value = undefined
  saved.value = false
  uploadedFileId.value = ''
  addedPack.value = null
  if (packDialog.value?.open) packDialog.value.close()
}

function reset() {
  clearPlayFrames()
  stripToken++
  stripBusy.value = false
  scrubInFlight = false
  pendingScrubTime = null
  timelineRef.value?.resetStrip()
  worker?.terminate()
  worker = undefined
  bitmap?.close()
  bitmap = undefined
  activeFrame = undefined
  activeNaturalAspect = false
  clear()
  file.value = info.value = undefined
  playhead.value = 0
  error.value = status.value = ''
}

function paste(e: ClipboardEvent) {
  const first = e.clipboardData?.files[0]
  if (first && !locked.value) { e.preventDefault(); load(first) }
}

onMounted(() => {
  window.addEventListener('paste', paste)
  if (props.source) load(props.source)
})

onUnmounted(() => {
  window.removeEventListener('paste', paste)
  reset()
})

function syncDraftDims() {
  draftWidth.value = String(opts.width)
  draftHeight.value = String(opts.height)
  opts.size = Math.max(opts.width, opts.height)
}

function setOutputSize(width: number, height: number, customized: boolean, notice = '') {
  opts.width = width
  opts.height = height
  sizeCustomized.value = customized
  sizeNotice.value = notice
  syncDraftDims()
  clear()
  void nextTick(() => {
    pan(opts.panX, opts.panY)
    paint()
  })
}

function selectPresetSize(n: number) {
  if (locked.value) return
  aspectPreset.value = '1:1'
  setOutputSize(n, n, false)
}

function applyAspectPreset(preset: AspectPreset) {
  if (locked.value) return
  aspectPreset.value = preset
  lockAspect.value = true
  const ratio = presetAspectRatio(preset, info.value?.width, info.value?.height)
  if (!ratio) {
    sizeNotice.value = preset === 'source' ? 'Загрузите файл, чтобы взять пропорции исходника.' : ''
    return
  }
  const targetMax = Math.max(opts.width, opts.height, limits.value.defaultSize)
  const fitted = fitAspectWithin(ratio, Math.min(targetMax, limits.value.max), limits.value.max)
  setOutputSize(fitted.width, fitted.height, true)
}

function fitToSource() {
  if (locked.value || !info.value) return
  const fitted = fitWithin(info.value.width, info.value.height, limits.value.max)
  aspectPreset.value = 'source'
  setOutputSize(fitted.width, fitted.height, true)
}

function toggleAspectLock() {
  lockAspect.value = !lockAspect.value
  if (lockAspect.value && opts.width !== opts.height) {
    aspectPreset.value = 'source'
  }
}

function commitDimension(axis: 'width' | 'height') {
  const rawText = axis === 'width' ? draftWidth.value : draftHeight.value
  const parsed = Number(rawText)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    sizeNotice.value = `Введите целое число от 1 до ${limits.value.max} px.`
    syncDraftDims()
    return
  }
  const ratio = lockAspect.value && aspectPreset.value !== 'source'
    ? presetAspectRatio(aspectPreset.value, info.value?.width, info.value?.height)
    : undefined
  const next = adjustLinkedDimension(axis, parsed, opts.width, opts.height, kind.value, lockAspect.value, ratio)
  const label = kind.value === 'emoji' ? 'эмодзи' : 'стикера'
  const notice = next.clamped ? `Размер ограничен лимитом для ${label}: до ${limits.value.max} × ${limits.value.max} px.` : ''
  setOutputSize(next.width, next.height, true, notice)
}

function paint(frame?: ImageBitmap, naturalAspect = false) {
  const target = frame || activeFrame || bitmap
  const useNatural = frame ? naturalAspect : (activeFrame ? activeNaturalAspect : false)
  if (!target || !canvas.value || !info.value) return
  const { width: w, height: h } = info.value
  const cw = canvas.value.width
  const ch = canvas.value.height
  const ctx = canvas.value.getContext('2d')!
  ctx.clearRect(0, 0, cw, ch)
  ctx.save()
  ctx.translate(cw * (.5 + opts.panX), ch * (.5 + opts.panY))
  ctx.scale(opts.flip ? -1 : 1, 1)
  ctx.rotate(opts.rotation * Math.PI / 180)
  const factor = (opts.fill ? Math.max(cw / w, ch / h) : Math.min(cw / w, ch / h)) * opts.zoom
  if (useNatural) {
    const dw = w * factor
    const dh = h * factor
    ctx.drawImage(target, -dw / 2, -dh / 2, dw, dh)
  } else {
    const side = Math.max(w, h) * factor
    ctx.drawImage(target, -side / 2, -side / 2, side, side)
  }
  ctx.restore()
  if (mini.value) {
    const small = mini.value.getContext('2d')!
    small.clearRect(0, 0, 96, 96)
    const scale = Math.min(96 / cw, 96 / ch)
    const mw = cw * scale
    const mh = ch * scale
    small.drawImage(canvas.value, (96 - mw) / 2, (96 - mh) / 2, mw, mh)
  }
}

const frameActions = {
  rotate() {
    opts.rotation = (opts.rotation + 90) % 360
    opts.panX = opts.panY = 0
  },
  flip() {
    opts.flip = !opts.flip
    opts.panX = -opts.panX
  },
  reset() { Object.assign(opts, original) }
}

function changeZoom(event: Event) {
  const input = event.target as HTMLInputElement
  setZoom(Number(input.value))
  input.value = String(Math.round(opts.zoom * 100))
}

function setZoom(percent: number) {
  if (locked.value) return
  opts.zoom = clamp(Math.round(percent), 100, 300) / 100
  clear()
  pan(opts.panX, opts.panY)
}

function pan(x: number, y: number) {
  if (!info.value || locked.value || result.value) return
  const cw = canvas.value?.width || previewDims.value.width
  const ch = canvas.value?.height || previewDims.value.height
  const { width, height } = info.value
  const w = opts.rotation % 180 ? height : width, h = opts.rotation % 180 ? width : height
  const factor = (opts.fill ? Math.max(cw / w, ch / h) : Math.min(cw / w, ch / h)) * opts.zoom
  const maxX = Math.max(0, (w * factor / cw - 1) / 2)
  const maxY = Math.max(0, (h * factor / ch - 1) / 2)
  opts.panX = clamp(x, -maxX, maxX)
  opts.panY = clamp(y, -maxY, maxY)
}

let drag = { x: 0, y: 0 }
function startDrag(e: PointerEvent) {
  if (!canvas.value || !info.value || locked.value || e.button !== 0) return
  canvas.value.setPointerCapture(e.pointerId)
  drag = { x: e.clientX, y: e.clientY }
}
function move(e: PointerEvent) {
  if (!canvas.value?.hasPointerCapture(e.pointerId)) return
  const rect = canvas.value.getBoundingClientRect()
  pan(opts.panX + (e.clientX - drag.x) / Math.max(1, rect.width), opts.panY + (e.clientY - drag.y) / Math.max(1, rect.height))
  drag = { x: e.clientX, y: e.clientY }
}

function matchesPlayCache() {
  return Boolean(
    playCacheKey &&
    playFrames.length > 0 &&
    Math.abs(playCacheKey.start - opts.start) < 0.005 &&
    Math.abs(playCacheKey.seconds - opts.seconds) < 0.005 &&
    Math.abs(playCacheKey.fps - opts.fps) < 0.01
  )
}

watch([opts, kind], () => {
  clear()
  if (info.value) error.value = ''
  if (playCacheKey && !matchesPlayCache()) {
    clearPlayFrames()
  }
  paint()
}, { flush: 'post' })

function conversionOptions(): Options {
  return { ...opts, kind: kind.value, animated: animated.value }
}

watch([opts, kind, info, result, locked, playLoading, playing], (_, __, onCleanup) => {
  const id = ++estimateId
  estimatedBytes.value = undefined
  if (!info.value || result.value || locked.value || tooBig.value || playLoading.value || playing.value) return
  const timer = setTimeout(() => {
    worker?.postMessage({ estimate: conversionOptions(), estimateId: id } satisfies Request)
  }, 650)
  onCleanup(() => clearTimeout(timer))
}, { flush: 'post' })

watch(kind, (nextKind) => {
  opts.fps = Math.min(opts.fps, limits.value.fps)
  const next = resolveKindSwitch(opts.width, opts.height, nextKind, sizeCustomized.value)
  const label = nextKind === 'emoji' ? 'эмодзи' : 'стикера'
  const notice = next.clamped
    ? `Размер уменьшен до ${next.width} × ${next.height} px (лимит для ${label}: ${EMOTE_LIMITS[nextKind].max} px).`
    : ''
  setOutputSize(next.width, next.height, sizeCustomized.value, notice)
})
watch(maxLength, max => { opts.seconds = Math.min(opts.seconds, max) })
watch(() => opts.animated, (isAnim) => {
  if (!isAnim) {
    clearPlayFrames()
    requestScrub(playhead.value, true)
  } else {
    opts.start = Math.min(opts.start, maxStart.value)
  }
})

function sendPreview(time: number) {
  if (!worker || !info.value) return
  const reqId = ++reqSeq
  latestPreviewId = reqId
  scrubInFlight = true
  worker.postMessage({ previewAt: clamp(time, 0, duration.value) , reqId } satisfies Request)
}

function requestScrub(time: number, final: boolean) {
  if (!worker || !info.value || locked.value) return
  if (playing.value || playLoading.value) stopPlayback()
  if (result.value) clear()
  playhead.value = clamp(time, 0, duration.value)
  if (!animated.value) opts.start = playhead.value
  if (!scrubInFlight || final) {
    pendingScrubTime = null
    sendPreview(playhead.value)
  } else {
    pendingScrubTime = playhead.value
  }
}

function requestFilmstrip() {
  if (!worker || !info.value || duration.value <= 0) return
  stripToken++
  const token = stripToken
  stripBusy.value = true
  timelineRef.value?.resetStrip()
  const aspect = info.value.width / info.value.height
  const h = 56
  const w = Math.max(36, Math.min(112, Math.round(h * aspect)))
  const count = Math.max(8, Math.min(14, Math.round(760 / w)))
  worker.postMessage({ filmstrip: true, count, width: w, height: h, token } satisfies Request)
}

function startPlayLoop() {
  if (!playFrames.length || !animated.value) return
  playing.value = true
  playLoading.value = false
  const clipDuration = Math.max(0.1, opts.seconds)
  const rel = playhead.value >= opts.start && playhead.value < opts.start + clipDuration - 0.02
    ? playhead.value - opts.start
    : 0
  playhead.value = round2(clamp(opts.start + rel, opts.start, opts.start + clipDuration))
  playOriginMs = performance.now() - rel * 1000
  const frameStep = (now: number) => {
    if (!playing.value || !playFrames.length) return
    const elapsed = ((now - playOriginMs) / 1000) % clipDuration
    const idx = Math.min(playFrames.length - 1, Math.floor(elapsed * playFps))
    playhead.value = round2(clamp(opts.start + elapsed, opts.start, opts.start + clipDuration))
    activeFrame = playFrames[idx]
    activeNaturalAspect = true
    paint()
    rafId = requestAnimationFrame(frameStep)
  }
  rafId = requestAnimationFrame(frameStep)
}

function togglePlay() {
  if (!worker || !info.value || !animated.value || locked.value) return
  if (playing.value || playLoading.value) {
    stopPlayback()
    sendPreview(playhead.value)
    return
  }
  if (result.value) clear()
  if (matchesPlayCache()) {
    startPlayLoop()
    return
  }
  clearPlayFrames()
  playToken++
  const token = playToken
  playLoading.value = true
  playCacheKey = { start: opts.start, seconds: opts.seconds, fps: opts.fps }
  worker.postMessage({
    playClip: true,
    start: opts.start,
    seconds: opts.seconds,
    fps: opts.fps,
    token,
  } satisfies Request)
}

function onTrimChange(newStart: number, newSeconds: number, focusTime: number, final: boolean) {
  if (locked.value || !info.value) return
  if (playing.value || playLoading.value) stopPlayback()
  opts.start = newStart
  if (animated.value) opts.seconds = Math.min(newSeconds, maxLength.value)
  playhead.value = clamp(focusTime, 0, duration.value)
  requestScrub(playhead.value, final)
}

function stepFrame(delta: number) {
  if (!info.value || locked.value || duration.value <= 0) return
  const baseFps = animated.value ? opts.fps : Math.min(60, Math.max(6, info.value.sourceFps || 24))
  const step = Math.max(0.01, Math.round((1 / baseFps) * 1000) / 1000)
  const target = round2(clamp(playhead.value + delta * step, 0, duration.value))
  requestScrub(target, true)
}

function markIn() {
  if (!info.value || locked.value || duration.value <= 0) return
  const s = round2(clamp(playhead.value, 0, maxStart.value))
  if (!animated.value) {
    opts.start = s
    requestScrub(s, true)
    return
  }
  const currentEnd = opts.start + opts.seconds
  const nextLen = currentEnd > s + 0.1
    ? Math.min(limits.value.seconds, round2(currentEnd - s))
    : Math.min(limits.value.seconds, round2(Math.max(0.1, duration.value - s)))
  opts.start = s
  opts.seconds = Math.min(nextLen, maxLength.value)
  requestScrub(s, true)
}

function markOut() {
  if (!info.value || locked.value || !animated.value || duration.value <= 0) return
  const targetEnd = round2(clamp(playhead.value, 0.1, duration.value))
  if (targetEnd <= opts.start + 0.05) {
    const newStart = Math.max(0, round2(targetEnd - 0.1))
    opts.start = newStart
    opts.seconds = 0.1
  } else {
    opts.seconds = round2(clamp(targetEnd - opts.start, 0.1, maxLength.value))
  }
  requestScrub(playhead.value, true)
}

function select(e: Event) {
  const target = e.target as HTMLInputElement
  load(target.files?.[0])
  target.value = ''
}

function openSourceDialog() {
  if (locked.value) return
  sourceOver.value = false
  sourceDialog.value?.showModal()
}

function chooseLocalFromDialog() {
  sourceDialog.value?.close()
  input.value?.click()
}

function chooseDriveFromDialog() {
  sourceDialog.value?.close()
  openDrivePicker()
}

function dropInSource(event: DragEvent) {
  sourceOver.value = false
  const dropped = event.dataTransfer?.files[0]
  if (!dropped) return
  sourceDialog.value?.close()
  void load(dropped)
}

function isOutsideDialog(event: PointerEvent, dialog: HTMLDialogElement) {
  const rect = dialog.getBoundingClientRect()
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
}

function onSourcePointerDown(event: PointerEvent) {
  if (!sourceDialog.value || 'closedBy' in HTMLDialogElement.prototype) return
  sourceOutsidePress = isOutsideDialog(event, sourceDialog.value)
}

function onSourcePointerUp(event: PointerEvent) {
  if (!sourceDialog.value || 'closedBy' in HTMLDialogElement.prototype) return
  if (sourceOutsidePress && isOutsideDialog(event, sourceDialog.value)) sourceDialog.value.close()
  sourceOutsidePress = false
}

function onPackPointerDown(event: PointerEvent) {
  if (!packDialog.value || 'closedBy' in HTMLDialogElement.prototype || packAdding.value) return
  packOutsidePress = isOutsideDialog(event, packDialog.value)
}

function onPackPointerUp(event: PointerEvent) {
  if (!packDialog.value || 'closedBy' in HTMLDialogElement.prototype || packAdding.value) return
  if (packOutsidePress && isOutsideDialog(event, packDialog.value)) packDialog.value.close()
  packOutsidePress = false
}

function defaultEmoteName(filename: string) {
  return filename
    .replace(/\.[^.]+$/, '')
    .replace(/-(sticker|emoji)$/i, '')
    .trim()
    .slice(0, 64)
}

async function loadEditablePacks() {
  packLoading.value = true
  packError.value = ''
  try {
    const data = await get<{ packs: Pack[] }>('/api/packs')
    packList.value = data.packs
    const available = matchingPacks.value
    if (available.length) {
      if (!available.some(pack => pack.id === targetPackId.value)) {
        targetPackId.value = available[0]!.id
      }
      creatingPack.value = false
    } else if (site.can('packs.create')) {
      targetPackId.value = ''
      creatingPack.value = true
    } else {
      targetPackId.value = ''
    }
  } catch (cause) {
    packError.value = errorText(cause)
  } finally {
    packLoading.value = false
  }
}

async function openPackPicker() {
  const output = result.value
  if (!output || !canAddToPack.value || packAdding.value) return
  packError.value = ''
  if (!packItemName.value) packItemName.value = defaultEmoteName(output.filename)
  newPackName.value = ''
  await nextTick()
  if (packDialog.value && !packDialog.value.open) packDialog.value.showModal()
  await loadEditablePacks()
}

async function addToPack() {
  const output = result.value
  if (!output || packAdding.value || packLoading.value) return
  const itemLabel = packItemName.value.trim()
  if (!itemLabel) {
    packError.value = 'Введите название.'
    return
  }
  const shouldCreate = creatingPack.value
  const packLabel = newPackName.value.trim()
  if (shouldCreate) {
    if (!site.can('packs.create') || !packLabel) {
      packError.value = 'Введите название нового набора.'
      return
    }
  } else if (!targetPackId.value) {
    packError.value = 'Выберите набор.'
    return
  }

  packAdding.value = true
  packError.value = ''
  try {
    let destPackId = targetPackId.value
    let destPackName = matchingPacks.value.find(pack => pack.id === destPackId)?.name ?? ''
    if (shouldCreate) {
      const created = await post<{ ok: true; id: string }>('/api/packs', {
        name: packLabel,
        kind: kind.value,
        official: false,
      })
      destPackId = created.id
      destPackName = packLabel
      targetPackId.value = created.id
    }

    if (!uploadedFileId.value) {
      const copy = await uploadFile(new File([output.blob], output.filename, { type: output.blob.type }))
      if (result.value !== output) return
      uploadedFileId.value = copy.id
      saved.value = true
      emit('saved', copy.id)
    }

    await post('/api/packs/' + encodeURIComponent(destPackId) + '/items', {
      fileId: uploadedFileId.value,
      name: itemLabel,
    })

    addedPack.value = { id: destPackId, name: destPackName, kind: kind.value }
    emit('added', destPackId, kind.value)
    packDialog.value?.close()
    site.note(
      kind.value === 'emoji'
        ? `Эмодзи добавлен в набор «${destPackName}»`
        : `Стикер добавлен в набор «${destPackName}»`
    )
  } catch (cause) {
    packError.value = errorText(cause)
  } finally {
    packAdding.value = false
  }
}

function openDrivePicker() {
  if (locked.value || !site.user) return
  driveError.value = ''
  driveOpen.value = true
}

async function selectFromDrive(item: DrivePickerFile) {
  if (driveBusy.value || locked.value) return
  driveBusy.value = true
  driveError.value = ''
  try {
    const loaded = await editorFile(item, { maxBytes: 64 * 1024 * 1024 })
    driveOpen.value = false
    await load(loaded)
  } catch (cause) {
    driveError.value = errorText(cause)
  } finally {
    driveBusy.value = false
  }
}

async function load(source?: File) {
  over.value = false
  if (!source || saving.value) return
  if (source.size > 64 * 1024 * 1024) { error.value = 'Выберите файл до 64 МиБ.'; return }
  reset()
  Object.assign(opts, original)
  file.value = source
  status.value = 'Чтение файла'
  if(!globalThis.mediaWorkerSource){
    status.value='Загружаем кодеки'
    const loaded=await new Promise<boolean>(resolve=>{
      const script=document.createElement('script')
      script.src='generated/codecs.js'
      script.onload=()=>{script.remove();resolve(!!globalThis.mediaWorkerSource)}
      script.onerror=()=>{script.remove();resolve(false)}
      document.head.append(script)
    })
    if(file.value!==source)return
    if(!loaded){reset();error.value='Не удалось загрузить кодеки. Проверьте соединение и выберите файл еще раз.';return}
    status.value='Чтение файла'
  }
  const url = URL.createObjectURL(new Blob([globalThis.mediaWorkerSource], { type: 'text/javascript' }))
  try { worker = new Worker(url) }
  catch { reset(); error.value = 'Не удалось запустить локальный обработчик.'; return }
  finally { URL.revokeObjectURL(url) }
  worker.onerror = () => { reset(); error.value = 'Обработчик остановлен. Попробуйте меньший файл.' }
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    if (data.estimateId !== undefined) {
      if (data.estimateId === estimateId) estimatedBytes.value = data.estimatedBytes || undefined
      return
    }
    if (data.thumb) {
      if (data.token === stripToken) {
        timelineRef.value?.drawThumb(data.thumb)
      } else {
        data.thumb.bitmap.close()
      }
      return
    }
    if (data.filmstripDone) {
      if (data.token === stripToken) stripBusy.value = false
      return
    }
    if (data.playFrame) {
      if (data.token === playToken) {
        playFrames[data.playFrame.index] = data.playFrame.bitmap
      } else {
        data.playFrame.bitmap.close()
      }
      return
    }
    if (data.playReady) {
      if (data.token === playToken) {
        playFps = data.playFps || opts.fps
        if (playFrames.length > 0 && animated.value) {
          startPlayLoop()
        } else {
          playLoading.value = false
        }
      }
      return
    }
    if (data.playError) {
      if (data.token === playToken) {
        playLoading.value = false
        playCacheKey = null
        error.value = data.playError
      }
      return
    }

    if (data.status !== undefined) {
      status.value = data.status
    }
    if (data.failure) {
      if (data.reqId && data.reqId !== latestPreviewId) return
      status.value = ''
      scrubInFlight = false
      pendingScrubTime = null
      if (!info.value) reset()
      error.value = data.failure
      return
    }
    if (data.preview) {
      if (data.reqId && data.reqId !== latestPreviewId) {
        data.preview.close()
        return
      }
      status.value = ''
      scrubInFlight = false
      if (data.info) {
        const receivedInfo = data.info
        const currentWorker = worker
        info.value = receivedInfo
        opts.start = 0
        opts.animated = receivedInfo.duration > 0
        opts.seconds = Math.min(2, maxLength.value)
        playhead.value = 0
        if (receivedInfo.duration > 0) {
          void nextTick().then(() => {
            if (worker === currentWorker && info.value && duration.value > 0) {
              requestFilmstrip()
            }
          })
        }
      }
      bitmap?.close()
      bitmap = data.preview
      if (!playing.value) {
        activeFrame = undefined
        activeNaturalAspect = false
      }
      paint()
      if (pendingScrubTime !== null && !playing.value && !status.value) {
        const nextTime = pendingScrubTime
        pendingScrubTime = null
        sendPreview(nextTime)
      }
      return
    }
    if (data.result && data.ext && data.count) {
      status.value = ''
      const filename = source.name.replace(/\.[^.]+$/, '').slice(0, 110) + '-' + kind.value + '.' + data.ext
      result.value = { url: URL.createObjectURL(data.result), filename, blob: data.result, count: data.count }
      packItemName.value = defaultEmoteName(filename)
      if (canAddToPack.value) void openPackPicker()
    }
  }
  worker.postMessage({ file: source } satisfies Request)
}

function convert() {
  if (locked.value || tooBig.value || !worker || !info.value) return
  stopPlayback()
  clear()
  error.value = ''
  status.value = 'Подготовка'
  worker.postMessage(conversionOptions() satisfies Request)
}

async function saveCopy() {
  const output = result.value
  if (!output || locked.value || saved.value || !site.can('files.upload')) return
  saving.value = true
  error.value = ''
  try {
    const copy = await uploadFile(new File([output.blob], output.filename, { type: output.blob.type }))
    if (result.value !== output) return
    uploadedFileId.value = copy.id
    emit('saved', copy.id)
    saved.value = true
    site.note('Копия сохранена в файлах')
  } catch (cause) { error.value = errorText(cause) }
  finally { saving.value = false }
}
</script>

<template>
  <div class="studio" :class="{ 'is-empty': !file, 'has-timeline': duration > 0 }">
    <section class="workbench" aria-label="Область редактирования">
      <input ref="input" type="file" hidden aria-label="Исходный файл" accept=".avif,.webp,.png,.apng,.jpg,.jpeg,.mp4,.mkv,.avi" @change="select">
      <div v-if="file" class="source-bar spread">
        <div>
          <strong class="block truncate" :title="file.name">{{ file.name }}</strong>
          <small v-if="info">{{ info.width }} × {{ info.height }} · {{ bytes(file.size) }}{{ duration ? ' · ' + duration.toFixed(2) + ' с' : '' }}</small>
        </div>
        <button v-if="status" class="secondary" @click="reset">Отменить</button>
        <div v-else class="row" style="gap:6px;flex-wrap:wrap">
          <button type="button" class="secondary" :disabled="saving" @click="openSourceDialog"><RefreshCw :size="15" />Заменить</button>
        </div>
      </div>
      <div class="artboard" :class="{ over, blank: !file }" @dragover.prevent="over = true" @dragleave="over = false" @drop.prevent="load($event.dataTransfer?.files[0])">
        <div class="board" :style="boardStyle">
          <button v-if="!file" type="button" class="drop" data-action="choose-source" @click="openSourceDialog">
            <ImagePlus :size="28" aria-hidden="true" />
            <strong>Выбрать фото</strong>
            <span>Перетащите файл или вставьте из буфера</span>
            <small>PNG, APNG, WebP, AVIF, JPEG, MP4, MKV, AVI, до 64 МиБ</small>
          </button>
          <template v-else>
            <canvas
              v-show="!result"
              ref="canvas"
              :width="previewDims.width"
              :height="previewDims.height"
              tabindex="0"
              aria-label="Положение кадра. Перемещайте мышью или стрелками"
              @wheel.prevent="setZoom(opts.zoom * 100 - Math.sign($event.deltaY) * 5)"
              @pointerdown="startDrag"
              @pointermove="move"
              @keydown.left.prevent="pan(opts.panX - .02, opts.panY)"
              @keydown.right.prevent="pan(opts.panX + .02, opts.panY)"
              @keydown.up.prevent="pan(opts.panX, opts.panY - .02)"
              @keydown.down.prevent="pan(opts.panX, opts.panY + .02)"
            />
            <img v-if="result" alt="Результат конвертации" :src="result.url">
            <span v-if="status" role="status" class="working"><LoaderCircle class="animate-spin" />{{ status }}</span>
          </template>
        </div>
        <span v-if="file && !status" class="stamp"><Check v-if="result" :size="15" />{{ result ? 'Результат' : 'Предпросмотр' }}</span>
        <label v-if="info && !result" class="zoom-value" title="Масштаб кадра. Можно менять колесом мыши">
          <input type="number" min="100" max="300" step="1" aria-label="Масштаб" :disabled="locked"
            :value="Math.round(opts.zoom * 100)" @change="changeZoom" @keydown.enter.prevent="($event.target as HTMLInputElement).blur()">
          %
        </label>
      </div>
      <div v-if="info && (!result || !duration)" class="frame-footer">
        <small v-if="!result" class="work-hint"><Move :size="15" />Перемещайте кадр мышью или стрелками</small>
        <FrameTools v-if="!duration" :disabled="locked" :flipped="opts.flip" v-on="frameActions" />
      </div>
      <button v-if="result" class="link text-sm" :disabled="saving" @click="clear(); error = ''"><Undo2 :size="16" />Вернуться к редактированию</button>
      <span class="error" role="alert">{{ error }}</span>
    </section>

    <Timeline
      v-if="info && duration > 0"
      ref="timelineRef"
      :duration="duration"
      :start="opts.start"
      :seconds="opts.seconds"
      :fps="opts.fps"
      :max-clip="limits.seconds"
      :source-fps="info.sourceFps"
      :animated="animated"
      :playhead="playhead"
      :playing="playing"
      :play-loading="playLoading"
      :disabled="locked"
      :strip-busy="stripBusy"
      :truncated="info.truncated"
      @update:playhead="playhead = $event"
      @scrub="requestScrub"
      @trim-change="onTrimChange"
      @toggle-play="togglePlay"
      @step="stepFrame"
      @mark-in="markIn"
      @mark-out="markOut"
    >
      <FrameTools :disabled="locked" :flipped="opts.flip" v-on="frameActions" />
    </Timeline>

    <fieldset class="settings inspector" :disabled="locked">
      <section class="editor-group">
        <button type="button" class="editor-group-head" :aria-expanded="sections.type" @click="sections.type = !sections.type">
          <span>Тип</span><ChevronDown :size="15" :class="{ folded: !sections.type }" />
        </button>
        <div v-show="sections.type" class="editor-group-body">
          <div class="tabs" role="group" aria-label="Тип изображения">
            <button v-for="([label, icon], k) in kinds" :key="k" :class="{ active: kind === k }" :aria-pressed="kind === k" @click="kind = k">
              <component :is="icon" :size="19" />{{ label }}
            </button>
          </div>
          <div v-show="info" class="chat-sample" :class="{ emoji: kind === 'emoji' }">
            <div>
              <span>&lt;{{ site.user?.name || 'Игрок' }}&gt;</span> {{ kind === 'emoji' ? 'Класс!' : '' }}
              <canvas v-show="!result" ref="mini" width="96" height="96" aria-label="Вид в чате" />
              <img v-if="result" :src="result.url" alt="Результат в чате">
            </div>
            <small>В чате</small>
          </div>
        </div>
      </section>

      <section class="editor-group">
        <button type="button" class="editor-group-head" :aria-expanded="sections.frame" @click="sections.frame = !sections.frame">
          <span>Кадр и пропорции</span><ChevronDown :size="15" :class="{ folded: !sections.frame }" />
        </button>
        <div v-show="sections.frame" class="editor-group-body">
          <div class="setrow">
            <strong>Кадр</strong>
            <div class="options">
              <button :class="{ active: !opts.fill }" :aria-pressed="!opts.fill" @click="opts.fill = false; opts.panX = opts.panY = 0">Вписать</button>
              <button :class="{ active: opts.fill }" :aria-pressed="opts.fill" @click="opts.fill = true; opts.panX = opts.panY = 0">Обрезать</button>
            </div>
          </div>
          <div class="stack-row">
            <div class="spread">
              <small>Пропорции</small>
              <button type="button" class="inline-toggle" :aria-pressed="lockAspect" :title="lockAspect ? 'Свободные пропорции' : 'Сохранять пропорции'" @click="toggleAspectLock">
                <Lock v-if="lockAspect" :size="13" /><Unlock v-else :size="13" />{{ lockAspect ? 'Фикс. пропорций' : 'Свободно' }}
              </button>
            </div>
            <div class="options aspect-presets" role="group" aria-label="Пресеты пропорций">
              <button v-for="p in ASPECT_PRESETS" :key="p" type="button" :class="{ active: aspectPreset === p }" :aria-pressed="aspectPreset === p" @click="applyAspectPreset(p)">
                {{ p === 'source' ? 'Src' : p }}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="editor-group">
        <button type="button" class="editor-group-head" :aria-expanded="sections.dimensions" @click="sections.dimensions = !sections.dimensions">
          <span>Размеры</span><small class="group-meta">{{ opts.width }} × {{ opts.height }}</small><ChevronDown :size="15" :class="{ folded: !sections.dimensions }" />
        </button>
        <div v-show="sections.dimensions" class="editor-group-body">
          <div class="setrow">
            <strong>Размер</strong>
            <div class="options">
              <button v-for="n in sizes" :key="n" :aria-pressed="isPresetSize(n)" :class="{ active: isPresetSize(n) }" @click="selectPresetSize(n)">{{ n }} px</button>
            </div>
          </div>
          <div class="custom-dims">
            <label class="dim-field">
              <span>W</span>
              <input v-model="draftWidth" type="number" inputmode="numeric" min="1" :max="limits.max" step="1" aria-label="Ширина, px"
                @change="commitDimension('width')" @keydown.enter.prevent="($event.target as HTMLInputElement).blur()">
            </label>
            <label class="dim-field">
              <span>H</span>
              <input v-model="draftHeight" type="number" inputmode="numeric" min="1" :max="limits.max" step="1" aria-label="Высота, px"
                @change="commitDimension('height')" @keydown.enter.prevent="($event.target as HTMLInputElement).blur()">
            </label>
            <button v-if="info" type="button" class="secondary dim-fit" title="Подогнать под пропорции исходника" @click="fitToSource">Src</button>
          </div>
          <small class="limit-hint">Лимит для {{ kind === 'emoji' ? 'эмодзи' : 'стикера' }}: до {{ limits.max }} × {{ limits.max }} px</small>
          <small v-if="sizeNotice" class="size-notice" role="status">{{ sizeNotice }}</small>
        </div>
      </section>

      <section v-if="duration" class="editor-group">
        <button type="button" class="editor-group-head" :aria-expanded="sections.playback" @click="sections.playback = !sections.playback">
          <span class="row"><Film :size="16" />Анимация</span><ChevronDown :size="15" :class="{ folded: !sections.playback }" />
        </button>
        <div v-show="sections.playback" class="editor-group-body">
          <div class="spread">
            <strong>Включить анимацию</strong>
            <button role="switch" aria-label="Анимация" :aria-checked="opts.animated" @click="opts.animated = !opts.animated"></button>
          </div>
          <label class="setrow">
            <strong>Начало</strong>
            <span class="range"><input v-model.number="opts.start" aria-label="Начало" type="range" min="0" :max="maxStart" step=".01" @change="requestScrub(opts.start, true)">{{ opts.start.toFixed(2) }} с</span>
          </label>
          <template v-if="animated">
            <label class="setrow">
              <strong>Длительность</strong>
              <span class="range"><input v-model.number="opts.seconds" aria-label="Длительность" type="range" min=".1" :max="maxLength" step=".01">{{ opts.seconds.toFixed(2) }} с</span>
            </label>
            <label class="setrow">
              <strong>Частота</strong>
              <span class="range"><input v-model.number="opts.fps" aria-label="Частота" type="range" min="6" :max="limits.fps">{{ opts.fps }} к/с</span>
            </label>
          </template>
        </div>
      </section>

      <section class="editor-group">
        <button type="button" class="editor-group-head" :aria-expanded="sections.export" @click="sections.export = !sections.export">
          <span>Экспорт</span><small class="group-meta">{{ outputMeta }}</small><ChevronDown :size="15" :class="{ folded: !sections.export }" />
        </button>
        <div v-show="sections.export" class="editor-group-body">
          <div class="setrow export-format">
            <strong>Формат</strong>
            <div class="options">
              <button v-for="f in formats" :key="f" :aria-pressed="opts.format === f" :class="{ active: opts.format === f }" @click="opts.format = f">{{ f === 'png' && count > 1 ? 'APNG' : f === 'webp' ? 'WebP' : f.toUpperCase() }}</button>
            </div>
          </div>
          <label v-if="opts.format !== 'png'" class="setrow">
            <strong>Качество</strong>
            <span class="range"><input v-model.number="opts.quality" aria-label="Качество" type="range" min="1" max="100">{{ opts.quality }}%</span>
          </label>
        </div>
      </section>

      <small v-if="tooBig" class="error">{{ dimCheck.error }}</small>
      <small v-else-if="info" :class="exceedsPackLimit ? 'error' : 'work-hint'" aria-live="polite">
        <template v-if="result">После сжатия {{ bytes(result.blob.size) }} · </template>
        <template v-else-if="estimatedBytes">После сжатия примерно {{ bytes(estimatedBytes) }} · </template>
        Лимит набора {{ limits.maxMiB }} МиБ на файл
      </small>
      <div v-if="result" class="exported">
        <button v-if="canAddToPack" type="button" class="primary" data-action="add-to-pack" :disabled="saving || packAdding" @click="openPackPicker">
          <PackagePlus :size="18" />{{ addedPack ? 'Добавить в другой набор' : 'Добавить в набор' }}
        </button>
        <button v-if="addedPack" type="button" class="secondary" data-action="open-packs" @click="site.page = 'packs'">
          <FolderOpen :size="18" />Открыть «{{ addedPack.name }}»
        </button>
        <a :class="canAddToPack ? 'secondary savefile' : 'primary savefile'" :href="result.url" :download="result.filename"><Download :size="18" />Скачать {{ result.filename.split('.').pop()?.toUpperCase() }} · {{ bytes(result.blob.size) }}</a>
        <button v-if="saved" class="secondary" data-action="open-copy" @click="site.page = 'files'"><FolderOpen :size="18" />Показать копию на диске</button>
        <button v-else-if="site.can('files.upload')" class="secondary" data-action="save-copy" @click="saveCopy"><CloudUpload :size="18" />{{ saving ? 'Сохранение…' : 'Сохранить копию на диске' }}</button>
      </div>
      <button v-else class="primary encode" data-action="encode" :disabled="!info || tooBig" @click="convert">Конвертировать<ArrowRight :size="19" /></button>
      <small class="work-hint"><ShieldCheck :size="16" />Обработка в браузере{{ site.user ? '. Копия появится на диске при сохранении или добавлении в набор.' : '. Файл остается на устройстве.' }}</small>
    </fieldset>
    <dialog
      ref="sourceDialog"
      class="studio-dialog"
      data-source-dialog
      closedby="any"
      aria-labelledby="converter-source-title"
      @pointerdown="onSourcePointerDown"
      @pointerup="onSourcePointerUp"
      @close="sourceOver = false"
    >
      <header class="studio-dialog-head">
        <h2 id="converter-source-title">Выбрать фото</h2>
        <button type="button" class="icon" aria-label="Закрыть" @click="sourceDialog?.close()"><X :size="18" /></button>
      </header>
      <div
        class="studio-source-drop"
        :class="{ over: sourceOver }"
        @dragover.prevent="sourceOver = true"
        @dragleave="sourceOver = false"
        @drop.prevent="dropInSource"
      >
        <Upload :size="24" aria-hidden="true" />
        <strong>Перетащите файл сюда</strong>
        <small>PNG, APNG, WebP, AVIF, JPEG, MP4, MKV, AVI, до 64 МиБ</small>
      </div>
      <div class="studio-source-actions">
        <button type="button" class="primary" data-action="pick-local-file" @click="chooseLocalFromDialog">
          <ImagePlus :size="17" aria-hidden="true" />С устройства
        </button>
        <button v-if="site.user" type="button" class="secondary" data-action="pick-drive-file" @click="chooseDriveFromDialog">
          <FolderOpen :size="17" aria-hidden="true" />С диска MediaChat
        </button>
      </div>
    </dialog>

    <dialog
      ref="packDialog"
      class="studio-dialog"
      data-pack-picker-dialog
      closedby="any"
      aria-labelledby="converter-pack-title"
      @cancel="packAdding && $event.preventDefault()"
      @pointerdown="onPackPointerDown"
      @pointerup="onPackPointerUp"
    >
      <header class="studio-dialog-head">
        <h2 id="converter-pack-title">{{ kind === 'emoji' ? 'Добавить эмодзи в набор' : 'Добавить стикер в набор' }}</h2>
        <button type="button" class="icon" aria-label="Закрыть" :disabled="packAdding" @click="packDialog?.close()"><X :size="18" /></button>
      </header>
      <form class="studio-pack-form" @submit.prevent="addToPack">
        <div v-if="result" class="studio-pack-preview">
          <img :src="result.url" alt="" class="studio-pack-thumb">
          <div class="studio-pack-meta">
            <strong class="truncate">{{ result.filename }}</strong>
            <small>{{ opts.width }} × {{ opts.height }} px · {{ bytes(result.blob.size) }}</small>
          </div>
        </div>
        <small v-if="!uploadedFileId" class="work-hint">При добавлении результат сохранится на вашем диске как источник для набора.</small>
        <label class="studio-field">
          <span>{{ kind === 'emoji' ? 'Название эмодзи' : 'Название стикера' }}</span>
          <input v-model="packItemName" type="text" maxlength="64" required :disabled="packAdding">
        </label>
        <div v-if="packLoading" class="studio-pack-loading" role="status">
          <LoaderCircle :size="16" class="animate-spin" aria-hidden="true" />Загружаем наборы
        </div>
        <template v-else>
          <div v-if="!creatingPack && matchingPacks.length" class="studio-field">
            <label for="converter-target-pack">Целевой набор</label>
            <select id="converter-target-pack" v-model="targetPackId" required :disabled="packAdding">
              <option v-for="pack in matchingPacks" :key="pack.id" :value="pack.id">
                {{ pack.name }}<template v-if="typeof pack.used === 'number'"> ({{ pack.used }}/{{ pack.limit ?? 150 }})</template>
              </option>
            </select>
            <button v-if="site.can('packs.create')" type="button" class="link studio-inline-switch" :disabled="packAdding" @click="creatingPack = true">
              Создать новый набор
            </button>
          </div>
          <div v-else-if="creatingPack && site.can('packs.create')" class="studio-field">
            <label for="converter-new-pack">Название нового набора</label>
            <input id="converter-new-pack" v-model="newPackName" type="text" maxlength="64" required :disabled="packAdding">
            <button v-if="matchingPacks.length" type="button" class="link studio-inline-switch" :disabled="packAdding" @click="creatingPack = false">
              Выбрать существующий
            </button>
          </div>
          <p v-else class="work-hint">
            Нет доступных для редактирования наборов типа «{{ kind === 'emoji' ? 'Эмодзи' : 'Стикеры' }}».
          </p>
        </template>
        <span v-if="packError" class="error" role="alert">{{ packError }}</span>
        <div class="actions">
          <button type="button" class="subtle" :disabled="packAdding" @click="packDialog?.close()">Позже</button>
          <button
            type="submit"
            class="primary"
            :disabled="packAdding || packLoading || !packItemName.trim() || (!creatingPack && !targetPackId) || (creatingPack && !newPackName.trim())"
          >
            {{ packAdding ? 'Добавление' : 'Добавить' }}
          </button>
        </div>
      </form>
    </dialog>

    <DriveFilePicker
      v-if="site.user"
      v-model:open="driveOpen"
      title="Открыть файл с диска MediaChat"
      confirm-label="Открыть"
      :accept="CONVERTER_DRIVE_ACCEPT"
      :busy="driveBusy"
      :error="driveError"
      @select="selectFromDrive"
      @update:open="!$event && (driveError = '')"
    />
  </div>
</template>
