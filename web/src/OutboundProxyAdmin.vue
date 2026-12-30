<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { AlertTriangle, RefreshCw, X } from 'lucide-vue-next'
import { errorText, get, post } from './api'

type ServiceKey = 'mojang' | 'microsoft' | 'modrinth' | 'curseforge'
type ProxyRoutes = Record<ServiceKey, boolean>

type OutboundProxyStatus = {
  configured: boolean
  available: boolean
  selected: string | null
  active: string | null
  nodes: string[]
  routes: ProxyRoutes
}

const ENDPOINT = '/api/admin/outbound-proxy'

const services: { key: ServiceKey; label: string; description: string }[] = [
  { key: 'mojang', label: 'Mojang', description: 'Авторизация, профили и текстуры' },
  { key: 'microsoft', label: 'Microsoft', description: 'Вход Microsoft и Xbox Live' },
  { key: 'modrinth', label: 'Modrinth', description: 'Поиск и загрузка файлов модов' },
  { key: 'curseforge', label: 'CurseForge', description: 'Каталог и файлы модов' },
]

function emptyRoutes(): ProxyRoutes {
  return {
    mojang: false,
    microsoft: false,
    modrinth: false,
    curseforge: false,
  }
}

function normalizeStatus(data: OutboundProxyStatus): OutboundProxyStatus {
  const nodes = Array.isArray(data.nodes)
    ? data.nodes.filter((node): node is string => typeof node === 'string' && node.length > 0)
    : []
  return {
    configured: Boolean(data.configured),
    available: Boolean(data.available),
    selected: typeof data.selected === 'string' && data.selected.length > 0 ? data.selected : null,
    active: typeof data.active === 'string' && nodes.includes(data.active) ? data.active : null,
    nodes,
    routes: {
      mojang: Boolean(data.routes?.mojang),
      microsoft: Boolean(data.routes?.microsoft),
      modrinth: Boolean(data.routes?.modrinth),
      curseforge: Boolean(data.routes?.curseforge),
    },
  }
}

const state = ref<OutboundProxyStatus | null>(null)
const draftSelected = ref('')
const draftRoutes = ref<ProxyRoutes>(emptyRoutes())

const loading = ref(true)
const refreshing = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')

const sidecarReady = computed(() => Boolean(state.value?.configured && state.value?.available))

const sidecarMeta = computed(() => {
  if (!state.value) return { label: 'Неизвестно', chip: '', dot: '' }
  if (!state.value.configured) return { label: 'Не настроен', chip: 'warn', dot: 'warn' }
  if (!state.value.available) return { label: 'Недоступен', chip: 'danger', dot: 'danger' }
  return { label: 'Доступен', chip: 'accent', dot: 'online' }
})

const serverSelectedMissing = computed(() => {
  if (!state.value?.selected) return false
  return !state.value.nodes.includes(state.value.selected)
})

const isSelectedNodeValid = computed(() => {
  if (!state.value || !draftSelected.value) return false
  return state.value.nodes.includes(draftSelected.value)
})

const enabledRoutesCount = computed(() => {
  if (!state.value) return 0
  return services.filter(service => state.value!.routes[service.key]).length
})

const selectedDirty = computed(() => {
  if (!state.value) return false
  return draftSelected.value !== (state.value.selected ?? '')
})

const reapplyNode = computed(() => Boolean(sidecarReady.value && isSelectedNodeValid.value && state.value?.active !== draftSelected.value))

const routesDirty = computed(() => {
  if (!state.value) return false
  return services.some(service => draftRoutes.value[service.key] !== state.value!.routes[service.key])
})

const isDirty = computed(() => selectedDirty.value || reapplyNode.value || routesDirty.value)

const hasNewlyEnabledRoute = computed(() => {
  if (!state.value) return false
  return services.some(service => draftRoutes.value[service.key] && !state.value!.routes[service.key])
})

const blockedBySidecar = computed(() => hasNewlyEnabledRoute.value && !sidecarReady.value)
const blockedByMissingNode = computed(() => hasNewlyEnabledRoute.value && sidecarReady.value && !isSelectedNodeValid.value)

const canSave = computed(() => {
  if (!state.value || loading.value || refreshing.value || busy.value) return false
  if (!isDirty.value) return false
  if (selectedDirty.value && !isSelectedNodeValid.value) return false
  if (blockedBySidecar.value || blockedByMissingNode.value) return false
  return true
})

const statusBannerText = computed(() => {
  if (!state.value) return ''
  if (!state.value.configured) {
    return enabledRoutesCount.value > 0
      ? 'Sidecar прокси не настроен. Включение новых маршрутов заблокировано, активные маршруты можно отключить и сохранить.'
      : 'Sidecar прокси не настроен. Включение маршрутов заблокировано.'
  }
  if (!state.value.available) {
    return enabledRoutesCount.value > 0
      ? 'Sidecar прокси сейчас недоступен. Включение новых маршрутов заблокировано, активные маршруты можно отключить и сохранить.'
      : 'Sidecar прокси сейчас недоступен. Включение маршрутов заблокировано.'
  }
  if (!state.value.nodes.length) {
    return 'Список узлов пуст. Включение маршрутов недоступно до появления узлов.'
  }
  if (state.value.selected && state.value.active !== state.value.selected && enabledRoutesCount.value) {
    return 'Сохраненный узел сейчас не активен. Сохраните настройки, чтобы применить доступный узел.'
  }
  if (!isSelectedNodeValid.value) {
    return 'Выберите узел из списка перед включением маршрутов.'
  }
  return ''
})

const nodePlaceholderText = computed(() => {
  if (!sidecarReady.value) return 'Sidecar недоступен'
  if (!state.value?.nodes.length) return 'Нет доступных узлов'
  return 'Выберите узел'
})

function applyState(raw: OutboundProxyStatus) {
  const normalized = normalizeStatus(raw)
  state.value = normalized
  draftSelected.value = normalized.selected ?? ''
  draftRoutes.value = { ...normalized.routes }
}

function resetDraft() {
  if (!state.value) return
  draftSelected.value = state.value.selected ?? ''
  draftRoutes.value = { ...state.value.routes }
  error.value = ''
}

function isSwitchDisabled(key: ServiceKey): boolean {
  if (!state.value || loading.value || refreshing.value || busy.value) return true
  if (draftRoutes.value[key]) return false
  if (state.value.routes[key]) return false
  if (!sidecarReady.value) return true
  if (!isSelectedNodeValid.value) return true
  return false
}

function toggleRoute(key: ServiceKey) {
  if (isSwitchDisabled(key)) return
  error.value = ''
  draftRoutes.value[key] = !draftRoutes.value[key]
}

async function load(quiet = false) {
  if (quiet) refreshing.value = true
  else loading.value = true
  error.value = ''
  try {
    const data = await get<OutboundProxyStatus>(ENDPOINT)
    applyState(data)
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    loading.value = false
    refreshing.value = false
  }
}

async function save() {
  if (!state.value || busy.value || refreshing.value || loading.value || !isDirty.value) return
  if (blockedBySidecar.value) {
    error.value = 'Включение маршрутов заблокировано, пока sidecar не настроен или недоступен'
    return
  }
  if (blockedByMissingNode.value) {
    error.value = 'Сначала выберите узел прокси из списка'
    return
  }
  if (selectedDirty.value && !isSelectedNodeValid.value) {
    error.value = 'Выберите допустимый узел из списка'
    return
  }

  const payload: { selected?: string; routes?: ProxyRoutes } = {}
  if ((selectedDirty.value || reapplyNode.value) && isSelectedNodeValid.value) {
    payload.selected = draftSelected.value
  }
  if (routesDirty.value) {
    payload.routes = { ...draftRoutes.value }
  }
  if (!payload.selected && !payload.routes) return

  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const updated = await post<OutboundProxyStatus>(ENDPOINT, payload)
    applyState(updated)
    notice.value = 'Настройки прокси сохранены'
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="admin-panel prx-admin" aria-labelledby="admin-proxy-title">
    <div class="admin-heading">
      <div>
        <h2 id="admin-proxy-title">Прокси</h2>
        <p>Маршрутизация исходящих запросов бэкенда через узел sidecar. Не влияет на браузер, лаунчер и игровой трафик.</p>
      </div>
      <button
        type="button"
        class="admin-button admin-button-quiet admin-button-small"
        :disabled="loading || refreshing || busy"
        @click="load(true)"
      >
        <RefreshCw :size="14" :class="{ 'adm-spin': refreshing }" aria-hidden="true" />
        Обновить
      </button>
    </div>

    <div v-if="error" class="admin-alert" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="admin-icon-button" aria-label="Скрыть ошибку" @click="error = ''">
        <X :size="14" />
      </button>
    </div>
    <div v-if="notice" class="admin-notice" role="status">
      <span>{{ notice }}</span>
      <button type="button" class="admin-icon-button" aria-label="Скрыть уведомление" @click="notice = ''">
        <X :size="14" />
      </button>
    </div>

    <div v-if="loading" class="admin-state" role="status">Загрузка состояния прокси...</div>

    <div v-else-if="!state" class="admin-empty">
      <span>Не удалось загрузить состояние прокси</span>
      <button type="button" class="admin-button admin-button-small" @click="load()">
        Повторить
      </button>
    </div>

    <template v-else>
      <div class="prx-summary">
        <article class="prx-kpi">
          <span>Sidecar</span>
          <div class="prx-kpi-value">
            <span class="prx-status-dot" :class="sidecarMeta.dot" aria-hidden="true"></span>
            <span class="adm-chip" :class="sidecarMeta.chip">{{ sidecarMeta.label }}</span>
          </div>
        </article>
        <article class="prx-kpi">
          <span>Активный узел</span>
          <div class="prx-kpi-value">
            <strong class="prx-kpi-node" :class="{ 'is-muted': !state.active }">
              {{ state.active ?? 'Не активен' }}
            </strong>
            <span v-if="serverSelectedMissing" class="adm-chip warn">Нет в списке</span>
          </div>
        </article>
        <article class="prx-kpi">
          <span>Активные маршруты</span>
          <strong>{{ enabledRoutesCount }} из {{ services.length }}</strong>
        </article>
      </div>

      <div v-if="statusBannerText" class="adm-lock-banner prx-banner" role="note">
        <AlertTriangle :size="15" aria-hidden="true" />
        <span>{{ statusBannerText }}</span>
      </div>

      <article class="adm-detail-card prx-card">
        <div class="adm-section-block prx-block-first">
          <div class="adm-section-head">
            <h4>Узел выхода</h4>
            <span class="admin-muted">Доступно узлов: {{ state.nodes.length }}</span>
          </div>
          <label class="admin-field" for="proxy-node-select">
            <span class="admin-sr-only">Узел прокси</span>
            <select
              id="proxy-node-select"
              v-model="draftSelected"
              class="adm-select prx-select"
              :disabled="busy || refreshing || !sidecarReady || !state.nodes.length"
            >
              <option v-if="!draftSelected" value="" disabled>{{ nodePlaceholderText }}</option>
              <option v-if="serverSelectedMissing && state.selected" :value="state.selected" disabled>
                {{ state.selected }} (нет в списке)
              </option>
              <option v-for="node in state.nodes" :key="node" :value="node">
                {{ node }}
              </option>
            </select>
          </label>
          <p v-if="serverSelectedMissing" class="admin-hint">
            Сохраненный узел отсутствует в текущем списке. Выберите другой узел перед включением новых маршрутов.
          </p>
        </div>

        <div class="adm-section-block">
          <div class="adm-section-head">
            <h4>Маршруты сервисов</h4>
            <span class="admin-muted">Каждый сервис переключается независимо</span>
          </div>

          <div class="prx-routes">
            <div
              v-for="service in services"
              :key="service.key"
              class="prx-route-row"
              :class="{
                'is-dirty': draftRoutes[service.key] !== state.routes[service.key],
                'is-disabled': isSwitchDisabled(service.key),
              }"
            >
              <div class="prx-route-copy">
                <div class="prx-route-title">
                  <strong :id="`proxy-route-${service.key}`">{{ service.label }}</strong>
                  <span class="adm-chip" :class="{ accent: state.routes[service.key] }">
                    {{ state.routes[service.key] ? 'Через прокси' : 'Напрямую' }}
                  </span>
                  <span v-if="draftRoutes[service.key] !== state.routes[service.key]" class="adm-chip warn">
                    Не сохранено
                  </span>
                </div>
                <span class="prx-route-desc">{{ service.description }}</span>
              </div>

              <button
                type="button"
                role="switch"
                class="prx-switch"
                :aria-checked="draftRoutes[service.key]"
                :aria-labelledby="`proxy-route-${service.key}`"
                :disabled="isSwitchDisabled(service.key)"
                @click="toggleRoute(service.key)"
              ></button>
            </div>
          </div>
        </div>

        <div class="admin-editor-actions prx-actions">
          <span class="admin-muted prx-dirty-note">
            {{ isDirty ? 'Есть несохраненные изменения' : 'Все изменения сохранены' }}
          </span>
          <button
            type="button"
            class="admin-button admin-button-small admin-button-quiet"
            :disabled="busy || refreshing || !isDirty"
            @click="resetDraft"
          >
            Сбросить
          </button>
          <button
            type="button"
            class="admin-button admin-button-small"
            :disabled="!canSave"
            @click="save"
          >
            {{ busy ? 'Сохранение...' : 'Сохранить' }}
          </button>
        </div>
      </article>
    </template>
  </section>
</template>

<style scoped>
.prx-admin {
  gap: 16px;
}

.prx-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.prx-kpi {
  display: grid;
  align-content: start;
  gap: 8px;
  padding: 14px 16px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-md);
  min-width: 0;
}

.prx-kpi > span {
  color: var(--adm-text-3);
  font-size: 12px;
}

.prx-kpi > strong {
  color: var(--adm-text);
  font-size: 20px;
  font-weight: 600;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.prx-kpi-value {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.prx-kpi-node {
  color: var(--adm-text);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.prx-kpi-node.is-muted {
  color: var(--adm-text-3);
  font-weight: 500;
}

.prx-status-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--adm-text-3);
}

.prx-status-dot.online {
  background: var(--adm-ok);
}

.prx-status-dot.warn {
  background: var(--adm-warn);
}

.prx-status-dot.danger {
  background: var(--adm-danger);
}

.prx-banner {
  border-color: rgba(229, 191, 110, 0.28);
  background: rgba(229, 191, 110, 0.08);
  color: var(--adm-text);
}

.prx-banner :deep(svg) {
  color: var(--adm-warn);
}

.prx-block-first {
  padding-top: 0;
  border-top: 0;
}

.prx-select {
  width: 100%;
  max-width: 420px;
}

.prx-select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.prx-routes {
  display: grid;
  gap: 8px;
}

.prx-route-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 14px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-sm);
  transition: border-color 140ms var(--adm-ease);
}

.prx-route-row.is-dirty {
  border-color: rgba(229, 191, 110, 0.34);
}

.prx-route-row.is-disabled {
  opacity: 0.72;
}

.prx-route-copy {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.prx-route-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.prx-route-title strong {
  color: var(--adm-text);
  font-size: 13px;
  font-weight: 600;
}

.prx-route-desc {
  color: var(--adm-text-3);
  font-size: 12px;
}

.prx-switch {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  width: 42px;
  height: 24px;
  padding: 3px;
  border-radius: 99px;
  border: 1px solid var(--adm-line-strong);
  background: #2a3338;
  cursor: pointer;
  transition: background-color 140ms var(--adm-ease), border-color 140ms var(--adm-ease);
}

.prx-switch::after {
  content: '';
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--adm-text);
  transition: transform 140ms var(--adm-ease), background-color 140ms var(--adm-ease);
}

.prx-switch[aria-checked='true'] {
  background: var(--adm-accent);
  border-color: var(--adm-accent);
  justify-content: flex-start;
}

.prx-switch[aria-checked='true']::after {
  transform: translateX(18px);
  background: var(--adm-accent-ink);
}

.prx-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.prx-actions {
  align-items: center;
}

.prx-dirty-note {
  margin-inline-end: auto;
}

@media (max-width: 720px) {
  .prx-summary {
    grid-template-columns: 1fr;
  }

  .prx-select {
    max-width: none;
  }
}
</style>
