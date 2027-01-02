import {createHash} from 'node:crypto'
import {open,type FileHandle} from 'node:fs/promises'
import {setImmediate} from 'node:timers/promises'
import {promisify} from 'node:util'
import {createInflateRaw,deflateRaw,gunzipSync,inflateRaw,inflateRawSync} from 'node:zlib'
import {Problem,check} from './core'

export type ArchiveLimits={
  maxArchiveBytes:number
  maxFileBytes:number
  maxUncompressedBytes:number
  maxEntries:number
}

export type ExtractedFile={
  size:number
  sha256:string
  sha512:string
}

export type ArchiveFile={
  size:number
  duplicate?:boolean
  bytes():Promise<Uint8Array>
  text():Promise<string>
  extractTo?(destPath:string,limit:number):Promise<ExtractedFile>
}

export type ZipWriteEntry={
  name:string
  file:ArchiveFile
}

export type ZipWriteLimits={
  maxEntries:number
  maxUncompressedBytes:number
}

const EOCD_SIG=0x06054b50
const CD_SIG=0x02014b50
const LFH_SIG=0x04034b50
const MAX_COMMENT=65535
const MAX_JAR_DIRECTORY=16*1024**2
const MAX_ARCHIVE_DIRECTORY=64*1024**2
const LEGACY_TAR_MAX_BYTES=512*1024*1024
const STREAM_CHUNK_SIZE=256*1024
const DIRECT_EXTRACT_MAX=2*1024*1024
const RESERVED_ROOTS=new Set(['mods','config','defaultconfigs','kubejs','tacz','resourcepacks','shaderpacks','overrides','client-overrides'])
const utf8=new TextDecoder('utf-8')
const utf8Enc=new TextEncoder()
const inflateZipEntry=promisify(inflateRaw)
const deflateZipEntry=promisify(deflateRaw)

function normalizeEntryName(raw:string){
  check(!raw.includes('\0'),'Недопустимое имя файла в архиве.',400)
  let name=raw.replaceAll('\\','/')
  while(name.startsWith('./'))name=name.slice(2)
  return name
}

function isMacJunk(name:string){
  return name==='__MACOSX'||name.startsWith('__MACOSX/')
}

function stripSingleTopFolder(entries:Array<{name:string,file:ArchiveFile}>):Map<string,ArchiveFile>{
  const kept=entries.filter(entry=>!isMacJunk(entry.name))
  let prefix:string|null=null
  let canStrip=kept.length>0
  for(const entry of kept){
    const slash=entry.name.indexOf('/')
    if(slash<=0){canStrip=false;break}
    const top=entry.name.slice(0,slash)
    if(top==='.'||top==='..'||RESERVED_ROOTS.has(top.toLowerCase())){canStrip=false;break}
    if(prefix===null)prefix=top
    else if(prefix!==top){canStrip=false;break}
  }
  const map=new Map<string,ArchiveFile>()
  const cut=canStrip&&prefix?prefix.length+1:0
  for(const entry of kept){
    const name=cut?entry.name.slice(cut):entry.name
    if(!name||name.endsWith('/'))continue
    if(map.has(name))entry.file.duplicate=true
    map.set(name,entry.file)
  }
  return map
}

function isZip(data:Uint8Array){
  if(data.byteLength<22)return false
  if(data[0]===0x50&&data[1]===0x4b&&((data[2]===0x03&&data[3]===0x04)||(data[2]===0x05&&data[3]===0x06)||(data[2]===0x07&&data[3]===0x08)))return true
  return findEocd(data)>=0
}

function isZipMagic(data:Uint8Array){
  return data.byteLength>=4&&data[0]===0x50&&data[1]===0x4b&&((data[2]===0x03&&data[3]===0x04)||(data[2]===0x05&&data[3]===0x06)||(data[2]===0x07&&data[3]===0x08))
}

function isGzip(data:Uint8Array){
  return data.byteLength>=2&&data[0]===0x1f&&data[1]===0x8b
}

function isTar(data:Uint8Array){
  if(data.byteLength<512)return false
  return data[257]===0x75&&data[258]===0x73&&data[259]===0x74&&data[260]===0x61&&data[261]===0x72
}

function findEocd(data:Uint8Array){
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength)
  const minOffset=Math.max(0,data.byteLength-22-MAX_COMMENT)
  for(let offset=data.byteLength-22;offset>=minOffset;offset--){
    if(view.getUint32(offset,true)!==EOCD_SIG)continue
    const commentLength=view.getUint16(offset+20,true)
    if(offset+22+commentLength===data.byteLength)return offset
  }
  return -1
}

function zipDirectory(tail:Uint8Array,tailOffset:number){
  const eocdOffset=findEocd(tail)
  check(eocdOffset>=0,'Поврежденный ZIP-архив (не найден каталог).',400)
  const view=new DataView(tail.buffer,tail.byteOffset,tail.byteLength)
  const diskNo=view.getUint16(eocdOffset+4,true)
  const cdDisk=view.getUint16(eocdOffset+6,true)
  const diskEntries=view.getUint16(eocdOffset+8,true)
  const totalEntries=view.getUint16(eocdOffset+10,true)
  const cdSize=view.getUint32(eocdOffset+12,true)
  const cdOffset=view.getUint32(eocdOffset+16,true)
  check(diskNo===0&&cdDisk===0&&diskEntries===totalEntries,'Многотомные ZIP-архивы не поддерживаются.',400)
  check(totalEntries!==0xffff&&cdSize!==0xffffffff&&cdOffset!==0xffffffff,'ZIP64-архивы превышают поддерживаемые лимиты.',413)
  check(cdOffset+cdSize<=tailOffset+eocdOffset,'Поврежденный каталог ZIP-архива.',400)
  return {cdOffset,cdSize,totalEntries}
}

function* zipEntries(directory:Uint8Array,totalEntries:number,complete=false){
  const view=new DataView(directory.buffer,directory.byteOffset,directory.byteLength)
  const cdEnd=directory.byteLength
  let cursor=0

  for(let index=0;index<totalEntries;index++){
    check(cursor+46<=cdEnd,'Поврежденная запись каталога ZIP.',400)
    check(view.getUint32(cursor,true)===CD_SIG,'Некорректная подпись записи каталога ZIP.',400)
    const versionMadeBy=view.getUint16(cursor+4,true)
    const flags=view.getUint16(cursor+8,true)
    const method=view.getUint16(cursor+10,true)
    const crc32=view.getUint32(cursor+16,true)
    const compressedSize=view.getUint32(cursor+20,true)
    const uncompressedSize=view.getUint32(cursor+24,true)
    const nameLen=view.getUint16(cursor+28,true)
    const extraLen=view.getUint16(cursor+30,true)
    const commentLen=view.getUint16(cursor+32,true)
    const diskStart=view.getUint16(cursor+34,true)
    const externalAttr=view.getUint32(cursor+38,true)
    const localHeaderOffset=view.getUint32(cursor+42,true)

    check(cursor+46+nameLen+extraLen+commentLen<=cdEnd,'Поврежденные метаданные записи ZIP.',400)
    check(diskStart===0,'Многотомные ZIP-архивы не поддерживаются.',400)
    check(compressedSize!==0xffffffff&&uncompressedSize!==0xffffffff&&localHeaderOffset!==0xffffffff,'ZIP64-записи превышают поддерживаемые лимиты.',413)
    check((flags&1)===0,'Зашифрованные ZIP-архивы не поддерживаются.',400)

    const rawName=utf8.decode(directory.subarray(cursor+46,cursor+46+nameLen))
    cursor+=46+nameLen+extraLen+commentLen
    const symlink=(versionMadeBy>>8)===3&&((externalAttr>>>16)&0xf000)===0xa000
    yield {rawName,symlink,flags,method,crc32,compressedSize,uncompressedSize,localHeaderOffset}
  }
  if(complete)check(cursor===cdEnd,'Размер каталога JAR не совпадает с количеством записей.',400)
}

function readZip(data:Uint8Array,limits:ArchiveLimits):Map<string,ArchiveFile>{
  const {cdOffset,cdSize,totalEntries}=zipDirectory(data,0)
  check(totalEntries<=limits.maxEntries,'В архиве слишком много файлов.',413)
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength)
  let declaredTotal=0
  let extractedTotal=0
  const parsed:Array<{name:string,file:ArchiveFile}>=[]

  for(const entry of zipEntries(data.subarray(cdOffset,cdOffset+cdSize),totalEntries)){
    const {rawName,symlink,method,crc32,compressedSize,uncompressedSize,localHeaderOffset}=entry
    const name=normalizeEntryName(rawName)
    if(!name||name.endsWith('/')||symlink)continue

    check(uncompressedSize<=limits.maxFileBytes,'Файл архива превышает лимит.',413)
    declaredTotal+=uncompressedSize
    check(declaredTotal<=limits.maxUncompressedBytes,'Распакованный архив больше лимита.',413)

    check(localHeaderOffset+30<=cdOffset,'Поврежденное смещение файла в ZIP.',400)
    check(view.getUint32(localHeaderOffset,true)===LFH_SIG,'Некорректный заголовок файла в ZIP.',400)
    const localNameLen=view.getUint16(localHeaderOffset+26,true)
    const localExtraLen=view.getUint16(localHeaderOffset+28,true)
    const dataStart=localHeaderOffset+30+localNameLen+localExtraLen
    const dataEnd=dataStart+compressedSize
    check(dataEnd<=cdOffset,'Данные файла выходят за границы ZIP.',400)

    let cached:Promise<Uint8Array>|null=null
    const readBytes=():Promise<Uint8Array>=>{
      if(cached)return cached
      cached=(async()=>{
        check(method===0||method===8,'Неподдерживаемый метод сжатия ZIP.',400)
        const remaining=limits.maxUncompressedBytes-extractedTotal
        const allowed=Math.min(limits.maxFileBytes,remaining)
        check(uncompressedSize<=allowed,'Распакованный архив больше лимита.',413)
        const compressed=data.subarray(dataStart,dataEnd)
        let out:Uint8Array
        if(method===0){
          check(compressed.byteLength===uncompressedSize,'Некорректный размер файла в ZIP.',400)
          out=compressed.slice()
        }else{
          try{
            const maxOut=Math.max(1,Math.min(allowed,uncompressedSize))
            const inflated=inflateRawSync(compressed,{maxOutputLength:maxOut})
            out=new Uint8Array(inflated.buffer,inflated.byteOffset,inflated.byteLength)
          }catch(error){
            const code=(error as {code?:string})?.code
            if(code==='ERR_BUFFER_TOO_LARGE')throw new Problem(413,'Файл архива превышает лимит после распаковки.')
            throw new Problem(400,'Не удалось распаковать файл из ZIP.')
          }
        }
        check(out.byteLength===uncompressedSize,'Размер распакованного файла ZIP не совпадает.',400)
        check((Bun.hash.crc32(out)>>>0)===crc32,'Контрольная сумма CRC32 файла ZIP не совпадает.',400)
        extractedTotal+=out.byteLength
        check(extractedTotal<=limits.maxUncompressedBytes,'Распакованный архив больше лимита.',413)
        return out
      })()
      return cached
    }

    parsed.push({
      name,
      file:{
        size:uncompressedSize,
        bytes:readBytes,
        async text(){return utf8.decode(await readBytes())},
      },
    })
  }

  return stripSingleTopFolder(parsed)
}

async function readExact(handle:FileHandle,position:number,length:number):Promise<Uint8Array>{
  const buf=new Uint8Array(length)
  let offset=0
  while(offset<length){
    const {bytesRead}=await handle.read(buf,offset,length-offset,position+offset)
    check(bytesRead>0,'Усеченный архив ZIP.',400)
    offset+=bytesRead
  }
  return buf
}

async function writeAll(handle:FileHandle,data:Uint8Array){
  let offset=0
  while(offset<data.byteLength){
    const {bytesWritten}=await handle.write(data,offset,data.byteLength-offset)
    check(bytesWritten>0,'Не удалось записать временный файл.',500)
    offset+=bytesWritten
  }
}

async function streamExtractZipEntry(
  handle:FileHandle,
  dataStart:number,
  compressedSize:number,
  uncompressedSize:number,
  method:number,
  expectedCrc32:number,
  destPath:string,
  allowedBytes:number,
):Promise<ExtractedFile>{
  const outHandle=await open(destPath,'wx')
  const sha256=createHash('sha256')
  const sha512=createHash('sha512')
  let crc=0
  let written=0

  const consumeChunk=async(chunk:Uint8Array)=>{
    if(!chunk.byteLength)return
    written+=chunk.byteLength
    if(written>allowedBytes||written>uncompressedSize){
      throw new Problem(413,'Файл архива превышает лимит после распаковки.')
    }
    crc=Bun.hash.crc32(chunk,crc)>>>0
    sha256.update(chunk)
    sha512.update(chunk)
    await writeAll(outHandle,chunk)
  }

  try{
    if(method===0){
      check(compressedSize===uncompressedSize,'Некорректный размер файла в ZIP.',400)
      const buf=new Uint8Array(Math.min(STREAM_CHUNK_SIZE,Math.max(1,compressedSize)))
      let remaining=compressedSize
      let pos=dataStart
      while(remaining>0){
        const want=Math.min(buf.byteLength,remaining)
        const {bytesRead}=await handle.read(buf,0,want,pos)
        check(bytesRead>0,'Усеченный архив ZIP.',400)
        await consumeChunk(buf.subarray(0,bytesRead))
        pos+=bytesRead
        remaining-=bytesRead
      }
    }else if(method===8){
      await new Promise<void>((resolve,reject)=>{
        const inflater=createInflateRaw({chunkSize:STREAM_CHUNK_SIZE})
        let settled=false
        let chain:Promise<void>=Promise.resolve()
        const fail=(err:unknown)=>{
          if(settled)return
          settled=true
          inflater.destroy()
          reject(err)
        }
        inflater.on('data',(chunk:Buffer)=>{
          if(settled)return
          inflater.pause()
          chain=chain.then(async()=>{
            if(settled)return
            await consumeChunk(chunk)
            if(!settled)inflater.resume()
          }).catch(fail)
        })
        inflater.on('error',()=>{
          fail(new Problem(400,'Не удалось распаковать файл из ZIP.'))
        })
        inflater.on('end',()=>{
          if(settled)return
          chain.then(()=>{
            if(!settled){settled=true;resolve()}
          }).catch(fail)
        })
        ;(async()=>{
          const buf=new Uint8Array(Math.min(STREAM_CHUNK_SIZE,Math.max(1,compressedSize)))
          let remaining=compressedSize
          let pos=dataStart
          while(remaining>0&&!settled){
            const want=Math.min(buf.byteLength,remaining)
            const {bytesRead}=await handle.read(buf,0,want,pos)
            check(bytesRead>0,'Усеченный архив ZIP.',400)
            const copy=buf.slice(0,bytesRead)
            if(!inflater.write(copy)){
              await new Promise<void>(r=>{
                const done=()=>{inflater.off('close',done);inflater.off('error',done);r()}
                inflater.once('drain',done)
                inflater.once('close',done)
                inflater.once('error',done)
              })
            }
            pos+=bytesRead
            remaining-=bytesRead
          }
          if(!settled)inflater.end()
        })().catch(fail)
      })
    }else{
      throw new Problem(400,'Неподдерживаемый метод сжатия ZIP.')
    }
    check(written===uncompressedSize,'Размер распакованного файла ZIP не совпадает.',400)
    check((crc>>>0)===expectedCrc32,'Контрольная сумма CRC32 файла ZIP не совпадает.',400)
    return {size:written,sha256:sha256.digest('hex'),sha512:sha512.digest('hex')}
  }finally{
    await outHandle.close()
  }
}

async function readZipFileEntries(handle:FileHandle,fileSize:number,limits:ArchiveLimits):Promise<Map<string,ArchiveFile>>{
  const tailOffset=Math.max(0,fileSize-22-MAX_COMMENT)
  const tail=await readExact(handle,tailOffset,fileSize-tailOffset)
  const {cdOffset,cdSize,totalEntries}=zipDirectory(tail,tailOffset)
  check(totalEntries<=limits.maxEntries,'В архиве слишком много файлов.',413)
  check(cdSize<=MAX_ARCHIVE_DIRECTORY,'Каталог архива превышает лимит.',413)
  const directory=cdOffset>=tailOffset
    ?tail.subarray(cdOffset-tailOffset,cdOffset-tailOffset+cdSize)
    :await readExact(handle,cdOffset,cdSize)

  let declaredTotal=0
  let extractedTotal=0
  const countedEntries=new Set<number>()
  const parsed:Array<{name:string,file:ArchiveFile}>=[]
  let index=0

  for(const entry of zipEntries(directory,totalEntries)){
    if(++index%2048===0)await setImmediate()
    const entryIndex=index
    const {rawName,symlink,method,crc32,compressedSize,uncompressedSize,localHeaderOffset}=entry
    const name=normalizeEntryName(rawName)
    if(!name||name.endsWith('/')||symlink)continue

    check(uncompressedSize<=limits.maxFileBytes,'Файл архива превышает лимит.',413)
    declaredTotal+=uncompressedSize
    check(declaredTotal<=limits.maxUncompressedBytes,'Распакованный архив больше лимита.',413)
    check(localHeaderOffset+30<=cdOffset,'Поврежденное смещение файла в ZIP.',400)

    const resolveDataSpan=async()=>{
      const header=await readExact(handle,localHeaderOffset,30)
      const local=new DataView(header.buffer,header.byteOffset,header.byteLength)
      check(local.getUint32(0,true)===LFH_SIG,'Некорректный заголовок файла в ZIP.',400)
      const localNameLen=local.getUint16(26,true)
      const localExtraLen=local.getUint16(28,true)
      const dataStart=localHeaderOffset+30+localNameLen+localExtraLen
      const dataEnd=dataStart+compressedSize
      check(dataEnd<=cdOffset,'Данные файла выходят за границы ZIP.',400)
      return dataStart
    }

    const accountExtracted=(bytes:number)=>{
      if(countedEntries.has(entryIndex))return
      countedEntries.add(entryIndex)
      extractedTotal+=bytes
      check(extractedTotal<=limits.maxUncompressedBytes,'Распакованный архив больше лимита.',413)
    }

    const allowedForEntry=()=>{
      const remaining=countedEntries.has(entryIndex)
        ?limits.maxUncompressedBytes
        :limits.maxUncompressedBytes-extractedTotal
      return Math.min(limits.maxFileBytes,remaining)
    }

    const readBytes=async():Promise<Uint8Array>=>{
      check(method===0||method===8,'Неподдерживаемый метод сжатия ZIP.',400)
      const allowed=allowedForEntry()
      check(uncompressedSize<=allowed,'Распакованный архив больше лимита.',413)
      const dataStart=await resolveDataSpan()
      const compressed=await readExact(handle,dataStart,compressedSize)
      let out:Uint8Array
      if(method===0){
        check(compressed.byteLength===uncompressedSize,'Некорректный размер файла в ZIP.',400)
        out=compressed
      }else{
        try{
          const maxOut=Math.max(1,Math.min(allowed,uncompressedSize))
          const inflated=await inflateZipEntry(compressed,{maxOutputLength:maxOut})
          out=new Uint8Array(inflated.buffer,inflated.byteOffset,inflated.byteLength)
        }catch(error){
          const code=(error as {code?:string})?.code
          if(code==='ERR_BUFFER_TOO_LARGE')throw new Problem(413,'Файл архива превышает лимит после распаковки.')
          throw new Problem(400,'Не удалось распаковать файл из ZIP.')
        }
      }
      check(out.byteLength===uncompressedSize,'Размер распакованного файла ZIP не совпадает.',400)
      check((Bun.hash.crc32(out)>>>0)===crc32,'Контрольная сумма CRC32 файла ZIP не совпадает.',400)
      accountExtracted(out.byteLength)
      return out
    }

    const extractTo=async(destPath:string,limit:number):Promise<ExtractedFile>=>{
      check(method===0||method===8,'Неподдерживаемый метод сжатия ZIP.',400)
      const allowed=Math.min(limit,allowedForEntry())
      check(uncompressedSize<=allowed,'Распакованный архив больше лимита.',413)
      if(uncompressedSize<=DIRECT_EXTRACT_MAX&&compressedSize<=DIRECT_EXTRACT_MAX){
        const bytes=await readBytes()
        const outHandle=await open(destPath,'wx')
        try{await writeAll(outHandle,bytes)}finally{await outHandle.close()}
        return {
          size:bytes.byteLength,
          sha256:createHash('sha256').update(bytes).digest('hex'),
          sha512:createHash('sha512').update(bytes).digest('hex'),
        }
      }
      const dataStart=await resolveDataSpan()
      const result=await streamExtractZipEntry(handle,dataStart,compressedSize,uncompressedSize,method,crc32,destPath,allowed)
      accountExtracted(result.size)
      return result
    }

    parsed.push({
      name,
      file:{
        size:uncompressedSize,
        bytes:readBytes,
        async text(){return utf8.decode(await readBytes())},
        extractTo,
      },
    })
  }

  return stripSingleTopFolder(parsed)
}

export async function withArchiveFile<T>(
  filePath:string,
  limits:ArchiveLimits,
  run:(files:Map<string,ArchiveFile>)=>Promise<T>,
):Promise<T>{
  const handle=await open(filePath,'r')
  try{
    const stat=await handle.stat()
    check(stat.isFile()&&stat.size>0&&stat.size<=limits.maxArchiveBytes,'Нужен ZIP или mrpack в пределах допустимого размера.',413)
    const probeLen=Math.min(512,stat.size)
    const probe=await readExact(handle,0,probeLen)
    let isArchiveZip=isZipMagic(probe)
    if(!isArchiveZip&&stat.size>=22){
      const tailOffset=Math.max(0,stat.size-22-MAX_COMMENT)
      const tail=await readExact(handle,tailOffset,stat.size-tailOffset)
      isArchiveZip=findEocd(tail)>=0
    }
    if(isArchiveZip){
      const files=await readZipFileEntries(handle,stat.size,limits)
      return await run(files)
    }
    check(stat.size<=LEGACY_TAR_MAX_BYTES,'Архивы TAR/GZIP больше 512 МиБ не поддерживаются.',413)
    const data=await readExact(handle,0,stat.size)
    await handle.close()
    const files=await readArchiveFiles(data,limits)
    return await run(files)
  }finally{
    await handle.close().catch(()=>{})
  }
}

export async function writeZipToFile(
  entries:ZipWriteEntry[],
  destPath:string,
  limits:ZipWriteLimits,
):Promise<ExtractedFile>{
  check(entries.length>0&&entries.length<=limits.maxEntries,'В ресурс-паке слишком много файлов.',413)
  check(entries.length<0xffff,'В ресурс-паке слишком много записей для формата ZIP.',413)
  const sorted=[...entries].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
  const outHandle=await open(destPath,'wx')
  const sha256=createHash('sha256')
  const sha512=createHash('sha512')
  let offset=0
  let totalUncompressed=0
  const cdChunks:Uint8Array[]=[]
  let cdSize=0

  const emit=async(buf:Uint8Array)=>{
    sha256.update(buf)
    sha512.update(buf)
    await writeAll(outHandle,buf)
    offset+=buf.byteLength
  }

  try{
    for(const entry of sorted){
      const raw=await entry.file.bytes()
      totalUncompressed+=raw.byteLength
      check(totalUncompressed<=limits.maxUncompressedBytes,'Ресурс-пак превышает лимит размера.',413)
      const crc=Bun.hash.crc32(raw)>>>0
      const nameBytes=utf8Enc.encode(entry.name)
      const hasNonAscii=nameBytes.byteLength!==entry.name.length
      const flags=hasNonAscii?0x0800:0
      let method=0
      let payload=raw
      if(raw.byteLength>0){
        const deflated=await deflateZipEntry(raw)
        if(deflated.byteLength<raw.byteLength){
          method=8
          payload=new Uint8Array(deflated.buffer,deflated.byteOffset,deflated.byteLength)
        }
      }
      check(offset+30+nameBytes.byteLength+payload.byteLength<0xffffffff,'Ресурс-пак превышает лимит ZIP32.',413)
      const localOffset=offset
      const lfh=new Uint8Array(30)
      const lview=new DataView(lfh.buffer)
      lview.setUint32(0,LFH_SIG,true)
      lview.setUint16(4,20,true)
      lview.setUint16(6,flags,true)
      lview.setUint16(8,method,true)
      lview.setUint16(10,0,true)
      lview.setUint16(12,0x0021,true)
      lview.setUint32(14,crc,true)
      lview.setUint32(18,payload.byteLength,true)
      lview.setUint32(22,raw.byteLength,true)
      lview.setUint16(26,nameBytes.byteLength,true)
      lview.setUint16(28,0,true)
      await emit(lfh)
      await emit(nameBytes)
      if(payload.byteLength)await emit(payload)

      const cdh=new Uint8Array(46+nameBytes.byteLength)
      const cview=new DataView(cdh.buffer)
      cview.setUint32(0,CD_SIG,true)
      cview.setUint16(4,20,true)
      cview.setUint16(6,20,true)
      cview.setUint16(8,flags,true)
      cview.setUint16(10,method,true)
      cview.setUint16(12,0,true)
      cview.setUint16(14,0x0021,true)
      cview.setUint32(16,crc,true)
      cview.setUint32(20,payload.byteLength,true)
      cview.setUint32(24,raw.byteLength,true)
      cview.setUint16(28,nameBytes.byteLength,true)
      cview.setUint16(30,0,true)
      cview.setUint16(32,0,true)
      cview.setUint16(34,0,true)
      cview.setUint16(36,0,true)
      cview.setUint32(38,0,true)
      cview.setUint32(42,localOffset,true)
      cdh.set(nameBytes,46)
      cdChunks.push(cdh)
      cdSize+=cdh.byteLength
    }

    const cdOffset=offset
    check(cdOffset<0xffffffff&&cdSize<0xffffffff,'Ресурс-пак превышает лимит ZIP32.',413)
    for(const cdh of cdChunks)await emit(cdh)

    const eocd=new Uint8Array(22)
    const eview=new DataView(eocd.buffer)
    eview.setUint32(0,EOCD_SIG,true)
    eview.setUint16(4,0,true)
    eview.setUint16(6,0,true)
    eview.setUint16(8,sorted.length,true)
    eview.setUint16(10,sorted.length,true)
    eview.setUint32(12,cdSize,true)
    eview.setUint32(16,cdOffset,true)
    eview.setUint16(20,0,true)
    await emit(eocd)

    return {size:offset,sha256:sha256.digest('hex'),sha512:sha512.digest('hex')}
  }finally{
    await outHandle.close()
  }
}

type JarSource=Blob|Uint8Array
type JarEntry={size:number,bytes(limit:number):Promise<Uint8Array>}

async function zipRange(source:JarSource,start:number,end:number):Promise<Uint8Array>{
  const bytes=source instanceof Uint8Array?source.subarray(start,end):new Uint8Array(await source.slice(start,end).arrayBuffer())
  check(bytes.byteLength===end-start,'Усеченный JAR-архив.',400)
  return bytes
}

export async function readJarEntries(source:JarSource,include:(name:string)=>boolean):Promise<Map<string,JarEntry>>{
  const size=source instanceof Uint8Array?source.byteLength:source.size
  const tailOffset=Math.max(0,size-22-MAX_COMMENT)
  const tail=await zipRange(source,tailOffset,size)
  const {cdOffset,cdSize,totalEntries}=zipDirectory(tail,tailOffset)
  check(cdSize<=MAX_JAR_DIRECTORY,'Каталог JAR превышает лимит.',413)
  const directory=cdOffset>=tailOffset
    ?tail.subarray(cdOffset-tailOffset,cdOffset-tailOffset+cdSize)
    :await zipRange(source,cdOffset,cdOffset+cdSize)
  const result=new Map<string,JarEntry>()
  let index=0
  for(const entry of zipEntries(directory,totalEntries,true)){
    if(++index%2048===0)await setImmediate()
    const {rawName,symlink,flags,method,crc32,compressedSize,uncompressedSize,localHeaderOffset}=entry
    if(!include(rawName))continue
    check(!result.has(rawName),'Повторная запись JAR: '+rawName,400)
    result.set(rawName,{
      size:uncompressedSize,
      async bytes(limit){
        check(!symlink&&(method===0||method===8),'Неподдерживаемая запись JAR: '+rawName,400)
        check(uncompressedSize<=limit&&compressedSize<=limit,'Запись JAR превышает лимит: '+rawName,413)
        check(localHeaderOffset+30<=cdOffset,'Поврежденное смещение файла в JAR.',400)
        const header=await zipRange(source,localHeaderOffset,localHeaderOffset+30)
        const local=new DataView(header.buffer,header.byteOffset,header.byteLength)
        check(local.getUint32(0,true)===LFH_SIG&&local.getUint16(6,true)===flags&&local.getUint16(8,true)===method,'Некорректный заголовок файла в JAR.',400)
        const nameStart=localHeaderOffset+30,nameEnd=nameStart+local.getUint16(26,true)
        const dataStart=nameEnd+local.getUint16(28,true),dataEnd=dataStart+compressedSize
        check(dataEnd<=cdOffset,'Данные файла выходят за границы JAR.',400)
        check(utf8.decode(await zipRange(source,nameStart,nameEnd))===rawName,'Несовпадающие имена записи JAR.',400)
        const compressed=await zipRange(source,dataStart,dataEnd)
        const out=method===0?compressed:await inflateZipEntry(compressed,{maxOutputLength:Math.max(1,uncompressedSize)})
        check(out.byteLength===uncompressedSize,'Размер распакованного файла JAR не совпадает.',400)
        check((Bun.hash.crc32(out)>>>0)===crc32,'Контрольная сумма CRC32 файла JAR не совпадает.',400)
        return out
      },
    })
  }
  return result
}

function parseOctal(bytes:Uint8Array){
  let end=bytes.length
  while(end>0&&(bytes[end-1]===0||bytes[end-1]===0x20))end--
  let start=0
  while(start<end&&(bytes[start]===0||bytes[start]===0x20))start++
  if(start>=end)return 0
  let value=0
  for(let i=start;i<end;i++){
    const ch=bytes[i]
    check(ch>=0x30&&ch<=0x37,'Поврежденный заголовок TAR.',400)
    value=value*8+(ch-0x30)
  }
  return value
}

function validateTarBeforeExtract(data:Uint8Array,limits:ArchiveLimits){
  let offset=0
  let entries=0
  let total=0
  while(offset+512<=data.byteLength){
    const header=data.subarray(offset,offset+512)
    let allZero=true
    for(let i=0;i<512;i++){if(header[i]!==0){allZero=false;break}}
    if(allZero)break
    entries++
    check(entries<=limits.maxEntries,'В архиве слишком много файлов.',413)
    const size=parseOctal(header.subarray(124,136))
    const typeFlag=header[156]
    if(typeFlag===0||typeFlag===0x30){
      check(size<=limits.maxFileBytes,'Файл архива превышает лимит.',413)
      total+=size
      check(total<=limits.maxUncompressedBytes,'Распакованный архив больше лимита.',413)
    }
    const blocks=Math.ceil(size/512)
    const next=offset+512+blocks*512
    check(next<=data.byteLength,'Архив TAR усечен или поврежден.',400)
    offset=next
  }
}

async function readTar(data:Uint8Array,limits:ArchiveLimits):Promise<Map<string,ArchiveFile>>{
  validateTarBeforeExtract(data,limits)
  const archive=new Bun.Archive(data)
  const files=await archive.files()
  check(files.size<=limits.maxEntries,'В архиве слишком много файлов.',413)
  let total=0
  const parsed:Array<{name:string,file:ArchiveFile}>=[]
  for(const [rawName,file] of files){
    const name=normalizeEntryName(rawName)
    if(!name||name.endsWith('/'))continue
    check(file.size<=limits.maxFileBytes,'Файл архива превышает лимит.',413)
    total+=file.size
    check(total<=limits.maxUncompressedBytes,'Распакованный архив больше лимита.',413)
    parsed.push({
      name,
      file:{
        size:file.size,
        async bytes(){return new Uint8Array(await file.arrayBuffer())},
        async text(){return await file.text()},
      },
    })
  }
  return stripSingleTopFolder(parsed)
}

export async function readArchiveFiles(data:Uint8Array,limits:ArchiveLimits):Promise<Map<string,ArchiveFile>>{
  check(data.byteLength>0&&data.byteLength<=limits.maxArchiveBytes,'Нужен ZIP или mrpack в пределах допустимого размера.',413)
  if(isZip(data))return readZip(data,limits)
  if(isGzip(data)){
    let inflated:Uint8Array
    try{
      const buf=gunzipSync(data,{maxOutputLength:limits.maxUncompressedBytes})
      inflated=new Uint8Array(buf.buffer,buf.byteOffset,buf.byteLength)
    }catch(error){
      const code=(error as {code?:string})?.code
      if(code==='ERR_BUFFER_TOO_LARGE')throw new Problem(413,'Распакованный архив больше лимита.')
      throw new Problem(400,'Не удалось распаковать архив.')
    }
    check(isTar(inflated),'Неподдерживаемый формат архива. Нужен ZIP или mrpack.',400)
    return readTar(inflated,limits)
  }
  if(isTar(data))return readTar(data,limits)
  throw new Problem(400,'Неподдерживаемый формат архива. Нужен ZIP или mrpack.')
}
