import sharp from 'sharp'
import {encodeAtlas} from './pack-frames'
import {hasIsoBmffAlphaMarker,inspectAvifContainer} from './avif-video'

const MAX_SOURCE_BYTES=16*1024*1024
const MAX_FRAMES=120
const MAX_INPUT_PIXELS=16_777_216
const MAX_PROBE_BYTES=1024*1024
const MAX_STDERR_BYTES=64*1024
const TOOL_TIMEOUT_MS=8000
const TIMING_EPSILON_SECONDS=0.002

type ProbeFrame={width?:number,height?:number,pkt_duration_time?:string,duration_time?:string,pts_time?:string}
type ProbeStream={
  index:number
  width:number
  height:number
  codec_name:string
  nb_frames:string
  pix_fmt?:string
  disposition?:{default?:number}
  tags?:{title?:string;alpha_mode?:string}
}
type ProbeResult={
  streams?:ProbeStream[]
  packets?:Array<ProbeFrame&{stream_index:number}>
}

async function readStream(stream:ReadableStream<Uint8Array>,limit:number,kill?:()=>void){
  const reader=stream.getReader(),parts:Uint8Array[]=[]
  let length=0
  try{
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(length+value.length>limit){kill?.();return null}
      parts.push(value);length+=value.length
    }
  }finally{reader.releaseLock()}
  const result=new Uint8Array(length)
  let offset=0
  for(const part of parts){result.set(part,offset);offset+=part.length}
  return result
}

async function runTool(command:string,args:string[],input:Uint8Array,outputLimit:number){
  const path=Bun.which(command)
  if(!path)return null
  const child=Bun.spawn([path,...args],{stdin:'pipe',stdout:'pipe',stderr:'pipe'})
  const timeout=setTimeout(()=>child.kill(),TOOL_TIMEOUT_MS)
  try{
    const stdout=readStream(child.stdout,outputLimit,()=>child.kill())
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

export async function avifFrames(raw:Uint8Array,kind:'sticker'|'emoji'|'poster'):Promise<Buffer|null>{
  try{
    if(raw.byteLength<16||raw.byteLength>MAX_SOURCE_BYTES)return null
    if(!inspectAvifContainer(raw).isAvis)return null
    const hasAlphaMarker=hasIsoBmffAlphaMarker(raw)
    const probe=await runTool('ffprobe',[
      '-v','error','-protocol_whitelist','pipe','-f','mov','-select_streams','v',
      '-show_entries','stream=index,codec_name,nb_frames,width,height,pix_fmt:stream_disposition=default:stream_tags=title,alpha_mode:packet=stream_index,duration_time,pts_time','-of','json','pipe:0',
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
    if(!frames||frames.length!==frameCount||frameCount<2||frameCount>MAX_FRAMES)return null
    const {width,height}=colorStream
    const maxSourceSide=kind==='poster'?4096:kind==='emoji'?128:512
    if(!width||!height||width>maxSourceSide||height>maxSourceSide||width*height*frameCount>MAX_INPUT_PIXELS)return null

    if(alphaStream){
      if(!Number.isInteger(alphaStream.index)||alphaStream.index<0||alphaStream.index===colorStream.index)return null
      if(alphaStream.width!==width||alphaStream.height!==height||Number(alphaStream.nb_frames)!==frameCount)return null
      const alphaFrames=metadata.packets?.filter(p=>p.stream_index===alphaStream.index)
      if(!alphaFrames||alphaFrames.length!==frameCount||!timingMatches(frames,alphaFrames))return null
    }

    const decodeFrames=kind==='poster'?1:frameCount
    const maxDecodePixels=kind==='poster'?String(MAX_INPUT_PIXELS):'262144'
    const expectedBytes=width*height*decodeFrames*4
    const ffmpegArgs=alphaStream
      ?[
        '-v','error','-nostdin','-protocol_whitelist','pipe','-threads','2','-max_pixels',maxDecodePixels,'-f','mov','-i','pipe:0',
        '-filter_complex',`[0:${colorStream.index}]setpts=PTS-STARTPTS,format=rgba[c];[0:${alphaStream.index}]setpts=PTS-STARTPTS,format=gray[a];[c][a]alphamerge,format=rgba[out]`,
        '-map','[out]','-frames:v',String(decodeFrames),'-an','-sn','-dn','-fps_mode','passthrough','-pix_fmt','rgba','-f','rawvideo','pipe:1',
      ]
      :[
        '-v','error','-nostdin','-protocol_whitelist','pipe','-threads','2','-max_pixels',maxDecodePixels,'-f','mov','-i','pipe:0',
        '-map','0:'+colorStream.index,'-frames:v',String(decodeFrames),'-an','-sn','-dn','-fps_mode','passthrough','-pix_fmt','rgba','-f','rawvideo','pipe:1',
      ]
    const decoded=await runTool('ffmpeg',ffmpegArgs,raw,expectedBytes)
    if(!decoded||decoded.byteLength!==expectedBytes)return null
    if(kind==='poster'){
      return await sharp(decoded,{raw:{width,height,channels:4}}).png().toBuffer()
    }

    const outputMax=kind==='emoji'?48:128
    const scale=Math.min(1,outputMax/Math.max(width,height))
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
