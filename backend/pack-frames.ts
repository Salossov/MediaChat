import sharp from 'sharp'

const MAX_SOURCE_BYTES=16*1024*1024
const MAX_FRAMES=120
const MAX_INPUT_PIXELS=16_777_216
const MAX_ATLAS_SIDE=2048
const MAX_ATLAS_PIXELS=2_000_000
const MAX_OUTPUT_BYTES=9*1024*1024
const MAX_PNG_CHUNKS=4096
const PNG_SIGNATURE=Buffer.from([137,80,78,71,13,10,26,10])

type ApngFrame={width:number,height:number,x:number,y:number,delay:number,dispose:number,blend:number,parts:Buffer[]}
function crc32(data:Buffer){
  let c=0xffffffff
  for(const byte of data){c^=byte;for(let bit=0;bit<8;bit++)c=(c>>>1)^((c&1)?0xedb88320:0)}
  return (c^0xffffffff)>>>0
}
function pngChunk(type:string,data:Buffer){
  const tag=Buffer.from(type),out=Buffer.alloc(data.length+12)
  out.writeUInt32BE(data.length);tag.copy(out,4);data.copy(out,8)
  out.writeUInt32BE(crc32(Buffer.concat([tag,data])),data.length+8)
  return out
}
function parseApng(source:Buffer){
  if(source.length<33||!source.subarray(0,8).equals(PNG_SIGNATURE))return null
  let pos=8,chunks=0,canvasWidth=0,canvasHeight=0,animated=false,frame:ApngFrame|null=null
  const frames:ApngFrame[]=[],ancillary:Buffer[]=[]
  while(pos+12<=source.length){
    if(++chunks>MAX_PNG_CHUNKS)return null
    const length=source.readUInt32BE(pos),end=pos+12+length
    if(length>MAX_SOURCE_BYTES||end>source.length)return null
    const type=source.toString('ascii',pos+4,pos+8),payload=source.subarray(pos+8,pos+8+length)
    if(type==='IHDR'){canvasWidth=payload.readUInt32BE(0);canvasHeight=payload.readUInt32BE(4)}
    else if(type==='acTL')animated=true
    else if(type==='fcTL'){
      if(frame?.parts.length)frames.push(frame)
      if(length!==26)return null
      const delayDen=payload.readUInt16BE(22)||100
      frame={width:payload.readUInt32BE(4),height:payload.readUInt32BE(8),x:payload.readUInt32BE(12),y:payload.readUInt32BE(16),delay:Math.round(payload.readUInt16BE(20)*1000/delayDen),dispose:payload[24],blend:payload[25],parts:[]}
    }else if(type==='IDAT'){
      if(frame)frame.parts.push(Buffer.from(payload))
    }else if(type==='fdAT'){
      if(!frame||length<4)return null
      frame.parts.push(Buffer.from(payload.subarray(4)))
    }else if(type==='IEND'){
      if(frame?.parts.length)frames.push(frame)
      break
    }else if(['PLTE','tRNS','gAMA','cHRM','sRGB','iCCP','bKGD','sBIT'].includes(type)){
      ancillary.push(Buffer.from(source.subarray(pos,end)))
    }
    pos=end
  }
  if(!animated)return null
  return {canvasWidth,canvasHeight,frames,ancillary}
}
async function decodeApng(source:Buffer,kind:'sticker'|'emoji'){
  const parsed=parseApng(source)
  if(!parsed)return null
  const {canvasWidth,canvasHeight,frames,ancillary}=parsed
  const maxFrameSide=kind==='emoji'?128:512
  if(!canvasWidth||!canvasHeight||canvasWidth>maxFrameSide||canvasHeight>maxFrameSide||frames.length<2||frames.length>MAX_FRAMES||canvasWidth*canvasHeight*frames.length>MAX_INPUT_PIXELS)return null
  const canvas=Buffer.alloc(canvasWidth*canvasHeight*4),composed:Buffer[]=[]
  const ihdr=Buffer.from(source.subarray(16,29))
  for(const item of frames){
    if(!item.width||!item.height||item.x+item.width>canvasWidth||item.y+item.height>canvasHeight||item.dispose>2||item.blend>1)return null
    const previous=item.dispose===2?Buffer.from(canvas):null
    const frameHeader=Buffer.from(ihdr);frameHeader.writeUInt32BE(item.width,0);frameHeader.writeUInt32BE(item.height,4)
    const png=Buffer.concat([PNG_SIGNATURE,pngChunk('IHDR',frameHeader),...ancillary,...item.parts.map((part,index)=>pngChunk('IDAT',part)),pngChunk('IEND',Buffer.alloc(0))])
    let decoded:Buffer
    try{decoded=await sharp(png,{limitInputPixels:MAX_INPUT_PIXELS}).ensureAlpha().raw().toBuffer()}catch{return null}
    if(decoded.length!==item.width*item.height*4)return null
    for(let y=0;y<item.height;y++)for(let x=0;x<item.width;x++){
      const src=(y*item.width+x)*4,dst=((item.y+y)*canvasWidth+item.x+x)*4
      if(item.blend===0){decoded.copy(canvas,dst,src,src+4);continue}
      const sa=decoded[src+3]/255,da=canvas[dst+3]/255,outA=sa+da*(1-sa)
      if(outA===0){canvas.fill(0,dst,dst+4);continue}
      for(let channel=0;channel<3;channel++)canvas[dst+channel]=Math.round((decoded[src+channel]*sa+canvas[dst+channel]*da*(1-sa))/outA)
      canvas[dst+3]=Math.round(outA*255)
    }
    composed.push(Buffer.from(canvas))
    if(item.dispose===1){for(let y=0;y<item.height;y++)canvas.fill(0,((item.y+y)*canvasWidth+item.x)*4,((item.y+y)*canvasWidth+item.x+item.width)*4)}
    else if(previous)previous.copy(canvas)
  }
  return {width:canvasWidth,height:canvasHeight,frames:composed,delays:frames.map(f=>f.delay)}
}

export async function encodeAtlas(data:Buffer,width:number,height:number,delays:number[]):Promise<Buffer|null>{
  try{
    const frames=delays.length
    if(!width||!height||width>128||height>128||frames<2||frames>MAX_FRAMES||width*height*frames>MAX_INPUT_PIXELS||data.length!==width*height*frames*4)return null
    const maxColumns=Math.min(frames,Math.floor(MAX_ATLAS_SIDE/width))
    let columns=0,bestArea=Infinity
    for(let candidate=1;candidate<=maxColumns;candidate++){
      const rows=Math.ceil(frames/candidate),atlasWidth=candidate*width,atlasHeight=rows*height,area=atlasWidth*atlasHeight
      if(atlasHeight<=MAX_ATLAS_SIDE&&area<=MAX_ATLAS_PIXELS&&(area<bestArea||area===bestArea&&candidate>columns)){columns=candidate;bestArea=area}
    }
    if(!columns)return null
    const rows=Math.ceil(frames/columns),atlasWidth=columns*width,atlasHeight=rows*height
    const atlas=Buffer.alloc(atlasWidth*atlasHeight*4)
    const frameBytes=width*height*4,rowBytes=width*4
    for(let frame=0;frame<frames;frame++){
      const srcStart=frame*frameBytes,destX=(frame%columns)*width,destY=Math.floor(frame/columns)*height
      for(let y=0;y<height;y++){
        const from=srcStart+y*rowBytes,to=((destY+y)*atlasWidth+destX)*4
        data.copy(atlas,to,from,from+rowBytes)
      }
    }
    const png=await sharp(atlas,{raw:{width:atlasWidth,height:atlasHeight,channels:4}}).png().toBuffer()
    if(png.length>MAX_OUTPUT_BYTES)return null
    const header=Buffer.alloc(12+frames*2)
    header.write('MCAN',0,'ascii')
    header.writeUInt16BE(width,4);header.writeUInt16BE(height,6)
    header.writeUInt16BE(columns,8);header.writeUInt16BE(frames,10)
    for(let frame=0;frame<frames;frame++)header.writeUInt16BE(Math.max(10,Math.min(65535,Math.round(delays[frame]??100))),12+frame*2)
    return Buffer.concat([header,png])
  }catch{return null}
}

export async function packFrames(raw:Uint8Array,kind:'sticker'|'emoji'):Promise<Buffer|null>{
  try{
    if(raw.byteLength===0||raw.byteLength>MAX_SOURCE_BYTES)return null
    const source=Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength)
    const apng=source.subarray(0,8).equals(PNG_SIGNATURE)?await decodeApng(source,kind):null
    const image=sharp(source,{animated:true,limitInputPixels:MAX_INPUT_PIXELS})
    const meta=apng?null:await image.metadata()
    const frames=apng?.frames.length??meta?.pages??1
    if(frames<=1)return null
    const width=apng?.width??meta!.width,height=apng?.height??meta!.pageHeight??meta!.height
    const maxFrameSide=kind==='emoji'?128:512
    if(!width||!height||width>maxFrameSide||height>maxFrameSide||frames>MAX_FRAMES||width*height*frames>MAX_INPUT_PIXELS)return null
    const outputMax=kind==='emoji'?48:128,scale=Math.min(1,outputMax/Math.max(width,height))
    const outputWidth=Math.max(1,Math.round(width*scale)),outputHeight=Math.max(1,Math.round(height*scale))
    let data:Buffer
    if(apng)data=Buffer.concat(apng.frames)
    else{
      const rawOutput=await image.ensureAlpha().raw().toBuffer({resolveWithObject:true})
      if(rawOutput.info.width!==width||rawOutput.info.height!==height*frames||rawOutput.info.channels!==4||rawOutput.data.length!==width*height*frames*4)return null
      data=rawOutput.data
    }
    if(data.length!==width*height*frames*4)return null
    const scaled=Buffer.alloc(outputWidth*outputHeight*frames*4),frameBytes=width*height*4,scaledFrameBytes=outputWidth*outputHeight*4
    for(let frame=0;frame<frames;frame++){
      const sourceFrame=data.subarray(frame*frameBytes,(frame+1)*frameBytes)
      const resized=await sharp(sourceFrame,{raw:{width,height,channels:4}}).resize(outputWidth,outputHeight,{fit:'fill'}).raw().toBuffer()
      if(resized.length!==scaledFrameBytes)return null
      resized.copy(scaled,frame*scaledFrameBytes)
    }
    const delays=apng?.delays??meta!.delay??[]
    return encodeAtlas(scaled,outputWidth,outputHeight,delays)
  }catch{return null}
}
