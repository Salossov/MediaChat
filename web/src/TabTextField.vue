<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { Bold, Italic, Underline, Strikethrough } from 'lucide-vue-next'
import { useSite } from './store'

const { t } = useSite()
const props = defineProps<{ label: string; maxLength: number }>()
const model = defineModel<string>({ required: true })
const input = ref<HTMLTextAreaElement>()
const color = ref('#82dfbf')
const formats = [
  { tag: 'b', icon: Bold, ru: 'Жирный', en: 'Bold' },
  { tag: 'i', icon: Italic, ru: 'Курсив', en: 'Italic' },
  { tag: 'u', icon: Underline, ru: 'Подчеркивание', en: 'Underline' },
  { tag: 's', icon: Strikethrough, ru: 'Зачеркивание', en: 'Strikethrough' },
]

async function apply(tag: string, value?: string) {
  const field = input.value
  if (!field) return
  const start = field.selectionStart
  const end = field.selectionEnd
  const open = `[${tag}${value ? '=' + value : ''}]`
  const close = `[/${tag}]`
  const selected = model.value.slice(start, end)
  const before = model.value.slice(0, start)
  const after = model.value.slice(end)
  const activeOpen = tag === 'color' ? before.match(/\[color=#[a-f\d]{6}\]$/i)?.[0] : before.endsWith(open) ? open : undefined
  let newStart = start + open.length
  if (activeOpen && after.startsWith(close)) {
    const replacement = value && activeOpen !== open ? open : ''
    newStart = start - activeOpen.length + replacement.length
    model.value = before.slice(0, -activeOpen.length) + replacement + selected + (replacement ? close : '') + after.slice(close.length)
  } else {
    if (model.value.length + open.length + close.length > props.maxLength) return
    model.value = before + open + selected + close + after
  }
  await nextTick()
  field.focus()
  field.setSelectionRange(newStart, newStart + selected.length)
}
</script>

<template>
  <div class="srv-tab-text">
    <label class="admin-field">
      {{ label }}
      <textarea ref="input" v-model="model" rows="3" :maxlength="maxLength" />
    </label>
    <div class="srv-tab-tools" role="group" :aria-label="t('Формат текста', 'Text formatting')">
      <button v-for="format in formats" :key="format.tag" class="admin-button admin-button-quiet admin-button-small" type="button"
        :aria-label="t(format.ru, format.en)" :title="t(format.ru, format.en)" @mousedown.prevent @click="apply(format.tag)">
        <component :is="format.icon" :size="16" aria-hidden="true" />
      </button>
      <input v-model="color" type="color" :title="t('Цвет текста', 'Text color')" :aria-label="t('Цвет текста', 'Text color')">
      <button class="admin-button admin-button-quiet admin-button-small" type="button" @mousedown.prevent @click="apply('color', color)">{{ t('Применить цвет', 'Apply color') }}</button>
    </div>
  </div>
</template>

<style scoped>
.srv-tab-text { display: grid; min-width: 0; gap: .4rem; }
.srv-tab-text textarea { resize: vertical; }
.srv-tab-tools { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem; }
.srv-tab-tools input[type=color] { inline-size: 2rem; block-size: 2rem; padding: 2px; border: 1px solid var(--adm-line); border-radius: 6px; background: var(--adm-surface-raised); cursor: pointer; }
</style>
