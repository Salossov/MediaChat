import {randomUUID} from 'node:crypto'
import {closeSync,constants,createReadStream,mkdtempSync,openSync,rmdirSync,unlinkSync} from 'node:fs'
import {createServer,type Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {Readable} from 'node:stream'
import sharp from 'sharp'
import {encodeAtlas,type StickerAnimation} from './pack-frames'
import {hasIsoBmffAlphaMarker,inspectAvifContainer} from './avif-video'
import {STICKER_MAX_BYTES,STICKER_MAX_FRAMES,STICKER_MAX_FPS,stickerDelays,stickerFrameSize} from './sticker-limits'

const MAX_SOURCE_BYTES=16*1024*1024
const MAX_FRAMES=120
const MAX_INPUT_PIXELS=16_777_216
const MAX_PROBE_BYTES=1024*1024
const MAX_STDERR_BYTES=64*1024
const TOOL_TIMEOUT_MS=8000
const STICKER_DECODE_TIMEOUT_MS=30_000
const TIMING_EPSILON_SECONDS=0.002

type ProbeFrame={duration?:number,pkt_duration_time?:string,duration_time?:string,pts_time?:string}
type ProbeStream={
  index:number
  width:number
  height:number
  codec_name:string
  nb_frames:string
  time_base?:string
  pix_fmt?:string
  disposition?:{default?:number}
  tags?:{title?:string;alpha_mode?:string}
}
type ProbeResult={
  streams?:ProbeStream[]
  packets?:Array<ProbeFrame&{stream_index:number}>
}

async function readStream(stream:ReadableStream<Uint8Array>,limit:number,kill?:()=>void,exactOutput=false){
  const reader=stream.getReader(),parts:Uint8Array[]=[]
  const output=exactOutput?Buffer.allocUnsafe(limit):null
  let length=0
  try{
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(length+value.length>limit){kill?.();return null}
      if(output)output.set(value,length)
      else parts.push(value)
      length+=value.length
    }
  }finally{reader.releaseLock()}
  if(output)return length===limit?output:null
  const result=new Uint8Array(length)
  let offset=0
  for(const part of parts){result.set(part,offset);offset+=part.length}
  return result
}

async function runTool(command:string,args:string[],input:Uint8Array,outputLimit:number,options?:{exactOutput?:boolean,timeoutMs?:number}){
  const path=Bun.which(command)
  if(!path)return null
  const child=Bun.spawn([path,...args],{stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  const timeout=setTimeout(()=>child.kill(),options?.timeoutMs??TOOL_TIMEOUT_MS)
  try{
    const stdout=readStream(child.stdout,outputLimit,()=>child.kill(),options?.exactOutput)
    const stderr=readStream(child.stderr,MAX_STDERR_BYTES)
    try{
      child.stdin.write(input)
      child.stdin.end()
    }catch{child.kill()}
    const code=await child.exited
    const [out]=await Promise.all([stdout,stderr])
    return code===0?out:null
  }catch{
    child.kill()
    return null
  }finally{clearTimeout(timeout)}
}

function delayMs(frame:ProbeFrame){
  const seconds=Number(frame.pkt_duration_time??frame.duration_time)
  if(!Number.isFinite(seconds)||seconds<=0)return 100
  return Math.max(10,Math.min(65_535,Math.round(seconds*1000)))
}

function avifStickerDelays(frames:ProbeFrame[],timeBase:string|undefined){
  const [numerator,denominator]=timeBase?.split('/').map(Number)??[]
  if(!(numerator>0&&denominator>0))return null

  let totalTicks=0
  const delays:number[]=[]
  for(const {duration} of frames){
    if(duration===undefined||!Number.isSafeInteger(duration)||duration<=0)return null
    totalTicks+=duration
    delays.push(duration*numerator*1000/denominator)
  }
  // Allow the muxer's timestamp quantization at the end of the sequence.
  if((totalTicks+1)*numerator*STICKER_MAX_FPS<frames.length*denominator)return null
  return stickerDelays(delays)
}

function isGrayPixFmt(pixFmt:string){
  return pixFmt==='gray'||pixFmt==='gray8'||pixFmt==='gray16le'||pixFmt==='gray16be'
}

function isAuxiliaryAlphaStream(stream:ProbeStream){
  const title=(stream.tags?.title??'').trim().toLowerCase()
  const pixFmt=(stream.pix_fmt??'').toLowerCase()
  return title==='alpha'
    ||stream.tags?.alpha_mode==='1'
    ||(isGrayPixFmt(pixFmt)&&stream.disposition?.default===0)
}

function timingMatches(colorFrames:ProbeFrame[],alphaFrames:ProbeFrame[]){
  if(colorFrames.length!==alphaFrames.length)return false
  for(let i=0;i<colorFrames.length;i++){
    const cPts=Number(colorFrames[i].pts_time)
    const aPts=Number(alphaFrames[i].pts_time)
    const cDur=Number(colorFrames[i].duration_time??colorFrames[i].pkt_duration_time)
    const aDur=Number(alphaFrames[i].duration_time??alphaFrames[i].pkt_duration_time)
    if(!Number.isFinite(cPts)||!Number.isFinite(aPts)||Math.abs(cPts-aPts)>TIMING_EPSILON_SECONDS)return false
    if(!Number.isFinite(cDur)||!Number.isFinite(aDur)||cDur<=0||aDur<=0||Math.abs(cDur-aDur)>TIMING_EPSILON_SECONDS)return false
  }
  return true
}

async function prepareAvif(raw:Uint8Array,kind:'sticker'|'emoji'|'poster'|'sticker-pages'){
  const isSticker=kind==='sticker'||kind==='sticker-pages'
  if(raw.byteLength<16||raw.byteLength>(isSticker?STICKER_MAX_BYTES:MAX_SOURCE_BYTES))return null
  if(!inspectAvifContainer(raw).isAvis)return null
  const hasAlphaMarker=hasIsoBmffAlphaMarker(raw)
  const probe=await runTool('ffprobe',[
    '-v','error','-protocol_whitelist','pipe','-f','mov','-select_streams','v',
    '-show_entries','stream=index,codec_name,nb_frames,width,height,pix_fmt,time_base:stream_disposition=default:stream_tags=title,alpha_mode:packet=stream_index,duration,duration_time,pts_time','-of','json','pipe:0',
  ],raw,MAX_PROBE_BYTES)
  if(!probe)return null
  const metadata=JSON.parse(new TextDecoder().decode(probe)) as ProbeResult
  const av1Streams=metadata.streams?.filter(s=>s.codec_name==='av1')??[]
  const animated=av1Streams.filter(s=>Number(s.nb_frames)>1)
  if(animated.length===0||animated.length>2)return null

  const signalsAlpha=hasAlphaMarker||av1Streams.some(isAuxiliaryAlphaStream)
  let colorStream:ProbeStream
  let alphaStream:ProbeStream|null=null
  if(animated.length===2){
    const alphaCandidates=animated.filter(isAuxiliaryAlphaStream)
    const colorCandidates=animated.filter(s=>!isAuxiliaryAlphaStream(s))
    if(alphaCandidates.length!==1||colorCandidates.length!==1)return null
    const candidateAlpha=alphaCandidates[0]
    const alphaPix=(candidateAlpha.pix_fmt??'').toLowerCase()
    const alphaTitle=(candidateAlpha.tags?.title??'').trim().toLowerCase()
    if(!isGrayPixFmt(alphaPix)&&alphaTitle!=='alpha'&&candidateAlpha.tags?.alpha_mode!=='1')return null
    if(!signalsAlpha)return null
    colorStream=colorCandidates[0]
    alphaStream=candidateAlpha
  }else{
    // Refuse when container or sibling tracks declare auxiliary alpha without a matching animated alpha track
    if(signalsAlpha)return null
    colorStream=animated[0]
  }

  if(!Number.isInteger(colorStream.index)||colorStream.index<0)return null
  const frameCount=Number(colorStream.nb_frames)
  const frames=metadata.packets?.filter(p=>p.stream_index===colorStream.index)
  if(!frames||frames.length!==frameCount||frameCount<2||frameCount>(isSticker?STICKER_MAX_FRAMES:MAX_FRAMES))return null
  const {width,height}=colorStream
  const maxSourceSide=kind==='poster'?4096:kind==='emoji'?128:512
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>maxSourceSide||height>maxSourceSide)return null
  if(!isSticker&&width*height*frameCount>MAX_INPUT_PIXELS)return null

  if(alphaStream){
    if(!Number.isInteger(alphaStream.index)||alphaStream.index<0||alphaStream.index===colorStream.index)return null
    if(alphaStream.width!==width||alphaStream.height!==height||Number(alphaStream.nb_frames)!==frameCount)return null
    const alphaFrames=metadata.packets?.filter(p=>p.stream_index===alphaStream.index)
    if(!alphaFrames||alphaFrames.length!==frameCount||!timingMatches(frames,alphaFrames))return null
  }

  const delays=isSticker?avifStickerDelays(frames,colorStream.time_base):null
  if(isSticker&&!delays)return null
  const {width:decodeWidth,height:decodeHeight}=kind==='sticker'?stickerFrameSize(width,height,frameCount):colorStream
  const resize=decodeWidth===width&&decodeHeight===height?'':`scale=${decodeWidth}:${decodeHeight}:flags=lanczos`
  const decodeFrames=kind==='poster'?1:frameCount
  const maxDecodePixels=kind==='poster'?String(MAX_INPUT_PIXELS):'262144'
  const ffmpegArgs=[
    '-v','error','-nostdin','-protocol_whitelist','pipe','-threads','2','-max_pixels',maxDecodePixels,
    ...(kind==='sticker-pages'?['-xerror','-filter_threads','1','-filter_complex_threads','1']:[]),
    '-f','mov','-i','pipe:0',
    ...(alphaStream?[
      '-filter_complex',`[0:${colorStream.index}]setpts=PTS-STARTPTS,format=rgba[c];[0:${alphaStream.index}]setpts=PTS-STARTPTS,format=gray[a];[c][a]alphamerge,format=rgba${resize?','+resize:''}[out]`,
      '-map','[out]',
    ]:['-map','0:'+colorStream.index,...(resize?['-vf',resize]:[])]),
    '-frames:v',String(decodeFrames),'-an','-sn','-dn','-fps_mode','passthrough','-pix_fmt','rgba',
    ...(kind==='sticker-pages'?['-threads:v','1']:[]),'-f','rawvideo','pipe:1',
  ]
  return {width,height,decodeWidth,decodeHeight,decodeFrames,frames,delays,ffmpegArgs}
}

async function openWindowsFramePipe(){
  const path=`\\\\.\\pipe\\mediachat-avif-${randomUUID()}`
  const server=createServer({pauseOnConnect:true})
  await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(path,resolve))
  try{
    const connected=new Promise<Socket>(resolve=>server.once('connection',resolve))
    const fd=openSync(path,constants.O_WRONLY)
    return {fd,readable:await connected}
  }finally{server.close()}
}

async function openFramePipe():Promise<{fd:number,readable:Readable}>{
  // Bun's subprocess stdout may buffer ahead even when its reader is paused.
  // Give FFmpeg an OS pipe as stdout and read only as the consumer requests data.
  if(process.platform==='win32')return openWindowsFramePipe()
  const mkfifo=Bun.which('mkfifo')
  if(!mkfifo)throw new Error('mkfifo is unavailable')
  const directory=mkdtempSync(join(tmpdir(),'mediachat-avif-'))
  const fifo=join(directory,'stdout')
  try{
    const create=Bun.spawn([mkfifo,'-m','600',fifo],{stdout:'ignore',stderr:'ignore'})
    if(await create.exited!==0)throw new Error('Cannot create FFmpeg output pipe')
    try{
      // Keep one nonblocking reader open while opening the writer and blocking reader.
      const opener=openSync(fifo,constants.O_RDONLY|constants.O_NONBLOCK)
      try{
        const fd=openSync(fifo,constants.O_WRONLY)
        try{
          return {fd,readable:createReadStream(fifo,{fd:openSync(fifo,constants.O_RDONLY)})}
        }catch(error){
          closeSync(fd)
          throw error
        }
      }finally{closeSync(opener)}
    }finally{unlinkSync(fifo)}
  }finally{rmdirSync(directory)}
}

async function streamAvif(raw:Uint8Array,args:string[],frameBytes:number,count:number,visit:Parameters<StickerAnimation['decode']>[0]){
  const path=Bun.which('ffmpeg')
  if(!path)throw new Error('FFmpeg is unavailable')
  const {fd,readable}=await openFramePipe()
  let child
  try{
    child=Bun.spawn([path,...args],{stdin:'pipe',stdout:fd,stderr:'pipe'})
  }catch(error){
    readable.destroy()
    throw error
  }finally{closeSync(fd)}
  const chunks=(readable as AsyncIterable<Buffer>)[Symbol.asyncIterator]()
  const stderr=readStream(child.stderr,MAX_STDERR_BYTES,()=>child.kill()).catch(()=>null)
  const exited=child.exited.catch(()=>-1)
  let timeLeft=STICKER_DECODE_TIMEOUT_MS,started=0
  const startTimeout=()=>{
    started=performance.now()
    return setTimeout(()=>child.kill(),timeLeft)
  }
  let timeout=startTimeout()
  let success=false
  try{
    child.stdin.write(raw)
    child.stdin.end()
    const frame=Buffer.allocUnsafe(frameBytes)
    let filled=0,index=0
    while(true){
      const {done,value}=await chunks.next()
      if(done)break
      for(let offset=0;offset<value.length;){
        if(index>=count)throw new Error('Unexpected AVIF frame')
        const length=Math.min(frameBytes-filled,value.length-offset)
        frame.set(value.subarray(offset,offset+length),filled)
        offset+=length
        filled+=length
        if(filled===frameBytes){
          // Leave stdout unread while the page consumer is busy.
          clearTimeout(timeout)
          timeLeft-=performance.now()-started
          if(timeLeft<=0)throw new Error('AVIF decode timed out')
          await visit(frame,index++)
          timeout=startTimeout()
          filled=0
        }
      }
    }
    const [exitCode,diagnostics]=await Promise.all([exited,stderr])
    success=exitCode===0&&diagnostics!==null&&index===count&&filled===0
    if(!success)throw new Error('Incomplete AVIF decode')
  }finally{
    clearTimeout(timeout)
    // Stop the writer before closing a pending pipe read on failure.
    if(!success)child.kill()
    readable.destroy()
    void chunks.return?.().catch(()=>{})
  }
}

export async function readStickerAvif(raw:Uint8Array):Promise<StickerAnimation|null>{
  const prepared=await prepareAvif(raw,'sticker-pages')
  if(!prepared?.delays)return null
  const {width,height,delays,ffmpegArgs}=prepared
  return {width,height,delays,decode:visit=>streamAvif(raw,ffmpegArgs,width*height*4,delays.length,visit)}
}

export async function avifFrames(raw:Uint8Array,kind:'sticker'|'emoji'|'poster'):Promise<Buffer|null>{
  try{
    const prepared=await prepareAvif(raw,kind)
    if(!prepared)return null
    const {width,height,decodeWidth,decodeHeight,decodeFrames,frames,delays,ffmpegArgs}=prepared
    const expectedBytes=decodeWidth*decodeHeight*decodeFrames*4
    const decoded=await runTool('ffmpeg',ffmpegArgs,raw,expectedBytes,{exactOutput:true,timeoutMs:kind==='sticker'?STICKER_DECODE_TIMEOUT_MS:TOOL_TIMEOUT_MS})
    if(!decoded)return null
    if(kind==='poster'){
      return await sharp(decoded,{raw:{width,height,channels:4}}).png().toBuffer()
    }
    if(delays){
      return await encodeAtlas(Buffer.from(decoded.buffer,decoded.byteOffset,decoded.byteLength),decodeWidth,decodeHeight,delays)
    }

    const scale=Math.min(1,48/Math.max(width,height))
    const outputWidth=Math.max(1,Math.round(width*scale)),outputHeight=Math.max(1,Math.round(height*scale))
    const frameBytes=width*height*4,scaledFrameBytes=outputWidth*outputHeight*4
    const scaled=Buffer.allocUnsafe(scaledFrameBytes*frames.length)
    for(let index=0;index<frames.length;index++){
      const source=Buffer.from(decoded.buffer,decoded.byteOffset+index*frameBytes,frameBytes)
      const resized=await sharp(source,{raw:{width,height,channels:4}})
        .resize(outputWidth,outputHeight,{fit:'fill'}).raw().toBuffer()
      if(resized.length!==scaledFrameBytes)return null
      resized.copy(scaled,index*scaledFrameBytes)
    }
    return await encodeAtlas(scaled,outputWidth,outputHeight,frames.map(delayMs))
  }catch{return null}
}
