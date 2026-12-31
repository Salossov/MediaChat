<script setup lang="ts">
import {computed, nextTick, ref, useSlots, watch} from 'vue'
import {ChevronDown} from 'lucide-vue-next'
import PlayerAvatar from './PlayerAvatar.vue'
import {filterEntityOptions,resolveEntityEnter,updateEntitySearch,type EntityPickerOption} from './entityPickerState'

type PlayerAvatarInfo={name:string,skinUrl?:string|null}
type Option=EntityPickerOption&{avatar?:PlayerAvatarInfo,avatarUrl?:string|null}
const props=withDefaults(defineProps<{id:string,options:Option[],placeholder?:string,disabled?:boolean,required?:boolean,freeText?:boolean}>(),{freeText:false})
const model=defineModel<string>({required:true})
const emit=defineEmits<{change:[value:string]}>()
const slots=useSlots()
defineSlots<{
  option?(props:{option:Option}):unknown
  selected?(props:{option:Option}):unknown
}>()
const input=ref<HTMLInputElement>()
const list=ref<HTMLElement>()
const expanded=ref(false)
const active=ref(-1)
const query=ref('')
const selected=computed(()=>props.options.find(item=>item.value===model.value))
const hasSelectedAvatar=computed(()=>!!selected.value&&(slots.selected!==undefined||selected.value.avatar!==undefined||selected.value.avatarUrl!==undefined))
const matches=computed(()=>filterEntityOptions(props.options,query.value))
watch(matches,()=>{active.value=-1})

function selectText(){
  if(selected.value)input.value?.select()
}
function search(event:Event){
  const state=updateEntitySearch((event.target as HTMLInputElement).value,props.freeText)
  query.value=state.query
  model.value=state.model
  active.value=-1
  expanded.value=true
}
function close(){
  expanded.value=false
  active.value=-1
}
function toggle(){
  if(expanded.value)return close()
  selectText()
  expanded.value=true
}
function choose(option:Option){
  model.value=option.value
  query.value=''
  close()
  emit('change',option.value)
}
function navigate(event:KeyboardEvent){
  if(event.isComposing)return
  if(event.key==='Escape'&&expanded.value){
    event.preventDefault()
    event.stopPropagation()
    close()
  }else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
    event.preventDefault()
    expanded.value=true
    const count=matches.value.length
    if(!count)return
    const down=event.key==='ArrowDown'
    active.value=active.value<0?(down?0:count-1):(active.value+(down?1:-1)+count)%count
    void nextTick(()=>list.value?.children[active.value]?.scrollIntoView({block:'nearest'}))
  }else if(event.key==='Enter'&&expanded.value){
    event.preventDefault()
    const option=resolveEntityEnter(matches.value,query.value,active.value,selected.value,props.freeText)
    if(option)choose(option)
  }
}
defineExpose({focus:()=>input.value?.focus()})
</script>

<template>
  <div class="entity-picker">
    <span v-if="hasSelectedAvatar" class="entity-selected-avatar">
      <slot v-if="$slots.selected" name="selected" :option="selected!" />
      <PlayerAvatar v-else :name="selected!.avatar?.name??selected!.label" :avatar-url="selected!.avatarUrl" :skin-url="selected!.avatar?.skinUrl??selected!.avatarUrl" :size="24" />
    </span>
    <input :id="id" ref="input" type="text" role="combobox" autocomplete="off" spellcheck="false"
      :required="required" :disabled="disabled" :placeholder="placeholder" :value="selected?.label??(freeText?model:query)"
      :class="{'has-avatar':hasSelectedAvatar}"
      aria-autocomplete="list" :aria-expanded="expanded" :aria-controls="expanded?id+'-options':undefined"
      :aria-activedescendant="active<0?undefined:id+'-option-'+active"
      @focus="selectText" @click="toggle" @blur="close" @input="search" @keydown="navigate">
    <ChevronDown :size="16" aria-hidden="true"/>
    <div v-if="expanded" class="entity-menu" @mousedown.prevent>
      <div :id="id+'-options'" ref="list" role="listbox" aria-label="Варианты">
        <div v-for="(item,index) in matches" :id="id+'-option-'+index" :key="item.value"
          role="option" :aria-selected="model===item.value" :class="{highlighted:active===index}" @click="choose(item)">
          <slot name="option" :option="item">
            <PlayerAvatar v-if="item.avatar||item.avatarUrl!==undefined" :name="item.avatar?.name??item.label" :avatar-url="item.avatarUrl" :skin-url="item.avatar?.skinUrl??item.avatarUrl" :size="24" />
            <span class="entity-copy">
              <span>{{item.label}}</span>
              <span v-if="item.detail" class="entity-detail">{{item.detail}}</span>
            </span>
          </slot>
        </div>
      </div>
      <div v-if="!matches.length" role="status">Ничего не найдено</div>
    </div>
  </div>
</template>

<style scoped>
.entity-picker{position:relative;min-width:0}
.entity-picker input[role=combobox]{padding-right:36px}
.entity-picker input[role=combobox].has-avatar{padding-left:42px}
.entity-selected-avatar{position:absolute;z-index:1;left:8px;top:50%;display:grid;place-items:center;transform:translateY(-50%);pointer-events:none}
.entity-picker input::selection{background:var(--active);color:var(--accent-text,var(--text))}
.entity-picker>svg{position:absolute;right:12px;top:50%;transform:translateY(-50%);pointer-events:none;color:var(--dim)}
.entity-menu{position:absolute;z-index:2;inset:calc(100% + 6px) 0 auto;overflow:auto;max-height:min(144px,35vh);overscroll-behavior:contain;
  padding:4px;background:var(--surface);border:1px solid var(--line);border-radius:8px;font-size:14px;font-weight:500;scrollbar-width:thin}
[role=option],[role=status]{display:flex;align-items:center;gap:8px;min-height:36px;padding:6px 10px;overflow-wrap:anywhere;border-radius:4px}
[role=option]{cursor:pointer;color:var(--text)}
[role=option]:hover{background:var(--well)}
[role=option][aria-selected=true]{color:var(--accent-text,var(--accent))}
[role=option].highlighted,[role=option]:active{background:var(--active);color:var(--accent-text,var(--accent))}
.entity-detail,[role=status]{color:var(--dim);font-weight:400}
.entity-detail{font-size:13px;margin-top:2px}
.entity-copy{display:grid;min-width:0;align-content:center;gap:2px}
</style>
