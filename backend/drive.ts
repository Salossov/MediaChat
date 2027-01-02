import {unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {actor,avatarUrl,check,json,now,ok,str,type Routes,type Store,type User} from './core'
import {invalidateWaterMediaPlaylists,waterMediaPlaylistLinkActive} from './watermedia-playlists'

type DriveFile={id:string,name:string,size:number,mime:string,ownerId:string,ownerName:string,createdAt:string,parentId:string|null,starred:number,trashedAt:string|null,share:string|null,linkActive?:number|boolean}
type DriveFolder={id:string,name:string,ownerId:string,ownerName:string,parentId:string|null,starred:number,trashedAt:string|null,createdAt:string}
type Grant={id:string,name:string,role:'editor'|'viewer'}
type Access='owner'|'editor'|'viewer'
const blob=(s:Store,id:string)=>join(s.config.dir,'blobs',id)

function ancestors(s:Store,parentId:string|null){
  const rows:DriveFolder[]=[]
  const seen=new Set<string>()
  while(parentId){
    check(!seen.has(parentId),'Обнаружен цикл папок.',409)
    seen.add(parentId)
    const folder=s.one<DriveFolder>('SELECT f.*,u.name ownerName FROM folders f JOIN users u ON u.id=f.ownerId WHERE f.id=?',parentId)
    if(!folder)break
    rows.push(folder);parentId=folder.parentId
  }
  return rows
}
function access(s:Store,me:User,ownerId:string,parentId:string|null,type:'file'|'folder',id:string):Access|null{
  if(me.id===ownerId)return 'owner'
  let editor=false,viewer=false
  const parentFolders=ancestors(s,parentId)
  if(parentFolders.some(folder=>folder.trashedAt))return null
  if(parentFolders.some(folder=>folder.ownerId===me.id))return 'editor'
  const targets=[...(type==='folder'?[id]:[]),...parentFolders.map(folder=>folder.id)]
  for(const targetId of targets){
    const grant=s.one<{role:string}>('SELECT role FROM drive_grants WHERE targetType=\'folder\' AND targetId=? AND userId=?',targetId,me.id)
    if(grant?.role==='editor')editor=true
    if(grant?.role==='viewer')viewer=true
  }
  if(type==='file'){
    const grant=s.one<{role:string}>('SELECT role FROM drive_grants WHERE targetType=\'file\' AND targetId=? AND userId=?',id,me.id)
    if(grant?.role==='editor')editor=true
    if(grant?.role==='viewer')viewer=true
  }
  return editor?'editor':viewer?'viewer':null
}
function listGrants(s:Store,type:'file'|'folder',id:string,owner:boolean):Grant[]{
  if(!owner)return []
  return s.all<Grant>('SELECT g.id,u.name,g.role FROM drive_grants g JOIN users u ON u.id=g.userId WHERE g.targetType=? AND g.targetId=? ORDER BY u.name COLLATE NOCASE',type,id)
}
function fileItem(s:Store,me:User,file:DriveFile){
  const role=access(s,me,file.ownerId,file.parentId,'file',file.id)
  const {share,shareName,linkActive,...visible}=file as DriveFile&{shareName?:string|null}
  const water=s.one<{id:string}>('SELECT id FROM watermedia_links WHERE fileId=?',file.id)
  return {...visible,starred:!!s.one('SELECT 1 FROM drive_stars WHERE targetType=\'file\' AND targetId=? AND userId=?',file.id,me.id),access:role,
    grants:listGrants(s,'file',file.id,role==='owner'&&file.ownerId===me.id),url:'/api/content/'+file.id,
    waterUri:water&&!file.trashedAt?'water://remote/'+water.id:null,
    ...(file.ownerId===me.id?{shareUrl:!file.trashedAt&&share?s.config.origin+'/f/'+share+'/'+encodeURIComponent(shareName??file.name):null,
      ...(linkActive&&!file.trashedAt?{linkActive:true}:{})}:{})}
}
function folderItem(s:Store,me:User,folder:DriveFolder){
  const role=access(s,me,folder.ownerId,folder.parentId,'folder',folder.id)
  return {...folder,starred:!!s.one('SELECT 1 FROM drive_stars WHERE targetType=\'folder\' AND targetId=? AND userId=?',folder.id,me.id),access:role,grants:listGrants(s,'folder',folder.id,role==='owner'&&folder.ownerId===me.id)}
}
export function driveAccess(s:Store,me:User,file:{id:string,ownerId:string,parentId:string|null}){return access(s,me,file.ownerId,file.parentId,'file',file.id)}
function folderAccess(s:Store,me:User,id:string){
  if(!id)return 'owner' as Access
  const folder=s.one<DriveFolder>('SELECT * FROM folders WHERE id=?',id)
  check(folder,'Папка не найдена.',404)
  check(!underTrash(s,'folder',folder),'Папка находится в корзине.',409)
  const result=access(s,me,folder.ownerId,folder.parentId,'folder',id)
  check(result,'Папка недоступна.',404)
  return result
}
export function uploadFolder(s:Store,me:User,id:string|null){
  if(!id)return null
  check(folderAccess(s,me,id)!=='viewer','Недостаточно прав для загрузки в папку.',403)
  return id
}
function ownedTarget(s:Store,type:'file'|'folder',id:string,me:User){
  const row=type==='file'?s.one<{ownerId:string}>('SELECT ownerId FROM files WHERE id=?',id):s.one<{ownerId:string}>('SELECT ownerId FROM folders WHERE id=?',id)
  check(row,'Объект не найден.',404)
  check(row.ownerId===me.id,'Изменять доступ может только владелец.',403)
  return row
}
function underTrash(s:Store,type:'file'|'folder',row:DriveFile|DriveFolder){
  if(row.trashedAt)return true
  return ancestors(s,row.parentId).some(folder=>!!folder.trashedAt)
}

function folderName(value:unknown){
  const name=str(value,180)
  check(!/[\\/]/.test(name)&&name!=='.'&&name!=='..','Некорректное имя папки.')
  return name
}

type DrivePlayer={id:string,name:string}
type DrivePickerPlayer=DrivePlayer&{skin:number|boolean,revision:number,hasAvatar:number|boolean,avatarRevision:number}
const trashedFolders=`WITH RECURSIVE trashed(id) AS (
  SELECT id FROM folders WHERE trashedAt IS NOT NULL
  UNION SELECT f.id FROM folders f JOIN trashed t ON f.parentId=t.id
)`

export function drive(s:Store,route:Routes){
  route('GET','/api/admin/drive/users',req=>{
    actor(s,req,'files.manage')
    const portraits=new URL(req.url).searchParams.get('portraits')==='1'
    if(!portraits){
      const users=s.all<Pick<DrivePickerPlayer,'id'|'name'|'skin'|'revision'>>(
        'SELECT id,name,skin IS NOT NULL skin,revision FROM users ORDER BY name COLLATE NOCASE')
        .map(({id,name,skin,revision})=>({id,name,avatarUrl:skin?'/api/looks/'+encodeURIComponent(id)+'/skin?v='+revision:null}))
      return {users}
    }
    const users=s.all<DrivePickerPlayer>(`SELECT id,name,(skin IS NOT NULL OR minecraft IS NOT NULL AND officialSkin IS NOT NULL) skin,
      revision,avatar IS NOT NULL hasAvatar,avatarRevision FROM users ORDER BY name COLLATE NOCASE`)
      .map(({id,name,skin,revision,hasAvatar,avatarRevision})=>({id,name,avatarUrl:avatarUrl(id,hasAvatar,avatarRevision),
        skinUrl:skin?'/api/looks/'+encodeURIComponent(id)+'/skin?v='+revision:null}))
    return {users}
  })
  route('GET','/api/admin/users/:id/drive',(req,{id})=>{
    const me=actor(s,req,'files.manage')
    return s.atomic(()=>{
      const user=s.one<DrivePlayer>('SELECT id,name FROM users WHERE id=?',id)
      check(user,'Игрок не найден.',404)
      const folders=s.all<Pick<DriveFolder,'id'|'name'|'ownerId'|'parentId'|'createdAt'>>(`${trashedFolders}
        SELECT f.id,f.name,f.ownerId,f.parentId,f.createdAt FROM folders f
        WHERE f.ownerId=? AND NOT EXISTS(SELECT 1 FROM trashed t WHERE t.id=f.id)
        ORDER BY f.name COLLATE NOCASE`,id)
      const files=s.all<Pick<DriveFile,'id'|'name'|'ownerId'|'parentId'|'createdAt'|'size'|'mime'>&{linkActive:number}>(`${trashedFolders}
        SELECT f.id,f.name,f.ownerId,f.parentId,f.createdAt,f.size,f.mime,
          (f.share IS NOT NULL OR EXISTS(SELECT 1 FROM watermedia_links w WHERE w.fileId=f.id) OR ${waterMediaPlaylistLinkActive}) linkActive
        FROM files f
        WHERE f.ownerId=? AND f.trashedAt IS NULL AND NOT EXISTS(SELECT 1 FROM trashed t WHERE t.id=f.parentId)
        ORDER BY f.name COLLATE NOCASE`,id)
      const folderIds=new Set(folders.map(folder=>folder.id))
      const includeParent=<T extends {parentId:string|null}>(row:T)=>({
        ...row,ownerName:user.name,parentId:row.parentId&&folderIds.has(row.parentId)?row.parentId:null
      })
      s.audit(me.id,'drive.read',id)
      return {user,folders:folders.map(includeParent),files:files.map(({linkActive,...file})=>({...includeParent(file),url:'/api/content/'+file.id,linkActive:!!linkActive}))}
    })
  })
  route('GET','/api/drive',req=>{
    const me=actor(s,req)
    const allFiles=s.all<DriveFile>(`SELECT f.*,u.name ownerName,
      CASE WHEN f.ownerId=? THEN ${waterMediaPlaylistLinkActive} ELSE FALSE END linkActive FROM files f JOIN users u ON u.id=f.ownerId`,me.id)
    const allFolders=s.all<DriveFolder>('SELECT f.*,u.name ownerName FROM folders f JOIN users u ON u.id=f.ownerId')
    const files=allFiles.filter(file=>access(s,me,file.ownerId,file.parentId,'file',file.id)&&(!file.trashedAt||file.ownerId===me.id))
      .map(file=>fileItem(s,me,file))
    const folders=allFolders.filter(folder=>access(s,me,folder.ownerId,folder.parentId,'folder',folder.id)&&(!folder.trashedAt||folder.ownerId===me.id))
      .map(folder=>folderItem(s,me,folder))
    return {files,folders,used:me.used,quota:me.quota}
  })
  route('POST','/api/drive/folders',async req=>{
    const b=await json(req),me=actor(s,req,'files.upload')
    const name=folderName(b.name),parentId=b.parentId===null||b.parentId===undefined?null:str(b.parentId)
    if(parentId)check(folderAccess(s,me,parentId)!=='viewer','Недостаточно прав для создания папки.',403)
    const id=crypto.randomUUID(),createdAt=now()
    s.run('INSERT INTO folders(id,ownerId,name,parentId,createdAt) VALUES(?,?,?,?,?)',id,me.id,name,parentId,createdAt)
    return folderItem(s,me,s.one<DriveFolder>('SELECT f.*,u.name ownerName FROM folders f JOIN users u ON u.id=f.ownerId WHERE f.id=?',id)!)
  })
  route('POST','/api/drive/folder-tree',async req=>{
    const me=actor(s,req,'files.upload'),b=await json(req)
    check(Array.isArray(b.folders)&&b.folders.length>0,'Выберите папку для загрузки.')
    const parentId=b.parentId==null?null:str(b.parentId)
    const tree=b.folders.map((entry:unknown,index:number)=>{
      check(entry&&typeof entry==='object'&&'name' in entry&&'parent' in entry,'Некорректная структура папок.')
      const {name,parent}=entry
      check(parent===null||typeof parent==='number'&&Number.isSafeInteger(parent)&&parent>=0&&parent<index,'Некорректная структура папок.')
      return {id:crypto.randomUUID(),name:folderName(name),parent}
    })
    return s.atomic(()=>{
      uploadFolder(s,me,parentId)
      const timestamp=now()
      for(const folder of tree){
        const parent=folder.parent===null?parentId:tree[folder.parent].id
        s.run('INSERT INTO folders(id,ownerId,name,parentId,createdAt) VALUES(?,?,?,?,?)',folder.id,me.id,folder.name,parent,timestamp)
      }
      return {folderIds:tree.map(folder=>folder.id)}
    })
  })
  route('POST','/api/drive/action',async req=>{
    const b=await json(req),me=actor(s,req)
    check(['rename','move','star','trash','restore','purge'].includes(String(b.action))&&Array.isArray(b.ids)&&b.ids.length>0&&b.ids.every(id=>typeof id==='string'),'Некорректное действие.')
    const ids=b.ids as string[],action=b.action as string
    check(new Set(ids).size===ids.length,'Список содержит повторяющиеся идентификаторы.')
    const fileRows=ids.map(id=>s.one<DriveFile>('SELECT f.*,u.name ownerName FROM files f JOIN users u ON u.id=f.ownerId WHERE f.id=?',id))
    const folderRows=ids.map(id=>s.one<DriveFolder>('SELECT f.*,u.name ownerName FROM folders f JOIN users u ON u.id=f.ownerId WHERE f.id=?',id))
    check(ids.every((_,i)=>!!fileRows[i]!==!!folderRows[i]),'Объект не найден или идентификатор неоднозначен.',404)
    const objects=ids.map((id,i)=>fileRows[i]?{type:'file' as const,row:fileRows[i]!}:{type:'folder' as const,row:folderRows[i]!})
    if(action==='rename'){
      const name=str(b.name,180);check(!/[\\/]/.test(name)&&name!=='.'&&name!=='..','Некорректное имя.')
      for(const object of objects){const row=object.row;const role=access(s,me,row.ownerId,row.parentId,object.type,row.id);check(role&&role!=='viewer'&&!underTrash(s,object.type,row),'Недостаточно прав.',403)}
      s.atomic(()=>objects.forEach(({type,row})=>s.run(type==='file'?'UPDATE files SET name=? WHERE id=?':'UPDATE folders SET name=? WHERE id=?',name,row.id)))
    }else if(action==='move'){
      const parentId=b.parentId===null||b.parentId===undefined?null:str(b.parentId)
      if(parentId){check(folderAccess(s,me,parentId)!=='viewer','Недостаточно прав.',403);const dest=s.one<DriveFolder>('SELECT * FROM folders WHERE id=?',parentId)!;check(!underTrash(s,'folder',dest),'Папка находится в корзине.',409)}
      for(const object of objects){
        check(object.row.ownerId===me.id,'Перемещать может только владелец.',403)
        check(!underTrash(s,object.type,object.row),'Объект находится в корзине.',409)
        if(object.type==='folder'&&parentId)check(parentId!==object.row.id&&!ancestors(s,parentId).some(folder=>folder.id===object.row.id),'Нельзя переместить папку внутрь ее поддерева.',409)
      }
      s.atomic(()=>objects.forEach(({type,row})=>s.run(type==='file'?'UPDATE files SET parentId=? WHERE id=?':'UPDATE folders SET parentId=? WHERE id=?',parentId,row.id)))
    }else if(action==='star'){
      const starred=b.starred
      check(typeof starred==='boolean','Укажите starred.')
      for(const object of objects)check(!!access(s,me,object.row.ownerId,object.row.parentId,object.type,object.row.id)&&!underTrash(s,object.type,object.row),'Недостаточно прав.',403)
      s.atomic(()=>objects.forEach(({type,row})=>starred?s.run('INSERT OR IGNORE INTO drive_stars(targetType,targetId,userId) VALUES(?,?,?)',type,row.id,me.id):s.run('DELETE FROM drive_stars WHERE targetType=? AND targetId=? AND userId=?',type,row.id,me.id)))
    }else if(action==='trash'||action==='restore'){
      for(const object of objects){check(object.row.ownerId===me.id,'Удалять и восстанавливать может только владелец.',403);check(action==='trash'?!underTrash(s,object.type,object.row):underTrash(s,object.type,object.row),'Объект уже в нужном состоянии.',409)}
      const stamp=now()
      s.atomic(()=>{
        for(const {type,row} of objects){
          if(type==='file'){
            if(action==='restore'&&row.parentId&&!s.one('SELECT 1 FROM folders WHERE id=? AND trashedAt IS NULL',row.parentId))s.run('UPDATE files SET parentId=NULL WHERE id=?',row.id)
            s.run('UPDATE files SET trashedAt=?,share=NULL WHERE id=?',action==='trash'?stamp:null,row.id)
            if(action==='trash'){
              s.run("DELETE FROM drive_grants WHERE targetType='file' AND targetId=?",row.id)
              s.run('DELETE FROM watermedia_links WHERE fileId=?',row.id)
            }
          }else{
            const folderIds=[row.id,...s.all<{id:string}>('WITH RECURSIVE tree(id) AS (SELECT id FROM folders WHERE parentId=? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parentId=t.id) SELECT id FROM tree',row.id).map(f=>f.id)]
            const mark=action==='trash'?stamp:row.trashedAt
            const q=folderIds.map(()=>'?').join(',')
            if(action==='trash'){
              const ownedParents='SELECT id FROM folders WHERE id IN ('+q+') AND ownerId=?'
              s.run('UPDATE folders SET parentId=NULL WHERE parentId IN ('+ownedParents+') AND ownerId<>?',...folderIds,me.id,me.id)
              s.run('UPDATE files SET parentId=NULL WHERE parentId IN ('+ownedParents+') AND ownerId<>?',...folderIds,me.id,me.id)
            }else if(row.parentId&&!s.one('SELECT 1 FROM folders WHERE id=? AND trashedAt IS NULL',row.parentId))s.run('UPDATE folders SET parentId=NULL WHERE id=?',row.id)
            const affected=action==='trash'?[row.id,...s.all<{id:string}>('WITH RECURSIVE tree(id) AS (SELECT id FROM folders WHERE parentId=? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parentId=t.id) SELECT id FROM tree',row.id).map(f=>f.id)]:folderIds
            const q2=affected.map(()=>'?').join(',')
            for(const folderId of affected){
              if(action==='trash')s.run('UPDATE folders SET trashedAt=? WHERE id=? AND trashedAt IS NULL',mark,folderId)
              else if(mark)s.run('UPDATE folders SET trashedAt=NULL WHERE id=? AND trashedAt=?',folderId,mark)
              if(action==='trash')s.run("DELETE FROM drive_grants WHERE targetType='folder' AND targetId=?",folderId)
            }
            if(action==='trash'){
              s.run('DELETE FROM watermedia_links WHERE fileId IN (SELECT id FROM files WHERE ownerId=? AND parentId IN ('+q2+') AND trashedAt IS NULL)',me.id,...affected)
              s.run('UPDATE files SET trashedAt=?,share=NULL WHERE ownerId=? AND parentId IN ('+q2+') AND trashedAt IS NULL',mark,me.id,...affected)
            }
            else if(mark)s.run('UPDATE files SET trashedAt=NULL WHERE ownerId=? AND parentId IN ('+q2+') AND trashedAt=?',me.id,...affected,mark)
            if(action==='trash')s.run("DELETE FROM drive_grants WHERE targetType='file' AND targetId IN (SELECT id FROM files WHERE parentId IN ("+q2+"))",...affected)
          }
        }
      })
      if(action==='trash')invalidateWaterMediaPlaylists(s,me.id)
    }else if(action==='purge'){
      for(const object of objects){
        check(object.row.ownerId===me.id,'Удалять может только владелец.',403)
        check(!!object.row.trashedAt,'Сначала переместите объект в корзину.',409)
      }
      const fileIds=new Set(objects.filter(o=>o.type==='file').map(o=>o.row.id))
      const deleteFolders=new Set<string>()
      for(const object of objects.filter(o=>o.type==='folder')){
        for(const folder of s.all<{id:string}>('WITH RECURSIVE tree(id) AS (SELECT id FROM folders WHERE id=? AND ownerId=? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parentId=t.id WHERE f.ownerId=?) SELECT id FROM tree',object.row.id,me.id,me.id)){
          deleteFolders.add(folder.id)
          for(const file of s.all<{id:string}>('SELECT id FROM files WHERE parentId=? AND ownerId=?',folder.id,me.id))fileIds.add(file.id)
        }
      }
      for(const id of fileIds)check(!s.one('SELECT 1 FROM items WHERE fileId=?',id),'Файл используется в наборе. Сначала удалите набор.',409)
      s.atomic(()=>{
        for(const object of objects.filter(o=>o.type==='folder')){
          const subtree=s.all<{id:string}>('WITH RECURSIVE tree(id) AS (SELECT id FROM folders WHERE id=? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parentId=t.id) SELECT id FROM tree',object.row.id).map(f=>f.id)
          if(subtree.length){const q=subtree.map(()=>'?').join(',');s.run('UPDATE folders SET parentId=NULL WHERE id IN ('+q+') AND ownerId<>?',...subtree,me.id);s.run('UPDATE files SET parentId=NULL WHERE parentId IN ('+q+') AND ownerId<>?',...subtree,me.id)}
        }
        for(const object of objects){
          if(object.type==='file'){
            s.run("DELETE FROM drive_grants WHERE targetType='file' AND targetId=?",object.row.id)
            s.run('DELETE FROM files WHERE id=?',object.row.id)
          }else{
            const ids=[...deleteFolders].filter(folderId=>folderId===object.row.id||ancestors(s,folderId).some(a=>a.id===object.row.id))
            if(ids.length){const q=ids.map(()=>'?').join(',');s.run("DELETE FROM drive_grants WHERE targetType='folder' AND targetId IN ("+q+")",...ids);s.run('DELETE FROM folders WHERE id IN ('+q+')',...ids)}
          }
        }
        for(const id of deleteFolders)s.run("DELETE FROM drive_stars WHERE targetType='folder' AND targetId=?",id)
        for(const id of fileIds)s.run("DELETE FROM drive_stars WHERE targetType='file' AND targetId=?",id)
        for(const id of fileIds)s.run("DELETE FROM drive_grants WHERE targetType='file' AND targetId=?",id)
        for(const id of fileIds)s.run('DELETE FROM files WHERE id=?',id)
      })
      for(const id of fileIds)await unlink(blob(s,id)).catch(()=>{})
      invalidateWaterMediaPlaylists(s,me.id)
    }else check(false,'Неизвестное действие.')
    return ok
  })
  route('POST','/api/drive/access',async req=>{
    const b=await json(req),me=actor(s,req)
    const id=str(b.id),name=str(b.name,64),role=b.role
    check(role===null||role==='viewer'||role==='editor','Некорректная роль.')
    const file=s.one<DriveFile>('SELECT f.*,u.name ownerName FROM files f JOIN users u ON u.id=f.ownerId WHERE f.id=?',id)
    const folder=s.one<DriveFolder>('SELECT f.*,u.name ownerName FROM folders f JOIN users u ON u.id=f.ownerId WHERE f.id=?',id)
    check(!!file!==!!folder,'Объект не найден или идентификатор неоднозначен.',404)
    const type=file?'file':'folder';ownedTarget(s,type,id,me)
    check(!underTrash(s,type,file||folder!),'Нельзя менять доступ к объекту в корзине.',409)
    if(role!==null)check(me.permissions.includes('files.share'),'Нет права делиться файлами.',403)
    const target=s.one<{id:string}>('SELECT id FROM users WHERE name=? COLLATE NOCASE',name)
    check(target&&target.id!==me.id,'Игрок не найден.',404)
    if(role===null)s.run('DELETE FROM drive_grants WHERE targetType=? AND targetId=? AND userId=?',type,id,target.id)
    else s.run('INSERT INTO drive_grants(id,targetType,targetId,userId,role) VALUES(?,?,?,?,?) ON CONFLICT(targetId,targetType,userId) DO UPDATE SET role=excluded.role',crypto.randomUUID(),type,id,target.id,role)
    return ok
  })
}
