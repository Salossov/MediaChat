import {existsSync,renameSync,statSync,unlinkSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

export const AVIF_VIDEO_VARIANT_VERSION='v1'
export const MAX_AVIF_VIDEO_SOURCE_BYTES=16*1024*1024
export const MAX_AVIF_VIDEO_FRAMES=120
export const MAX_AVIF_VIDEO_PIXELS=16_777_216
export const MAX_AVIF_VIDEO_SECONDS=30
export const MAX_AVIF_VIDEO_OUTPUT_BYTES=4*1024*1024

const MAX_PROBE_BYTES=1024*1024
const MAX_STDERR_BYTES=64*1024
const TOOL_TIMEOUT_MS=8_000
const FFMPEG_THREADS='2'
const MAX_INPUT_PIXELS_DECODE='262144'
const MAX_BMFF_BOXES=4096
const MAX_BMFF_DEPTH=16

const BMFF_CONTAINERS=new Set(['moov','trak','mdia','minf','dinf','stbl','edts','udta','iprp','ipco','grpl','tref'])
const BMFF_SKIP=new Set(['mdat','free','skip','uuid'])
const ALPHA_PIX_FMT_RE=/^(?:yuva|rgba|bgra|argb|abgr|gbra|ayuv|ya\d|graya)/i

export type AvifVideoRefusal='unsupported'|'static'|'alpha'
export type AvifVideoResult=
  |{status:'ok'}
  |{status:'refused';reason:AvifVideoRefusal}
  |{status:'error';code:413|422|503;message:string}

type ProbeStream={
  index?:number
  codec_name?:string
  width?:number
  height?:number
  nb_frames?:string
  pix_fmt?:string
  duration?:string
  disposition?:{default?:number}
  tags?:{title?:string;alpha_mode?:string}
}
type ProbePacket={stream_index?:number;duration_time?:string;pkt_duration_time?:string}
type ProbeResult={
  streams?:ProbeStream[]
  packets?:ProbePacket[]
  format?:{duration?:string}
}

function readAscii(bytes:Uint8Array,start:number,end:number){
  let out=''
  for(let i=start;i<end&&i<bytes.length;i++)out+=String.fromCharCode(bytes[i])
  return out
}

function readUint32(bytes:Uint8Array,offset:number){
  return ((bytes[offset]<<24)|(bytes[offset+1]<<16)|(bytes[offset+2]<<8)|bytes[offset+3])>>>0
}

function readUint64(bytes:Uint8Array,offset:number):number|null{
  const hi=readUint32(bytes,offset)
  const lo=readUint32(bytes,offset+4)
  if(hi>0x1fffff)return null
  return hi*0x1_0000_0000+lo
}

export function inspectAvifContainer(bytes:Uint8Array):{isAvif:boolean;isAvis:boolean}{
  if(bytes.byteLength<16||readAscii(bytes,4,8)!=='ftyp')return {isAvif:false,isAvis:false}
  const rawSize=readUint32(bytes,0)
  let headerOffset=16
  let boxEnd=bytes.byteLength
  if(rawSize===1){
    if(bytes.byteLength<24)return {isAvif:false,isAvis:false}
    const ext=readUint64(bytes,8)
    if(ext===null||ext<24)return {isAvif:false,isAvis:false}
    boxEnd=Math.min(bytes.byteLength,ext,128)
    headerOffset=24
  }else if(rawSize===0){
    boxEnd=Math.min(bytes.byteLength,128)
  }else if(rawSize>=16){
    boxEnd=Math.min(bytes.byteLength,rawSize,128)
  }else{
    return {isAvif:false,isAvis:false}
  }
  let isAvif=false
  let isAvis=false
  const major=readAscii(bytes,8,12).toLowerCase()
  if(major==='avis'){isAvif=true;isAvis=true}
  else if(major==='avif'){isAvif=true}
  for(let offset=headerOffset;offset+4<=boxEnd;offset+=4){
    const brand=readAscii(bytes,offset,offset+4).toLowerCase()
    if(brand==='avis'){isAvif=true;isAvis=true}
    else if(brand==='avif'){isAvif=true}
  }
  return {isAvif,isAvis}
}

export function hasIsoBmffAlphaMarker(bytes:Uint8Array):boolean{
  const stack:Array<{start:number;end:number;depth:number;parent:string}>=[
    {start:0,end:bytes.byteLength,depth:0,parent:''},
  ]
  let visited=0
  while(stack.length>0&&visited<MAX_BMFF_BOXES){
    const frame=stack.pop()!
    if(frame.depth>MAX_BMFF_DEPTH)continue
    let offset=frame.start
    while(offset+8<=frame.end&&visited<MAX_BMFF_BOXES){
      visited++
      const rawSize=readUint32(bytes,offset)
      const type=readAscii(bytes,offset+4,offset+8)
      let headerSize=8
      let boxSize=rawSize
      if(rawSize===1){
        if(offset+16>frame.end)break
        const ext=readUint64(bytes,offset+8)
        if(ext===null||ext<16)break
        boxSize=ext
        headerSize=16
      }else if(rawSize===0){
        boxSize=frame.end-offset
      }else if(rawSize<8){
        break
      }
      const boxEnd=offset+boxSize
      if(boxEnd>frame.end||boxEnd<=offset)break
      const payloadStart=offset+headerSize
      if(frame.parent==='tref'&&type==='auxl')return true
      if(type==='auxC'&&payloadStart+4<boxEnd){
        const typeStart=payloadStart+4
        const typeEnd=Math.min(boxEnd,typeStart+256)
        let nul=typeStart
        while(nul<typeEnd&&bytes[nul]!==0)nul++
        const auxType=readAscii(bytes,typeStart,nul).toLowerCase()
        if(auxType==='urn:mpeg:mpegb:cicp:systems:auxiliary:alpha'
          ||auxType==='urn:mpeg:hevc:2015:auxid:1'
          ||auxType.includes(':auxiliary:alpha')){
          return true
        }
      }else if(!BMFF_SKIP.has(type)){
        if(type==='meta'&&payloadStart+4<=boxEnd){
          stack.push({start:payloadStart+4,end:boxEnd,depth:frame.depth+1,parent:type})
        }else if(BMFF_CONTAINERS.has(type)){
          stack.push({start:payloadStart,end:boxEnd,depth:frame.depth+1,parent:type})
        }
      }
      offset=boxEnd
    }
  }
  return false
}

async function readBoundedStream(stream:ReadableStream<Uint8Array>,limit:number,kill:()=>void){
  const reader=stream.getReader(),parts:Uint8Array[]=[]
  let total=0
  try{
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(total+value.byteLength>limit){kill();return null}
      parts.push(value);total+=value.byteLength
    }
  }finally{reader.releaseLock()}
  const merged=new Uint8Array(total)
  let offset=0
  for(const part of parts){merged.set(part,offset);offset+=part.byteLength}
  return merged
}

async function probeAvif(bytes:Uint8Array):Promise<ProbeResult|null>{
  const ffprobe=Bun.which('ffprobe')
  if(!ffprobe)return null
  const child=Bun.spawn([
    ffprobe,'-v','error','-protocol_whitelist','pipe','-f','mov','-select_streams','v',
    '-show_entries','stream=index,codec_name,width,height,nb_frames,pix_fmt,duration:stream_disposition=default:stream_tags=title,alpha_mode:format=duration:packet=stream_index,duration_time',
    '-of','json','pipe:0',
  ],{stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  const timeout=setTimeout(()=>child.kill(),TOOL_TIMEOUT_MS)
  try{
    const stdout=readBoundedStream(child.stdout,MAX_PROBE_BYTES,()=>child.kill())
    const stderr=readBoundedStream(child.stderr,MAX_STDERR_BYTES,()=>child.kill())
    try{child.stdin.write(bytes);child.stdin.end()}catch{child.kill()}
    const code=await child.exited
    const [out]=await Promise.all([stdout,stderr])
    if(code!==0||out===null)return null
    return JSON.parse(new TextDecoder().decode(out)) as ProbeResult
  }catch{
    child.kill()
    return null
  }finally{clearTimeout(timeout)}
}

function streamSignalsAlpha(stream:ProbeStream,totalAv1Streams:number){
  const pixFmt=(stream.pix_fmt??'').toLowerCase()
  if(ALPHA_PIX_FMT_RE.test(pixFmt))return true
  if(stream.tags?.alpha_mode==='1')return true
  if((stream.tags?.title??'').trim().toLowerCase()==='alpha')return true
  if((pixFmt==='gray'||pixFmt==='gray8'||pixFmt==='gray16le'||pixFmt==='gray16be')
    &&(stream.disposition?.default===0||totalAv1Streams>1)){
    return true
  }
  return false
}

function removeFileQuiet(path:string){
  try{if(existsSync(path))unlinkSync(path)}catch{}
}

function evenCappedDim(source:number,scale:number,cap:number){
  const scaled=Math.floor((source*scale)/2)*2
  return Math.max(2,Math.min(cap,scaled))
}

export async function verifyWebmOutput(
  filePath:string,
  expectedFrames:number,
  expectedWidth:number,
  expectedHeight:number,
  maxBytes=MAX_AVIF_VIDEO_OUTPUT_BYTES,
):Promise<{ok:true;size:number;frames:number;duration:number;bitRate:number}|{ok:false;reason:string}>{
  const outStat=statSync(filePath,{throwIfNoEntry:false})
  if(!outStat||!outStat.isFile()||outStat.size<=0||outStat.size>maxBytes){
    return {ok:false,reason:'Итоговое видео AVIF превышает допустимый размер.'}
  }
  const ffprobe=Bun.which('ffprobe')
  if(!ffprobe)return {ok:false,reason:'Не удалось проверить итоговое видео AVIF.'}
  const child=Bun.spawn([
    ffprobe,'-v','error','-count_packets',
    '-show_entries','stream=codec_type,codec_name,pix_fmt,width,height,nb_read_packets:format=format_name,nb_streams,duration,size,bit_rate',
    '-of','json',filePath,
  ],{stdin:'ignore',stdout:'pipe',stderr:'pipe'})
  const timeout=setTimeout(()=>child.kill(),TOOL_TIMEOUT_MS)
  try{
    const stdout=readBoundedStream(child.stdout,MAX_PROBE_BYTES,()=>child.kill())
    const stderr=readBoundedStream(child.stderr,MAX_STDERR_BYTES,()=>child.kill())
    const code=await child.exited
    const [out]=await Promise.all([stdout,stderr])
    if(code!==0||out===null)return {ok:false,reason:'Не удалось проверить итоговое видео AVIF.'}
    const parsed=JSON.parse(new TextDecoder().decode(out)) as {
      format?:{format_name?:string;nb_streams?:number;duration?:string;bit_rate?:string}
      streams?:Array<{codec_type?:string;codec_name?:string;pix_fmt?:string;width?:number;height?:number;nb_read_packets?:string}>
    }
    const formatName=(parsed.format?.format_name??'').toLowerCase()
    const streams=parsed.streams??[]
    if(!formatName.includes('webm')||parsed.format?.nb_streams!==1||streams.length!==1){
      return {ok:false,reason:'Некорректная структура итогового видео AVIF.'}
    }
    const st=streams[0]
    const readPackets=Number(st.nb_read_packets??0)
    const duration=Number(parsed.format?.duration??0)
    const bitRate=Number(parsed.format?.bit_rate??0)
    if(st.codec_type!=='video'||st.codec_name!=='vp9'||st.pix_fmt!=='yuv420p'
      ||st.width!==expectedWidth||st.height!==expectedHeight){
      return {ok:false,reason:'Некорректный формат итогового видео AVIF.'}
    }
    if(!Number.isInteger(readPackets)||readPackets!==expectedFrames){
      return {ok:false,reason:'Итоговое видео AVIF было усечено.'}
    }
    if(!Number.isFinite(duration)||duration<=0){
      return {ok:false,reason:'Не удалось подтвердить длительность итогового видео AVIF.'}
    }
    return {ok:true,size:outStat.size,frames:readPackets,duration,bitRate:Number.isFinite(bitRate)?bitRate:0}
  }catch{
    child.kill()
    return {ok:false,reason:'Не удалось проверить итоговое видео AVIF.'}
  }finally{clearTimeout(timeout)}
}

export async function transcodeAvifToWebmVideo(
  sourcePath:string,
  targetPath:string,
  kind:'sticker'|'emoji',
):Promise<AvifVideoResult>{
  const sourceStat=statSync(sourcePath,{throwIfNoEntry:false})
  if(!sourceStat||!sourceStat.isFile()||sourceStat.size<=0){
    return {status:'error',code:422,message:'Файл элемента недоступен.'}
  }
  if(sourceStat.size>MAX_AVIF_VIDEO_SOURCE_BYTES){
    return {status:'error',code:413,message:'Файл элемента слишком большой.'}
  }
  const bytes=new Uint8Array(await Bun.file(sourcePath).arrayBuffer())
  if(bytes.byteLength<=0||bytes.byteLength>MAX_AVIF_VIDEO_SOURCE_BYTES){
    return {status:'error',code:413,message:'Файл элемента слишком большой.'}
  }
  const container=inspectAvifContainer(bytes)
  if(!container.isAvif)return {status:'refused',reason:'unsupported'}
  if(!container.isAvis)return {status:'refused',reason:'static'}
  if(hasIsoBmffAlphaMarker(bytes))return {status:'refused',reason:'alpha'}

  if(!Bun.which('ffprobe')||!Bun.which('ffmpeg')){
    return {status:'error',code:422,message:'Не удалось подготовить видео AVIF.'}
  }
  const metadata=await probeAvif(bytes)
  if(!metadata)return {status:'error',code:422,message:'Не удалось проверить изображение AVIF.'}

  const av1Streams=metadata.streams?.filter(s=>s.codec_name==='av1')??[]
  if(av1Streams.length===0)return {status:'refused',reason:'unsupported'}

  for(const st of av1Streams){
    if(streamSignalsAlpha(st,av1Streams.length)){
      return {status:'refused',reason:'alpha'}
    }
  }

  const animated=av1Streams.filter(s=>Number(s.nb_frames??1)>1)
  if(animated.length===0)return {status:'refused',reason:'static'}
  if(animated.length>1)return {status:'refused',reason:'alpha'}

  const stream=animated[0]
  if(!Number.isInteger(stream.index)||(stream.index as number)<0){
    return {status:'error',code:422,message:'Не удалось проверить поток AVIF.'}
  }
  const frameCount=Number(stream.nb_frames??0)
  const width=Number(stream.width??0)
  const height=Number(stream.height??0)
  const maxSourceSide=kind==='emoji'?128:512
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<=0||height<=0
    ||width>maxSourceSide||height>maxSourceSide){
    return {status:'error',code:422,message:`Размер AVIF не должен превышать ${maxSourceSide}×${maxSourceSide}.`}
  }
  if(!Number.isInteger(frameCount)||frameCount<2||frameCount>MAX_AVIF_VIDEO_FRAMES
    ||width*height*frameCount>MAX_AVIF_VIDEO_PIXELS){
    return {status:'error',code:422,message:'Слишком тяжелое изображение AVIF.'}
  }
  const packets=metadata.packets?.filter(p=>p.stream_index===stream.index)??[]
  if(packets.length!==frameCount){
    return {status:'error',code:422,message:'Не удалось проверить кадры AVIF.'}
  }
  const packetDuration=packets.reduce((sum,p)=>{
    const d=Number(p.duration_time??p.pkt_duration_time)
    return sum+(Number.isFinite(d)&&d>0?d:0.1)
  },0)
  const streamDuration=Number(stream.duration??metadata.format?.duration??0)
  const totalDuration=Math.max(packetDuration,Number.isFinite(streamDuration)&&streamDuration>0?streamDuration:0)
  if(!Number.isFinite(totalDuration)||totalDuration<=0||totalDuration>MAX_AVIF_VIDEO_SECONDS){
    return {status:'error',code:422,message:`Длительность AVIF не должна превышать ${MAX_AVIF_VIDEO_SECONDS} с.`}
  }

  const outputCap=kind==='emoji'?128:256
  const scale=Math.min(1,outputCap/Math.max(width,height))
  const outputWidth=evenCappedDim(width,scale,outputCap)
  const outputHeight=evenCappedDim(height,scale,outputCap)

  const ffmpeg=Bun.which('ffmpeg')!
  const tmp=targetPath+'.tmp-'+randomUUID()
  const child=Bun.spawn([
    ffmpeg,'-y','-v','error','-nostdin',
    '-threads',FFMPEG_THREADS,
    '-max_pixels',MAX_INPUT_PIXELS_DECODE,
    '-protocol_whitelist','pipe',
    '-f','mov','-i','pipe:0',
    '-map','0:'+String(stream.index),
    '-map_metadata','-1','-map_chapters','-1',
    '-frames:v',String(frameCount),
    '-fps_mode','passthrough',
    '-an','-sn','-dn',
    '-vf',`scale=${outputWidth}:${outputHeight}:flags=area`,
    '-c:v','libvpx-vp9',
    '-pix_fmt','yuv420p',
    '-profile:v','0',
    '-b:v','0','-crf','34',
    '-deadline','realtime','-cpu-used','8',
    '-row-mt','0','-threads',FFMPEG_THREADS,
    '-auto-alt-ref','0',
    '-fs',String(MAX_AVIF_VIDEO_OUTPUT_BYTES),
    '-f','webm',tmp,
  ],{stdin:'pipe',stdout:'ignore',stderr:'pipe'})
  const timeout=setTimeout(()=>child.kill(),TOOL_TIMEOUT_MS)
  try{
    const stderr=readBoundedStream(child.stderr,MAX_STDERR_BYTES,()=>child.kill())
    try{child.stdin.write(bytes);child.stdin.end()}catch{child.kill()}
    const code=await child.exited
    await stderr
    if(code!==0){
      removeFileQuiet(tmp)
      return {status:'error',code:422,message:'Не удалось закодировать видео AVIF.'}
    }
    const verified=await verifyWebmOutput(tmp,frameCount,outputWidth,outputHeight,MAX_AVIF_VIDEO_OUTPUT_BYTES)
    if(!verified.ok){
      removeFileQuiet(tmp)
      return {status:'error',code:422,message:verified.reason}
    }
    renameSync(tmp,targetPath)
    return {status:'ok'}
  }catch{
    child.kill()
    removeFileQuiet(tmp)
    return {status:'error',code:422,message:'Не удалось закодировать видео AVIF.'}
  }finally{clearTimeout(timeout)}
}
