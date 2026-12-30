<script setup lang="ts">
import {computed,ref,watch,onUnmounted} from 'vue'
import {Shirt,Bookmark,Feather,Upload,Check,Download,Ban,Undo2} from 'lucide-vue-next'
import Player from './Player.vue'
import Preview from './Preview.vue'
import EntityPicker from './EntityPicker.vue'
import {Wardrobe,type Part,type Custom} from './model'
import {useSite} from './store'
import {errorText} from './api'

const site=useSite()
const user=site.account
const look=ref({...user.look})
const parts={skin:['Скины',Shirt],cape:['Плащи',Bookmark],wings:['Элитры',Feather]} as const
const part=ref<Part>('skin')
const error=ref(''), over=ref(false)
const pending=ref(false), reading=ref(false)
const choices=computed(()=>{
  const data:{label:string,choice:number|Custom}[]=Wardrobe.labels(part.value).map((label,choice)=>({label,choice}))
  return data.concat(user.files[part.value].map(choice=>({choice,label:choice.name})))
})
const selected=computed(()=>choices.value.find(c=>c.choice===look.value[part.value])!)
const skinPicker=ref('')
const skinOptions=computed(()=>choices.value.map(({label,choice},index)=>({
  value:String(index),
  label,
  detail:typeof choice==='number'?undefined:'Загруженный PNG',
})))
const height=computed(()=>part.value==='skin'?64:32)
let version=0
watch(part,()=>{error.value='';version++;reading.value=false})
watch(selected,entry=>{skinPicker.value=part.value==='skin'?String(choices.value.indexOf(entry)):''},{immediate:true})
watch(()=>user.look,saved=>{look.value={...saved}})
onUnmounted(()=>version++)
function pickSkin(value:string){
  const entry=choices.value[Number(value)]
  if(part.value==='skin'&&entry)look.value.skin=entry.choice
}
async function load(file?:File){
  over.value=false
  if(!file||pending.value||site.lookLoading)return
  const token=++version
  error.value=''
  reading.value=true
  try{
    if(file.size>1024*1024)throw Error('Размер файла превышает 1 МБ.')
    const data=new DataView(await file.slice(0,24).arrayBuffer())
    if(data.byteLength<24||data.getUint32(0)!==0x89504e47||data.getUint32(4)!==0x0d0a1a0a)throw Error('Выберите текстуру PNG.')
    if(data.getUint32(16)!==64||data.getUint32(20)!==height.value)throw Error('Нужен PNG размером 64 × '+height.value+' пикселей.')
    const image=await createImageBitmap(file)
    if(token!==version){image.close();return}
    const choice={name:file.name.replace(/\.png$/i,''),image}
    user.files[part.value].push(choice)
    look.value[part.value]=choice
  }catch(e){if(token===version)error.value=e instanceof Error?e.message:'Ошибка чтения PNG.'}
  finally{if(token===version)reading.value=false}
}
function select(e:Event){
  const input=e.target as HTMLInputElement
  load(input.files?.[0])
  input.value=''
}
function download(){
  const image=Wardrobe.texture(look.value,part.value)
  if(!image)return
  const canvas=document.createElement('canvas')
  canvas.width=image.width
  canvas.height=image.height
  canvas.getContext('2d')!.drawImage(image,0,0)
  const link=document.createElement('a')
  link.download=selected.value.label+'.png'
  link.href=canvas.toDataURL()
  link.click()
}
async function save(){
  if(pending.value||reading.value||site.lookLoading||site.lookError)return
  if(!site.online){
    user.look={...look.value}
    site.note('Образ сохранен в этой вкладке')
    return
  }
  error.value=''
  pending.value=true
  try{
    await site.saveLook({...look.value})
    site.note('Образ сохранен')
  }catch(cause){error.value=errorText(cause)}
  finally{pending.value=false}
}
</script>
<template>
  <div class="closet">
    <Player :look="look" :part="part"/>
    <section class="grid gap-5 min-w-0">
      <div v-if="site.lookLoading||site.lookError" class="online-notice" role="status">
        <p>{{site.lookError||'Загружаем сохраненный образ…'}}</p>
        <button v-if="site.lookError" class="secondary" @click="site.restoreLook()">Повторить загрузку</button>
      </div>
      <fieldset class="closet-fields grid min-w-0" :disabled="pending||site.lookLoading" aria-label="Настройка образа">
      <div class="tabs" role="group" aria-label="Тип текстуры">
        <button v-for="([label,icon],k) in parts" :key="k" :class="{active:part===k}" :aria-pressed="part===k" :data-action="'part-'+k" @click="part=k">
          <component :is="icon" :size="17" aria-hidden="true"/>{{label}}
        </button>
      </div>
      <div v-if="part==='skin'" class="skin-search">
        <label for="closet-skin">Поиск скина</label>
        <EntityPicker id="closet-skin" v-model="skinPicker" :options="skinOptions" @change="pickSkin"/>
      </div>
      <div class="closet-selection">
        <h3>{{selected.label}}</h3>
        <button v-if="part==='skin'||look[part]!==0" class="secondary" @click="download"><Download :size="16" aria-hidden="true"/>Скачать PNG</button>
      </div>
      <div class="gallery" role="group" :aria-label="parts[part][0]">
        <button v-for="({label,choice},i) in choices" :key="i" :class="{picked:choice===look[part]}" :title="label" :aria-pressed="choice===look[part]" @click="look[part]=choice">
          <Check v-if="choice===look[part]" class="mark" :size="15" aria-hidden="true"/>
          <Ban v-if="part!=='skin'&&choice===0" class="blank" :size="38" aria-hidden="true"/>
          <Preview v-else :part="part" :look="{...look,[part]:choice}"/>
          <span class="truncate w-full">{{label}}</span>
        </button>
      </div>
      <div v-if="part==='skin'" class="options" role="group" aria-label="Модель рук">
        <button :class="{active:!look.thin}" :aria-pressed="!look.thin" @click="look.thin=false">Обычные руки</button>
        <button :class="{active:look.thin}" :aria-pressed="look.thin" @click="look.thin=true">Тонкие руки</button>
      </div>
      <p v-else class="hint">{{part==='cape'?'Плащ виден, когда элитры сняты.':'Текстура применяется к надетым элитрам. Сам предмет нужно получить в игре.'}}</p>
      <div>
        <label class="upload" :class="{over}" @dragover.prevent="over=true" @dragleave="over=false" @drop.prevent="load($event.dataTransfer?.files[0])">
          <Upload :size="20" aria-hidden="true"/><span>Выберите PNG или перетащите сюда<span class="hint">64 × {{height}} пикселей, до 1 МБ</span></span>
          <input type="file" accept=".png,image/png" aria-label="Загрузить PNG" @change="select">
        </label>
        <span class="error" role="alert">{{error}}</span>
      </div>
      <div class="actions">
        <button class="subtle mr-auto" @click="look[part]=0;if(part==='skin')look.thin=false"><Undo2 :size="16" aria-hidden="true"/>Сбросить</button>
        <button class="secondary" @click="look={...user.look}">Отмена</button>
        <button class="primary" data-action="save" :disabled="reading||!!site.lookError" @click="save">{{pending?'Сохраняем…':'Сохранить'}}</button>
      </div>
      </fieldset>
    </section>
  </div>
</template>
