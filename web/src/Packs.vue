<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Copy,
  Eye,
  EyeOff,
  ImageOff,
  ImagePlus,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Smile,
  Sticker,
  Trash2
} from 'lucide-vue-next'
import {
  errorText,
  get,
  post,
  siteUrl,
  type FileItem,
  type FileList,
  type Pack,
  type PackItem,
  type PackItemAction,
  type PackKind
} from './api'
import { useSite } from './store'
import EntityPicker from './EntityPicker.vue'
import './workspace-surfaces.css'

const props = defineProps<{
  selectedPackId?: string
  selectedKind?: PackKind
}>()

const site = useSite()
const packs = ref<Pack[]>([])
const files = ref<FileItem[]>([])
const kind = ref<PackKind>(props.selectedKind ?? 'sticker')
const selected = ref(props.selectedPackId ?? '')
const packQuery = ref('')
const itemQuery = ref('')
const packList = ref<HTMLUListElement>()
const packHeading = ref<HTMLHeadingElement>()

const loading = ref(false)
const busy = ref(false)
const filesLoading = ref(false)
const error = ref('')
const dialogError = ref('')
const filesError = ref('')
const dialog = ref<HTMLDialogElement>()
const itemDialog = ref<HTMLDialogElement>()
const inspectedId = ref('')
const itemName = ref('')
const itemFileId = ref('')
const itemChangingFile = ref(false)
const targetPackId = ref('')
const confirmingDeleteItem = ref(false)
const mode = ref<'create' | 'edit' | 'item' | 'remove'>('create')
const name = ref('')
const fileId = ref('')
const official = ref(false)
const nameField = ref<HTMLInputElement>()
const filePicker = ref<InstanceType<typeof EntityPicker>>()

const imgState = ref<Record<string, 'loading' | 'loaded' | 'error'>>({})
const imgRetry = ref<Record<string, number>>({})

const stickerCount = computed(() => packs.value.filter(pack => pack.kind === 'sticker').length)
const emojiCount = computed(() => packs.value.filter(pack => pack.kind === 'emoji').length)
const packsByKind = computed(() => packs.value.filter(pack => pack.kind === kind.value))

const matchingPacks = computed(() => {
  const term = packQuery.value.trim().toLocaleLowerCase('ru')
  if (!term) return packsByKind.value
  return packsByKind.value.filter(pack =>
    pack.name.toLocaleLowerCase('ru').includes(term) ||
    pack.ownerName.toLocaleLowerCase('ru').includes(term)
  )
})

const active = computed(() => packsByKind.value.find(pack => pack.id === selected.value) ?? packsByKind.value[0])
const owned = computed(() => !!active.value && active.value.ownerId === site.user?.id)
const visible = computed(() => !!active.value && (owned.value || active.value.official || active.value.added || site.can('packs.manage')))
const canEdit = computed(() => !!active.value && packCanEdit(active.value))
const inspected = computed(() => active.value?.items.find(item => item.id === inspectedId.value))
const inspectedIndex = computed(() => active.value ? active.value.items.findIndex(item => item.id === inspectedId.value) : -1)
const canMoveUp = computed(() => canEdit.value && inspectedIndex.value > 0)
const canMoveDown = computed(() => !!active.value && canEdit.value && inspectedIndex.value >= 0 && inspectedIndex.value < active.value.items.length - 1)
const replacementFile = computed(() => files.value.find(file => file.id === itemFileId.value))

const orderedItems = computed(() => active.value?.items ?? [])
const hiddenCount = computed(() => orderedItems.value.filter(item => item.hidden).length)
const activeLimit = computed(() => active.value?.limit ?? 150)
const activeUsed = computed(() => {
  const pack = active.value
  if (!pack) return 0
  if (typeof pack.used === 'number') return pack.used
  return pack.items.reduce((sum, item) => sum + (item.hidden ? 0 : item.mime === 'image/apng' ? 3 : 1), 0)
})
const quotaOver = computed(() => activeUsed.value > activeLimit.value)
const quotaFull = computed(() => activeUsed.value === activeLimit.value)

const targetPackOptions = computed(() => {
  const current = active.value
  if (!current) return []
  return packs.value
    .filter(pack => pack.id !== current.id && pack.kind === current.kind && packCanEdit(pack))
    .map(pack => {
      const details: string[] = [pack.ownerName]
      if (pack.official) details.push('Официальный')
      if (typeof pack.used === 'number') details.push(`${pack.used} / ${pack.limit ?? 150} баллов`)
      return {
        value: pack.id,
        label: pack.name,
        detail: details.join(' · ')
      }
    })
})

const matchingItems = computed(() => {
  const term = itemQuery.value.trim().toLocaleLowerCase('ru')
  if (!term) return orderedItems.value
  return orderedItems.value.filter(item => item.name.toLocaleLowerCase('ru').includes(term))
})

const existingItemNames = computed(() => new Set(active.value?.items.map(item => item.name.toLocaleLowerCase('ru')) ?? []))

const selectedFile = computed(() => files.value.find(file => file.id === fileId.value))
const selectedFileUrl = computed(() => selectedFile.value ? siteUrl(selectedFile.value.url) : undefined)

const fileOptions = computed(() => {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const file of files.value) {
    if (seen.has(file.name)) duplicates.add(file.name)
    seen.add(file.name)
  }
  return files.value.map(file => {
    const details: string[] = []
    if (duplicates.has(file.name)) {
      details.push(file.ownerName + ', ' + new Date(file.createdAt).toLocaleString('ru') + ', ' + file.size.toLocaleString('ru') + ' Б')
    } else {
      details.push(formatBytes(file.size))
    }
    const baseName = file.name.replace(/\.[^.]+$/, '').toLocaleLowerCase('ru')
    if (existingItemNames.value.has(baseName)) details.push('похожее имя уже есть')
    return {
      value: file.id,
      label: file.name,
      detail: details.join(' · ')
    }
  })
})

const kindLabel = computed(() => active.value?.kind === 'emoji' ? 'Эмодзи' : 'Стикеры')
const sizeHint = computed(() => kind.value === 'emoji'
  ? 'PNG, APNG, WebP или AVIF до 16 МиБ, размер до 128×128 px.'
  : 'PNG, APNG, WebP или AVIF до 16 МиБ, размер до 512×512 px.')

let suggestedName = ''
const headings = {
  create: 'Создать набор',
  edit: 'Настройки набора',
  item: 'Добавить из файлов',
  remove: 'Удалить набор?'
}
const endpoint = (pack: Pack) => '/api/packs/' + encodeURIComponent(pack.id)

watch([kind, () => packsByKind.value.length], ([next, count], [previous]) => {
  if (next !== previous || count < 2) packQuery.value = ''
})

watch(() => [props.selectedPackId, props.selectedKind] as const, ([packId, packKind]) => {
  if (packKind) kind.value = packKind
  if (packId) selected.value = packId
})

watch(() => active.value?.id, () => {
  itemQuery.value = ''
  imgState.value = {}
  imgRetry.value = {}
})

function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes.toLocaleString('ru') + ' Б'
  if (bytes < 1024 * 1024) return (bytes / 1024).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' КиБ'
  return (bytes / (1024 * 1024)).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' МиБ'
}

function pluralItems(count: number, packKind: PackKind) {
  if (packKind === 'emoji') return `${count} эмодзи`
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return `${count} стикер`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} стикера`
  return `${count} стикеров`
}

function packCanSee(pack: Pack) {
  return pack.ownerId === site.user?.id || pack.official || pack.added || site.can('packs.manage')
}

function packCanEdit(pack: Pack) {
  if (typeof pack.canEdit === 'boolean') return pack.canEdit
  const isOwned = pack.ownerId === site.user?.id
  const canManage = site.can('packs.manage') || (isOwned && site.can('packs.create'))
  return canManage && (!pack.official || site.can('packs.official'))
}

function itemUrl(item: { id: string; url: string }) {
  const base = siteUrl(item.url)
  if (!base) return undefined
  const attempt = imgRetry.value[item.id] ?? 0
  return attempt > 0 ? `${base}${base.includes('?') ? '&' : '?'}r=${attempt}` : base
}

function onItemLoad(id: string) {
  imgState.value[id] = 'loaded'
}

function onItemError(id: string) {
  imgState.value[id] = 'error'
}

function retryItem(id: string) {
  imgState.value[id] = 'loading'
  imgRetry.value[id] = (imgRetry.value[id] ?? 0) + 1
}

function formatImage(mime?: string) {
  if (mime === 'image/webp') return 'WebP'
  return mime?.split('/')[1]?.toUpperCase() ?? 'Не определен'
}

async function openItem(item: PackItem) {
  inspectedId.value = item.id
  itemName.value = item.name
  itemFileId.value = ''
  itemChangingFile.value = false
  targetPackId.value = ''
  confirmingDeleteItem.value = false
  dialogError.value = ''
  await nextTick()
  itemDialog.value?.showModal()
}

function resetItemDialog() {
  itemFileId.value = ''
  itemChangingFile.value = false
  targetPackId.value = ''
  confirmingDeleteItem.value = false
  dialogError.value = ''
}

async function runItemAction(item: PackItem, action: PackItemAction) {
  const pack = active.value
  if (!pack || !canEdit.value || busy.value) return
  if ((action === 'move' || action === 'copy') && !targetPackId.value) return
  const messages: Record<PackItemAction, string> = {
    up: 'Порядок обновлен',
    down: 'Порядок обновлен',
    hide: 'Элемент скрыт и недоступен для отправки',
    show: 'Элемент восстановлен',
    copy: 'Элемент скопирован',
    move: 'Элемент перемещен',
    delete: 'Элемент удален'
  }
  const closeOnSuccess = action === 'move' || action === 'delete'
  busy.value = true
  dialogError.value = ''
  error.value = ''
  try {
    const payload: { action: PackItemAction; targetPackId?: string } = { action }
    if (action === 'move' || action === 'copy') payload.targetPackId = targetPackId.value
    await post(endpoint(pack) + '/items/' + encodeURIComponent(item.id) + '/action', payload)
    await load()
    if (action === 'copy') targetPackId.value = ''
    if (action === 'hide' || action === 'show') confirmingDeleteItem.value = false
    if (closeOnSuccess || (itemDialog.value?.open && !inspected.value)) {
      itemDialog.value?.close()
    }
    site.note(messages[action])
  } catch (cause) {
    const message = errorText(cause)
    if (itemDialog.value?.open) dialogError.value = message
    else error.value = message
  } finally {
    busy.value = false
  }
}

async function replaceItemFile() {
  itemChangingFile.value = true
  await loadFiles()
}

async function saveItem() {
  const pack = active.value, item = inspected.value, label = itemName.value.trim()
  if (!pack || !item || !canEdit.value || busy.value || filesLoading.value || !label) return
  if (label === item.name && !itemFileId.value) return
  busy.value = true
  dialogError.value = ''
  try {
    await post(endpoint(pack) + '/items/' + encodeURIComponent(item.id), {
      name: label,
      ...(itemFileId.value ? { fileId: itemFileId.value } : {})
    })
    if (itemFileId.value) delete imgState.value[item.id]
    await load()
    itemDialog.value?.close()
    site.note('Элемент набора обновлен')
  } catch (cause) {
    dialogError.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

async function selectPack(pack: Pack, browse = false) {
  selected.value = pack.id
  if (!browse) packQuery.value = ''
  await nextTick()
  if (browse && window.matchMedia('(max-width: 720px)').matches) {
    packHeading.value?.scrollIntoView({ block: 'nearest' })
    packHeading.value?.focus({ preventScroll: true })
  }
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    packs.value = (await get<{ packs: Pack[] }>('/api/packs')).packs
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    loading.value = false
  }
}
onMounted(load)

async function loadFiles() {
  files.value = []
  filesError.value = ''
  filesLoading.value = true
  try {
    const data = await get<FileList>('/api/files')
    files.value = data.files.filter(file => /^image\/(png|apng|webp|avif)$/i.test(file.mime))
  } catch (cause) {
    filesError.value = errorText(cause)
  } finally {
    filesLoading.value = false
    if (files.value.length && mode.value === 'item' && dialog.value?.open) {
      void nextTick(() => filePicker.value?.focus())
    }
  }
}

async function edit(action: typeof mode.value) {
  mode.value = action
  suggestedName = ''
  fileId.value = ''
  dialogError.value = ''
  filesError.value = ''
  if (action === 'edit' && active.value) {
    name.value = active.value.name
    official.value = active.value.official
  } else {
    name.value = ''
    official.value = false
  }
  await nextTick()
  dialog.value?.showModal()
  if (action === 'create' || action === 'edit') {
    nameField.value?.focus()
    if (action === 'edit') nameField.value?.select()
  }
  if (action === 'item') await loadFiles()
}

async function submit() {
  if (busy.value || filesLoading.value) return
  const action = mode.value
  const pack = active.value
  const label = name.value.trim()
  if (action !== 'remove' && !label) {
    dialogError.value = 'Введите название.'
    return
  }
  if (action === 'item' && !fileId.value) return
  busy.value = true
  dialogError.value = ''
  try {
    if (action === 'create') {
      const previous = new Set(packs.value.map(item => item.id))
      await post('/api/packs', { name: label, kind: kind.value, official: official.value })
      dialog.value?.close()
      await load()
      const created = packsByKind.value.find(item => !previous.has(item.id) && item.ownerId === site.user?.id && item.name === label)
      if (created) await selectPack(created)
      site.note('Набор создан')
    } else if (pack) {
      if (action === 'edit') {
        const payload: { name: string; official?: boolean } = { name: label }
        if (site.can('packs.official')) payload.official = official.value
        await post(endpoint(pack), payload)
        dialog.value?.close()
        await load()
        site.note('Набор обновлен')
      } else if (action === 'remove') {
        await post(endpoint(pack) + '/delete')
        packs.value = packs.value.filter(item => item.id !== pack.id)
        dialog.value?.close()
        await load()
        site.note('Набор удален')
      } else {
        await post(endpoint(pack) + '/items', { fileId: fileId.value, name: label })
        dialog.value?.close()
        await load()
        site.note(pack.kind === 'emoji' ? 'Эмодзи добавлен' : 'Стикер добавлен')
      }
    }
  } catch (cause) {
    dialogError.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

async function collect(pack: Pack) {
  if (busy.value) return
  const added = !pack.added
  busy.value = true
  error.value = ''
  try {
    await post(endpoint(pack) + '/collect', { added })
    pack.added = added
    await load()
    site.note(added ? 'Набор добавлен в коллекцию' : 'Набор убран из коллекции')
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

function chooseFile() {
  const file = files.value.find(item => item.id === fileId.value)
  if (!file) return
  const next = file.name.replace(/\.[^.]+$/, '')
  if (!name.value || name.value === suggestedName) name.value = next
  suggestedName = next
}
</script>

<template>
  <div class="online-library packs-page">
    <div class="library-toolbar">
      <div class="tabs pack-tabs" role="group" aria-label="Вид наборов">
        <button :disabled="busy" :class="{ active: kind === 'sticker' }" :aria-pressed="kind === 'sticker'" @click="kind = 'sticker'">
          <Sticker :size="18" />
          <span>Стикеры</span>
          <span v-if="!loading || packs.length" class="tab-count">{{ stickerCount }}</span>
        </button>
        <button :disabled="busy" :class="{ active: kind === 'emoji' }" :aria-pressed="kind === 'emoji'" @click="kind = 'emoji'">
          <Smile :size="18" />
          <span>Эмодзи</span>
          <span v-if="!loading || packs.length" class="tab-count">{{ emojiCount }}</span>
        </button>
      </div>
      <div class="pack-toolbar-actions">
        <button class="icon" :disabled="busy || loading" title="Обновить список" aria-label="Обновить список" @click="load">
          <RefreshCw :size="18" :class="{ spinning: loading }" />
        </button>
        <button v-if="site.can('packs.create')" class="primary" :disabled="busy || loading" @click="edit('create')">
          <Plus :size="18" />Создать набор
        </button>
      </div>
    </div>

    <div v-if="error" class="online-notice">
      <p class="error" role="alert">{{ error }}</p>
      <button class="secondary" :disabled="loading || busy" @click="load">Обновить список</button>
    </div>

    <div v-if="loading && !packs.length" class="pack-loading" role="status" aria-live="polite">
      <div class="pack-loading-side">
        <div class="pack-skel pack-skel-row"></div>
        <div class="pack-skel pack-skel-row"></div>
        <div class="pack-skel pack-skel-row"></div>
      </div>
      <div class="pack-loading-main">
        <div class="pack-skel pack-skel-title"></div>
        <div class="pack-loading-grid">
          <div v-for="n in 6" :key="n" class="pack-skel pack-skel-tile"></div>
        </div>
        <p class="pack-loading-caption">Загружаем наборы…</p>
      </div>
    </div>

    <div v-else-if="!active && !error" class="pack-empty-state">
      <component :is="kind === 'sticker' ? Sticker : Smile" :size="36" aria-hidden="true" />
      <p>{{ kind === 'sticker' ? 'Наборов стикеров пока нет.' : 'Наборов эмодзи пока нет.' }}</p>
      <button v-if="site.can('packs.create')" class="primary" :disabled="busy" @click="edit('create')">
        <Plus :size="18" />Создать первый набор
      </button>
    </div>

    <div v-if="active" class="pack-browser">
      <nav class="pack-sidebar" aria-label="Список наборов">
        <div v-if="packsByKind.length > 1" class="library-field pack-search">
          <Search :size="16" aria-hidden="true" />
          <input
            v-model="packQuery"
            type="search"
            aria-label="Поиск наборов"
            placeholder="Название или автор"
            autocomplete="off"
            :disabled="busy"
            aria-controls="pack-list"
            @keydown.down.prevent="packList?.querySelector('button')?.focus()"
            @keydown.enter.prevent="!$event.isComposing && matchingPacks.length && selectPack(matchingPacks[0], true)"
          >
        </div>
        <ul id="pack-list" ref="packList" class="pack-list" :aria-label="kind === 'sticker' ? 'Наборы стикеров' : 'Наборы эмодзи'">
          <li v-for="pack in matchingPacks" :key="pack.id">
            <button
              :disabled="busy"
              :class="{ active: active.id === pack.id }"
              :aria-current="active.id === pack.id ? 'true' : undefined"
              @click="selectPack(pack, true)"
            >
              <component :is="pack.kind === 'sticker' ? Sticker : Smile" :size="20" class="pack-row-icon" />
              <span class="pack-row-body">
                <span class="pack-row-top">
                  <strong>{{ pack.name }}</strong>
                  <span
                    v-if="pack.official"
                    class="pack-safe-icon"
                    role="img"
                    title="Официальный набор, проверен администрацией"
                    aria-label="Официальный набор, проверен администрацией"
                  >
                    <ShieldCheck :size="15" aria-hidden="true" />
                  </span>
                  <Lock
                    v-else-if="!packCanSee(pack)"
                    :size="14"
                    class="pack-lock-icon"
                    role="img"
                    aria-label="Содержимое скрыто"
                  />
                </span>
                <small>
                  <template v-if="pack.official">Официальный · </template>{{ pack.ownerName }}
                  <template v-if="packCanSee(pack)"> · {{ pack.items.length }}</template>
                  <template v-if="packCanSee(pack) && typeof pack.used === 'number'"> · {{ pack.used }}/{{ pack.limit ?? 150 }}</template>
                  <template v-if="pack.added"> · В коллекции</template>
                </small>
              </span>
            </button>
          </li>
        </ul>
        <p v-if="!matchingPacks.length" class="pack-filter-empty" role="status">Наборы не найдены</p>
      </nav>

      <section class="pack-detail" aria-labelledby="pack-heading">
        <header class="pack-heading">
          <div class="pack-title-block">
            <div class="pack-title-row">
              <h2 id="pack-heading" ref="packHeading" tabindex="-1">{{ active.name }}</h2>
              <span class="pack-chip">{{ kindLabel }}</span>
              <span
                v-if="active.official"
                class="pack-chip safe"
                title="Официальный набор, проверен администрацией: открывается без предупреждения"
              >
                <ShieldCheck :size="14" aria-hidden="true" />Проверен администрацией
              </span>
              <span v-else-if="!visible" class="pack-chip locked">
                <Lock :size="14" aria-hidden="true" />Скрыт до добавления
              </span>
            </div>
            <p class="pack-meta">
              Автор: {{ active.ownerName }}
              <template v-if="visible"> · {{ pluralItems(active.items.length, active.kind) }}</template>
              <template v-if="active.added"> · В вашей коллекции</template>
            </p>
          </div>
          <div class="pack-tools">
            <button v-if="canEdit" class="secondary" :disabled="busy || loading || filesLoading" @click="edit('item')">
              <ImagePlus :size="18" />Добавить из файлов
            </button>
            <button v-if="site.can('packs.add')" class="secondary" :disabled="busy || loading" @click="collect(active)">
              {{ active.added ? 'Убрать из коллекции' : 'Добавить в коллекцию' }}
            </button>
            <button v-if="canEdit" class="icon" :disabled="busy || loading" title="Настройки набора" aria-label="Настройки набора" @click="edit('edit')">
              <Pencil :size="18" />
            </button>
            <button v-if="canEdit" class="icon" :disabled="busy || loading" title="Удалить набор" aria-label="Удалить набор" @click="edit('remove')">
              <Trash2 :size="18" />
            </button>
          </div>
        </header>

        <div v-if="!visible" class="pack-empty-state pack-locked-state">
          <Lock :size="30" aria-hidden="true" />
          <p>
            {{ site.can('packs.add')
              ? 'Содержимое скрыто. Добавьте набор в коллекцию, чтобы просмотреть стикеры и эмодзи.'
              : 'Содержимое доступно участникам, добавившим набор в коллекцию.' }}
          </p>
          <button v-if="site.can('packs.add')" class="primary" :disabled="busy || loading" @click="collect(active)">
            Добавить в коллекцию
          </button>
        </div>

        <div v-else class="pack-contents">
          <div class="quota pack-quota" :class="{ 'is-over': quotaOver, 'is-full': quotaFull }">
            <div class="spread">
              <span>Лимит набора</span>
              <strong class="pack-quota-value">{{ activeUsed }} / {{ activeLimit }} баллов</strong>
            </div>
            <progress :max="activeLimit" :value="Math.min(activeUsed, activeLimit)">{{ activeUsed }} из {{ activeLimit }}</progress>
            <small class="pack-quota-hint">
              1 балл за статичный, 3 балла за анимированный.
              <template v-if="hiddenCount"> Скрытые ({{ hiddenCount }}) не отправляются.</template>
            </small>
          </div>

          <div class="pack-contents-head">
            <h3>Содержимое набора</h3>
            <span class="pack-contents-count">
              {{ pluralItems(active.items.length, active.kind) }}
              <template v-if="hiddenCount"> · скрыто: {{ hiddenCount }}</template>
            </span>
            <div v-if="active.items.length > 8" class="library-field pack-item-search">
              <Search :size="15" aria-hidden="true" />
              <input
                v-model="itemQuery"
                type="search"
                aria-label="Поиск внутри набора"
                placeholder="Фильтр по названию"
                autocomplete="off"
              >
            </div>
          </div>

          <div v-if="!active.items.length" class="pack-empty-state">
            <component :is="active.kind === 'sticker' ? Sticker : Smile" :size="32" aria-hidden="true" />
            <p>В наборе «{{ active.name }}» пока нет {{ active.kind === 'emoji' ? 'эмодзи' : 'стикеров' }}.</p>
            <small>{{ sizeHint }}</small>
            <button v-if="canEdit" class="primary" :disabled="busy || loading || filesLoading" @click="edit('item')">
              <ImagePlus :size="18" />Добавить из файлов
            </button>
          </div>

          <div v-else-if="!matchingItems.length" class="pack-empty-state compact">
            <p>По запросу «{{ itemQuery.trim() }}» ничего не найдено.</p>
            <button class="subtle" @click="itemQuery = ''">Сбросить фильтр</button>
          </div>

          <ul v-else class="pack-images" :class="{ 'pack-emoji': active.kind === 'emoji' }">
            <li v-for="item in matchingItems" :key="item.id" class="pack-tile" :class="{ 'is-hidden': !!item.hidden }">
              <button
                type="button"
                class="pack-tile-open"
                :disabled="busy"
                :aria-label="item.hidden ? `${item.name}: скрыт, отправка недоступна` : item.name"
                @click="openItem(item)"
              >
                <span class="pack-thumb" :class="{ 'is-loading': !imgState[item.id] || imgState[item.id] === 'loading' }">
                  <span v-if="item.hidden" class="pack-hidden-badge" title="Скрыт, отправка недоступна">
                    <EyeOff :size="12" aria-hidden="true" />Скрыт
                  </span>
                  <span v-if="imgState[item.id] === 'error' || !itemUrl(item)" class="pack-thumb-error">
                    <ImageOff :size="20" aria-hidden="true" />
                    <span>Не загрузилось</span>
                  </span>
                  <template v-else>
                    <span v-if="imgState[item.id] !== 'loaded'" class="pack-thumb-skel" aria-hidden="true"></span>
                    <img
                      :key="item.url + ':' + (imgRetry[item.id] ?? 0)"
                      :src="itemUrl(item)"
                      alt=""
                      :class="{ loaded: imgState[item.id] === 'loaded' }"
                      decoding="async"
                      loading="lazy"
                      @load="onItemLoad(item.id)"
                      @error="onItemError(item.id)"
                    >
                  </template>
                </span>
                <span class="pack-tile-name" :title="active.kind === 'emoji' ? `:${item.name}:` : item.name">{{ item.name }}</span>
              </button>
              <button
                v-if="item.hidden && canEdit"
                type="button"
                class="pack-restore"
                :disabled="busy"
                @click="runItemAction(item, 'show')"
              >
                <Eye :size="13" aria-hidden="true" />Восстановить
              </button>
              <button v-if="imgState[item.id] === 'error' && siteUrl(item.url)" type="button" class="pack-retry" @click="retryItem(item.id)">Повторить</button>
            </li>
          </ul>
        </div>
      </section>
    </div>

    <dialog ref="dialog" aria-labelledby="pack-dialog" @cancel="busy && $event.preventDefault()" @close="mode = 'create'">
      <h2 id="pack-dialog">{{ headings[mode] }}</h2>
      <form class="pack-form" @submit.prevent="submit">
        <p v-if="mode === 'remove'" class="break-anywhere">
          Удалить набор «{{ active?.name }}»? Файлы в разделе «Файлы» останутся.
        </p>
        <template v-else>
          <label v-if="(mode === 'create' || mode === 'edit') && site.can('packs.official')" class="pack-dialog-check">
            <input v-model="official" type="checkbox" :disabled="busy">
            <span>
              <strong>Показ без предупреждения</strong>
              <small>Участники могут открывать содержимое и сообщения из набора без предупреждения.</small>
            </span>
          </label>
          <div v-if="mode === 'item'" class="library-field">
            <label for="pack-file">Файл</label>
            <EntityPicker
              id="pack-file"
              ref="filePicker"
              v-model="fileId"
              :options="fileOptions"
              required
              :disabled="busy || filesLoading || !files.length"
              :placeholder="filesLoading ? 'Загружаем файлы…' : files.length ? 'Найти изображение' : 'Нет подходящих изображений'"
              @change="chooseFile"
            />
            <small class="pack-field-hint">{{ sizeHint }}</small>
          </div>
          <div v-if="mode === 'item' && filesError" class="pack-inline-error">
            <span class="error" role="alert">{{ filesError }}</span>
            <button type="button" class="subtle" :disabled="filesLoading" @click="loadFiles">Повторить загрузку</button>
          </div>
          <div v-if="mode === 'item' && selectedFileUrl" class="pack-file-preview">
            <div class="pack-thumb pack-preview-box">
              <img :src="selectedFileUrl" :alt="selectedFile?.name || ''" class="loaded" decoding="async">
            </div>
            <div class="pack-file-meta">
              <strong class="break-anywhere">{{ selectedFile?.name }}</strong>
              <small v-if="selectedFile">{{ formatBytes(selectedFile.size) }} · {{ selectedFile.mime }}</small>
            </div>
          </div>
          <p v-if="mode === 'item' && !filesLoading && !files.length && !filesError" class="pack-field-hint">
            Загрузите PNG, APNG, WebP или AVIF в разделе «Файлы».
          </p>
          <label class="library-field">
            {{ mode === 'item' ? (active?.kind === 'emoji' ? 'Название эмодзи' : 'Название стикера') : 'Название набора' }}
            <input
              ref="nameField"
              v-model="name"
              type="text"
              maxlength="64"
              required
              :disabled="busy || (mode === 'item' && !files.length)"
            >
          </label>
        </template>
        <span class="error" role="alert">{{ dialogError }}</span>
        <div class="actions">
          <button type="button" class="subtle" :disabled="busy" @click="dialog?.close()">Отмена</button>
          <button class="primary" :disabled="busy || filesLoading || (mode === 'item' && !fileId)">
            {{ mode === 'create' ? 'Создать' : mode === 'edit' ? 'Сохранить' : mode === 'item' ? 'Добавить' : 'Удалить набор' }}
          </button>
        </div>
      </form>
    </dialog>

    <dialog
      ref="itemDialog"
      class="pack-item-dialog"
      aria-labelledby="pack-item-dialog"
      @cancel="busy && $event.preventDefault()"
      @close="resetItemDialog"
    >
      <template v-if="inspected">
        <div class="pack-item-header">
          <h2 id="pack-item-dialog">{{ inspected.name }}</h2>
          <span v-if="inspected.hidden" class="pack-chip hidden-chip">
            <EyeOff :size="14" aria-hidden="true" />Скрыт
          </span>
        </div>
        <form class="pack-form" @submit.prevent="saveItem">
          <div class="pack-file-preview" :class="{ 'is-hidden': !!inspected.hidden }">
            <div class="pack-thumb pack-preview-box">
              <img :src="replacementFile ? siteUrl(replacementFile.url) : itemUrl(inspected)" alt="" class="loaded">
            </div>
            <dl class="pack-item-details">
              <dt>ID</dt><dd><code>{{ inspected.id }}</code></dd>
              <dt>Формат</dt><dd>{{ formatImage(replacementFile?.mime ?? inspected.mime) }}</dd>
              <template v-if="replacementFile || inspected.fileName">
                <dt>Файл</dt><dd>{{ replacementFile?.name ?? inspected.fileName }}</dd>
              </template>
              <template v-if="inspectedIndex >= 0">
                <dt>Позиция</dt><dd>{{ inspectedIndex + 1 }} из {{ orderedItems.length }}</dd>
              </template>
              <dt>Статус</dt><dd>{{ inspected.hidden ? 'Скрыт (отправка недоступна)' : 'Видим в наборе' }}</dd>
            </dl>
          </div>
          <template v-if="canEdit">
            <label class="library-field">
              Название
              <input v-model="itemName" maxlength="64" required :disabled="busy">
            </label>
            <button v-if="!itemChangingFile" type="button" class="secondary pack-replace-btn" :disabled="busy" @click="replaceItemFile">Заменить файл</button>
            <div v-else class="library-field">
              <label for="pack-replacement">Новый файл</label>
              <EntityPicker
                id="pack-replacement"
                v-model="itemFileId"
                :options="fileOptions"
                :disabled="busy || filesLoading || !files.length"
                :placeholder="filesLoading ? 'Загружаем файлы…' : files.length ? 'Выберите изображение' : 'Нет подходящих изображений'"
              />
              <small class="pack-field-hint">{{ filesError || sizeHint }}</small>
            </div>

            <div class="pack-item-manage">
              <div class="pack-item-section">
                <span class="pack-item-section-title">Порядок и видимость</span>
                <div class="pack-item-btn-row">
                  <button
                    type="button"
                    class="secondary"
                    :disabled="busy || !canMoveUp"
                    @click="runItemAction(inspected, 'up')"
                  >
                    <ArrowUp :size="16" aria-hidden="true" />Выше
                  </button>
                  <button
                    type="button"
                    class="secondary"
                    :disabled="busy || !canMoveDown"
                    @click="runItemAction(inspected, 'down')"
                  >
                    <ArrowDown :size="16" aria-hidden="true" />Ниже
                  </button>
                  <button
                    v-if="inspected.hidden"
                    type="button"
                    class="secondary"
                    :disabled="busy"
                    @click="runItemAction(inspected, 'show')"
                  >
                    <Eye :size="16" aria-hidden="true" />Восстановить
                  </button>
                  <button
                    v-else
                    type="button"
                    class="secondary"
                    :disabled="busy"
                    @click="runItemAction(inspected, 'hide')"
                  >
                    <EyeOff :size="16" aria-hidden="true" />Скрыть
                  </button>
                </div>
                <small v-if="inspected.hidden" class="pack-field-hint">
                  Скрытый элемент не показывается для отправки. Восстановите его, чтобы снова использовать.
                </small>
              </div>

              <div class="pack-item-section">
                <label class="pack-item-section-title" for="pack-target">В другой набор</label>
                <template v-if="targetPackOptions.length">
                  <EntityPicker
                    id="pack-target"
                    v-model="targetPackId"
                    :options="targetPackOptions"
                    :disabled="busy"
                    placeholder="Выберите набор того же типа"
                  />
                  <div class="pack-item-btn-row">
                    <button
                      type="button"
                      class="secondary"
                      :disabled="busy || !targetPackId"
                      @click="runItemAction(inspected, 'copy')"
                    >
                      <Copy :size="16" aria-hidden="true" />Копировать
                    </button>
                    <button
                      type="button"
                      class="secondary"
                      :disabled="busy || !targetPackId"
                      @click="runItemAction(inspected, 'move')"
                    >
                      <ArrowRightLeft :size="16" aria-hidden="true" />Переместить
                    </button>
                  </div>
                </template>
                <small v-else class="pack-field-hint">
                  Нет других доступных для редактирования наборов типа «{{ kindLabel }}».
                </small>
              </div>

              <div class="pack-item-section">
                <div v-if="!confirmingDeleteItem" class="pack-item-btn-row">
                  <button
                    type="button"
                    class="secondary pack-delete-trigger"
                    :disabled="busy"
                    @click="confirmingDeleteItem = true"
                  >
                    <Trash2 :size="16" aria-hidden="true" />Удалить из набора
                  </button>
                </div>
                <div v-else class="pack-delete-confirm" role="alert">
                  <p class="break-anywhere">Удалить «{{ inspected.name }}» из набора? Файл в разделе «Файлы» останется.</p>
                  <div class="pack-item-btn-row">
                    <button
                      type="button"
                      class="subtle"
                      :disabled="busy"
                      @click="confirmingDeleteItem = false"
                    >
                      Отмена
                    </button>
                    <button
                      type="button"
                      class="pack-danger-btn"
                      :disabled="busy"
                      @click="runItemAction(inspected, 'delete')"
                    >
                      <Trash2 :size="16" aria-hidden="true" />Удалить
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </template>
          <span v-if="dialogError" class="error" role="alert">{{ dialogError }}</span>
          <div class="actions">
            <button type="button" class="subtle" :disabled="busy" @click="itemDialog?.close()">Закрыть</button>
            <button v-if="canEdit" class="primary" :disabled="busy || filesLoading || !itemName.trim() || (itemName.trim() === inspected.name && !itemFileId)">Сохранить</button>
          </div>
        </form>
      </template>
    </dialog>
  </div>
</template>

<style scoped>
.packs-page { gap: 16px; }
.pack-toolbar-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pack-toolbar-actions .icon { min-width: 40px; min-height: 40px; }
.tab-count {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 14%, transparent);
}
.spinning { animation: packs-spin 0.9s linear infinite; }
@keyframes packs-spin { to { transform: rotate(360deg); } }

.pack-browser {
  grid-template-columns: minmax(236px, 292px) minmax(0, 1fr);
  gap: 0;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--well);
  overflow: clip;
  align-items: stretch;
}
.pack-sidebar {
  min-width: 0;
  padding: 14px;
  border-right: 1px solid var(--line);
  background: var(--well);
}
.pack-search { position: relative; margin: 0 0 10px; font-weight: 400; }
.pack-search svg {
  position: absolute;
  inset: 50% auto auto 12px;
  transform: translateY(-50%);
  color: var(--dim);
  pointer-events: none;
}
.pack-search input { padding-inline-start: 36px; background: var(--control-bg); border: 1px solid var(--line); border-radius: 8px; }

.pack-list {
  gap: 3px;
  max-block-size: 64dvh;
  overflow: auto;
  scrollbar-width: thin;
  padding: 2px;
}
.pack-list button {
  min-height: 48px;
  padding: 8px 12px;
  border: 1px solid transparent;
  border-radius: 10px;
  box-shadow: none;
  gap: 10px;
}
.pack-list button:hover { background: color-mix(in srgb, var(--text) 5%, transparent); }
.pack-list button.active { background: var(--active); border-color: var(--active-line); color: var(--workspace-accent-text); box-shadow: inset 3px 0 0 var(--accent); }
.pack-list button:focus-visible { outline-offset: -2px; }
.pack-row-icon { flex: 0 0 auto; color: inherit; }
.pack-row-body { display: grid; gap: 2px; min-width: 0; flex: 1; }
.pack-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.pack-row-top strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pack-safe-icon { display: inline-flex; align-items: center; flex: 0 0 auto; color: var(--workspace-accent-text); }
.pack-lock-icon { flex: 0 0 auto; color: var(--dim); }
.pack-filter-empty { padding: 14px 12px; color: var(--dim); font-size: 14px; }

.pack-detail {
  display: grid;
  align-content: start;
  gap: 16px;
  padding: 18px 20px;
  border: 0;
  border-radius: 0;
  background: color-mix(in srgb, var(--night) 45%, var(--well));
  min-width: 0;
}
.pack-heading { align-items: flex-start; padding: 2px 0 12px; border-bottom: 1px solid var(--line); }
.pack-title-block { display: grid; gap: 4px; min-width: 0; }
.pack-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.pack-heading h2 { margin: 0; scroll-margin-block: 12px; }
.pack-meta { margin: 0; font-size: 14px; color: var(--dim); }

.pack-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 8px;
  border: 1px solid var(--line);
  font-size: 12px;
  font-weight: 550;
  background: var(--control-bg);
  color: var(--dim);
}
.pack-chip.safe { background: var(--active); border-color: var(--active-line); color: var(--workspace-accent-text); }
.pack-chip.locked { background: var(--well); color: var(--dim); }
.pack-chip.hidden-chip { background: var(--night); color: var(--dim); border: 1px dashed var(--line); }

.pack-tools :is(button, .icon) { min-height: 40px; }

.pack-contents { display: grid; gap: 12px; min-width: 0; }
.pack-quota {
  width: 100%;
  flex: none;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--well);
  border: 1px solid var(--line);
  font-size: 13px;
}
.pack-quota-value { font-variant-numeric: tabular-nums; }
.pack-quota.is-over progress::-webkit-progress-value { background: var(--error); }
.pack-quota.is-over progress::-moz-progress-bar { background: var(--error); }
.pack-quota.is-over progress { accent-color: var(--error); }
.pack-quota.is-over .pack-quota-value { color: var(--error); }
.pack-quota-hint { color: var(--dim); font-size: 12px; line-height: 1.35; }
.pack-contents-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
.pack-contents-head h3 { margin: 0; font-size: 16px; }
.pack-contents-count { font-size: 13px; color: var(--dim); font-variant-numeric: tabular-nums; }
.pack-item-search {
  position: relative;
  margin: 0 0 0 auto;
  width: min(100%, 240px);
  font-weight: 400;
}
.pack-item-search svg {
  position: absolute;
  inset: 50% auto auto 10px;
  transform: translateY(-50%);
  color: var(--dim);
  pointer-events: none;
}
.pack-item-search input { min-height: 36px; padding: 6px 10px 6px 32px; background: var(--control-bg); border: 1px solid var(--line); border-radius: 8px; font-size: 14px; }

.pack-images {
  gap: 10px;
  margin-top: 0;
  grid-template-columns: repeat(auto-fill, minmax(124px, 1fr));
}
.pack-images.pack-emoji {
  grid-template-columns: repeat(auto-fill, minmax(98px, 1fr));
}
.pack-tile {
  display: grid;
  align-content: start;
  justify-items: stretch;
  gap: 8px;
  padding: 8px;
  border-radius: 10px;
  background: var(--well);
  border: 1px solid var(--line);
}
.pack-tile:hover, .pack-tile:focus-within { border-color: var(--active-line); }
.pack-tile.is-hidden {
  border-style: dashed;
  background: color-mix(in srgb, var(--well) 55%, var(--night));
}
.pack-tile.is-hidden .pack-thumb img.loaded {
  opacity: 0.5;
  filter: grayscale(0.45);
}
.pack-tile.is-hidden .pack-tile-name { color: var(--dim); }
.pack-hidden-badge {
  position: absolute;
  z-index: 1;
  top: 5px;
  left: 5px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: color-mix(in srgb, var(--night) 92%, transparent);
  color: var(--dim);
  border: 1px dashed var(--line);
  pointer-events: none;
}
.pack-restore {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px 8px;
  min-height: 28px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--control-bg);
  color: var(--workspace-accent-text);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.pack-restore:hover:enabled { border-color: var(--active-line); background: var(--active); }
.pack-restore:disabled { opacity: 0.55; cursor: default; }
.pack-tile-open { display: grid; gap: 8px; width: 100%; padding: 0; min-width: 0; }
.pack-thumb {
  position: relative;
  display: grid;
  place-items: center;
  aspect-ratio: 1 / 1;
  width: 100%;
  border-radius: 7px;
  overflow: hidden;
  padding: 6px;
  background-color: var(--night);
  background-image:
    linear-gradient(45deg, var(--workspace-checker-a) 25%, transparent 25%),
    linear-gradient(-45deg, var(--workspace-checker-a) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, var(--workspace-checker-a) 75%),
    linear-gradient(-45deg, transparent 75%, var(--workspace-checker-a) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}
.pack-images.pack-emoji .pack-thumb { padding: 10px; }
.pack-thumb img {
  width: 100%;
  height: 100%;
  max-height: none;
  object-fit: contain;
  opacity: 0;
  transition: opacity 0.16s ease;
}
.pack-images.pack-emoji .pack-thumb img {
  width: min(56px, 100%);
  height: min(56px, 100%);
}
.pack-thumb img.loaded { opacity: 1; }
.pack-thumb-skel {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, var(--workspace-shimmer-a), var(--workspace-shimmer-b), var(--workspace-shimmer-a));
  background-size: 200% 100%;
  animation: packs-shimmer 1.3s ease-in-out infinite;
}
@keyframes packs-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.pack-thumb-error {
  display: grid;
  justify-items: center;
  gap: 4px;
  text-align: center;
  color: var(--dim);
  font-size: 11px;
  padding: 4px;
}
.pack-retry {
  padding: 3px 8px;
  min-height: 26px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--night);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
}
.pack-retry:hover { border-color: var(--active-line); color: var(--workspace-accent-text); }
.pack-tile-name {
  text-align: center;
  font-size: 13px;
  line-height: 1.3;
  white-space: normal;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}

.pack-empty-state {
  display: grid;
  justify-items: center;
  gap: 10px;
  text-align: center;
  padding: 32px 20px;
  border-radius: 12px;
  border: 1px dashed var(--line);
  background: color-mix(in srgb, var(--well) 55%, transparent);
  color: var(--dim);
}
.pack-empty-state.compact { padding: 20px; }
.pack-empty-state p { margin: 0; color: var(--text); max-width: 46ch; }
.pack-empty-state small { color: var(--dim); font-size: 13px; max-width: 52ch; }

.pack-loading {
  display: grid;
  grid-template-columns: minmax(220px, 300px) minmax(0, 1fr);
  gap: clamp(16px, 2.4vw, 32px);
}
.pack-loading-side, .pack-loading-main { display: grid; gap: 10px; align-content: start; }
.pack-loading-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(124px, 1fr)); gap: 10px; }
.pack-loading-caption { margin: 4px 0 0; color: var(--dim); font-size: 14px; }
.pack-skel {
  border-radius: 10px;
  background: linear-gradient(90deg, var(--workspace-shimmer-a), var(--workspace-shimmer-b), var(--workspace-shimmer-a));
  background-size: 200% 100%;
  animation: packs-shimmer 1.3s ease-in-out infinite;
}
.pack-skel-row { height: 50px; }
.pack-skel-title { height: 34px; width: min(320px, 70%); }
.pack-skel-tile { aspect-ratio: 1 / 1; }

.pack-field-hint { color: var(--dim); font-size: 13px; font-weight: 400; margin: 0; }
.pack-inline-error { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
.pack-file-preview {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
  padding: 10px;
  border-radius: 10px;
  background: var(--well);
  border: 1px solid var(--line);
}
.pack-preview-box { width: 64px; flex: 0 0 64px; padding: 4px; }
.pack-file-meta { display: grid; gap: 2px; min-width: 0; font-size: 13px; }
.pack-file-meta small { color: var(--dim); }
.pack-item-details { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; min-width: 0; margin: 0; }
.pack-item-details dt { color: var(--dim); }
.pack-item-details dd { margin: 0; overflow-wrap: anywhere; }
.pack-dialog-check { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 10px; cursor: pointer; }
.pack-dialog-check input { width: 16px; height: 16px; min-height: 0; margin: 3px 0 0; accent-color: var(--accent); }
.pack-dialog-check span { display: grid; gap: 2px; }
.pack-dialog-check small { color: var(--dim); font-size: 12px; line-height: 1.4; }

.pack-item-dialog {
  width: min(500px, calc(100% - 24px));
  max-height: min(90dvh, 860px);
  overflow-y: auto;
}
.pack-item-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.pack-item-header h2 { margin: 0; overflow-wrap: anywhere; }
.pack-file-preview.is-hidden .pack-thumb img { opacity: 0.55; filter: grayscale(0.4); }
.pack-replace-btn { margin-top: 10px; min-height: 38px; }
.pack-item-manage {
  display: grid;
  gap: 14px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}
.pack-item-section { display: grid; gap: 8px; }
.pack-item-section-title { font-size: 13px; font-weight: 600; color: var(--dim); }
.pack-item-btn-row { display: flex; flex-wrap: wrap; gap: 8px; }
.pack-item-btn-row button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 38px;
  padding: 0 12px;
  font-size: 14px;
}
.pack-delete-trigger { color: var(--error); }
.pack-delete-trigger:hover:enabled { background: var(--error-bg); }
.pack-delete-confirm {
  display: grid;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  background: var(--error-bg);
  border: 1px solid var(--error-line);
}
.pack-delete-confirm p { margin: 0; font-size: 13px; color: var(--text); }
.pack-danger-btn {
  border: 1px solid var(--error-line);
  border-radius: 8px;
  background: var(--error-bg);
  color: var(--error);
  font-weight: 600;
  cursor: pointer;
}
.pack-danger-btn:hover:enabled { background: color-mix(in srgb, var(--error-bg), var(--error) 14%); }
.pack-danger-btn:disabled { opacity: 0.55; cursor: default; }

@media (max-width: 720px) {
  .library-toolbar { flex-wrap: wrap; gap: 10px; }
  .pack-tabs button, .pack-toolbar-actions button, .pack-toolbar-actions .icon { min-height: 44px; min-width: 44px; }
  .pack-browser, .pack-loading { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .pack-sidebar { border-right: 0; border-bottom: 1px solid var(--line); }
  .pack-detail { padding: 14px; }
  .pack-list { max-block-size: clamp(112px, 26dvh, 200px); overscroll-behavior: contain; }
  .pack-heading { flex-direction: column; align-items: stretch; gap: 12px; }
  .pack-title-row h2 { min-width: 0; overflow-wrap: anywhere; }
  .pack-tools { width: 100%; display: flex; flex-wrap: wrap; gap: 8px; }
  .pack-tools button:not(.icon) { flex: 1 1 auto; }
  .pack-tools :is(button, .icon) { min-height: 44px; min-width: 44px; }
  .pack-quota .spread { flex-wrap: wrap; gap: 4px 10px; }
  .pack-empty-state button { min-height: 44px; }
  .pack-restore, .pack-retry { min-height: 40px; }
  .pack-tile-open { min-height: 44px; }
  .pack-item-btn-row button, .pack-replace-btn, .pack-form .actions button { min-height: 44px; }
  .pack-search input, .pack-item-search input, .pack-form input:not([type=checkbox]), .pack-form select, .pack-form :deep(input[role=combobox]) {
    font-size: 16px;
    min-height: 44px;
  }
  .pack-item-search { margin-left: 0; width: 100%; }
  .pack-images { grid-template-columns: repeat(auto-fill, minmax(100px, 1fr)); }
  .pack-images.pack-emoji { grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); }
  .packs-page dialog, .pack-item-dialog {
    width: calc(100% - 16px);
    max-width: none;
    max-height: calc(100dvh - 16px);
    padding: 16px;
    padding-bottom: max(16px, env(safe-area-inset-bottom));
    overscroll-behavior: contain;
  }
}
@media (max-width: 430px) {
  .pack-tabs { width: 100%; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pack-tabs button { padding-inline: 8px; font-size: 13px; }
  .pack-toolbar-actions { width: 100%; }
  .pack-toolbar-actions .primary { flex: 1 1 auto; }
  .pack-images { grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 8px; }
  .pack-images.pack-emoji { grid-template-columns: repeat(auto-fill, minmax(76px, 1fr)); gap: 6px; }
  .pack-file-preview { flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  .spinning, .pack-thumb-skel, .pack-skel { animation: none; }
  .pack-thumb img { transition: none; }
}
</style>
