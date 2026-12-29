import sharp from 'sharp'
import {encodeAtlas} from './pack-frames'

const MAX_SOURCE_BYTES=16*1024*1024
const MAX_FRAMES=120
const MAX_INPUT_PIXELS=16_777_216
const MAX_PROBE_BYTES=1024*1024
const MAX_STDERR_BYTES=64*1024
const TOOL_TIMEOUT_MS=8000

type ProbeFrame={width?:number,height?:number,pkt_duration_time?:string,duration_time?:string}
type ProbeResult={
  streams?:Array<{index:number,width:number,height:number,codec_name:string,nb_frames:string}>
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

export async function avifFrames(raw:Uint8Array,kind:'sticker'|'emoji'):Promise<Buffer|null>{
  try{
    if(raw.byteLength<16||raw.byteLength>MAX_SOURCE_BYTES)return null
    const header=Buffer.from(raw.buffer,raw.byteOffset,Math.min(raw.byteLength,64))
    if(header.toString('ascii',4,8)!=='ftyp'||!header.includes('avis'))return null
    const probe=await runTool('ffprobe',[
      '-v','error','-protocol_whitelist','pipe','-f','mov','-select_streams','v',
      '-show_entries','stream=index,codec_name,nb_frames,width,height:packet=stream_index,duration_time','-of','json','pipe:0',
    ],raw,MAX_PROBE_BYTES)
    if(!probe)return null
    const metadata=JSON.parse(new TextDecoder().decode(probe)) as ProbeResult
    const stream=metadata.streams?.find(s=>s.codec_name==='av1'&&Number(s.nb_frames)>1)
    if(!stream||!Number.isInteger(stream.index))return null
    const frames=metadata.packets?.filter(p=>p.stream_index===stream.index)
    if(!frames||frames.length!==Number(stream.nb_frames)||frames.length>MAX_FRAMES)return null
    const {width,height}=stream
    const maxSourceSide=kind==='emoji'?128:512
    if(!width||!height||width>maxSourceSide||height>maxSourceSide||width*height*frames.length>MAX_INPUT_PIXELS)return null


    const expectedBytes=width*height*frames.length*4
    const decoded=await runTool('ffmpeg',[
      '-v','error','-nostdin','-protocol_whitelist','pipe','-threads','2','-max_pixels','262144','-f','mov','-i','pipe:0',
      '-map','0:'+stream.index,'-frames:v',String(frames.length),'-an','-sn','-dn','-fps_mode','passthrough','-pix_fmt','rgba','-f','rawvideo','pipe:1',
    ],raw,expectedBytes)
    if(!decoded||decoded.byteLength!==expectedBytes)return null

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
