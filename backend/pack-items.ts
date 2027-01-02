import {closeSync,openSync,readSync,statSync} from 'node:fs'
import {join} from 'node:path'
import sharp from 'sharp'
import {STICKER_MAX_BYTES} from './sticker-limits'
import {inspectAvifContainer} from './avif-video'
import {check,permit,str,uuid,type Store,type User} from './core'

export const PACK_BUDGET_LIMIT=150
export const PACK_STATIC_POINTS=1
export const PACK_ANIMATED_POINTS=3
export type PackPoints=typeof PACK_STATIC_POINTS|typeof PACK_ANIMATED_POINTS
export type PackRecord={id:string,ownerId:string,name:string,kind:'sticker'|'emoji'|string,official:number,limitOverride:number|null}
export type PackFileRecord={id:string,ownerId:string,name:string,size:number,mime:string,trashedAt:string|null}
export type PackItemAction='move'|'copy'|'delete'|'hide'|'show'|'up'|'down'

const PNG_SIGNATURE=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])
const MAX_CHUNKS=4096
const MAX_EMOJI_BYTES=16_777_216
const MAX_INPUT_PIXELS=16_777_216
const VALID_ACTIONS=new Set<PackItemAction>(['move','copy','delete','hide','show','up','down'])

function blobPath(s:Store,fileId:string){
  return join(s.config.dir,'blobs',fileId)
}

function readExactly(fd:number,buf:Buffer,position:number){
  let read=0
  while(read<buf.length){
    const n=readSync(fd,buf,read,buf.length-read,position+read)
    if(n<=0)break
    read+=n
  }
  return read
}

export function isAnimatedBlobSync(path:string,mime:string):boolean{
  let fd=-1
  try{
    fd=openSync(path,'r')
    const head=Buffer.alloc(128)
    const got=readExactly(fd,head,0)
    if(got<8)return mime==='image/apng'
    if(head.subarray(0,8).equals(PNG_SIGNATURE)){
      const chunkHeader=Buffer.alloc(8)
      let pos=8
      for(let i=0;i<MAX_CHUNKS;i++){
        if(readExactly(fd,chunkHeader,pos)<8)break
        const len=chunkHeader.readUInt32BE(0)
        const type=chunkHeader.toString('ascii',4,8)
        if(len>STICKER_MAX_BYTES)return false
        if(type==='acTL'){
          if(len<4)return false
          const framesBuf=Buffer.alloc(4)
          if(readExactly(fd,framesBuf,pos+8)<4)return false
          return framesBuf.readUInt32BE(0)>1
        }
        if(type==='IDAT'||type==='IEND')return false
        pos+=12+len
      }
      return false
    }
    if(got>=12&&head.toString('ascii',0,4)==='RIFF'&&head.toString('ascii',8,12)==='WEBP'){
      const chunkHeader=Buffer.alloc(8)
      let pos=12
      let anmf=0
      for(let i=0;i<MAX_CHUNKS;i++){
        if(readExactly(fd,chunkHeader,pos)<8)break
        const len=chunkHeader.readUInt32LE(4)
        const type=chunkHeader.toString('ascii',0,4)
        if(len>STICKER_MAX_BYTES)return false
        if(type==='ANIM')return true
        if(type==='ANMF'){
          anmf++
          if(anmf>1)return true
        }
        pos+=8+len+(len&1)
      }
      return false
    }
    if(got>=16&&head.toString('ascii',4,8)==='ftyp'){
      return inspectAvifContainer(head.subarray(0,got)).isAvis
    }
    return false
  }catch{
    return mime==='image/apng'
  }finally{
    if(fd>=0){try{closeSync(fd)}catch{}}
  }
}

export async function validatePackImage(path:string,kind:'emoji'|'sticker'){
  try{
    const img=sharp(path,{limitInputPixels:MAX_INPUT_PIXELS,animated:true})
    const meta=await img.metadata()
    const max=kind==='emoji'?128:512
    const frames=meta.pages||1
    const height=meta.pageHeight??meta.height
    check(['png','webp','heif'].includes(meta.format)&&meta.width<=max&&height<=max&&frames<=120&&
      meta.width*height*frames<=MAX_INPUT_PIXELS)
    await img.stats()
  }catch{check(false,'Проверьте изображение и размер. Используйте конвертер для подготовки стикера или эмодзи.')}
}

export async function validatePackFile(
  s:Store,
  file:Pick<PackFileRecord,'id'|'size'|'mime'>,
  kind:'emoji'|'sticker',
  prepareAnimation:(s:Store,fileId:string,kind:'sticker'|'emoji',mime:string)=>Promise<string>
){
  const maxBytes=kind==='sticker'?STICKER_MAX_BYTES:MAX_EMOJI_BYTES
  check(file.size<=maxBytes&&/^image\/(png|apng|webp|avif)$/.test(file.mime),
    `Поддерживаются PNG, APNG, WebP и AVIF до ${maxBytes/1024/1024} МиБ после сжатия.`)
  const path=blobPath(s,file.id)
  if(file.mime==='image/apng'||isAnimatedBlobSync(path,file.mime)){
    const atlas=await prepareAnimation(s,file.id,kind,file.mime)
    const limits=kind==='sticker'?'до 512×512 px, 30 с и 60 кадр/с':'до 128×128 px и 120 кадров'
    const hint=file.mime==='image/avif'?' Для AVIF на сервере нужны FFmpeg и FFprobe.':''
    check(statSync(atlas,{throwIfNoEntry:false})?.size,`Не удалось прочитать анимацию. Допустимо ${limits}.${hint}`,422)
  }else await validatePackImage(path,kind)
}

export async function classifyPackFilePoints(path:string,mime:string):Promise<PackPoints>{
  if(mime==='image/png'||mime==='image/apng'){
    return isAnimatedBlobSync(path,mime)?PACK_ANIMATED_POINTS:PACK_STATIC_POINTS
  }
  if(mime==='image/avif'){
    if(isAnimatedBlobSync(path,mime))return PACK_ANIMATED_POINTS
  }
  try{
    const meta=await sharp(path,{limitInputPixels:MAX_INPUT_PIXELS,animated:true}).metadata()
    if((meta.pages??1)>1)return PACK_ANIMATED_POINTS
    return PACK_STATIC_POINTS
  }catch{
    return isAnimatedBlobSync(path,mime)?PACK_ANIMATED_POINTS:PACK_STATIC_POINTS
  }
}

export function canEditPack(pack:{ownerId:string,official:number},me:User){
  const hasBase=(pack.ownerId===me.id&&me.permissions.includes('packs.create'))||me.permissions.includes('packs.manage')
  if(!hasBase)return false
  return !pack.official||me.permissions.includes('packs.official')
}

export function assertMutablePack(s:Store,id:string,me:User):PackRecord{
  const pack=s.one<PackRecord>(`SELECT p.*,l.points limitOverride FROM packs p
    LEFT JOIN pack_limits l ON l.packId=p.id WHERE p.id=?`,id)
  check(pack,'Набор не найден.',404)
  if(pack.ownerId!==me.id||!me.permissions.includes('packs.create'))permit(me,'packs.manage')
  if(pack.official)permit(me,'packs.official')
  return pack
}

export function canExceedPackBudget(pack:{official:number},me:User){
  if(!pack.official)return false
  return me.isOwner||(me.permissions.includes('packs.manage')&&me.permissions.includes('packs.official'))
}

export function lockPacks(s:Store,ids:string[]){
  const unique=[...new Set(ids)].sort()
  for(const id of unique)s.run('UPDATE packs SET name=name WHERE id=?',id)
}

export function itemPointsSync(s:Store,item:{fileId:string,mime:string,points:number|null}):PackPoints{
  if(item.points===PACK_ANIMATED_POINTS)return PACK_ANIMATED_POINTS
  if(item.points===PACK_STATIC_POINTS)return PACK_STATIC_POINTS
  return isAnimatedBlobSync(blobPath(s,item.fileId),item.mime)?PACK_ANIMATED_POINTS:PACK_STATIC_POINTS
}

type PackItemWithMeta={
  id:string
  name:string
  fileId:string
  mime:string
  sortOrder:number|null
  hidden:number
  points:number|null
}

export function listPackItemsWithMeta(s:Store,packId:string):PackItemWithMeta[]{
  return s.all<PackItemWithMeta>(`
    SELECT i.id,i.name,i.fileId,f.mime,m.sortOrder,coalesce(m.hidden,0) hidden,m.points
    FROM items i
    JOIN files f ON f.id=i.fileId
    LEFT JOIN pack_item_meta m ON m.itemId=i.id
    WHERE i.packId=?
    ORDER BY coalesce(m.sortOrder,2147483647),i.name,i.id`,packId)
}

export function upsertPackItemMeta(s:Store,itemId:string,sortOrder:number,hidden:number,points:PackPoints){
  s.run(`INSERT INTO pack_item_meta(itemId,sortOrder,hidden,points) VALUES(?,?,?,?)
    ON CONFLICT(itemId) DO UPDATE SET sortOrder=excluded.sortOrder,hidden=excluded.hidden,points=excluded.points`,
    itemId,sortOrder,hidden?1:0,points)
}

export function packUsedPoints(s:Store,packId:string,rows=listPackItemsWithMeta(s,packId)):number{
  let total=0
  for(const row of rows)total+=itemPointsSync(s,row)
  return total
}

export function normalizePackOrder(s:Store,packId:string,rows=listPackItemsWithMeta(s,packId)):PackItemWithMeta[]{
  const needsRewrite=rows.some((row,idx)=>row.sortOrder!==idx||row.points===null)
  if(needsRewrite){
    for(let i=0;i<rows.length;i++){
      const row=rows[i]!
      const points=itemPointsSync(s,row)
      upsertPackItemMeta(s,row.id,i,row.hidden,points)
      row.sortOrder=i
      row.points=points
    }
  }
  return rows
}

export function nextPackSortOrder(s:Store,packId:string):number{
  const rows=normalizePackOrder(s,packId)
  return rows.length
}

export function assertPackBudget(nextUsed:number,pack:{official:number,limitOverride?:number|null},me:User,previousUsed?:number){
  if(pack.limitOverride==null&&canExceedPackBudget(pack,me))return
  if(previousUsed!==undefined&&nextUsed<previousUsed)return
  const limit=pack.limitOverride??PACK_BUDGET_LIMIT
  check(nextUsed<=limit,
    `Превышен лимит набора: ${nextUsed}/${limit} баллов (статичный – 1, анимированный – 3).`,409)
}

export function canTransferPackFile(file:PackFileRecord,sourcePack:PackRecord,targetPack:PackRecord,me:User){
  if(file.ownerId===me.id)return true
  if(targetPack.ownerId===file.ownerId)return true
  if(sourcePack.official&&targetPack.official)return true
  return false
}

export async function performPackItemAction(
  s:Store,
  packId:string,
  itemId:string,
  body:Record<string,unknown>,
  resolveUser:()=>User,
  validateFile:(file:PackFileRecord,kind:'emoji'|'sticker')=>Promise<void>
){
  const action=body.action
  check(typeof action==='string'&&VALID_ACTIONS.has(action as PackItemAction),'Некорректное действие.')
  const op=action as PackItemAction
  const initialUser=resolveUser()
  const initialSource=assertMutablePack(s,packId,initialUser)
  const initialItem=s.one<{id:string,packId:string,fileId:string,name:string}>(
    'SELECT id,packId,fileId,name FROM items WHERE id=? AND packId=?',itemId,packId)
  check(initialItem,'Элемент набора не найден.',404)

  if(op==='move'||op==='copy'){
    const targetPackId=str(body.targetPackId,80)
    const initialTarget=assertMutablePack(s,targetPackId,initialUser)
    check(initialTarget.kind===initialSource.kind,'Можно переносить или копировать только между наборами одного типа.',400)
    const file=s.one<PackFileRecord>('SELECT id,ownerId,name,size,mime,trashedAt FROM files WHERE id=?',initialItem.fileId)
    check(file,'Файл не найден.',404)
    check(!file.trashedAt,'Сначала восстановите файл из корзины.',409)
    check(canTransferPackFile(file,initialSource,initialTarget,initialUser),'Нельзя переносить чужой файл в другой набор.',403)
    await validateFile(file,initialTarget.kind==='emoji'?'emoji':'sticker')
    const points=await classifyPackFilePoints(blobPath(s,file.id),file.mime)

    return s.atomic(()=>{
      const current=resolveUser()
      lockPacks(s,[packId,targetPackId])
      const source=assertMutablePack(s,packId,current)
      const target=assertMutablePack(s,targetPackId,current)
      check(target.kind===source.kind,'Можно переносить или копировать только между наборами одного типа.',400)
      const item=s.one<{id:string,packId:string,fileId:string,name:string}>(
        'SELECT id,packId,fileId,name FROM items WHERE id=? AND packId=?',itemId,packId)
      check(item,'Элемент набора не найден.',404)
      check(item.fileId===file.id,'Элемент уже изменился. Откройте его заново.',409)
      const currentFile=s.one<PackFileRecord>('SELECT id,ownerId,name,size,mime,trashedAt FROM files WHERE id=?',item.fileId)
      check(currentFile,'Файл не найден.',404)
      check(!currentFile.trashedAt,'Сначала восстановите файл из корзины.',409)
      check(canTransferPackFile(currentFile,source,target,current),'Нельзя переносить чужой файл в другой набор.',403)
      const meta=s.one<{sortOrder:number,hidden:number,points:number}>(
        'SELECT sortOrder,hidden,points FROM pack_item_meta WHERE itemId=?',itemId)

      if(op==='move'&&targetPackId===packId){
        const used=packUsedPoints(s,packId)
        return {ok:true,action:'move',packId,sourcePackId:packId,itemId,id:itemId,moved:false,used,targetUsed:used,limit:source.limitOverride??PACK_BUDGET_LIMIT}
      }
      check(!s.one('SELECT 1 FROM items WHERE packId=? AND fileId=?',targetPackId,item.fileId),
        'Этот файл уже есть в целевом наборе.',409)
      check(!s.one('SELECT 1 FROM items WHERE packId=? AND name=?',targetPackId,item.name),
        'Элемент с таким названием уже есть в целевом наборе.',409)

      const targetRows=normalizePackOrder(s,targetPackId)
      const targetUsed=packUsedPoints(s,targetPackId,targetRows)
      const limit=target.limitOverride??PACK_BUDGET_LIMIT
      assertPackBudget(targetUsed+points,target,current)

      if(op==='move'){
        const updated=s.run('UPDATE items SET packId=? WHERE id=? AND packId=?',targetPackId,itemId,packId)
        check(updated.changes,'Элемент уже изменился. Откройте его заново.',409)
        upsertPackItemMeta(s,itemId,targetRows.length,meta?.hidden??0,points)
        normalizePackOrder(s,packId)
        const sourceUsed=packUsedPoints(s,packId)
        s.audit(current.id,'pack.item.move',itemId)
        return {ok:true,action:'move',packId:targetPackId,sourcePackId:packId,itemId,id:itemId,moved:true,
          used:sourceUsed,targetUsed:targetUsed+points,limit}
      }

      const newId=uuid()
      s.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',newId,targetPackId,item.fileId,item.name)
      upsertPackItemMeta(s,newId,targetRows.length,0,points)
      const sourceUsed=packUsedPoints(s,packId)
      s.audit(current.id,'pack.item.copy',newId)
      return {ok:true,action:'copy',packId:targetPackId,sourcePackId:packId,itemId:newId,id:newId,sourceItemId:itemId,
        used:sourceUsed,targetUsed:targetUsed+points,limit}
    })
  }

  return s.atomic(()=>{
    const current=resolveUser()
    lockPacks(s,[packId])
    const pack=assertMutablePack(s,packId,current)
    const limit=pack.limitOverride??PACK_BUDGET_LIMIT
    const rows=listPackItemsWithMeta(s,packId)
    const idx=rows.findIndex(row=>row.id===itemId)
    check(idx>=0,'Элемент набора не найден.',404)
    const row=rows[idx]!

    if(op==='delete'){
      s.run('DELETE FROM items WHERE id=? AND packId=?',itemId,packId)
      const remaining=rows.filter(r=>r.id!==itemId)
      normalizePackOrder(s,packId,remaining)
      const used=packUsedPoints(s,packId,remaining)
      s.audit(current.id,'pack.item.delete',itemId)
      return {ok:true,action:'delete',packId,itemId,id:itemId,used,limit}
    }

    if(op==='hide'||op==='show'){
      const normalized=normalizePackOrder(s,packId,rows)
      const target=normalized[idx]!
      const nextHidden=op==='hide'?1:0
      upsertPackItemMeta(s,itemId,target.sortOrder??idx,nextHidden,itemPointsSync(s,target))
      const used=packUsedPoints(s,packId,normalized)
      s.audit(current.id,op==='hide'?'pack.item.hide':'pack.item.show',itemId)
      return {ok:true,action:op,packId,itemId,id:itemId,hidden:nextHidden===1,used,limit}
    }

    const normalized=normalizePackOrder(s,packId,rows)
    const swapIdx=op==='up'?idx-1:idx+1
    let moved=false
    if(swapIdx>=0&&swapIdx<normalized.length){
      const a=normalized[idx]!,b=normalized[swapIdx]!
      upsertPackItemMeta(s,a.id,swapIdx,a.hidden,itemPointsSync(s,a))
      upsertPackItemMeta(s,b.id,idx,b.hidden,itemPointsSync(s,b))
      moved=true
      s.audit(current.id,'pack.item.reorder',itemId)
    }
    const used=packUsedPoints(s,packId,normalized)
    return {ok:true,action:op,packId,itemId,id:itemId,moved,used,limit}
  })
}
