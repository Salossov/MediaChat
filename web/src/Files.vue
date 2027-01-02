<script setup lang="ts">
import {computed,ref,nextTick,onMounted,onUnmounted,watch} from 'vue'
import {HardDrive,Users,Clock3,Star,Trash2,FolderPlus,FolderOpen,FolderUp,FilePlus,Plus,Upload,Search,LayoutGrid,List,ListVideo,Link2,Download,Copy,PenLine,MoveRight,RefreshCw,ChevronRight,X,LoaderCircle,UserPlus,Undo2,Scissors,ArrowLeft,Cloud,Shield,Eye,Ellipsis,Sticker,MessageCircle} from 'lucide-vue-next'
import {useSite} from './store'
import {editorFile,errorText,get,post,siteUrl,webUrl,publishWaterMedia,generateDrivePreview,type FileItem} from './api'
import {createClientId,messengerApi} from './messengerApi'
import {isStickerImageSource,prepareStickerSource} from './stickerSource'
import {useDiskTransfers} from './disk-transfer'
import EntityPicker from './EntityPicker.vue'
import PlayerAvatar from './PlayerAvatar.vue'
import PlayerIdentity from './PlayerIdentity.vue'
import DriveThumbnail from './DriveThumbnail.vue'
import DriveFileName from './DriveFileName.vue'
import MediaViewerDialog from './MediaViewerDialog.vue'
import WaterMediaPlaylists from './WaterMediaPlaylists.vue'
import {viewerKind} from './mediaViewer'
import {ImagePlus} from 'lucide-vue-next'
import {canPreview} from './drivePreview'
import type {ChatNameStyle} from './api'
import type {RoleGradientStop} from './roleGradient'
import './workspace-surfaces.css'
import './files.css'

type Role='viewer'|'editor'
type Item={id:string,name:string,parentId:string|null,ownerId:string,ownerName:string,createdAt:string,starred:boolean,trashedAt:string|null,access:Role|'owner',grants:{id:string,name:string,role:Role}[]}
type DriveFile=FileItem&Item&{linkActive?:boolean}
type Player={id:string,name:string,minecraftName?:string|null,handle?:string|null,chatNameStyle?:ChatNameStyle,avatarUrl?:string|null,skinUrl?:string|null,nameColors?:readonly RoleGradientStop[]}
type AdminFolder=Pick<Item,'id'|'name'|'parentId'|'ownerId'|'ownerName'|'createdAt'>
type AdminDrive={user:Player,folders:AdminFolder[],files:(AdminFolder&Pick<FileItem,'url'|'mime'|'size'>&{linkActive:boolean})[]}
type AdminFile=FileItem&{trashedAt:string|null,linkActive?:boolean}
type Disk={files:DriveFile[],folders:Item[]}&({quota:number,used:number}|{user:Player})
const sections={mine:['Мой диск',HardDrive],common:['Общий диск',Cloud],shared:['Доступные мне',Users],recent:['Недавние',Clock3],stars:['Избранное',Star],links:['По ссылке',Link2],trash:['Корзина',Trash2]} as const
const titles={create:'Создать папку',text:'Создать файл',rename:'Переименовать',move:'Переместить',access:'Управление доступом',trash:'В корзину',purge:'Удалить навсегда',quota:'Квота общего диска'}
const site=useSite()
const transfers=useDiskTransfers()
const selectedId=defineModel<string>('selectedId',{required:true})
const adminTargetId=defineModel<string|null>('adminTargetId',{default:null})
const canManage=computed(()=>site.can('files.manage'))
const target=computed(()=>canManage.value?adminTargetId.value:null)
const admin=computed(()=>target.value!==null)
const adminDialog=ref<HTMLDialogElement>()
const pending=ref<{action:'revoke'|'delete',file:DriveFile}>()
const contextMenu=ref<{file:DriveFile,x:number,y:number,trigger:HTMLElement|null}|null>(null)
const contextMenuEl=ref<HTMLElement>()
const driveUsers=ref<Player[]>([]),usersLoading=ref(false),usersError=ref(''),retryUsers=ref(0)
const emit=defineEmits<{edit:[file:File];sticker:[file:File]}>()
const chatDialog=ref<HTMLDialogElement>()
const playlistsDialog=ref<InstanceType<typeof WaterMediaPlaylists>>()
const chatDialogFile=ref<DriveFile|null>(null)
const chatChannels=ref<Array<{id:string;title:string;kind:string}>>([])
const chatChannelId=ref('')
const chatLoading=ref(false),chatSending=ref(false),chatError=ref(''),chatMaxBytes=ref(20*1024*1024)
const disk=ref<Disk>(),scope=ref<keyof typeof sections>('mine'),folder=ref<string|null>(null)
const isCommon=computed(()=>admin.value?target.value==='':scope.value==='common')
const query=ref(''),filter=ref('all'),type=ref('all'),sort=ref('newest'),grid=ref(false)
const busy=ref(false),error=ref(''),status=ref(''),dragging=ref(false)
const hovering=ref<string>(),previewId=ref<string>(),previewOpen=ref(false)
const uploader=ref<Player>()
let deferredRefresh=false
const ids=ref<string[]>([]),dialog=ref<HTMLDialogElement>(),mode=ref<keyof typeof titles>('create')
const entry=ref(''),role=ref<Role>('viewer'),destination=ref('root'),modalError=ref('')
const textDraft=ref('')
const textTooLarge=computed(()=>new TextEncoder().encode(textDraft.value).byteLength>256*1024)
const dialogPicker=ref<InstanceType<typeof EntityPicker>>()
const dialogInput=ref<HTMLInputElement>(),inspector=ref<HTMLElement>()
const addOpen=ref(false),addMenu=ref<HTMLElement>(),addTrigger=ref<HTMLButtonElement>()
const fileInput=ref<HTMLInputElement>(),folderInput=ref<HTMLInputElement>()
const players=ref<Player[]>([])
let generation=0
onUnmounted(()=>{generation++;detachMenuListeners()})
const heading=computed(()=>{
  if(!admin.value)return sections[scope.value][0]
  if(isCommon.value)return 'Общий диск'
  return disk.value&&'user' in disk.value?'Диск · '+disk.value.user.name:'Диск игрока'
})
const isFile=(item:Item):item is DriveFile=>'mime' in item
const all=computed<Item[]>(()=>[...disk.value?.folders??[],...disk.value?.files??[]])
const index=computed(()=>new Map(all.value.map(i=>[i.id,i])))
const active=computed(()=>folder.value?index.value.get(folder.value):null)
const inTrash=computed(()=>!admin.value&&scope.value==='trash')
const canAdd=computed(()=>!!disk.value&&site.can('files.upload')&&(isCommon.value||(!admin.value&&!inTrash.value&&active.value?.access!=='viewer'&&(!!folder.value||scope.value==='mine'))))
const canAddFolder=computed(()=>canAdd.value&&!isCommon.value)
const onlyOwned=computed(()=>chosen.value.every(i=>i.access==='owner'))
const personal=computed(()=>!admin.value&&!isCommon.value&&current.value?.access==='owner')
const chosen=computed(()=>ids.value.map(id=>index.value.get(id)).filter((i):i is Item=>!!i))
const playlistFiles=computed(()=>chosen.value.filter(i=>isFile(i)&&!i.trashedAt&&i.access==='owner'&&kind(i)==='video'))
const playlistAction=computed(()=>site.can('files.share')&&playlistFiles.value.length>=2&&playlistFiles.value.length===chosen.value.length)
const playlistTitle=computed(()=>playlistFiles.value.length>20?site.t('Выберите не больше 20 видео','Select up to 20 videos'):site.t('Создать плейлист','Create playlist'))
const current=computed(()=>chosen.value.length===1?chosen.value[0]:null)
watch(()=>current.value?.ownerId,async(id,_,onCleanup)=>{
  uploader.value=undefined
  if(!id)return
  const me=site.user
  if(me?.id===id){
    uploader.value={...me,skinUrl:me.effectiveLook?.skin??me.look.skin}
  }
  if(!site.can('game.join'))return
  let valid=true
  onCleanup(()=>{valid=false})
  try{
    const player=await get<Player>('/api/chat/player?userId='+encodeURIComponent(id))
    if(valid)uploader.value=player
  }catch{}
})
const shareOptions=computed(()=>{
  const excluded=new Set([site.user?.id,...current.value?.grants.map(grant=>grant.id)??[]])
  const names=new Map<string,Pick<Player,'avatarUrl'|'skinUrl'>>()
  for(const item of all.value){
    if(!excluded.has(item.ownerId))names.set(item.ownerName,{})
    for(const grant of item.grants)if(!excluded.has(grant.id))names.set(grant.name,{})
  }
  if(site.can('game.join'))for(const player of players.value)if(!excluded.has(player.id))names.set(player.name,player)
  return [...names].sort(([a],[b])=>a.localeCompare(b,'ru')).map(([name,images])=>({
    value:name,label:name,avatarUrl:images.avatarUrl,avatar:{name,skinUrl:images.skinUrl}
  }))
})
const file=computed(()=>current.value&&isFile(current.value)?current.value:null)
const url=computed(()=>file.value&&!file.value.trashedAt&&siteUrl(file.value.url))
const previewFile=computed(()=>{
  const item=previewId.value?index.value.get(previewId.value):undefined
  return item&&isFile(item)&&!item.trashedAt?item:null
})
const previewItem=computed(()=>{
  const media=previewFile.value
  if(!media)return null
  const src=siteUrl(media.url)
  return src?{id:media.id,name:media.name,url:src,mime:media.mime,size:media.size,detail:'Загрузил '+media.ownerName}:null
})
watch(previewOpen,open=>{if(!open)previewId.value=undefined})
const link=computed(()=>file.value?.shareUrl&&webUrl(file.value.shareUrl)?.href)
const canModerate=computed(()=>admin.value||(isCommon.value&&current.value?.ownerId===site.user?.id))
const allStars=computed(()=>chosen.value.every(i=>i.starred))
const allowEdit=computed(()=>!admin.value&&!isCommon.value&&file.value&&file.value.size<=64*1024**2&&(/^(image|audio|video)\//.test(file.value.mime)||/\.(mp4|avi|mkv|webm)$/i.test(file.value.name)))
function path(id:string|null){
  const chain:Item[]=[],seen=new Set<string>()
  while(id&&!seen.has(id)){
    const item=index.value.get(id)
    if(!item)break
    chain.unshift(item)
    seen.add(id)
    id=item.parentId
  }
  return chain
}
const crumbs=computed(()=>path(folder.value))
const inherited=(i:Item)=>path(i.parentId).some(p=>p.access!=='owner'||p.grants.length>0)
const places=computed(()=>{
  const options=[{value:'root',label:'Мой диск'}]
  for(const item of disk.value?.folders??[]){
    if(item.trashedAt||item.access==='viewer')continue
    const chain=path(item.id)
    if(chain.some(folder=>ids.value.includes(folder.id)))continue
    const owner=item.access==='editor'?' ('+item.ownerName+')':''
    options.push({value:item.id,label:chain.map(folder=>folder.name).join(' / ')+owner})
  }
  return options
})
const fmt=new Intl.DateTimeFormat('ru',{day:'numeric',month:'short',year:'numeric'})
const bytes=(n:number)=>{const unit=n>=1024**3?3:n>=1024**2?2:n>=1024?1:0;return (n/1024**unit).toLocaleString('ru',{maximumFractionDigits:1})+' '+['Б','КиБ','МиБ','ГиБ'][unit]}
function kind(item:Item){
  return isFile(item)?viewerKind(item):'folder'
}
const shared=(item:Item)=>!!(isFile(item)&&(item.shareUrl||item.waterUri||item.linkActive))
const recentKey='mediachat.recent.'+site.user?.id
function readRecent():Map<string,string>{
  try{return new Map(JSON.parse(localStorage.getItem(recentKey)??'[]'))}
  catch{return new Map()}
}
const opened=ref(readRecent())
function recordOpen(id:string){
  const history=readRecent()
  history.delete(id)
  history.set(id,new Date().toISOString())
  try{localStorage.setItem(recentKey,JSON.stringify([...history].slice(-200)))}catch{}
}
function itemDate(i:Item){
  if(isCommon.value)return i.createdAt
  if(scope.value==='recent')return opened.value.get(i.id)??i.createdAt
  return i.trashedAt||i.createdAt
}
const visible=computed(()=>{
  const term=query.value.trim().toLocaleLowerCase('ru')
  const rows=all.value.filter(i=>{
    if(!!i.trashedAt!==inTrash.value)return false
    const searchable=i.name+' '+i.ownerName
    if(term&&!searchable.toLocaleLowerCase('ru').includes(term))return false
    if(type.value!=='all'&&kind(i)!==type.value)return false
    if(filter.value==='shared'&&!shared(i))return false
    if(isCommon.value)return filter.value!=='unlinked'||!shared(i)
    if(filter.value==='private'&&(shared(i)||i.grants.length||i.access!=='owner'||inherited(i)))return false
    if(folder.value)return term?path(i.parentId).some(p=>p.id===folder.value):i.parentId===folder.value
    const parent=i.parentId?index.value.get(i.parentId):null
    switch(scope.value){
      case 'trash':return term||!parent?.trashedAt||parent.trashedAt!==i.trashedAt
      case 'mine':return (admin.value||i.access==='owner')&&(term||!parent||!!parent.trashedAt)
      case 'shared':return i.access!=='owner'&&(term||!parent||parent.access==='owner')
      case 'stars':return i.starred
      case 'links':return shared(i)
      case 'recent':return isFile(i)
    }
  })
  return rows.sort((a,b)=>{
    if(isFile(a)!==isFile(b))return isFile(a)?1:-1
    if(sort.value==='name')return a.name.localeCompare(b.name,'ru',{numeric:true})
    if(sort.value==='size'&&isFile(a)&&isFile(b))return b.size-a.size
    return itemDate(b).localeCompare(itemDate(a))
  })
})
const full=computed(()=>visible.value.length>0&&ids.value.length===visible.value.length)
function select(items:string[]){
  ids.value=items
  if(!admin.value&&!isCommon.value)selectedId.value=items.length===1?items[0]:''
}
watch(visible,rows=>{
  const shown=new Set(rows.map(i=>i.id))
  if(ids.value.some(id=>!shown.has(id)))select(ids.value.filter(id=>shown.has(id)))
  if(contextMenu.value&&!shown.has(contextMenu.value.file.id))closeContextMenu()
})
watch(entry,value=>{if(mode.value==='access'&&value.length>16)entry.value=value.slice(0,16)})
function choose(i:Item,toggle=false){
  if(admin.value||isCommon.value)toggle=false
  if(!admin.value&&!isCommon.value&&!toggle&&isFile(i)&&!inTrash.value)recordOpen(i.id)
  select(toggle?(ids.value.includes(i.id)?ids.value.filter(id=>id!==i.id):[...ids.value,i.id]):[i.id])
  if(!toggle&&window.matchMedia('(max-width:950px)').matches)void nextTick(()=>inspector.value?.scrollIntoView({block:'nearest'}))
}
function go(section:keyof typeof sections,id:string|null=null){
  closeContextMenu()
  closeAddMenu()
  scope.value=section;folder.value=id
  query.value='';filter.value=type.value='all';select([])
  if(section==='recent'){
    opened.value=readRecent()
    sort.value='newest'
  }
}
function open(i:Item){
  if(!isFile(i)){go(scope.value,i.id);return}
  if(i.trashedAt){choose(i);return}
  if(!admin.value&&!isCommon.value)recordOpen(i.id)
  hovering.value=undefined
  previewId.value=i.id
  previewOpen.value=true
}
function clickItem(event:MouseEvent,item:Item){
  if(!admin.value&&!isCommon.value&&(event.ctrlKey||event.metaKey||event.shiftKey))choose(item,true)
  else open(item)
}
function selectAdminDrive(id=''){
  if(!canManage.value)return
  closeContextMenu()
  if(target.value===id){go('mine');return}
  adminTargetId.value=id
}
function onMenuPointerDown(e:PointerEvent){
  if(!contextMenuEl.value?.contains(e.target as Node))closeContextMenu()
}
function onMenuGlobalKey(e:KeyboardEvent){
  if(e.key==='Escape'){
    e.preventDefault()
    closeContextMenu(true)
  }
}
function onMenuDismiss(){closeContextMenu()}
function onMenuScroll(e:Event){
  if(!contextMenuEl.value?.contains(e.target as Node))closeContextMenu()
}
function detachMenuListeners(){
  window.removeEventListener('pointerdown',onMenuPointerDown,true)
  window.removeEventListener('keydown',onMenuGlobalKey,true)
  window.removeEventListener('resize',onMenuDismiss)
  window.removeEventListener('scroll',onMenuScroll,true)
}
function attachMenuListeners(){
  window.addEventListener('pointerdown',onMenuPointerDown,true)
  window.addEventListener('keydown',onMenuGlobalKey,true)
  window.addEventListener('resize',onMenuDismiss)
  window.addEventListener('scroll',onMenuScroll,true)
}
function closeContextMenu(restoreFocus=false){
  const trigger=contextMenu.value?.trigger??null
  contextMenu.value=null
  detachMenuListeners()
  if(restoreFocus)trigger?.focus()
}
function isOwnedFile(item:Item):boolean{
  return item.access==='owner'||(isCommon.value&&item.ownerId===site.user?.id)
}
function chatUploadMime(item:Item):string{
  const mime=(isFile(item)?item.mime:'').toLowerCase()
  if(mime==='application/octet-stream'&&/\.gif$/i.test(item.name))return 'image/gif'
  return mime
}
function canMakeSticker(item:Item):boolean{
  return !admin.value&&!item.trashedAt&&isFile(item)&&isOwnedFile(item)&&isStickerImageSource(item.mime,item.name)
}
function canSendToChat(item:Item):boolean{
  if(admin.value||item.trashedAt||!isFile(item)||!isOwnedFile(item))return false
  if(!site.can('game.join')||!site.can('chat.send'))return false
  return ['image/png','image/jpeg','image/webp','image/gif'].includes(chatUploadMime(item))
}
function onFileContextMenu(event:MouseEvent|KeyboardEvent,item:Item){
  if(!isFile(item))return
  if(admin.value){
    // Administrators and shared-drive moderators keep the existing moderation menu.
  }else if(isCommon.value){
    if(item.ownerId!==site.user?.id)return
  }else if(item.trashedAt){
    return
  }
  event.preventDefault()
  event.stopPropagation()
  const trigger=event.currentTarget as HTMLElement|null
  const isPointer=event instanceof MouseEvent&&(event.clientX!==0||event.clientY!==0)
  const rect=trigger?.getBoundingClientRect()
  const x=isPointer?event.clientX:(rect?.left??8)+12
  const y=isPointer?event.clientY:(rect?.bottom??8)+4
  select([item.id])
  contextMenu.value={file:item,x,y,trigger}
  attachMenuListeners()
  void nextTick(()=>{
    const menu=contextMenuEl.value
    if(!menu||!contextMenu.value)return
    const bounds=menu.getBoundingClientRect()
    contextMenu.value.x=Math.max(8,Math.min(contextMenu.value.x,window.innerWidth-bounds.width-8))
    contextMenu.value.y=Math.max(8,Math.min(contextMenu.value.y,window.innerHeight-bounds.height-8))
    if(!isPointer)menu.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')?.focus()
  })
}
function onMenuKeydown(event:KeyboardEvent){
  const items=[...contextMenuEl.value?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')??[]]
  if(!items.length)return
  const currentIdx=items.indexOf(document.activeElement as HTMLButtonElement)
  if(event.key==='ArrowDown'){event.preventDefault();items[(currentIdx+1)%items.length].focus()}
  else if(event.key==='ArrowUp'){event.preventDefault();items[(currentIdx-1+items.length)%items.length].focus()}
  else if(event.key==='Home'){event.preventDefault();items[0].focus()}
  else if(event.key==='End'){event.preventDefault();items[items.length-1].focus()}
  else if(event.key==='Tab'){closeContextMenu()}
}
function adminFile(file:AdminFile):DriveFile{
  return {...file,parentId:null,starred:false,access:'viewer',grants:[]}
}
async function loadSharedDisk():Promise<Disk>{
  const {files,quota,used}=await get<{files:FileItem[],quota:number,used:number}>('/api/shared-drive')
  return {quota,used,folders:[],files:files.map(file=>adminFile({...file,trashedAt:null}))}
}
async function loadAdminDrive(id:string):Promise<Disk>{
  const result=await get<AdminDrive>('/api/admin/users/'+encodeURIComponent(id)+'/drive')
  if(result.user.id!==id)throw new Error('Не удалось открыть диск выбранного игрока.')
  const viewer={access:'viewer' as const,starred:false,trashedAt:null}
  return {
    user:result.user,
    folders:result.folders.map(folder=>({...folder,...viewer,grants:[]})),
    files:result.files.map(file=>({...file,...viewer,grants:[],shareUrl:null,waterUri:null,linkActive:!!file.linkActive}))
  }
}
async function refresh(focus?:string){
  const version=generation,id=target.value
  const result=isCommon.value?await loadSharedDisk():id===null?await get<Disk>('/api/drive'):await loadAdminDrive(id)
  if(version!==generation)return
  disk.value=result
  if(folder.value&&!active.value)go('mine')
  if(focus&&isCommon.value&&index.value.has(focus))select([focus])
  else if(focus&&!admin.value){
    const target=index.value.get(focus)
    if(target){
      const parent=target.parentId&&index.value.get(target.parentId)
      go(target.trashedAt?'trash':target.access==='owner'?'mine':'shared',parent?parent.id:null)
      select([target.id])
    }
  }
}
async function run(fn:(valid:()=>boolean)=>Promise<void>){
  if(busy.value)return
  const version=generation,valid=()=>version===generation
  busy.value=true;error.value=modalError.value=''
  try{await fn(valid)}catch(e){
    if(!valid())return
    if(dialog.value?.open||adminDialog.value?.open)modalError.value=errorText(e)
    else error.value=errorText(e)
  }finally{if(valid()){busy.value=false;status.value=''}}
}
function runPersonal(fn:Parameters<typeof run>[0]){
  if(!admin.value&&!isCommon.value&&disk.value&&'quota' in disk.value)return run(fn)
}
function previewFromMenu(item:DriveFile){
  closeContextMenu()
  open(item)
}
function confirmAdminAction(action:'revoke'|'delete',targetFile:DriveFile|null=file.value){
  if(!canModerate.value||busy.value||!targetFile)return
  if(action==='revoke'&&(!shared(targetFile)||targetFile.trashedAt))return
  closeContextMenu()
  select([targetFile.id])
  modalError.value=''
  pending.value={action,file:targetFile}
  adminDialog.value?.showModal()
}
function executeAdminAction(){
  const request=pending.value
  if(!canModerate.value||!adminDialog.value?.open||!request||request.file.id!==file.value?.id)return
  const {action,file:item}=request
  const endpoint=(isCommon.value?'/api/shared-drive/files/':'/api/files/')+encodeURIComponent(item.id)
  return run(async valid=>{
    if(action==='revoke'){
      const updated=await post<AdminFile>(endpoint+'/share',isCommon.value?{enabled:false}:{enabled:false,revokePlaylists:true})
      if(!valid()||!disk.value)return
      disk.value.files=disk.value.files.map(row=>row.id===item.id?{...row,shareUrl:updated.shareUrl??null,waterUri:null,linkActive:false}:row)
      if(!isCommon.value)await refresh()
      if(!valid())return
      site.note(isCommon.value?'Публичная ссылка отозвана':'Публичные ссылки отозваны')
    }else{
      await post(endpoint+'/delete')
      if(!valid()||!disk.value)return
      select([])
      await refresh()
      if(!valid())return
      site.note('Файл «'+item.name+'» удален')
    }
    adminDialog.value?.close()
  })
}
watch(canManage,allowed=>{if(!allowed)adminTargetId.value=null},{immediate:true})
watch([admin,()=>site.user?.id,retryUsers],async([enabled],_,onCleanup)=>{
  let valid=true
  onCleanup(()=>{valid=false})
  if(!enabled){driveUsers.value=[];usersError.value='';usersLoading.value=false;return}
  driveUsers.value=[];usersError.value='';usersLoading.value=true
  try{
    const result=await get<{users:Player[]}>('/api/admin/drive/users?portraits=1')
    if(valid)driveUsers.value=result.users
  }catch(e){
    if(valid)usersError.value=errorText(e)
  }finally{if(valid)usersLoading.value=false}
},{immediate:true})
watch([target,isCommon,()=>site.user?.id],([id,common],[previous])=>{
  generation++
  deferredRefresh=false
  closeContextMenu()
  closeAddMenu()
  previewOpen.value=false
  const focus=id===null&&!common?selectedId.value:''
  if(id!==null||common)selectedId.value=''
  dialog.value?.close()
  adminDialog.value?.close()
  pending.value=undefined
  disk.value=undefined;busy.value=dragging.value=false
  error.value=status.value=modalError.value=''
  if(id!==previous){
    if(id===null)go(common?'common':'mine')
    else go('mine')
  }
  void run(()=>refresh(focus))
},{immediate:true})
onMounted(()=>{
  try{grid.value=localStorage.getItem('drive-view')==='grid'}catch{}
})
function changeView(value:boolean){
  grid.value=value
  try{localStorage.setItem('drive-view',value?'grid':'list')}catch{}
}
async function loadPlayers(){
  players.value=[]
  if(!site.can('game.join'))return
  const version=generation
  try{
    const result=await get<{players:Player[]}>('/api/chat/players')
    if(version===generation)players.value=result.players
  }catch{
    // Sharing also accepts a manually entered name or one already visible on the drive.
  }
}
function show(task:typeof mode.value){
  if(task==='quota'){
    if(!isCommon.value||!site.can('quota.manage')||!disk.value||!('quota' in disk.value))return
    entry.value=String(disk.value.quota/1024**2)
  }else{
    if(task==='text'){
      if(!canAdd.value)return
      textDraft.value=''
    }else if(admin.value||isCommon.value||task==='create'&&!canAddFolder.value)return
    entry.value=task==='rename'?current.value?.name??'':''
  }
  mode.value=task
  role.value='viewer';destination.value='root';modalError.value=''
  dialog.value?.showModal()
  if(task==='access'&&site.can('files.share'))void loadPlayers()
  void nextTick(()=>{dialogInput.value?.focus();dialogInput.value?.select();dialogPicker.value?.focus()})
}
function action(op:'star'|'restore'|'trash'|'rename'|'move'|'purge'|'create',target:string|null=null){
  return runPersonal(async valid=>{
    const selection=[...ids.value]
    if(op==='create'){
      const created=await post<Item>('/api/drive/folders',{name:entry.value.trim(),parentId:folder.value})
      if(!valid())return
      dialog.value?.close()
      await refresh(created.id)
    }else{
      await post('/api/drive/action',{action:op,ids:selection,name:entry.value.trim(),parentId:target,starred:!allStars.value})
      if(!valid())return
      dialog.value?.close()
      if(!['star','rename'].includes(op))select([])
      await refresh()
      if(valid()&&op==='move')site.note('Перемещено в «'+(target?index.value.get(target)?.name:'Мой диск')+'»')
    }
  })
}
function submit(){
  const op=mode.value
  if(op==='text'){
    if(!canAdd.value||textTooLarge.value)return
    return run(async valid=>{
      const created=await post<FileItem>('/api/drive/text-files',{
        name:entry.value.trim(),content:textDraft.value,parentId:isCommon.value?null:folder.value,shared:isCommon.value
      })
      if(!valid())return
      dialog.value?.close()
      await refresh(created.id)
    })
  }
  if(op==='quota'){
    const quota=Math.round(Number(entry.value.replace(',','.'))*1024**2)
    return run(async valid=>{
      await post('/api/shared-drive/quota',{quota})
      if(!valid())return
      dialog.value?.close()
      await refresh()
    })
  }
  if(op==='access')return grant(entry.value.trim(),role.value)
  if(op==='move'){
    if(!places.value.some(item=>item.value===destination.value))return
    return action(op,destination.value==='root'?null:destination.value)
  }
  return action(op)
}
function grant(name:string,value:Role|null){
  return runPersonal(async valid=>{
    await post('/api/drive/access',{id:current.value?.id,name,role:value})
    if(!valid())return
    entry.value=''
    await refresh()
  })
}
function toggleLink(){
  const item=file.value
  if(item)void runPersonal(async valid=>{
    await post('/api/files/'+item.id+'/share',{enabled:!item.shareUrl})
    if(valid())await refresh()
  })
}
function shareCommon(){
  const item=file.value
  if(!isCommon.value||!item||!site.can('files.share'))return
  return run(async valid=>{
    const updated=await post<FileItem>('/api/shared-drive/files/'+encodeURIComponent(item.id)+'/share',{enabled:true})
    if(!valid())return
    await refresh()
    if(valid()&&updated.shareUrl)await copy(updated.shareUrl)
  })
}
function toggleWater(){
  const item=file.value
  if(item)void runPersonal(async valid=>{
    await publishWaterMedia(item.id,!item.waterUri)
    if(valid())await refresh()
  })
}
async function copy(value=link.value){
  if(!value)return
  try{await navigator.clipboard.writeText(value);site.note('Ссылка скопирована')}
  catch{site.note('Выделите ссылку и скопируйте вручную.')}
}
function edit(){
  const item=file.value
  if(item)void runPersonal(async valid=>{
    status.value='Открываем файл…'
    const source=await editorFile(item)
    if(valid()&&item.id===current.value?.id)emit('edit',source)
  })
}
function makeStickerFromMenu(item:DriveFile){
  closeContextMenu()
  if(busy.value||!canMakeSticker(item))return
  void run(async valid=>{
    status.value='Готовим стикер…'
    const source=await editorFile(item,{maxBytes:64*1024*1024})
    const prepared=await prepareStickerSource(source)
    if(valid())emit('sticker',prepared)
  })
}
async function loadChatTargets(){
  chatLoading.value=true;chatError.value=''
  try{
    const snap=await get<{channels:Array<{channel:{id:string;title:string;kind:string}}>;chatMediaMaxBytes?:number}>('/api/chat')
    chatMaxBytes.value=typeof snap.chatMediaMaxBytes==='number'&&snap.chatMediaMaxBytes>0?snap.chatMediaMaxBytes:20*1024*1024
    chatChannels.value=snap.channels.map(entry=>entry.channel)
    if(!chatChannels.value.some(channel=>channel.id===chatChannelId.value))chatChannelId.value=chatChannels.value[0]?.id??''
    if(!chatChannels.value.length)chatError.value='Нет доступных чатов.'
  }catch(e){chatError.value=errorText(e)}
  finally{chatLoading.value=false}
}
function openSendToChat(item:DriveFile){
  closeContextMenu()
  if(chatSending.value||!canSendToChat(item))return
  chatDialogFile.value=item
  chatChannelId.value=''
  chatChannels.value=[]
  chatError.value=''
  chatDialog.value?.showModal()
  void loadChatTargets()
}
async function sendFileToChat(){
  const item=chatDialogFile.value,channelId=chatChannelId.value
  if(!item||!channelId||chatSending.value||!canSendToChat(item))return
  if(item.size>chatMaxBytes.value){chatError.value='Файл больше допустимого размера вложения: '+bytes(chatMaxBytes.value)+'.';return}
  chatSending.value=true;chatError.value=''
  let uploadedId=''
  try{
    const source=await editorFile(item,{maxBytes:chatMaxBytes.value})
    const mime=chatUploadMime(item)
    const file=source.type===mime?source:new File([source],source.name,{type:mime})
    const uploaded=await messengerApi.uploadMedia(file,channelId,file.name)
    uploadedId=uploaded.id
    const {message}=await messengerApi.send({
      channelId,
      text:'',
      clientId:createClientId(),
      media:{kind:'image',mediaId:uploaded.id},
    })
    uploadedId=''
    const title=chatChannels.value.find(channel=>channel.id===channelId)?.title??''
    chatDialog.value?.close()
    chatDialogFile.value=null
    site.note(title?`Изображение отправлено в чат «${title}»`:'Изображение отправлено в чат')
    site.openChat(channelId,message.id)
  }catch(e){
    if(uploadedId)void messengerApi.deleteMedia(uploadedId).catch(()=>{})
    chatError.value=errorText(e)
  }finally{chatSending.value=false}
}
watch(()=>transfers.completedVersion,()=>{
  const done=transfers.lastCompleted
  if(!done||done.userId!==site.user?.id)return
  const matchesDrive=isCommon.value?done.shared:(!admin.value&&!done.shared)
  if(!matchesDrive)return
  if(busy.value){deferredRefresh=true;return}
  void refresh().catch(()=>{})
})
watch(busy,isBusy=>{
  if(isBusy||!deferredRefresh)return
  deferredRefresh=false
  void refresh().catch(()=>{})
})
const previewBatch=ref<AbortController>()
const previewReport=ref('')
const previewTargets=computed(()=>(ids.value.length?chosen.value:visible.value)
  .filter(isFile).filter(item=>!item.trashedAt&&canPreview(item)))
function cancelPreviews(){
  previewBatch.value?.abort()
  previewBatch.value=undefined
  previewReport.value=''
}
watch([target,scope,folder,canManage,()=>site.user?.id],cancelPreviews)
onUnmounted(cancelPreviews)
async function generatePreviews(){
  if(!canManage.value||previewBatch.value||inTrash.value)return
  const files=previewTargets.value
  const controller=new AbortController()
  previewBatch.value=controller
  let done=0,failed=0
  for(const item of files){
    if(controller.signal.aborted)break
    previewReport.value=`Превью · ${done+failed} из ${files.length}`
    try{
      if(await generateDrivePreview(item,controller.signal))done++
      else failed++
    }catch{
      if(!controller.signal.aborted)failed++
    }
  }
  if(previewBatch.value!==controller)return
  previewBatch.value=undefined
  previewReport.value=(controller.signal.aborted?'Остановлено. ':'')+`Готово превью · ${done} из ${files.length}`+
    (failed?`. Не удалось обработать · ${failed}`:'')
}
function refreshPlaylistLinks(){
  if(busy.value){deferredRefresh=true;return}
  void run(()=>refresh())
}
function upload(incoming:File[]){
  if(!incoming.length||!canAdd.value||!site.user?.id)return
  transfers.enqueue(incoming,{folderId:folder.value,shared:isCommon.value})
}
function closeAddMenu(restoreFocus=false){
  if(!addOpen.value)return
  addOpen.value=false
  if(restoreFocus)addTrigger.value?.focus()
}
function addMenuItems(){return Array.from(addMenu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[])}
async function openAddMenu(){
  if(!canAdd.value||busy.value)return
  addOpen.value=true
  await nextTick()
  addMenuItems()[0]?.focus()
}
function onAddMenuKey(event:KeyboardEvent){
  if(event.key==='Escape'){
    event.preventDefault()
    closeAddMenu(true)
    return
  }
  const items=addMenuItems(),current=items.indexOf(document.activeElement as HTMLButtonElement)
  if(!items.length)return
  const next=event.key==='Home'?0:event.key==='End'?items.length-1:
    event.key==='ArrowDown'?(current+1)%items.length:event.key==='ArrowUp'?(current-1+items.length)%items.length:-1
  if(next<0)return
  event.preventDefault()
  items[next].focus()
}
function onAddMenuBlur(event:FocusEvent){
  const next=event.relatedTarget
  if(next instanceof Node&&(addMenu.value?.contains(next)||addTrigger.value?.contains(next)))return
  closeAddMenu()
}
watch(addOpen,(open,_,onCleanup)=>{
  if(!open)return
  const closeOutside=(event:PointerEvent)=>{
    if(!(event.target instanceof Node))return
    if(!addMenu.value?.contains(event.target)&&!addTrigger.value?.contains(event.target))closeAddMenu()
  }
  window.addEventListener('pointerdown',closeOutside)
  onCleanup(()=>window.removeEventListener('pointerdown',closeOutside))
})
function addChoice(choice:'upload'|'uploadFolder'|'create'|'text'){
  closeAddMenu(true)
  if(!canAdd.value||busy.value)return
  if(choice==='upload')fileInput.value?.click()
  else if(choice==='uploadFolder')folderInput.value?.click()
  else show(choice)
}
function pick(e:Event){
  const el=e.target as HTMLInputElement
  upload(Array.from(el.files??[]));el.value=''
}
function pickFolder(event:Event){
  const input=event.target as HTMLInputElement
  const incoming=Array.from(input.files??[])
  input.value=''
  if(!incoming.length||!canAddFolder.value||!site.user?.id)return
  const parentId=folder.value,userId=site.user.id
  return run(async valid=>{
    const folders:Array<{name:string,parent:number|null}>=[]
    const byPath=new Map<string,number>(),groups=new Map<number,File[]>()
    for(const file of incoming){
      const segments=file.webkitRelativePath.split('/')
      segments.pop()
      if(!segments.length||segments.some(segment=>!segment))throw new Error('Браузер не передал структуру папки.')
      let parent:number|null=null,path=''
      for(const name of segments){
        path+='/'+name
        let current=byPath.get(path)
        if(current===undefined){
          current=folders.length
          byPath.set(path,current)
          folders.push({name,parent})
        }
        parent=current
      }
      const index=parent!
      const files=groups.get(index)
      if(files)files.push(file)
      else groups.set(index,[file])
    }
    status.value='Создаем папки…'
    const {folderIds}=await post<{folderIds:string[]}>('/api/drive/folder-tree',{parentId,folders})
    if(!valid()||site.user?.id!==userId)return
    for(const [index,files] of groups)transfers.enqueue(files,{folderId:folderIds[index],shared:false})
    await refresh()
  })
}
function startDrag(e:DragEvent,i:Item){
  if(admin.value||isCommon.value)return
  if(!ids.value.includes(i.id))choose(i)
  e.dataTransfer?.setData('application/x-mediachat-drive',i.id)
}
function drop(e:DragEvent,i?:Item){
  dragging.value=false
  if(e.dataTransfer?.files.length){upload(Array.from(e.dataTransfer.files));return}
  if(admin.value||isCommon.value)return
  if(i&&!isFile(i)&&!i.trashedAt&&i.access!=='viewer'&&onlyOwned.value&&ids.value.includes(e.dataTransfer?.getData('application/x-mediachat-drive')??''))void action('move',i.id)
}
</script>
<template>
  <div class="drive" :class="{dragging,'drive-admin':admin||isCommon}" @dragover.prevent="dragging=canAdd&&!!$event.dataTransfer?.types.includes('Files')"
    @dragleave="!($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node)&& (dragging=false)" @drop.prevent="drop($event)">
    <aside class="drive-rail" aria-label="Разделы диска">
      <div v-if="(!admin||isCommon)&&site.can('files.upload')" class="drive-create">
        <button ref="addTrigger" type="button" class="primary ts-button drive-create-trigger" aria-haspopup="menu"
          :aria-expanded="addOpen" :disabled="!canAdd||busy" @click="addOpen?closeAddMenu():openAddMenu()" @keydown.down.prevent="openAddMenu">
          <Plus :size="20" aria-hidden="true"/>Добавить
        </button>
        <div v-if="addOpen" ref="addMenu" class="drive-context-menu drive-create-menu" role="menu" aria-label="Добавить на диск"
          @keydown="onAddMenuKey" @focusout="onAddMenuBlur">
          <button type="button" role="menuitem" tabindex="-1" @click="addChoice('upload')"><Upload :size="16" aria-hidden="true"/>Загрузить файл</button>
          <button type="button" role="menuitem" tabindex="-1" :disabled="!canAddFolder" @click="addChoice('uploadFolder')"><FolderUp :size="16" aria-hidden="true"/>Загрузить папку</button>
          <button type="button" role="menuitem" tabindex="-1" :disabled="!canAddFolder" @click="addChoice('create')"><FolderPlus :size="16" aria-hidden="true"/>Создать папку</button>
          <button type="button" role="menuitem" tabindex="-1" @click="addChoice('text')"><FilePlus :size="16" aria-hidden="true"/>Создать файл</button>
          <span v-if="isCommon" class="drive-create-note">Папки доступны на личном диске.</span>
        </div>
        <input id="files-upload" ref="fileInput" hidden type="file" multiple @change="pick">
        <input ref="folderInput" hidden type="file" webkitdirectory multiple @change="pickFolder">
      </div>
      <button v-if="canManage" class="drive-admin-toggle" :aria-pressed="admin" @click="adminTargetId=admin?null:''">
        <Shield :size="17"/>{{admin?'Выйти из режима':'Админ-режим'}}
      </button>
      <button v-if="canManage&&!inTrash" type="button" class="drive-admin-toggle"
        :disabled="!previewBatch&&!previewTargets.length"
        :title="ids.length?'Обработать выбранные изображения и видео':'Обработать видимые изображения и видео, включая длинные ролики'"
        @click="previewBatch?previewBatch.abort():generatePreviews()">
        <X v-if="previewBatch" :size="17"/><ImagePlus v-else :size="17"/>
        {{previewBatch?'Остановить':ids.length?'Превью выбранных':'Сгенерировать превью'}}
      </button>
      <small v-if="previewReport" class="drive-preview-report" role="status">{{previewReport}}</small>
      <div v-if="!admin" class="drive-places">
        <button v-for="([label,glyph],key) in sections" :key="key" :aria-pressed="scope===key" :data-drive="key" @click="go(key)">
          <component :is="glyph" :size="18"/>{{label}}
        </button>
        <button type="button" @click="playlistsDialog?.show()">
          <ListVideo :size="18" aria-hidden="true"/>{{site.t('Плейлисты WaterMedia','WaterMedia playlists')}}
        </button>
      </div>
      <div v-else class="drive-places drive-admin-list" role="group" aria-label="Диски">
        <button class="drive-admin-row" :aria-pressed="isCommon" data-drive="common" @click="selectAdminDrive('')">
          <HardDrive :size="18"/><span>Общий диск</span>
        </button>
        <small v-if="usersLoading" class="drive-admin-users-state" role="status">Загружаем игроков…</small>
        <div v-else-if="usersError" class="drive-admin-users-state drive-admin-users-error" role="alert">
          <span>{{usersError}}</span><button class="link" @click="retryUsers++">Повторить</button>
        </div>
        <button v-for="user in driveUsers" :key="user.id" class="drive-admin-row" :data-drive-user="user.id"
          :aria-pressed="target===user.id" :title="user.name" @click="selectAdminDrive(user.id)">
          <PlayerAvatar :name="user.name" :avatar-url="user.avatarUrl" :skin-url="user.skinUrl" :size="22"/>
          <span>{{user.name}}</span>
        </button>
      </div>
      <div v-if="disk&&'quota' in disk" class="drive-capacity">
        <span><Cloud :size="17"/>Хранилище</span>
        <progress :value="disk.used" :max="disk.quota||1" aria-label="Занято на диске"/>
        <small>{{bytes(disk.used)}} из {{bytes(disk.quota)}}</small>
        <button v-if="isCommon&&site.can('quota.manage')" class="link" :disabled="busy" @click="show('quota')">Настроить квоту</button>
      </div>
    </aside>
    <section class="drive-work" aria-label="Содержимое диска">
      <div class="drive-searchbar">
        <label><Search :size="19"/><input v-model="query" type="search" aria-label="Поиск файлов" :placeholder="isCommon?'Имя файла или ник владельца':folder?'Поиск в папке':'Поиск в разделе'"></label>
        <button class="icon" aria-label="Обновить диск" title="Обновить" :disabled="busy" @click="run(()=>refresh())"><RefreshCw :size="17"/></button>
      </div>
      <div class="drive-heading">
        <h1 class="ts-title" v-if="!folder">{{heading}}</h1>
        <div v-else class="drive-path">
          <button class="icon" aria-label="Назад" @click="go(scope,crumbs.at(-2)?.id??null)"><ArrowLeft :size="18"/></button>
          <button @click="go(scope)">{{heading}}</button>
          <template v-for="node in crumbs" :key="node.id"><ChevronRight :size="15"/><button :title="node.name" @click="go(scope,node.id)">{{node.name}}</button></template>
        </div>
        <div class="drive-view">
          <button class="icon" :aria-pressed="!grid" aria-label="Список" title="Список" @click="changeView(false)"><List :size="18"/></button>
          <button class="icon" :aria-pressed="grid" aria-label="Сетка" title="Сетка" @click="changeView(true)"><LayoutGrid :size="17"/></button>
        </div>
      </div>
      <div v-if="error" class="drive-error" role="alert">{{error}}<button class="icon" aria-label="Скрыть ошибку" @click="error=''"><X :size="17"/></button></div>
      <p v-if="status" role="status" class="drive-status"><LoaderCircle class="animate-spin" :size="17"/>{{status}}</p>
      <div class="drive-actions" v-if="!admin&&!isCommon&&ids.length">
        <button class="icon" aria-label="Снять выделение" @click="select([])"><X :size="18"/></button>
        <strong>Выбрано {{ids.length}}</strong>
        <template v-if="!inTrash">
          <button v-if="playlistAction" class="drive-playlist-action" type="button" :title="playlistTitle" :aria-label="playlistTitle"
            :disabled="busy||playlistFiles.length>20" @click="playlistsDialog?.show(playlistFiles)">
            <ListVideo :size="18" aria-hidden="true"/><span>{{site.t('Создать плейлист','Create playlist')}}</span>
          </button>
          <button :disabled="busy" :title="allStars?'Убрать из избранного':'В избранное'" :aria-label="allStars?'Убрать из избранного':'В избранное'" @click="action('star')"><Star :size="17" :fill="allStars?'currentColor':'none'"/></button>
          <button v-if="current&&current.access!=='viewer'" :disabled="busy" title="Переименовать" aria-label="Переименовать" @click="show('rename')"><PenLine :size="17"/></button>
          <button v-if="personal" :disabled="busy" title="Открыть доступ" aria-label="Открыть доступ" @click="show('access')"><UserPlus :size="18"/></button>
          <button v-if="onlyOwned" :disabled="busy" @click="show('move')" aria-label="Переместить" title="Переместить"><MoveRight :size="18"/><span>Переместить</span></button>
          <button v-if="onlyOwned" :disabled="busy" @click="show('trash')" aria-label="В корзину" title="В корзину"><Trash2 :size="17"/></button>
        </template>
        <template v-else>
          <button :disabled="busy" @click="action('restore')" aria-label="Восстановить" title="Восстановить"><Undo2 :size="18"/>Восстановить</button>
          <button :disabled="busy" @click="show('purge')" title="Удалить навсегда" aria-label="Удалить навсегда"><Trash2 :size="17"/></button>
        </template>
      </div>
      <div class="drive-filters">
        <select v-model="type" aria-label="Фильтр по типу"><option value="all">Все типы</option><option v-if="!isCommon" value="folder">Папки</option><option value="image">Изображения</option><option value="video">Видео</option><option value="audio">Аудио</option><option value="text">Текстовые файлы</option></select>
        <select v-if="isCommon" v-model="filter" aria-label="Фильтр по ссылке"><option value="all">Все файлы</option><option value="shared">По ссылке</option><option value="unlinked">Без ссылки</option></select>
        <select v-if="!admin&&!isCommon&&!inTrash" v-model="filter" aria-label="Фильтр по доступу"><option value="all">Любой доступ</option><option value="private">Личные</option><option value="shared">По ссылке</option></select>
        <select v-model="sort" aria-label="Сортировка файлов"><option value="newest">Сначала новые</option><option value="name">По имени</option><option value="size">По размеру</option></select>
      </div>
      <div v-if="!disk" class="files-empty" role="status">{{error?'Не удалось открыть диск':'Загружаем файлы…'}}</div>
      <div v-else-if="!visible.length" class="files-empty">
        <FolderOpen :size="54" :stroke-width="1.25"/>
        <h2>{{query||filter!=='all'||type!=='all'?'Ничего не найдено':inTrash?'Корзина пуста':scope==='shared'?'Пока нет общих файлов':scope==='stars'?'Избранное пусто':'Здесь пока пусто'}}</h2>
        <button v-if="query||filter!=='all'||type!=='all'" class="link" @click="query='';filter=type='all'">Сбросить фильтры</button>
        <p v-else-if="canAdd">{{isCommon?'Перетащите файлы сюда. Они будут видны всем вошедшим игрокам.':'Перетащите файлы сюда или создайте папку.'}}</p>
        <p v-else-if="scope==='stars'">Отметьте файлы звездой, чтобы быстро находить их здесь.</p>
      </div>
      <div v-else class="drive-body" :class="{'with-detail':current&&!inTrash}">
        <div class="drive-collection">
          <div class="drive-columns">
            <input v-if="!admin&&!isCommon" type="checkbox" aria-label="Выбрать все" :checked="full" :indeterminate="!!ids.length&&!full" @change="select(full?[]:visible.map(i=>i.id))">
            <span>{{grid?'Объектов':'Название'}} · {{visible.length}}</span>
            <template v-if="!grid"><span class="drive-date">{{inTrash?'Удалено':'Добавлено'}}</span><span class="drive-size">Размер</span></template>
          </div>
          <div class="drive-entries" :class="{tiles:grid}">
            <div v-for="i in visible" :key="i.id" class="drive-entry" :class="{picked:ids.includes(i.id)}"
              :draggable="!admin&&!isCommon&&i.access==='owner'&&!inTrash&&!busy" @dragstart="startDrag($event,i)" @dragover.prevent @drop.prevent.stop="drop($event,i)"
              @pointerenter="$event.pointerType==='mouse'&&(hovering=i.id)" @pointerleave="hovering===i.id&&(hovering=undefined)"
              @contextmenu="onFileContextMenu($event,i)">
              <input v-if="!admin&&!isCommon" type="checkbox" :aria-label="'Выбрать '+i.name" :checked="ids.includes(i.id)" @change="choose(i,true)">
              <button class="drive-item" :data-file-id="isFile(i)?i.id:undefined" :data-folder-id="!isFile(i)?i.id:undefined"
                :aria-label="(i.trashedAt&&isFile(i)?'Выбрать ':'Открыть ')+i.name" :title="i.name" @click="clickItem($event,i)"
                @keydown="($event.key==='ContextMenu'||($event.shiftKey&&$event.key==='F10'))&&onFileContextMenu($event,i)"
                @keydown.enter.prevent="open(i)" @keydown.f2.prevent="!admin&&!busy&&!inTrash&&i.access!=='viewer'&&(choose(i),show('rename'))">
                <DriveThumbnail class="drive-thumb" :kind="kind(i)" :url="!inTrash&&isFile(i)?i.url:undefined"
                  :size="grid?42:21" :active="hovering===i.id"/>
                <span class="drive-name">
                  <DriveFileName :name="i.name" :file="isFile(i)"/>
                  <small v-if="isFile(i)" :title="'Загрузил '+i.ownerName">{{i.ownerName}}</small>
                </span>
                <Star v-if="i.starred" class="favorite" :size="14" fill="currentColor"/><Link2 v-if="shared(i)" :size="15"/><Users v-if="i.grants.length" :size="15"/>
              </button>
              <span v-if="!grid" class="drive-date">{{fmt.format(new Date(itemDate(i)))}}</span>
              <span v-if="!grid" class="drive-size">{{isFile(i)?bytes(i.size):''}}</span>
              <button class="icon drive-open" :aria-label="'Открыть '+i.name" :title="'Открыть '+i.name" v-if="!inTrash||!isFile(i)" @click="open(i)"><ChevronRight :size="18"/></button>
            </div>
          </div>
        </div>
        <aside v-if="current&&!inTrash" class="drive-detail" ref="inspector" aria-label="Сведения">
          <div class="spread"><h2>{{current.name}}</h2><button class="icon" aria-label="Закрыть сведения" @click="select([])"><X :size="17"/></button></div>
          <div class="drive-preview">
            <button v-if="!file" @click="open(current)"><FolderOpen :size="51"/>Открыть папку</button>
            <button v-else-if="url" type="button" class="drive-preview-open" @click="open(file)">
              <DriveThumbnail class="drive-preview-thumb" :kind="kind(file)" :url="url" :size="36"/>
              <span><Eye :size="16" aria-hidden="true"/>Просмотр</span>
            </button>
            <span v-else>Предпросмотр недоступен</span>
          </div>
          <div class="drive-meta">
            <span>{{file?'Загрузил':'Владелец'}}</span>
            <PlayerIdentity :name="uploader?.name??current.ownerName" :minecraft-name="uploader?.minecraftName"
              :style="uploader?.chatNameStyle" :handle="uploader?.handle" :avatar-url="uploader?.avatarUrl"
              :skin-url="uploader?.skinUrl" :name-colors="uploader?.nameColors" :size="24" expandable/>
            <span>Ваш доступ</span><strong>{{admin?'Администратор':{owner:'Владелец',viewer:'Просмотр',editor:'Редактор'}[current.access]}}</strong>
            <template v-if="file"><span>Размер</span><strong>{{bytes(file.size)}}</strong></template>
          </div>
          <button v-if="allowEdit" class="primary" :disabled="busy" @click="edit"><Scissors :size="17"/>Открыть в редакторе</button>
          <button v-if="file&&canMakeSticker(file)" class="secondary" :disabled="busy" @click="makeStickerFromMenu(file)"><Sticker :size="17"/>Сделать стикер</button>
          <button v-if="file&&canSendToChat(file)" class="secondary" :disabled="busy" @click="openSendToChat(file)"><MessageCircle :size="17"/>Отправить в чат</button>
          <a v-if="file&&url" class="secondary" :href="url" :download="file.name"><Download :size="16"/>Скачать</a>
          <button v-if="personal" class="secondary" :disabled="busy" @click="show('access')"><Users :size="16"/>Управление доступом</button>
          <button v-if="file&&personal&&(site.can('files.share')||link)" class="link" :disabled="busy" @click="toggleLink"><Link2 :size="16"/>{{link?'Отключить ссылку':'Включить ссылку'}}</button>
          <button v-if="file&&isCommon&&!link&&site.can('files.share')" class="secondary" :disabled="busy" @click="shareCommon"><Link2 :size="16"/>Поделиться</button>
          <button v-if="file&&canModerate" class="secondary" type="button" aria-haspopup="menu" @click="onFileContextMenu($event,file)"><Ellipsis :size="16"/>Действия с файлом</button>
          <small v-if="link&&file?.waterUri">Отключение прямой ссылки также отзовет ссылку WaterMedia.</small>
          <div v-if="link" class="drive-link"><a :href="link" target="_blank" rel="noopener noreferrer">{{link}}</a><button class="icon" aria-label="Скопировать ссылку" @click="copy()"><Copy :size="17"/></button></div>
          <template v-if="file&&personal&&(site.can('files.share')||file.waterUri)">
            <button type="button" class="link" :disabled="busy" @click="toggleWater"><Link2 :size="16"/>{{file.waterUri?'Отозвать ссылку WaterMedia':'Опубликовать для WaterMedia'}}</button>
            <small v-if="!file.waterUri">После публикации файл доступен всем, у кого есть ссылка WaterMedia.</small>
            <div v-else class="drive-link"><code style="overflow-wrap:anywhere;user-select:all">{{file.waterUri}}</code><button class="icon" aria-label="Скопировать ссылку WaterMedia" @click="copy(file.waterUri)"><Copy :size="17"/></button></div>
          </template>
        </aside>
      </div>
    </section>
    <div v-if="dragging" class="drive-drop"><Upload/>Перетащите файлы сюда</div>
    <div v-if="contextMenu" ref="contextMenuEl" class="drive-context-menu" role="menu" aria-label="Действия с файлом"
      :style="{left:contextMenu.x+'px',top:contextMenu.y+'px'}" @keydown="onMenuKeydown" @contextmenu.prevent>
      <button v-if="!contextMenu.file.trashedAt" type="button" role="menuitem" :disabled="busy" @click="previewFromMenu(contextMenu.file)">
        <Eye :size="16"/>Просмотр
      </button>
      <button v-if="canMakeSticker(contextMenu.file)" type="button" role="menuitem" :disabled="busy" @click="makeStickerFromMenu(contextMenu.file)">
        <Sticker :size="16"/>Сделать стикер
      </button>
      <button v-if="canSendToChat(contextMenu.file)" type="button" role="menuitem" :disabled="busy" @click="openSendToChat(contextMenu.file)">
        <MessageCircle :size="16"/>Отправить в чат
      </button>
      <button v-if="admin&&isCommon" type="button" role="menuitem" :disabled="busy" @click="selectAdminDrive(contextMenu.file.ownerId)">
        <HardDrive :size="16"/>Диск игрока
      </button>
      <button v-if="canModerate&&shared(contextMenu.file)&&!contextMenu.file.trashedAt" type="button" role="menuitem" :disabled="busy" @click="confirmAdminAction('revoke',contextMenu.file)">
        <Link2 :size="16"/>Отозвать ссылку
      </button>
      <button v-if="canModerate" type="button" role="menuitem" class="danger-item" :disabled="busy" @click="confirmAdminAction('delete',contextMenu.file)">
        <Trash2 :size="16"/>Удалить файл
      </button>
    </div>
    <dialog ref="adminDialog" aria-labelledby="drive-confirm-title" aria-describedby="drive-confirm-file"
      @close="pending=undefined" @cancel="busy&&$event.preventDefault()">
      <h2 id="drive-confirm-title">{{pending?.action==='delete'?'Удалить файл навсегда?':'Отозвать ссылку?'}}</h2>
      <p id="drive-confirm-file">«{{pending?.file.name}}» · {{pending?.file.ownerName}}</p>
      <p>{{pending?.action==='delete'?'Восстановить файл будет нельзя.':isCommon?'Публичная ссылка перестанет работать.':'Прямые ссылки и ссылки на плейлисты с этим видео перестанут работать.'}}</p>
      <span v-if="modalError" role="alert" class="error">{{modalError}}</span>
      <div class="actions">
        <button class="subtle" autofocus :disabled="busy" @click="adminDialog?.close()">Отмена</button>
        <button class="primary danger" :disabled="busy||!pending" @click="executeAdminAction">{{pending?.action==='delete'?'Удалить навсегда':'Отозвать ссылку'}}</button>
      </div>
    </dialog>
    <dialog ref="chatDialog" aria-labelledby="drive-chat-title" @close="chatDialogFile=null;chatError=''" @cancel="chatSending&&$event.preventDefault()">
      <div class="spread"><h2 id="drive-chat-title">Отправить в чат</h2><button class="icon" type="button" aria-label="Закрыть" :disabled="chatSending" @click="chatDialog?.close()"><X :size="19"/></button></div>
      <template v-if="chatDialogFile">
        <p>«{{ chatDialogFile.name }}»</p>
        <p v-if="chatLoading" role="status">Загружаем чаты…</p>
        <template v-else>
          <label>Чат
            <select v-model="chatChannelId" :disabled="chatSending||!chatChannels.length">
              <option v-for="ch in chatChannels" :key="ch.id" :value="ch.id">{{ ch.title }}</option>
            </select>
          </label>
          <small>Файл будет загружен в выбранный чат как вложение. Доступ к файлу проверяется по вашим правам на диске.</small>
        </template>
        <span v-if="chatError" role="alert" class="error">{{ chatError }}</span>
        <div class="actions">
          <button type="button" class="subtle" :disabled="chatSending" @click="chatDialog?.close()">Отмена</button>
          <button type="button" class="primary" :disabled="chatSending||chatLoading||!chatChannelId||!chatDialogFile" @click="sendFileToChat">{{ chatSending ? 'Отправляем…' : 'Отправить' }}</button>
        </div>
      </template>
    </dialog>
    <MediaViewerDialog v-model:open="previewOpen" :item="previewItem"/>
    <dialog ref="dialog" @close="mode='create';textDraft=''" @cancel="busy&&$event.preventDefault()" aria-labelledby="drive-dialog">
      <div class="spread"><h2 id="drive-dialog">{{titles[mode]}}</h2><button class="icon" aria-label="Закрыть" :disabled="busy" @click="dialog?.close()"><X :size="19"/></button></div>
      <form v-if="mode==='quota'||mode==='text'||!admin" @submit.prevent="submit">
        <label v-if="mode==='quota'">Лимит в МиБ<input ref="dialogInput" v-model="entry" inputmode="decimal" pattern="[0-9]+([.,][0-9]+)?" required></label>
        <label v-else-if="mode==='create'||mode==='rename'">Название<input ref="dialogInput" v-model="entry" required maxlength="180" placeholder="Название"></label>
        <template v-else-if="mode==='text'">
          <label>Имя файла<input ref="dialogInput" v-model="entry" required maxlength="180" placeholder="Заметки.txt" :disabled="busy"></label>
          <label>Содержимое<textarea v-model="textDraft" rows="8" :disabled="busy"/></label>
          <p v-if="textTooLarge" class="error" role="alert">Текст превышает 256 КиБ.</p>
        </template>
        <template v-else-if="mode==='access'&&current">
          <p>{{current.name}}</p>
          <small v-if="inherited(current)">Часть прав унаследована от папки. Изменить их можно в настройках доступа к этой папке.</small>
          <template v-if="site.can('files.share')">
            <label for="drive-players">Ник игрока</label>
            <EntityPicker id="drive-players" ref="dialogPicker" v-model="entry" :options="shareOptions" free-text
              placeholder="Найти или ввести ник" required :disabled="busy"/>
          </template>
          <label v-if="site.can('files.share')">Права<select v-model="role"><option value="viewer">Просмотр</option><option value="editor">Редактор</option></select></label>
          <small v-else>Выдача доступа отключена. Ранее выданные права можно отозвать.</small>
          <small>{{role==='viewer'?'Можно смотреть и скачивать.':'Можно также переименовывать объекты и добавлять файлы в папку.'}} {{!file?'Права распространяются на содержимое папки.':''}}</small>
          <div class="drive-grant" v-for="g in current.grants" :key="g.id">
            <strong>{{g.name}}</strong><select :aria-label="'Права '+g.name" :value="g.role" :disabled="busy" @change="grant(g.name,($event.target as HTMLSelectElement).value as Role)"><option value="viewer">Просмотр</option><option value="editor">Редактор</option></select>
            <button type="button" class="icon" :aria-label="'Отозвать доступ '+g.name" :disabled="busy" @click="grant(g.name,null)"><X :size="16"/></button>
          </div>
        </template>
        <template v-else-if="mode==='move'">
          <label for="drive-destination">Куда переместить</label>
          <EntityPicker id="drive-destination" ref="dialogPicker" v-model="destination" :options="places" placeholder="Найти папку" :disabled="busy" required/>
          <small>Пользователи с доступом к папке увидят ее содержимое.</small>
        </template>
        <template v-else><p>{{chosen.map(i=>i.name).join(', ')}}</p><p>{{mode==='trash'?'Прямые ссылки и выданные права будут отозваны. Объекты можно восстановить из корзины.':'Объекты и содержимое папок будут удалены без возможности восстановления.'}}</p></template>
        <span v-if="modalError" role="alert" class="error">{{modalError}}</span>
        <div class="actions"><button type="button" class="subtle" :disabled="busy" @click="dialog?.close()">{{mode==='access'?'Готово':'Отмена'}}</button>
          <button v-if="mode!=='access'||site.can('files.share')" class="primary" :class="{danger:mode==='purge'}" :disabled="busy||(mode==='move'&&!destination)||(mode==='text'&&textTooLarge)">{{mode==='access'?'Предоставить доступ':mode==='create'||mode==='text'?'Создать':mode==='quota'?'Сохранить':titles[mode]}}</button>
        </div>
      </form>
    </dialog>
    <WaterMediaPlaylists ref="playlistsDialog" @changed="refreshPlaylistLinks"/>
  </div>
</template>
