<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {RefreshCw,Search} from 'lucide-vue-next'
import {errorText,get,post} from './api'

type Permission = {node:string,allowed:boolean|null}
const props=defineProps<{roleId:string,editable:boolean}>()
const emit=defineEmits<{changed:[roleId:string,configured:boolean]}>()
const states=[{value:true,label:'Разрешить',className:'is-allow'},{value:null,label:'Не задано',className:'is-neutral'},{value:false,label:'Запретить',className:'is-deny'}]
const nodes=ref<Permission[]>([]),query=ref(''),error=ref(''),loading=ref(false),saving=ref(false)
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

async function load(){
  const path=endpoint.value
  loading.value=true
  error.value=''
  try{
    const data=await get<{nodes:Permission[]}>(path)
    if(endpoint.value===path)nodes.value=data.nodes
  }catch(cause){
    if(endpoint.value===path)error.value=errorText(cause)
  }finally{
    if(endpoint.value===path)loading.value=false
  }
}
async function setPermission(permission:Permission,allowed:boolean|null){
  if(!props.editable||saving.value||loading.value||permission.allowed===allowed)return
  const path=endpoint.value,roleId=props.roleId
  saving.value=true
  error.value=''
  try{
    await post(path,{node:permission.node,allowed})
    if(endpoint.value!==path)return
    permission.allowed=allowed
    emit('changed',roleId,nodes.value.some(node=>node.allowed!==null))
  }catch(cause){
    if(endpoint.value===path)error.value=errorText(cause)
  }finally{
    if(endpoint.value===path)saving.value=false
  }
}
watch(()=>props.roleId,()=>{
  nodes.value=[]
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
    <p v-if="filtered.some(({node})=>node.startsWith(vanillaPrefix+'gamemode.'))" class="admin-muted">
      Для каждого режима можно задать свое правило. «Не задано» наследует правило /gamemode. При конфликте сначала учитывается приоритет роли.
    </p>
    <div v-for="permission in filtered" :key="permission.node" class="admin-permission-row">
      <div class="adm-perm-copy">
        <span v-if="commandLabel(permission.node)">{{commandLabel(permission.node)}}</span>
        <code>{{permission.node}}</code>
      </div>
      <div v-if="editable" class="adm-tristate" role="group" :aria-label="permission.node">
        <button v-for="state in states" :key="state.label" type="button" :disabled="saving||loading"
          :aria-pressed="permission.allowed===state.value" :class="permission.allowed===state.value?state.className:undefined"
          @click="setPermission(permission,state.value)">{{state.label}}</button>
      </div>
      <span v-else class="adm-chip" :class="{accent:permission.allowed===true,danger:permission.allowed===false}">
        {{permission.allowed===null?'Не задано':permission.allowed?'Разрешено':'Запрещено'}}
      </span>
    </div>
  </div>
</template>
