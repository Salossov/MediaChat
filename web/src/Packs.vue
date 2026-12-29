<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ImagePlus, Plus, Smile, Sticker, Trash2 } from 'lucide-vue-next'
import { errorText, get, post, siteUrl, type FileItem, type FileList, type Pack, type PackKind } from './api'
import { useSite } from './store'

const site=useSite()
const packs=ref<Pack[]>([]), files=ref<FileItem[]>([])
const kind=ref<PackKind>('sticker'), selected=ref('')
const packsByKind=computed(()=>packs.value.filter(pack=>pack.kind===kind.value))
const active=computed(()=>packsByKind.value.find(pack=>pack.id===selected.value)??packsByKind.value[0])
const owned=computed(()=>!!active.value&&active.value.ownerId===site.user?.id)
const visible=computed(()=>owned.value||active.value?.official||active.value?.added)
const canEdit=computed(()=>site.can('packs.manage')||(owned.value&&site.can('packs.create')))
const loading=ref(false), busy=ref(false), filesLoading=ref(false)
const error=ref(''), dialogError=ref('')
const dialog=ref<HTMLDialogElement>()
const mode=ref<'create'|'item'|'remove'>('create')
const name=ref(''), fileId=ref(''), official=ref(false)
const headings={create:'Создать набор',item:'Добавить из файлов',remove:'Удалить набор?'}
const endpoint=(pack:Pack)=>'/api/packs/'+encodeURIComponent(pack.id)

async function load(){
  loading.value=true
  error.value=''
  try{packs.value=(await get<{packs:Pack[]}>('/api/packs')).packs}
  catch(cause){error.value=errorText(cause)}
  finally{loading.value=false}
}
onMounted(load)

async function edit(action:typeof mode.value){
  mode.value=action
  name.value=''
  fileId.value=''
  official.value=false
  dialogError.value=''
  dialog.value?.showModal()
  if(action!=='item')return
  files.value=[]
  filesLoading.value=true
  try{
    const data=await get<FileList>('/api/files')
    files.value=data.files.filter(file=>/^image\/(png|apng|webp|avif)$/i.test(file.mime))
  }catch(cause){dialogError.value=errorText(cause)}
  finally{filesLoading.value=false}
}

async function submit(){
  if(busy.value||filesLoading.value)return
  const action=mode.value, pack=active.value
  const label=name.value.trim()
  if(action!=='remove'&&!label){dialogError.value='Введите название.';return}
  if(action==='item'&&!fileId.value)return
  busy.value=true
  dialogError.value=''
  try{
    if(action==='create'){
      const previous=new Set(packs.value.map(item=>item.id))
      await post('/api/packs',{name:label,kind:kind.value,official:official.value})
      dialog.value?.close()
      await load()
      const created=packsByKind.value.find(item=>!previous.has(item.id)&&item.ownerId===site.user?.id&&item.name===label)
      if(created)selected.value=created.id
      site.note('Набор создан')
    }else if(pack){
      if(action==='remove'){
        await post(endpoint(pack)+'/delete')
        packs.value=packs.value.filter(item=>item.id!==pack.id)
      }else await post(endpoint(pack)+'/items',{fileId:fileId.value,name:label})
      dialog.value?.close()
      await load()
      site.note(action==='remove'?'Набор удален':'Изображение добавлено')
    }
  }catch(cause){dialogError.value=errorText(cause)}
  finally{busy.value=false}
}

async function collect(pack:Pack){
  if(busy.value)return
  const added=!pack.added
  busy.value=true
  error.value=''
  try{
    await post(endpoint(pack)+'/collect',{added})
    pack.added=added
    await load()
    site.note(added?'Набор добавлен в коллекцию':'Набор убран из коллекции')
  }catch(cause){error.value=errorText(cause)}
  finally{busy.value=false}
}

function chooseFile(){
  const file=files.value.find(item=>item.id===fileId.value)
  if(file&&!name.value)name.value=file.name.replace(/\.[^.]+$/,'')
}
</script>

<template>
  <div class="online-library">
    <div class="library-toolbar">
      <div class="tabs pack-tabs" role="group" aria-label="Вид наборов">
        <button :disabled="busy" :class="{active:kind==='sticker'}" :aria-pressed="kind==='sticker'" @click="kind='sticker'"><Sticker :size="18"/>Стикеры</button>
        <button :disabled="busy" :class="{active:kind==='emoji'}" :aria-pressed="kind==='emoji'" @click="kind='emoji'"><Smile :size="18"/>Эмодзи</button>
      </div>
      <button v-if="site.can('packs.create')" class="primary" :disabled="busy||loading" @click="edit('create')"><Plus :size="18"/>Создать набор</button>
    </div>
    <div v-if="error" class="online-notice"><p class="error" role="alert">{{error}}</p><button class="secondary" :disabled="loading||busy" @click="load">Обновить список</button></div>
    <p v-if="loading&&!packs.length" role="status">Загружаем наборы…</p>
    <p v-else-if="!active&&!error" class="library-empty">{{kind==='sticker'?'Наборов стикеров пока нет.':'Наборов эмодзи пока нет.'}}</p>
    <div v-if="active" class="pack-browser">
      <ul class="pack-list" :aria-label="kind==='sticker'?'Наборы стикеров':'Наборы эмодзи'">
        <li v-for="pack in packsByKind" :key="pack.id">
          <button :disabled="busy" :class="{active:active.id===pack.id}" :aria-current="active.id===pack.id?'true':undefined" @click="selected=pack.id">
            <component :is="pack.kind==='sticker'?Sticker:Smile" :size="20"/>
            <span class="min-w-0"><strong>{{pack.name}}</strong><small>{{pack.official?'Официальный':pack.ownerName}}<template v-if="pack.added"> · В коллекции</template></small></span>
          </button>
        </li>
      </ul>
      <section class="pack-detail" :aria-label="active.name">
        <div class="pack-heading">
          <div class="min-w-0"><h2>{{active.name}}</h2><p>{{active.official?'Официальный набор':active.ownerName}}</p></div>
          <div class="pack-tools">
            <button v-if="site.can('packs.add')" class="secondary" :disabled="busy||loading" @click="collect(active)">{{active.added?'Убрать из коллекции':'Добавить в коллекцию'}}</button>
            <button v-if="canEdit" class="icon" :disabled="busy||loading" title="Удалить набор" aria-label="Удалить набор" @click="edit('remove')"><Trash2 :size="18"/></button>
          </div>
        </div>
        <p v-if="!visible" class="pack-note">{{site.can('packs.add')?'Добавьте набор в коллекцию, чтобы увидеть содержимое.':'Содержимое доступно участникам, добавившим набор в коллекцию.'}}</p>
        <template v-else>
          <p v-if="!active.items.length" class="pack-note">В наборе пока нет изображений.</p>
          <ul v-else class="pack-images" :class="{'pack-emoji':active.kind==='emoji'}">
            <li v-for="item in active.items" :key="item.id">
              <img v-if="siteUrl(item.url)" :src="siteUrl(item.url)" alt="" decoding="async" loading="lazy">
              <span :title="item.name">{{item.name}}</span>
            </li>
          </ul>
        </template>
        <button v-if="canEdit" class="link pack-add" :disabled="busy||loading||filesLoading" @click="edit('item')"><ImagePlus :size="18"/>Добавить из файлов</button>
      </section>
    </div>
    <dialog ref="dialog" aria-labelledby="pack-dialog" @cancel="busy&&$event.preventDefault()">
      <h2 id="pack-dialog">{{headings[mode]}}</h2>
      <form class="pack-form" @submit.prevent="submit">
        <p v-if="mode==='remove'" class="break-anywhere">{{active?.name}}</p>
        <template v-else>
          <div v-if="mode==='item'" class="library-field">
            <label for="pack-file">Файл</label>
            <select id="pack-file" v-model="fileId" required :disabled="busy||filesLoading||!files.length" @change="chooseFile">
              <option value="" disabled>{{filesLoading?'Загружаем файлы…':files.length?'Выберите изображение':'Нет подходящих изображений'}}</option>
              <option v-for="file in files" :key="file.id" :value="file.id">{{file.name}}</option>
            </select>
          </div>
          <p v-if="mode==='item'&&!filesLoading&&!files.length&&!dialogError">Загрузите PNG, APNG, WebP или AVIF в разделе «Файлы».</p>
          <label class="library-field">{{mode==='create'?'Название набора':'Название изображения'}}
            <input v-model="name" type="text" required :disabled="busy||(mode==='item'&&!files.length)">
          </label>
          <label v-if="mode==='create'&&site.can('packs.official')" class="library-check"><input v-model="official" type="checkbox" :disabled="busy">Официальный набор</label>
        </template>
        <span class="error" role="alert">{{dialogError}}</span>
        <div class="actions"><button type="button" class="subtle" :disabled="busy" @click="dialog?.close()">Отмена</button><button class="primary" :disabled="busy||(mode==='item'&&!fileId)">{{mode==='create'?'Создать':mode==='item'?'Добавить':'Удалить набор'}}</button></div>
      </form>
    </dialog>
  </div>
</template>
