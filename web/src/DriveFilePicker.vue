<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import {
  ArrowLeft,
  ChevronRight,
  Cloud,
  File as FileIcon,
  Film,
  Folder,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Link2,
  LoaderCircle,
  Music,
  RefreshCw,
  Search,
  Star,
  Users,
  X,
} from 'lucide-vue-next'
import './drivePicker.css'
import { errorText, get, siteUrl } from './api'
import {
  DRIVE_PICKER_SCOPES,
  buildBreadcrumbs,
  entryKind,
  evaluateFileEligibility,
  fileFormatLabel,
  filterPickerItems,
  formatDriveBytes,
  isDrivePickerFile,
  isSharedLinkActive,
  normalizeCommonDrive,
  normalizePersonalDrive,
  type CommonDriveResponse,
  type DrivePickerAccept,
  type DrivePickerEntry,
  type DrivePickerFile,
  type DrivePickerScope,
  type PersonalDriveResponse,
} from './drivePicker'

const props = withDefaults(defineProps<{
  open: boolean
  title?: string
  confirmLabel?: string
  accept?: DrivePickerAccept
  initialScope?: DrivePickerScope
  busy?: boolean
  error?: string
}>(), {
  title: 'Выбрать файл с диска MediaChat',
  confirmLabel: 'Выбрать',
  initialScope: 'mine',
  busy: false,
  error: '',
})

const emit = defineEmits<{
  'update:open': [value: boolean]
  select: [file: DrivePickerFile]
}>()

const headingId = useId()
const dialogEl = ref<HTMLDialogElement>()
const searchEl = ref<HTMLInputElement>()
const listEl = ref<HTMLUListElement>()

const scopeIcons = {
  mine: HardDrive,
  common: Cloud,
  shared: Users,
  stars: Star,
  links: Link2,
} as const

const scope = ref<DrivePickerScope>(props.initialScope)
const folderId = ref<string | null>(null)
const query = ref('')
const onlyCompatible = ref(Boolean(props.accept && (props.accept.mimes?.length || props.accept.mimePrefixes?.length || props.accept.extensions?.length)))

const personalItems = ref<DrivePickerEntry[]>([])
const commonFiles = ref<DrivePickerFile[]>([])
const personalLoaded = ref(false)
const commonLoaded = ref(false)
const personalLoading = ref(false)
const commonLoading = ref(false)
const personalError = ref('')
const commonError = ref('')
const selectedId = ref<string | null>(null)

let generation = 0
let pressedOutside = false

const hasTypeConstraint = computed(() =>
  Boolean(props.accept && (props.accept.mimes?.length || props.accept.mimePrefixes?.length || props.accept.extensions?.length))
)

const activeScopeMeta = computed(() =>
  DRIVE_PICKER_SCOPES.find(item => item.id === scope.value) ?? DRIVE_PICKER_SCOPES[0]
)

const isCurrentLoading = computed(() =>
  scope.value === 'common' ? commonLoading.value : personalLoading.value
)

const isCurrentLoaded = computed(() =>
  scope.value === 'common' ? commonLoaded.value : personalLoaded.value
)

const currentLoadError = computed(() =>
  scope.value === 'common' ? commonError.value : personalError.value
)

const displayError = computed(() => props.error || currentLoadError.value)

const breadcrumbs = computed(() =>
  scope.value === 'common' ? [] : buildBreadcrumbs(personalItems.value, folderId.value)
)

const visibleItems = computed(() =>
  filterPickerItems({
    personalItems: personalItems.value,
    commonFiles: commonFiles.value,
    scope: scope.value,
    folderId: folderId.value,
    query: query.value,
    onlyCompatible: hasTypeConstraint.value && onlyCompatible.value,
    accept: props.accept,
  })
)

const selectedFile = computed<DrivePickerFile | null>(() => {
  if (!selectedId.value) return null
  const entry = visibleItems.value.find(item => item.id === selectedId.value)
  if (!entry || !isDrivePickerFile(entry)) return null
  return evaluateFileEligibility(entry, props.accept).ok ? entry : null
})

const searchPlaceholder = computed(() => {
  if (scope.value === 'common') return 'Имя файла или владелец'
  if (folderId.value) return 'Поиск в папке'
  return 'Поиск в разделе'
})

function rowIcon(entry: DrivePickerEntry) {
  const kind = entryKind(entry)
  if (kind === 'folder') return Folder
  if (kind === 'image') return ImageIcon
  if (kind === 'video') return Film
  if (kind === 'audio') return Music
  return FileIcon
}

function rowHint(entry: DrivePickerEntry): string {
  const parts: string[] = []
  if (scope.value === 'common' || (scope.value !== 'mine' && entry.access !== 'owner')) {
    parts.push(entry.ownerName)
  }
  if (isDrivePickerFile(entry)) {
    const check = evaluateFileEligibility(entry, props.accept)
    if (!check.ok && check.reason) parts.push(check.reason)
  }
  return parts.join(' · ')
}

function canChooseEntry(entry: DrivePickerEntry): boolean {
  if (!isDrivePickerFile(entry)) return true
  return evaluateFileEligibility(entry, props.accept).ok
}

async function loadPersonal(force = false) {
  if (personalLoading.value || (personalLoaded.value && !force)) return
  const version = generation
  personalLoading.value = true
  personalError.value = ''
  try {
    const data = await get<PersonalDriveResponse>('/api/drive')
    if (version !== generation) return
    personalItems.value = normalizePersonalDrive(data)
    personalLoaded.value = true
  } catch (cause) {
    if (version !== generation) return
    personalError.value = errorText(cause)
  } finally {
    if (version === generation) personalLoading.value = false
  }
}

async function loadCommon(force = false) {
  if (commonLoading.value || (commonLoaded.value && !force)) return
  const version = generation
  commonLoading.value = true
  commonError.value = ''
  try {
    const data = await get<CommonDriveResponse>('/api/shared-drive')
    if (version !== generation) return
    commonFiles.value = normalizeCommonDrive(data)
    commonLoaded.value = true
  } catch (cause) {
    if (version !== generation) return
    commonError.value = errorText(cause)
  } finally {
    if (version === generation) commonLoading.value = false
  }
}

function refreshActive(force = true) {
  if (scope.value === 'common') return loadCommon(force)
  return loadPersonal(force)
}

function switchScope(next: DrivePickerScope) {
  scope.value = next
  folderId.value = null
  selectedId.value = null
  query.value = ''
  if (next === 'common') void loadCommon(false)
  else void loadPersonal(false)
}

function openFolder(id: string | null) {
  folderId.value = id
  selectedId.value = null
  query.value = ''
  void nextTick(() => {
    const first = listEl.value?.querySelector<HTMLButtonElement>('button.dfp-row:not(:disabled)')
    const target = first ?? searchEl.value
    target?.focus()
  })
}

function goParentFolder() {
  if (!folderId.value) return
  openFolder(breadcrumbs.value.at(-2)?.id ?? null)
}

function onRowClick(entry: DrivePickerEntry) {
  if (props.busy) return
  if (!isDrivePickerFile(entry)) {
    openFolder(entry.id)
    return
  }
  if (!evaluateFileEligibility(entry, props.accept).ok) return
  selectedId.value = entry.id
}

function onRowDblClick(entry: DrivePickerEntry) {
  if (props.busy || !isDrivePickerFile(entry)) return
  if (!evaluateFileEligibility(entry, props.accept).ok) return
  selectedId.value = entry.id
  confirmSelection()
}

function onRowKeydown(event: KeyboardEvent, entry: DrivePickerEntry, index: number) {
  if (event.key === 'Backspace' && folderId.value) {
    event.preventDefault()
    goParentFolder()
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    if (!isDrivePickerFile(entry)) {
      openFolder(entry.id)
      return
    }
    if (!evaluateFileEligibility(entry, props.accept).ok) return
    if (selectedId.value === entry.id) confirmSelection()
    else selectedId.value = entry.id
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
    const buttons = Array.from(listEl.value?.querySelectorAll<HTMLButtonElement>('button.dfp-row:not(:disabled)') ?? [])
    if (!buttons.length) return
    const current = buttons.indexOf(event.currentTarget as HTMLButtonElement)
    const fallbackIdx = current >= 0 ? current : index
    let targetIdx = fallbackIdx
    if (event.key === 'ArrowDown') targetIdx = Math.min(buttons.length - 1, fallbackIdx + 1)
    else if (event.key === 'ArrowUp') targetIdx = Math.max(0, fallbackIdx - 1)
    else if (event.key === 'Home') targetIdx = 0
    else if (event.key === 'End') targetIdx = buttons.length - 1
    event.preventDefault()
    buttons[targetIdx]?.focus()
  }
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    const first = listEl.value?.querySelector<HTMLButtonElement>('button.dfp-row:not(:disabled)')
    if (first) {
      event.preventDefault()
      first.focus()
    }
  }
}

function confirmSelection() {
  const file = selectedFile.value
  if (!file || props.busy) return
  emit('select', file)
}

function requestClose() {
  if (props.busy) return
  dialogEl.value?.close()
}

function onDialogClose() {
  if (dialogEl.value) dialogEl.value.returnValue = ''
  selectedId.value = null
  if (props.open) emit('update:open', false)
}

function onDialogCancel(event: Event) {
  if (props.busy) event.preventDefault()
}

function isOutsideDialog(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect()
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
}

function onPointerDown(event: PointerEvent) {
  const dialog = dialogEl.value
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return
  pressedOutside = isOutsideDialog(event, dialog)
}

function onPointerUp(event: PointerEvent) {
  const dialog = dialogEl.value
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return
  if (pressedOutside && !props.busy && isOutsideDialog(event, dialog)) {
    dialog.close()
  }
  pressedOutside = false
}

watch(visibleItems, rows => {
  if (selectedId.value && !rows.some(item => item.id === selectedId.value)) {
    selectedId.value = null
  }
})

watch(() => props.open, async isOpen => {
  const dialog = dialogEl.value
  if (isOpen) {
    generation++
    selectedId.value = null
    folderId.value = null
    query.value = ''
    scope.value = props.initialScope
    onlyCompatible.value = hasTypeConstraint.value
    personalLoaded.value = false
    commonLoaded.value = false
    personalLoading.value = false
    commonLoading.value = false
    personalItems.value = []
    commonFiles.value = []
    personalError.value = ''
    commonError.value = ''
    if (dialog && !dialog.open) {
      dialog.showModal()
    }
    void refreshActive(true)
    await nextTick()
    searchEl.value?.focus()
  } else if (dialog?.open) {
    dialog.close()
  }
}, { immediate: true })

onBeforeUnmount(() => {
  generation++
})
</script>

<template>
  <dialog
    ref="dialogEl"
    class="dfp-dialog"
    data-drive-picker
    closedby="any"
    :aria-labelledby="headingId"
    @close="onDialogClose"
    @cancel="onDialogCancel"
    @pointerdown="onPointerDown"
    @pointerup="onPointerUp"
  >
    <header class="dfp-head">
      <div class="dfp-head-copy">
        <h1 :id="headingId">{{ title }}</h1>
        <small v-if="accept?.hint">{{ accept.hint }}</small>
      </div>
      <button
        type="button"
        class="dfp-icon-btn"
        aria-label="Закрыть окно выбора файла"
        :disabled="busy"
        @click="requestClose"
      >
        <X :size="18" aria-hidden="true" />
      </button>
    </header>

    <div class="dfp-body">
      <nav class="dfp-scopes" aria-label="Разделы диска">
        <button
          v-for="item in DRIVE_PICKER_SCOPES"
          :key="item.id"
          type="button"
          class="dfp-scope-btn"
          :data-picker-scope="item.id"
          :aria-pressed="scope === item.id"
          @click="switchScope(item.id)"
        >
          <component :is="scopeIcons[item.id]" :size="17" aria-hidden="true" />
          <span>{{ item.label }}</span>
        </button>
      </nav>

      <section class="dfp-main" aria-label="Файлы и папки">
        <div class="dfp-toolbar">
          <label class="dfp-search">
            <Search :size="16" aria-hidden="true" />
            <input
              ref="searchEl"
              v-model="query"
              type="search"
              autofocus
              data-picker-search
              :aria-label="searchPlaceholder"
              :placeholder="searchPlaceholder"
              autocomplete="off"
              @keydown="onSearchKeydown"
            >
          </label>
          <label v-if="hasTypeConstraint" class="dfp-filter-toggle">
            <input v-model="onlyCompatible" type="checkbox" data-picker-compatible-only>
            <span>Только подходящие</span>
          </label>
          <button
            type="button"
            class="dfp-icon-btn"
            aria-label="Обновить список"
            title="Обновить"
            :disabled="isCurrentLoading || busy"
            @click="refreshActive(true)"
          >
            <RefreshCw :size="16" :class="{ 'animate-spin': isCurrentLoading }" aria-hidden="true" />
          </button>
        </div>

        <nav class="dfp-crumbs" aria-label="Путь к папке">
          <button
            v-if="folderId"
            type="button"
            class="dfp-icon-btn"
            aria-label="На уровень выше"
            title="На уровень выше"
            @click="goParentFolder"
          >
            <ArrowLeft :size="16" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="dfp-crumb"
            :class="{ 'is-current': !folderId }"
            data-picker-crumb="root"
            @click="openFolder(null)"
          >
            {{ activeScopeMeta.label }}
          </button>
          <template v-for="(crumb, idx) in breadcrumbs" :key="crumb.id">
            <ChevronRight class="dfp-crumb-sep" :size="14" aria-hidden="true" />
            <button
              type="button"
              class="dfp-crumb"
              :class="{ 'is-current': idx === breadcrumbs.length - 1 }"
              :data-picker-crumb="crumb.id"
              :title="crumb.name"
              @click="openFolder(crumb.id)"
            >
              {{ crumb.name }}
            </button>
          </template>
          <span v-if="isCurrentLoaded" class="dfp-count">{{ visibleItems.length }}</span>
        </nav>

        <div v-if="displayError" class="dfp-error-box" role="alert">
          <span>{{ displayError }}</span>
          <button v-if="currentLoadError" type="button" :disabled="isCurrentLoading" @click="refreshActive(true)">
            Повторить
          </button>
        </div>

        <div class="dfp-list-wrap">
          <div v-if="isCurrentLoading && !isCurrentLoaded" class="dfp-state" role="status">
            <LoaderCircle class="animate-spin" :size="24" aria-hidden="true" />
            <strong>Загружаем файлы…</strong>
          </div>

          <div v-else-if="currentLoadError && !isCurrentLoaded" class="dfp-state">
            <FolderOpen :size="36" :stroke-width="1.35" aria-hidden="true" />
            <strong>Не удалось открыть раздел</strong>
            <button type="button" class="dfp-link-btn" @click="refreshActive(true)">Повторить попытку</button>
          </div>

          <div v-else-if="!visibleItems.length" class="dfp-state">
            <FolderOpen :size="36" :stroke-width="1.35" aria-hidden="true" />
            <strong>
              {{
                query.trim()
                  ? 'Ничего не найдено'
                  : scope === 'shared'
                    ? 'Нет доступных файлов'
                    : scope === 'stars'
                      ? 'Избранное пусто'
                      : scope === 'links'
                        ? 'Нет файлов со ссылкой'
                        : 'Здесь пока пусто'
              }}
            </strong>
            <p v-if="hasTypeConstraint && onlyCompatible">
              Можно отключить фильтр «Только подходящие», чтобы увидеть остальные файлы.
            </p>
            <button
              v-if="query.trim() || (hasTypeConstraint && onlyCompatible)"
              type="button"
              class="dfp-link-btn"
              @click="query = ''; onlyCompatible = false"
            >
              Показать все файлы
            </button>
          </div>

          <template v-else>
            <div class="dfp-columns" aria-hidden="true">
              <span>Название</span>
              <span class="is-right">Формат</span>
              <span class="is-right dfp-col-size">Размер</span>
            </div>
            <ul ref="listEl" class="dfp-list">
              <li v-for="(entry, index) in visibleItems" :key="entry.id">
                <button
                  type="button"
                  class="dfp-row"
                  :class="{ 'is-disabled': !canChooseEntry(entry) }"
                  :disabled="!canChooseEntry(entry) || busy"
                  :data-picker-file-id="isDrivePickerFile(entry) ? entry.id : undefined"
                  :data-picker-folder-id="!isDrivePickerFile(entry) ? entry.id : undefined"
                  :aria-pressed="isDrivePickerFile(entry) ? selectedId === entry.id : undefined"
                  :title="entry.name"
                  @click="onRowClick(entry)"
                  @dblclick="onRowDblClick(entry)"
                  @keydown="onRowKeydown($event, entry, index)"
                >
                  <span class="dfp-row-name">
                    <span class="dfp-thumb" :class="entryKind(entry)">
                      <img
                        v-if="isDrivePickerFile(entry) && entryKind(entry) === 'image' && siteUrl(entry.url)"
                        :src="siteUrl(entry.url)"
                        alt=""
                        loading="lazy"
                        draggable="false"
                      >
                      <component
                        :is="rowIcon(entry)"
                        v-else
                        :size="18"
                        :fill="isDrivePickerFile(entry) ? 'none' : 'currentColor'"
                        :stroke-width="1.6"
                        aria-hidden="true"
                      />
                    </span>
                    <span class="dfp-label">
                      <strong>{{ entry.name }}</strong>
                      <small v-if="rowHint(entry)">{{ rowHint(entry) }}</small>
                    </span>
                    <span class="dfp-badges">
                      <Star v-if="entry.starred" class="is-star" :size="13" fill="currentColor" aria-hidden="true" />
                      <Link2 v-if="isSharedLinkActive(entry)" :size="13" aria-hidden="true" />
                      <Users v-if="entry.hasGrants" :size="13" aria-hidden="true" />
                    </span>
                  </span>
                  <span class="dfp-format" :class="{ 'is-folder': !isDrivePickerFile(entry) }">
                    {{ isDrivePickerFile(entry) ? fileFormatLabel(entry) : 'Папка' }}
                  </span>
                  <span class="dfp-size">
                    {{ isDrivePickerFile(entry) ? formatDriveBytes(entry.size) : '' }}
                  </span>
                </button>
              </li>
            </ul>
          </template>
        </div>
      </section>
    </div>

    <div class="dfp-foot">
      <div class="dfp-selection">
        <template v-if="selectedFile">
          <strong :title="selectedFile.name">{{ selectedFile.name }}</strong>
          <small>
            {{ fileFormatLabel(selectedFile) }} · {{ formatDriveBytes(selectedFile.size) }}
            <template v-if="selectedFile.source === 'common' || selectedFile.access !== 'owner'">
              · {{ selectedFile.ownerName }}
            </template>
          </small>
        </template>
        <small v-else>Выберите файл в списке или откройте папку.</small>
      </div>
      <div class="dfp-actions">
        <button
          type="button"
          class="dfp-btn-secondary"
          data-picker-cancel
          :disabled="busy"
          @click="requestClose"
        >
          Отмена
        </button>
        <button
          type="button"
          class="dfp-btn-primary"
          data-picker-confirm
          :disabled="!selectedFile || busy"
          @click="confirmSelection"
        >
          <LoaderCircle v-if="busy" class="animate-spin" :size="15" aria-hidden="true" />
          <span>{{ busy ? 'Загружаем…' : confirmLabel }}</span>
        </button>
      </div>
    </div>
  </dialog>
</template>
