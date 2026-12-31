<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {Check,Minus,RefreshCw,Search,X} from 'lucide-vue-next'
import {errorText,get,post} from './api'

type Permission = {node:string,allowed:boolean|null}
const props=defineProps<{roleId:string,editable:boolean}>()
const emit=defineEmits<{changed:[roleId:string,configured:boolean]}>()
const states=[
  {value:true,label:'Разрешить',allLabel:'Разрешить все',selectedLabel:'Разрешить выбранные',icon:Check,className:'is-allow'},
  {value:null,label:'Не задано',allLabel:'Не задано для всех',selectedLabel:'Не задано для выбранных',icon:Minus,className:'is-neutral'},
  {value:false,label:'Запретить',allLabel:'Запретить все',selectedLabel:'Запретить выбранные',icon:X,className:'is-deny'},
]
const nodes=ref<Permission[]>([]),query=ref(''),error=ref(''),loading=ref(false),saving=ref(false)
const selected=ref(new Set<string>())
const endpoint=computed(()=>'/api/admin/roles/'+encodeURIComponent(props.roleId)+'/minecraft')
const vanillaPrefix='mediachat.command.vanilla.'
function commandLabel(node:string){
  if(!node.startsWith(vanillaPrefix))return ''
  const command=node.slice(vanillaPrefix.length)
  return command==='teleport'?'/tp · /teleport':'/'+command.replaceAll('.',' ')
}
const filtered=computed(()=>{
  const term=query.value.trim().toLowerCase()
  return nodes.value.filter(({node})=>(node+' '+commandLabel(node)).toLowerCase().includes(term))
})
const allVisibleSelected=computed(()=>filtered.value.length>0&&filtered.value.every(({node})=>selected.value.has(node)))
const someVisibleSelected=computed(()=>filtered.value.some(({node})=>selected.value.has(node)))

function select(nodes:Permission[],checked:boolean){
  for(const {node} of nodes){
    if(checked)selected.value.add(node)
    else selected.value.delete(node)
  }
}

async function load(){
  const path=endpoint.value
  loading.value=true
  error.value=''
  try{
    const data=await get<{nodes:Permission[]}>(path)
    if(endpoint.value===path){
      nodes.value=data.nodes
      selected.value=new Set(data.nodes.filter(({node})=>selected.value.has(node)).map(({node})=>node))
    }
  }catch(cause){
    if(endpoint.value===path)error.value=errorText(cause)
  }finally{
    if(endpoint.value===path)loading.value=false
  }
}
async function setPermissions(entries:Permission[],allowed:boolean|null,all=false){
  if(!props.editable||saving.value||loading.value||!entries.length)return
  if(!all&&entries.every(permission=>permission.allowed===allowed))return
  const path=endpoint.value,roleId=props.roleId
  saving.value=true
  error.value=''
  try{
    await post(path,all?{all:true,allowed}:{nodes:entries.map(({node})=>node),allowed})
    if(endpoint.value!==path)return
    for(const permission of entries)permission.allowed=allowed
    emit('changed',roleId,nodes.value.some(node=>node.allowed!==null))
  }catch(cause){
    if(endpoint.value===path)error.value=errorText(cause)
  }finally{
    if(endpoint.value===path)saving.value=false
  }
}
function setMany(allowed:boolean|null){
  const all=selected.value.size===0
  void setPermissions(all?nodes.value:nodes.value.filter(({node})=>selected.value.has(node)),allowed,all)
}
watch(()=>props.roleId,()=>{
  nodes.value=[]
  selected.value.clear()
  query.value=''
  saving.value=false
  void load()
},{immediate:true})
</script>

<template>
  <div class="adm-role-list">
    <div class="spread">
      <label class="adm-search-field">
        <Search :size="15" aria-hidden="true"/>
        <input v-model="query" type="search" aria-label="Поиск прав Minecraft" placeholder="Поиск прав Minecraft">
      </label>
      <button type="button" class="icon" aria-label="Обновить права Minecraft" :disabled="loading||saving" @click="load">
        <RefreshCw :size="16"/>
      </button>
    </div>
    <p v-if="error" class="admin-alert" role="alert">{{error}}</p>
    <p v-else-if="loading" class="admin-empty" role="status">Загружаем права Minecraft…</p>
    <p v-else-if="!nodes.length" class="admin-empty">Сервер NeoForge еще не передал права. Для подключения укажите <code>permissionHandler = "mediachat:permissions"</code> в настройках NeoForge.</p>
    <p v-else-if="!filtered.length" class="admin-empty">Права не найдены.</p>
    <div v-if="editable && nodes.length" class="adm-mc-permission-toolbar">
      <label class="adm-mc-permission-check">
        <input type="checkbox" :checked="allVisibleSelected" :indeterminate="someVisibleSelected&&!allVisibleSelected"
          :disabled="saving||loading||!filtered.length" @change="select(filtered,($event.target as HTMLInputElement).checked)">
        Выбрать видимые
      </label>
      <span class="admin-hint" aria-live="polite">{{ selected.size ? `Выбрано ${selected.size} из ${nodes.length}` : `Действия для всех прав (${nodes.length})` }}</span>
      <button v-if="selected.size" type="button" class="admin-text-button" :disabled="saving||loading" @click="selected.clear()">
        Снять выбор
      </button>
      <div class="adm-mc-permission-actions" role="group" aria-label="Изменить несколько прав Minecraft">
        <button v-for="state in states" :key="state.label" type="button" class="admin-button admin-button-small"
          :disabled="saving||loading" @click="setMany(state.value)">
          <component :is="state.icon" :size="14" aria-hidden="true"/>
          {{ selected.size ? state.selectedLabel : state.allLabel }}
        </button>
      </div>
    </div>
    <p v-if="filtered.some(({node})=>node.startsWith(vanillaPrefix+'gamemode.'))" class="admin-muted">
      Для каждого режима можно задать свое правило. «Не задано» наследует правило /gamemode. При конфликте сначала учитывается приоритет роли.
    </p>
    <div v-for="permission in filtered" :key="permission.node" class="admin-permission-row adm-mc-permission-row">
      <div class="adm-mc-permission-target">
        <input v-if="editable" type="checkbox" :aria-label="`Выбрать ${permission.node}`" :checked="selected.has(permission.node)"
          :disabled="saving||loading" @change="select([permission],($event.target as HTMLInputElement).checked)">
        <div class="adm-perm-copy">
          <span v-if="commandLabel(permission.node)">{{commandLabel(permission.node)}}</span>
          <code>{{permission.node}}</code>
        </div>
      </div>
      <div v-if="editable" class="adm-tristate adm-mc-permission-states" role="group" :aria-label="permission.node">
        <button v-for="state in states" :key="state.label" type="button" :disabled="saving||loading"
          :aria-pressed="permission.allowed===state.value" :class="permission.allowed===state.value?state.className:undefined"
          :aria-label="state.label" :title="state.label" @click="setPermissions([permission],state.value)">
          <component :is="state.icon" :size="16" aria-hidden="true"/>
        </button>
      </div>
      <span v-else class="adm-chip" :class="{accent:permission.allowed===true,danger:permission.allowed===false}">
        {{permission.allowed===null?'Не задано':permission.allowed?'Разрешено':'Запрещено'}}
      </span>
    </div>
  </div>
</template>
