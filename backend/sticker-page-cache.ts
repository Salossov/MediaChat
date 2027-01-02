import {open,unlink,type FileHandle} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Problem,check,uuid} from './core'
import {STICKER_MAX_BYTES} from './sticker-limits'
import {generateStickerPages} from './sticker-pages'

// Keep a single temporary spool per source, shared by authorized readers. Readers
// can consume the first page while the decoder is still processing the next one.
const spools=new Map<string,Spool>()
const maxBytes=2*1024**3
let bytes=0,active=0
type Slice={offset:number,length:number}

class Spool {
  file?:FileHandle
  size=0
  readers=0
  done=false
  touched=Date.now()
  pages=new Map<number,Slice>()
  private listeners=new Set<()=>void>()
  constructor(readonly source:string){}
  wake(){
    for(const resolve of this.listeners)resolve()
    this.listeners.clear()
  }
  async generate(mime:string){
    active++
    try{
      const path=join(tmpdir(),'mediachat-pages-'+uuid())
      this.file=await open(path,'wx+',0o600)
      // The OS releases the storage on close, including after a process crash.
      await unlink(path)
      const input=Bun.file(this.source)
      check(input.size<=STICKER_MAX_BYTES,'Слишком большой стикер.',413)
      const valid=await generateStickerPages(await input.bytes(),mime,async page=>{
        const first=page.readUInt16BE(12)
        const offset=this.size
        while(bytes+page.length>maxBytes&&evictOne()){}
        check(bytes+page.length<=maxBytes,'Кеш стикеров заполнен.',503)
        bytes+=page.length
        this.size+=page.length
        let written=0
        while(written<page.length){
          const result=await this.file!.write(page,written,page.length-written,offset+written)
          if(!result.bytesWritten)throw new Error('Empty page write')
          written+=result.bytesWritten
        }
        this.pages.set(first,{offset,length:page.length})
        this.wake()
      })
      if(!valid)throw new Error('Invalid sticker')
    }catch{
      this.failed=true
    }finally{
      active--
      this.done=true
      this.wake()
      if(this.failed&&!this.readers)this.dispose()
    }
  }
  failed=false
  async read(first:number){
    this.readers++
    try{
      while(!this.done&&!this.pages.has(first))await new Promise<void>(resolve=>this.listeners.add(resolve))
      check(!this.failed&&this.file,'Не удалось подготовить кадры стикера.',422)
      const slice=this.pages.get(first)
      check(slice,'Часть анимации не найдена.',404)
      const data=new Uint8Array(slice.length)
      let n=0
      while(n<data.length){
        const {bytesRead}=await this.file.read(data,n,data.length-n,slice.offset+n)
        check(bytesRead,'Не удалось прочитать кадры.',500)
        n+=bytesRead
      }
      return data
    }finally{
      this.readers--
      this.touched=Date.now()
      if(this.failed&&!this.readers)this.dispose()
    }
  }
  dispose(){
    if(!this.done||this.readers||!spools.delete(this.source))return
    bytes-=this.size
    void this.file?.close().catch(()=>{})
  }
}

function evictOne(){
  const oldest=[...spools.values()].filter(s=>s.done&&!s.readers).sort((a,b)=>a.touched-b.touched)[0]
  oldest?.dispose()
  return !!oldest
}
setInterval(()=>{
  for(const spool of spools.values())if(Date.now()-spool.touched>120_000)spool.dispose()
},30_000).unref()

export async function stickerPage(source:string,mime:string,first:number){
  let spool=spools.get(source)
  if(!spool){
    if(active>=2||spools.size>=32&&!evictOne())throw new Problem(503,'Обработка стикеров занята.')
    spool=new Spool(source)
    spools.set(source,spool)
    void spool.generate(mime)
  }
  return spool.read(first)
}
