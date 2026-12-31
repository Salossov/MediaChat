<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Plus, Trash2 } from 'lucide-vue-next'
import { MAX_ROLE_GRADIENT_STOPS, sampleRoleColor, type RoleGradientStop } from './roleGradient'
import { useSite } from './store'

const stops = defineModel<RoleGradientStop[]>({ required: true })
const props = defineProps<{ disabled: boolean }>()
const site = useSite()
const track = ref<HTMLElement>()
const selected = ref(0)
const active = computed(() => stops.value[selected.value] ?? stops.value[0]!)
const canAdd = computed(() => stops.value.length < MAX_ROLE_GRADIENT_STOPS)
const gradient = computed(() => `linear-gradient(90deg, ${stops.value.map(stop => `${stop.color} ${stop.position}%`).join(', ')})`)
let drag: { pointerId: number; index: number; startX: number; position: number } | null = null

watch(() => stops.value.length, length => { selected.value = Math.min(selected.value, length - 1) })

function movable(index: number) {
  return index > 0 && index < stops.value.length - 1
}

function minPosition(index: number) { return (stops.value[index - 1]?.position ?? -1) + 1 }
function maxPosition(index: number) { return (stops.value[index + 1]?.position ?? 101) - 1 }

function setPosition(index: number, position: number) {
  if (props.disabled || !movable(index) || !Number.isFinite(position)) return
  stops.value[index]!.position = Math.max(minPosition(index), Math.min(maxPosition(index), Math.round(position)))
}

function addColor(position?: number) {
  if (props.disabled || !canAdd.value) return
  const colors = stops.value
  if (position === undefined) {
    let gap = 1
    for (let index = 2; index < colors.length; index++) {
      if (colors[index]!.position - colors[index - 1]!.position > colors[gap]!.position - colors[gap - 1]!.position) gap = index
    }
    position = Math.floor((colors[gap - 1]!.position + colors[gap]!.position) / 2)
  }
  const nextPosition = position
  const index = colors.findIndex(stop => stop.position >= nextPosition)
  if (index < 0) return
  if (colors[index]!.position !== nextPosition) {
    colors.splice(index, 0, { color: sampleRoleColor(colors, nextPosition), position: nextPosition })
  }
  selected.value = index
}

function addAtPointer(event: MouseEvent) {
  const rect = track.value?.getBoundingClientRect()
  if (!rect?.width) return
  addColor(Math.round(100 * (event.clientX - rect.left) / rect.width))
}

function startDrag(index: number, event: PointerEvent) {
  if (props.disabled || event.button !== 0 || !event.isPrimary) return
  selected.value = index
  if (!movable(index)) return
  const handle = event.currentTarget as HTMLButtonElement
  handle.setPointerCapture(event.pointerId)
  drag = { pointerId: event.pointerId, index, startX: event.clientX, position: stops.value[index]!.position }
}

function moveDrag(event: PointerEvent) {
  if (drag?.pointerId !== event.pointerId) return
  const width = track.value?.getBoundingClientRect().width
  if (width) setPosition(drag.index, drag.position + 100 * (event.clientX - drag.startX) / width)
}

function endDrag(event: PointerEvent) {
  if (drag?.pointerId === event.pointerId) drag = null
}

function useKeys(index: number, event: KeyboardEvent) {
  if (!movable(index)) return
  const step = event.shiftKey ? 10 : 1
  const position = stops.value[index]!.position
  const next = ({ ArrowLeft: position - step, ArrowDown: position - step,
    ArrowRight: position + step, ArrowUp: position + step,
    Home: minPosition(index), End: maxPosition(index) } as Record<string, number>)[event.key]
  if (next === undefined) return
  event.preventDefault()
  setPosition(index, next)
}

function updatePosition(event: Event) {
  const input = event.target as HTMLInputElement
  setPosition(selected.value, input.valueAsNumber)
  input.value = String(active.value.position)
}

function removeColor() {
  if (props.disabled || !movable(selected.value)) return
  stops.value.splice(selected.value, 1)
  selected.value--
}
</script>

<template>
  <div class="adm-role-gradient" role="group" :aria-label="site.t('Градиент ника', 'Name gradient')">
    <div class="adm-role-gradient-track">
      <div ref="track" class="adm-role-gradient-bar" :class="{ 'can-add': canAdd && !disabled }"
        :style="{ background: gradient }" aria-hidden="true" @click="addAtPointer"></div>
      <div class="adm-role-gradient-handles">
        <button v-for="(stop, index) in stops" :key="index" type="button" class="adm-role-gradient-handle"
          :class="{ selected: selected === index, movable: movable(index) }"
          :style="{ left: `${stop.position}%`, '--stop-color': stop.color }" :disabled="disabled"
          :role="movable(index) ? 'slider' : undefined" :aria-pressed="movable(index) ? undefined : selected === index"
          :aria-label="site.t(`Цвет ${index + 1}`, `Color ${index + 1}`)"
          :aria-valuemin="movable(index) ? minPosition(index) : undefined"
          :aria-valuemax="movable(index) ? maxPosition(index) : undefined"
          :aria-valuenow="movable(index) ? stop.position : undefined"
          :aria-valuetext="movable(index) ? `${stop.position}%` : undefined"
          :title="`${stop.color} · ${stop.position}%`"
          @focus="selected = index" @click="selected = index"
          @pointerdown="startDrag(index, $event)" @pointermove="moveDrag" @lostpointercapture="endDrag"
          @keydown="useKeys(index, $event)"></button>
      </div>
    </div>
    <div class="adm-role-gradient-actions">
      <label class="adm-role-gradient-control">
        <span>{{ site.t('Цвет', 'Color') }}</span>
        <input v-model="active.color" type="color" :disabled="disabled">
      </label>
      <label class="adm-role-gradient-control">
        <span>{{ site.t('Позиция', 'Position') }}</span>
        <input :value="active.position" type="number" step="1" inputmode="numeric"
          :min="minPosition(selected)" :max="maxPosition(selected)" :disabled="disabled || !movable(selected)" @change="updatePosition">
        <span aria-hidden="true">%</span>
      </label>
      <button type="button" class="admin-button admin-button-small admin-button-quiet" :disabled="disabled || !canAdd" @click="addColor()">
        <Plus :size="14" aria-hidden="true" /> {{ site.t('Добавить цвет', 'Add color') }}
      </button>
      <button type="button" class="admin-icon-button" :disabled="disabled || !movable(selected)"
        :aria-label="site.t('Удалить выбранный цвет', 'Remove selected color')"
        :title="site.t('Удалить выбранный цвет', 'Remove selected color')" @click="removeColor">
        <Trash2 :size="15" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
