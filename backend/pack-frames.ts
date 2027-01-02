import sharp from 'sharp'
import {STICKER_MAX_BYTES,STICKER_MAX_FRAMES,stickerDelays,stickerFrameSize} from './sticker-limits'

const EMOJI_MAX_BYTES=16*1024*1024
const EMOJI_MAX_FRAMES=120
const MAX_INPUT_PIXELS=16_777_216
const MAX_ATLAS_SIDE=2048
const MAX_ATLAS_PIXELS=2_097_152
export const MAX_ATLAS_BYTES=9*1024*1024
const MAX_EMOJI_PNG_CHUNKS=4096
const PNG_SIGNATURE=Buffer.from([137,80,78,71,13,10,26,10])
const PNG_SHARED_CHUNKS=new Set(['PLTE','tRNS','gAMA','cHRM','sRGB','iCCP','bKGD','sBIT'])
const CRC_TABLE=Array.from({length:256},(_,value)=>{
  for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0)
  return value
})

type Kind='sticker'|'emoji'
type Frame={width:number,height:number,x:number,y:number,delay:number,dispose:number,blend:boolean}
type Animation<T extends Frame>={width:number,height:number,frames:T[]}
type ApngFrame=Frame&{start:number,end:number,dataBytes:number}
type WebpFrame=Frame&{start:number,end:number}
type Atlas={data:Buffer,width:number,height:number,columns:number,atlasWidth:number,atlasHeight:number}
type FrameVisitor=(frame:Buffer,index:number)=>Promise<void>
export type StickerAnimation={width:number,height:number,delays:number[],decode:(visit:FrameVisitor)=>Promise<void>}

function writePngChunk(out:Buffer,offset:number,type:string,data:Buffer){
  out.writeUInt32BE(data.length,offset)
  out.write(type,offset+4,4,'ascii')
  data.copy(out,offset+8)
  const end=offset+8+data.length
  let crc=0xffffffff
  for(let pos=offset+4;pos<end;pos++)crc=(crc>>>8)^CRC_TABLE[(crc^out[pos])&255]
  out.writeUInt32BE((crc^0xffffffff)>>>0,end)
  return end+4
}

function validCanvas(width:number,height:number,kind:Kind){
  const limit=kind==='emoji'?128:512
  return width>0&&height>0&&width<=limit&&height<=limit
}

function parseApng(source:Buffer,kind:Kind){
  if(source.length<33||source.readUInt32BE(8)!==13||source.toString('ascii',12,16)!=='IHDR')return null
  const ihdr=source.subarray(16,29)
  const width=ihdr.readUInt32BE(0),height=ihdr.readUInt32BE(4)
  if(!validCanvas(width,height,kind))return null
  const maxFrames=kind==='emoji'?EMOJI_MAX_FRAMES:STICKER_MAX_FRAMES
  const frames:ApngFrame[]=[],ancillary=new Map<string,Buffer>()
  let declaredFrames=0,frame:ApngFrame|null=null,chunks=1,seenIdat=false
  for(let pos=33;pos+12<=source.length;){
    if(++chunks>(kind==='emoji'?MAX_EMOJI_PNG_CHUNKS:65_536))return null
    const length=source.readUInt32BE(pos),end=pos+12+length
    if(end>source.length)return null
    const type=source.toString('ascii',pos+4,pos+8),payload=source.subarray(pos+8,end-4)
    if(type==='acTL'){
      if(length!==8||declaredFrames||seenIdat)return null
      declaredFrames=payload.readUInt32BE(0)
      if(declaredFrames<2||declaredFrames>maxFrames)return null
    }else if(type==='fcTL'||type==='IEND'){
      if(frame){
        if(!frame.dataBytes)return null
        frame.end=pos
        frames.push(frame)
      }
      if(type==='IEND')return length===0&&seenIdat&&frames.length===declaredFrames&&declaredFrames>0
        ?{width,height,frames,ancillary:[...ancillary.values()],ihdr}:null
      if(length!==26||frames.length>=declaredFrames)return null
      frame={
        width:payload.readUInt32BE(4),height:payload.readUInt32BE(8),
        x:payload.readUInt32BE(12),y:payload.readUInt32BE(16),
        delay:payload.readUInt16BE(20)*1000/(payload.readUInt16BE(22)||100),
        dispose:payload[24],blend:payload[25]===1,start:end,end:0,dataBytes:0,
      }
      if(!frame.width||!frame.height||frame.x+frame.width>width||frame.y+frame.height>height||frame.dispose>2||payload[25]>1)return null
    }else if(type==='IDAT'){
      seenIdat=true
      if(frame)frame.dataBytes+=end-pos
    }else if(type==='fdAT'){
      if(!frame||!seenIdat||length<4)return null
      frame.dataBytes+=end-pos-4
    }else if(!seenIdat&&PNG_SHARED_CHUNKS.has(type)){
      if(ancillary.has(type))return null
      ancillary.set(type,source.subarray(pos,end))
    }
    pos=end
  }
  return null
}

function apngFrameImage(source:Buffer,frame:ApngFrame,ihdr:Buffer,ancillary:Buffer[],ancillaryBytes:number){
  const header=Buffer.from(ihdr)
  header.writeUInt32BE(frame.width,0)
  header.writeUInt32BE(frame.height,4)
  const image=Buffer.allocUnsafe(45+ancillaryBytes+frame.dataBytes)
  PNG_SIGNATURE.copy(image)
  let offset=writePngChunk(image,PNG_SIGNATURE.length,'IHDR',header)
  for(const chunk of ancillary)offset+=chunk.copy(image,offset)
  for(let pos=frame.start;pos<frame.end;){
    const end=pos+12+source.readUInt32BE(pos)
    const type=source.toString('ascii',pos+4,pos+8)
    if(type==='IDAT')offset+=source.copy(image,offset,pos,end)
    if(type==='fdAT')offset=writePngChunk(image,offset,'IDAT',source.subarray(pos+12,end-4))
    pos=end
  }
  writePngChunk(image,offset,'IEND',Buffer.alloc(0))
  return image
}

function parseWebp(source:Buffer){
  const end=8+source.readUInt32LE(4)
  if(end>source.length||end<30||source.toString('ascii',12,16)!=='VP8X'||source.readUInt32LE(16)!==10||!(source[20]&2))return null
  const width=source.readUIntLE(24,3)+1,height=source.readUIntLE(27,3)+1
  if(!validCanvas(width,height,'sticker'))return null
  const frames:WebpFrame[]=[]
  let seenAnimation=false,profile:Buffer|undefined
  for(let pos=30;pos<end;){
    if(pos+8>end)return null
    const type=source.toString('ascii',pos,pos+4),length=source.readUInt32LE(pos+4)
    const start=pos+8,chunkEnd=start+length,next=chunkEnd+(length%2)
    if(next>end)return null
    if(type==='ICCP'&&(source[20]&0x20))profile=source.subarray(pos,next)
    if(type==='ANIM'){
      if(seenAnimation||length!==6)return null
      seenAnimation=true
    }
    if(type==='ANMF'){
      if(!seenAnimation||length<24||frames.length>=STICKER_MAX_FRAMES)return null
      const flags=source[start+15]
      const frame={
        x:source.readUIntLE(start,3)*2,y:source.readUIntLE(start+3,3)*2,
        width:source.readUIntLE(start+6,3)+1,height:source.readUIntLE(start+9,3)+1,
        delay:source.readUIntLE(start+12,3)||100,dispose:flags&1,blend:(flags&2)===0,
        start:start+16,end:chunkEnd,
      }
      if(frame.x+frame.width>width||frame.y+frame.height>height)return null
      frames.push(frame)
    }
    pos=next
  }
  return {width,height,frames,profile}
}

function webpFrameImage(source:Buffer,frame:WebpFrame,profile:Buffer|undefined){
  const start=frame.start
  const firstLength=source.readUInt32LE(start+4)
  const hasAlphaChunk=source.toString('ascii',start,start+4)==='ALPH'
  const bitstream=hasAlphaChunk?start+8+firstLength+(firstLength%2):start
  if(bitstream+8>frame.end)throw new Error('Invalid WebP frame')
  const type=source.toString('ascii',bitstream,bitstream+4),length=source.readUInt32LE(bitstream+4)
  const end=bitstream+8+length+(length%2)
  if(end>frame.end||type!=='VP8 '&&(type!=='VP8L'||hasAlphaChunk))throw new Error('Invalid WebP frame')
  const hasAlpha=hasAlphaChunk||type==='VP8L'&&length>=5&&(source[bitstream+12]&0x10)!==0
  const extended=hasAlphaChunk||profile!==undefined
  const header=Buffer.alloc(extended?30:12)
  header.write('RIFF',0,'ascii')
  header.writeUInt32LE(header.length+(profile?.length??0)+end-start-8,4)
  header.write('WEBP',8,'ascii')
  if(extended){
    header.write('VP8X',12,'ascii')
    header.writeUInt32LE(10,16)
    header[20]=(profile?0x20:0)|(hasAlpha?0x10:0)
    header.writeUIntLE(frame.width-1,24,3)
    header.writeUIntLE(frame.height-1,27,3)
  }
  const pixels=source.subarray(start,end)
  return Buffer.concat(profile?[header,profile,pixels]:[header,pixels])
}

export function createAtlas(width:number,height:number,frames:number):Atlas|null{
  const maxColumns=Math.min(frames,Math.floor(MAX_ATLAS_SIDE/width))
  let columns=0,bestArea=Infinity
  for(let candidate=1;candidate<=maxColumns;candidate++){
    const rows=Math.ceil(frames/candidate),atlasWidth=candidate*width,atlasHeight=rows*height,area=atlasWidth*atlasHeight
    if(atlasHeight<=MAX_ATLAS_SIDE&&area<=MAX_ATLAS_PIXELS&&area<=bestArea){columns=candidate;bestArea=area}
  }
  if(!columns)return null
  const atlasWidth=columns*width,atlasHeight=Math.ceil(frames/columns)*height
  return {data:Buffer.alloc(atlasWidth*atlasHeight*4),width,height,columns,atlasWidth,atlasHeight}
}

export function copyTile(atlas:Atlas,frame:Buffer,index:number){
  const destX=(index%atlas.columns)*atlas.width,destY=Math.floor(index/atlas.columns)*atlas.height
  const rowBytes=atlas.width*4
  for(let y=0;y<atlas.height;y++){
    const to=((destY+y)*atlas.atlasWidth+destX)*4
    frame.copy(atlas.data,to,y*rowBytes,(y+1)*rowBytes)
  }
}

async function resizeTile(atlas:Atlas,frame:Buffer,index:number,width:number,height:number){
  const resized=width===atlas.width&&height===atlas.height?frame:
    await sharp(frame,{raw:{width,height,channels:4}}).resize(atlas.width,atlas.height,{fit:'fill'}).raw().toBuffer()
  if(resized.length!==atlas.width*atlas.height*4)throw new Error('Invalid atlas tile')
  copyTile(atlas,resized,index)
}

export function encodeAtlasPng(atlas:Atlas){
  return sharp(atlas.data,{raw:{width:atlas.atlasWidth,height:atlas.atlasHeight,channels:4}}).png().toBuffer()
}

async function finishAtlas(atlas:Atlas,delays:number[]){
  const png=await encodeAtlasPng(atlas)
  if(png.length>MAX_ATLAS_BYTES)return null
  const header=Buffer.alloc(12+delays.length*2)
  header.write('MCAN',0,'ascii')
  header.writeUInt16BE(atlas.width,4)
  header.writeUInt16BE(atlas.height,6)
  header.writeUInt16BE(atlas.columns,8)
  header.writeUInt16BE(delays.length,10)
  for(let frame=0;frame<delays.length;frame++)header.writeUInt16BE(Math.max(10,Math.min(65535,Math.round(delays[frame]??100))),12+frame*2)
  return Buffer.concat([header,png])
}

export async function encodeAtlas(data:Buffer,width:number,height:number,delays:number[]):Promise<Buffer|null>{
  try{
    const frames=delays.length,frameBytes=width*height*4
    if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>128||height>128||frames<2||frames>STICKER_MAX_FRAMES||data.length!==frameBytes*frames)return null
    const atlas=createAtlas(width,height,frames)
    if(!atlas)return null
    for(let frame=0;frame<frames;frame++)copyTile(atlas,data.subarray(frame*frameBytes,(frame+1)*frameBytes),frame)
    return await finishAtlas(atlas,delays)
  }catch{return null}
}

function blendFrame(canvas:Buffer,decoded:Buffer,width:number,frame:Frame){
  const rowBytes=frame.width*4
  for(let y=0;y<frame.height;y++){
    const srcRow=y*rowBytes,dstRow=((frame.y+y)*width+frame.x)*4
    if(!frame.blend){
      decoded.copy(canvas,dstRow,srcRow,srcRow+rowBytes)
      continue
    }
    for(let x=0;x<rowBytes;x+=4){
      const src=srcRow+x,dst=dstRow+x
      const sourceAlpha=decoded[src+3],remainingAlpha=canvas[dst+3]*(1-sourceAlpha/255)
      const alpha=sourceAlpha+remainingAlpha
      if(alpha===0){canvas.fill(0,dst,dst+4);continue}
      for(let channel=0;channel<3;channel++)canvas[dst+channel]=Math.round((decoded[src+channel]*sourceAlpha+canvas[dst+channel]*remainingAlpha)/alpha)
      canvas[dst+3]=Math.round(alpha)
    }
  }
}

function animationAtlas(width:number,height:number,count:number,kind:Kind){
  if(kind==='sticker'){
    const tile=stickerFrameSize(width,height,count)
    return createAtlas(tile.width,tile.height,count)
  }
  const scale=Math.min(1,48/Math.max(width,height))
  return createAtlas(Math.max(1,Math.round(width*scale)),Math.max(1,Math.round(height*scale)),count)
}

async function compositeAnimation<T extends Frame>(animation:Animation<T>,frameImage:(frame:T)=>Buffer,visit:FrameVisitor){
  const {width,height,frames}=animation
  // Match Sharp's WebP decoder by using a transparent canvas for background disposal.
  const canvas=Buffer.alloc(width*height*4)
  let previous:Buffer|undefined
  for(let index=0;index<frames.length;index++){
    const frame=frames[index]
    const decoded=await sharp(frameImage(frame),{limitInputPixels:frame.width*frame.height})
      .ensureAlpha().raw().toBuffer({resolveWithObject:true})
    if(decoded.info.width!==frame.width||decoded.info.height!==frame.height||decoded.info.channels!==4)throw new Error('Invalid animation frame')
    if(frame.dispose===2){
      previous??=Buffer.allocUnsafe(canvas.length)
      canvas.copy(previous)
    }
    blendFrame(canvas,decoded.data,width,frame)
    await visit(canvas,index)
    if(frame.dispose===1){
      for(let y=0;y<frame.height;y++){
        const start=((frame.y+y)*width+frame.x)*4
        canvas.fill(0,start,start+frame.width*4)
      }
    }else if(frame.dispose===2){
      previous!.copy(canvas)
    }
  }
}

function prepareAnimation<T extends Frame>(animation:Animation<T>,kind:Kind,frameImage:(frame:T)=>Buffer):StickerAnimation|null{
  const {width,height,frames}=animation
  if(frames.length<2)return null
  const sourceDelays=frames.map(frame=>frame.delay)
  const delays=kind==='sticker'?stickerDelays(sourceDelays):sourceDelays
  if(!delays)return null
  return {width,height,delays,decode:visit=>compositeAnimation(animation,frameImage,visit)}
}

function prepareApng(source:Buffer,kind:Kind){
  const animation=parseApng(source,kind)
  if(!animation)return null
  const {ihdr,ancillary}=animation
  const ancillaryBytes=ancillary.reduce((total,chunk)=>total+chunk.length,0)
  return prepareAnimation(animation,kind,frame=>apngFrameImage(source,frame,ihdr,ancillary,ancillaryBytes))
}

function prepareWebp(source:Buffer){
  const animation=parseWebp(source)
  return animation?prepareAnimation(animation,'sticker',frame=>webpFrameImage(source,frame,animation.profile)):null
}

function isWebp(source:Buffer){
  return source.toString('ascii',0,4)==='RIFF'&&source.toString('ascii',8,12)==='WEBP'
}

export function readStickerImage(raw:Uint8Array,mime:string):StickerAnimation|null{
  if(raw.byteLength===0||raw.byteLength>STICKER_MAX_BYTES)return null
  const source=Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength)
  if((mime==='image/png'||mime==='image/apng')&&source.subarray(0,8).equals(PNG_SIGNATURE))return prepareApng(source,'sticker')
  if(mime==='image/webp'&&isWebp(source))return prepareWebp(source)
  return null
}

async function packAnimation(animation:StickerAnimation|null,kind:Kind){
  if(!animation)return null
  const {width,height,delays}=animation
  const atlas=animationAtlas(width,height,delays.length,kind)
  if(!atlas)return null
  await animation.decode((frame,index)=>resizeTile(atlas,frame,index,width,height))
  return finishAtlas(atlas,delays)
}

async function packSharpAnimation(source:Buffer,kind:Kind){
  const image=sharp(source,{animated:true,limitInputPixels:MAX_INPUT_PIXELS})
  const meta=await image.metadata()
  const frames=meta.pages??1,width=meta.width,height=meta.pageHeight??meta.height
  if(!validCanvas(width,height,kind)||frames<2||frames>EMOJI_MAX_FRAMES||width*height*frames>MAX_INPUT_PIXELS||meta.delay?.length!==frames)return null
  const delays=kind==='sticker'?stickerDelays(meta.delay):meta.delay
  if(!delays)return null
  const atlas=animationAtlas(width,height,frames,kind)
  if(!atlas)return null
  const raw=await image.ensureAlpha().raw().toBuffer({resolveWithObject:true})
  const frameBytes=width*height*4
  if(raw.info.width!==width||raw.info.height!==height*frames||raw.info.channels!==4||raw.data.length!==frameBytes*frames)return null
  for(let frame=0;frame<frames;frame++){
    await resizeTile(atlas,raw.data.subarray(frame*frameBytes,(frame+1)*frameBytes),frame,width,height)
  }
  return finishAtlas(atlas,delays)
}

export async function packFrames(raw:Uint8Array,kind:Kind):Promise<Buffer|null>{
  try{
    if(raw.byteLength===0||raw.byteLength>(kind==='emoji'?EMOJI_MAX_BYTES:STICKER_MAX_BYTES))return null
    const source=Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength)
    if(source.subarray(0,8).equals(PNG_SIGNATURE)){
      return await packAnimation(prepareApng(source,kind),kind)
    }
    if(kind==='sticker'&&isWebp(source)){
      return await packAnimation(prepareWebp(source),kind)
    }
    return await packSharpAnimation(source,kind)
  }catch{return null}
}
