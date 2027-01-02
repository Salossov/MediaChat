import {link,mkdir,open,unlink} from 'node:fs/promises'
import {mkdirSync,readFileSync,readdirSync,statSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {actor,check,json,type Routes,type Store,type User} from './core'

const chunkBytes=4*1024**2
const retention=24*60*60*1000
const base='/api/disk/uploads'
const uuidPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
type Upload={id:string,userId:string,name:string,size:number,parentId:string|null,shared:boolean}
type Options<T>={
  validate:(user:User,upload:Upload)=>number
  completed:(upload:Upload)=>T|undefined
  commit:(identity:()=>User,upload:Upload,mimeHead:Buffer)=>T
}

export function diskUploads<T>(s:Store,route:Routes,options:Options<T>){
  const dir=join(s.config.dir,'disk-uploads')
  mkdirSync(dir,{recursive:true})
  const writing=new Set<string>()
  const metadata=(id:string)=>join(dir,id+'.json')
  const part=(id:string)=>join(dir,id+'.part')
  const blob=(id:string)=>join(s.config.dir,'blobs',id)
  const partInfo=(id:string)=>statSync(part(id),{throwIfNoEntry:false})
  const identity=(req:Request)=>actor(s,req,'files.upload')
  function read(id:string){
    const info=statSync(metadata(id),{throwIfNoEntry:false})
    if(!info)return
    const progress=partInfo(id)
    if(!writing.has(id)&&Date.now()-Math.max(info.mtimeMs,progress?.mtimeMs??0)>retention){
      discard(id)
      return
    }
    return JSON.parse(readFileSync(metadata(id),'utf8')) as Upload
  }
  function discard(id:string){
    if(partInfo(id))unlinkSync(part(id))
    unlinkSync(metadata(id))
  }
  function owned(req:Request,id:string){
    const user=identity(req)
    check(uuidPattern.test(id),'Загрузка не найдена.',404)
    const record=read(id)
    check(record?.userId===user.id,'Загрузка не найдена или истекла.',404)
    return {user,record}
  }
  function state(record:Upload){
    const file=options.completed(record)
    return {id:record.id,received:file?record.size:partInfo(record.id)?.size??0,chunkBytes,file}
  }
  async function exclusive<T>(id:string,action:()=>Promise<T>){
    check(!writing.has(id),'Предыдущая часть еще сохраняется.',409)
    writing.add(id)
    try{return await action()}finally{writing.delete(id)}
  }
  route('POST',base,async req=>{
    const args=await json(req,4096)
    const user=identity(req)
    const {id,name,size,parentId,shared}=args
    check(typeof id==='string'&&uuidPattern.test(id))
    check(typeof name==='string'&&typeof size==='number'&&Number.isSafeInteger(size)&&size>=0)
    check(typeof shared==='boolean'&&(parentId===null||typeof parentId==='string'&&!shared))
    const record={id,userId:user.id,name,size,parentId,shared}
    const existing=read(id)
    if(existing){
      check(existing.userId===user.id,'Загрузка не найдена.',404)
      check(existing.name===name&&existing.size===size&&existing.shared===shared&&existing.parentId===parentId,
        'Выбран другой файл или папка.',409)
      return state(existing)
    }
    const free=options.validate(user,record)
    check(!statSync(blob(id),{throwIfNoEntry:false})&&!partInfo(id),'Идентификатор файла уже используется.',409)
    let reserved=0,count=0
    for(const entry of readdirSync(dir)){
      if(!entry.endsWith('.json'))continue
      const current=read(entry.slice(0,-5))
      if(!current||options.completed(current))continue
      if(current.userId===user.id)count++
      if(current.shared===shared&&(shared||current.userId===user.id))reserved+=current.size
    }
    check(count<20,'Завершите или отмените другие загрузки.',429)
    check(reserved+size<=free,'Недостаточно места с учетом незавершенных загрузок.',413)
    writeFileSync(metadata(id),JSON.stringify(record),{flag:'wx'})
    return state(record)
  })
  route('GET',base+'/:id',(req,{id})=>state(owned(req,id).record))
  route('POST',base+'/:id/chunk',async(req,{id})=>{
    const {user,record}=owned(req,id)
    return exclusive(id,async()=>{
      const current=state(record)
      const offset=Number(req.headers.get('x-upload-offset')??NaN)
      check(Number.isSafeInteger(offset)&&offset>=0,'Укажите позицию части файла.')
      if(current.file||offset!==current.received){
        await req.body?.cancel()
        return current
      }
      options.validate(user,record)
      const bytes=Number(req.headers.get('content-length'))
      check(req.body&&Number.isSafeInteger(bytes)&&bytes>0&&bytes<=Math.min(chunkBytes,record.size-offset),
        'Недопустимый размер части файла.',413)
      const data=Buffer.allocUnsafe(bytes)
      let received=0
      for await(const piece of req.body){
        check(received+piece.byteLength<=bytes,'Размер части не совпадает.',413)
        data.set(piece,received)
        received+=piece.byteLength
      }
      check(received===bytes,'Часть файла загружена не полностью.')
      const file=await open(part(id),'a')
      try{
        await file.writeFile(data)
        await file.sync()
      }finally{await file.close()}
      return {id,received:offset+bytes,chunkBytes}
    })
  })
  route('POST',base+'/:id/finish',async(req,{id})=>{
    const {user,record}=owned(req,id)
    return exclusive(id,async()=>{
      const current=state(record)
      if(current.file)return current
      if(record.size===0&&!partInfo(id))writeFileSync(part(id),'',{flag:'wx'})
      const info=partInfo(id)
      check(info?.size===record.size,'Файл еще не загружен полностью.',409)
      options.validate(user,record)
      const head=Buffer.from(await Bun.file(part(id)).slice(0,512).arrayBuffer())
      const existing=statSync(blob(id),{throwIfNoEntry:false})
      if(existing)check(existing.ino===info.ino&&existing.dev===info.dev,'Идентификатор файла уже используется.',409)
      else await link(part(id),blob(id))
      let file:T
      try{file=options.commit(()=>identity(req),record,head)}
      catch(error){await unlink(blob(id));throw error}
      await unlink(part(id)).catch(()=>{})
      return {...current,file}
    })
  })
  route('POST',base+'/:id/cancel',async(req,{id})=>{
    const {record}=owned(req,id)
    return exclusive(id,async()=>{
      if(!options.completed(record))discard(id)
      return {ok:true}
    })
  })
}
