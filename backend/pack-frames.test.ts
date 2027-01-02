import {describe,expect,it} from 'bun:test'
import {deflateSync} from 'node:zlib'
import sharp from 'sharp'
import {encodeAtlas,packFrames} from './pack-frames'
import {generateStickerPages} from './sticker-pages'
import {STICKER_MAX_BYTES,STICKER_MAX_FRAMES} from './sticker-limits'

const signature=Buffer.from([137,80,78,71,13,10,26,10])
const crcTable=Array.from({length:256},(_,n)=>{
  let c=n
  for(let bit=0;bit<8;bit++)c=(c&1)?0xedb88320^(c>>>1):c>>>1
  return c>>>0
})
function crc32(data:Buffer){
  let c=0xffffffff
  for(const byte of data)c=crcTable[(c^byte)&255]^(c>>>8)
  return (c^0xffffffff)>>>0
}
function chunk(type:string,data:Buffer){
  const tag=Buffer.from(type),out=Buffer.alloc(data.length+12)
  out.writeUInt32BE(data.length);tag.copy(out,4);data.copy(out,8)
  out.writeUInt32BE(crc32(Buffer.concat([tag,data])),data.length+8)
  return out
}
function apng(width=2){
  const height=1
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6
  const actl=Buffer.alloc(8);actl.writeUInt32BE(2);actl.writeUInt32BE(0,4)
  const control=(sequence:number,delay:number)=>{
    const data=Buffer.alloc(26);data.writeUInt32BE(sequence);data.writeUInt32BE(width,4);data.writeUInt32BE(height,8)
    data.writeUInt16BE(delay,20);data.writeUInt16BE(100,22);data[24]=0;data[25]=0
    return data
  }
  const first=deflateSync(Buffer.from([0,...Array.from({length:width},(_,x)=>x===0?[255,0,0,255]:[0,255,0,128]).flat()]))
  const second=deflateSync(Buffer.from([0,...Array.from({length:width},(_,x)=>x===0?[0,0,255,255]:[255,255,0,0]).flat()]))
  const fdat=Buffer.alloc(second.length+4);fdat.writeUInt32BE(2);second.copy(fdat,4)
  return Buffer.concat([signature,chunk('IHDR',ihdr),chunk('acTL',actl),chunk('fcTL',control(0,0)),chunk('IDAT',first),chunk('fcTL',control(1,3)),chunk('fdAT',fdat),chunk('IEND',Buffer.alloc(0))])
}
function compositedApng(dispose=1){
  const width=2,height=1
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6
  const actl=Buffer.alloc(8);actl.writeUInt32BE(3)
  const control=(sequence:number,w:number,x:number,dispose:number,blend:number)=>{
    const data=Buffer.alloc(26);data.writeUInt32BE(sequence);data.writeUInt32BE(w,4);data.writeUInt32BE(1,8);data.writeUInt32BE(x,12)
    data.writeUInt16BE(10,20);data.writeUInt16BE(100,22);data[24]=dispose;data[25]=blend
    return data
  }
  const frame=(pixels:number[])=>deflateSync(Buffer.from([0,...pixels]))
  const first=frame([0,255,0,255,0,255,0,255])
  const second=frame([255,0,0,128])
  const third=frame([0,0,255,255])
  const fdat=(sequence:number,data:Buffer)=>{const out=Buffer.alloc(data.length+4);out.writeUInt32BE(sequence);data.copy(out,4);return out}
  return Buffer.concat([signature,chunk('IHDR',ihdr),chunk('acTL',actl),chunk('fcTL',control(0,2,0,0,0)),chunk('IDAT',first),chunk('fcTL',control(1,1,0,dispose,1)),chunk('fdAT',fdat(2,second)),chunk('fcTL',control(3,1,1,0,0)),chunk('fdAT',fdat(4,third)),chunk('IEND',Buffer.alloc(0))])
}

function timedApng(width:number,height:number,count:number,numerator:number,denominator:number,transparentCorner=false){
  const ihdr=Buffer.alloc(13)
  ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6
  const actl=Buffer.alloc(8)
  actl.writeUInt32BE(count)
  const solid=(color:number)=>{
    const rowBytes=width*4+1,rows=Buffer.alloc(rowBytes*height)
    for(let i=0;i<height;i++){
      for(let x=0;x<width;x++){
        rows[i*rowBytes+x*4+1+color]=255
        rows[i*rowBytes+x*4+4]=255
      }
    }
    if(transparentCorner)rows[rows.length-1]=0
    return deflateSync(rows)
  }
  const first=solid(0),last=solid(2),transparent=deflateSync(Buffer.alloc(5))
  const chunks=[signature,chunk('IHDR',ihdr),chunk('acTL',actl)]
  let sequence=0
  for(let i=0;i<count;i++){
    const control=Buffer.alloc(26)
    const full=i===0||i===count-1
    control.writeUInt32BE(sequence++)
    control.writeUInt32BE(full?width:1,4);control.writeUInt32BE(full?height:1,8)
    control.writeUInt16BE(numerator,20);control.writeUInt16BE(denominator,22)
    control[25]=i===0?0:1
    chunks.push(chunk('fcTL',control))
    if(i===0)chunks.push(chunk('IDAT',first))
    else{
      const pixels=i===count-1?last:transparent,data=Buffer.alloc(pixels.length+4)
      data.writeUInt32BE(sequence++);pixels.copy(data,4)
      chunks.push(chunk('fdAT',data))
    }
  }
  chunks.push(chunk('IEND',Buffer.alloc(0)))
  return Buffer.concat(chunks)
}

function riffChunk(type:string,data:Buffer){
  const out=Buffer.alloc(8+data.length+(data.length%2))
  out.write(type,0,'ascii');out.writeUInt32LE(data.length,4);data.copy(out,8)
  return out
}

function webpAnimation(width:number,height:number,frames:{pixels:Buffer,width:number,height:number,x?:number,delay:number,flags:number}[]){
  const extended=Buffer.alloc(10)
  extended[0]=0x12
  extended.writeUIntLE(width-1,4,3);extended.writeUIntLE(height-1,7,3)
  const chunks=[riffChunk('VP8X',extended),riffChunk('ANIM',Buffer.alloc(6))]
  for(const frame of frames){
    const control=Buffer.alloc(16)
    control.writeUIntLE((frame.x??0)/2,0,3)
    control.writeUIntLE(frame.width-1,6,3);control.writeUIntLE(frame.height-1,9,3)
    control.writeUIntLE(frame.delay,12,3);control[15]=frame.flags
    // Drop the standalone VP8X header so ANMF contains only frame subchunks.
    const start=frame.pixels.toString('ascii',12,16)==='VP8X'?30:12
    chunks.push(riffChunk('ANMF',Buffer.concat([control,frame.pixels.subarray(start)])))
  }
  const content=Buffer.concat([Buffer.from('WEBP'),...chunks]),header=Buffer.alloc(8)
  header.write('RIFF',0,'ascii');header.writeUInt32LE(content.length,4)
  return Buffer.concat([header,content])
}

async function readAtlas(data:Buffer,headerBytes=12){
  const width=data.readUInt16BE(4),height=data.readUInt16BE(6),columns=data.readUInt16BE(8),count=data.readUInt16BE(10)
  const delays=Array.from({length:count},(_,i)=>data.readUInt16BE(headerBytes+i*2))
  const atlas=await sharp(data.subarray(headerBytes+count*2)).ensureAlpha().raw().toBuffer({resolveWithObject:true})
  const pixel=(frame:number,x=0,y=0)=>{
    const column=frame%columns*width+x,row=Math.floor(frame/columns)*height+y
    const start=(row*atlas.info.width+column)*4
    return [...atlas.data.subarray(start,start+4)]
  }
  return {atlas,delays,pixel}
}

describe('packFrames',()=>{
  it('packs APNG frames as RGBA tiles and clamps short delays',async()=>{
    const packed=await packFrames(apng(),'sticker')
    expect(packed).not.toBeNull()
    const data=packed!
    expect(data.subarray(0,4).toString()).toBe('MCAN')
    expect([data.readUInt16BE(4),data.readUInt16BE(6),data.readUInt16BE(8),data.readUInt16BE(10)]).toEqual([2,1,2,2])
    expect([data.readUInt16BE(12),data.readUInt16BE(14)]).toEqual([10,30])
    const decoded=await sharp(data.subarray(16),{limitInputPixels:100}).ensureAlpha().raw().toBuffer({resolveWithObject:true})
    expect([decoded.info.width,decoded.info.height]).toEqual([4,1])
    expect([...decoded.data]).toEqual([255,0,0,255,0,255,0,128,0,0,255,255,255,255,0,0])
  })

  it('returns null for static images and sources over the byte limit',async()=>{
    const staticPng=await sharp({create:{width:1,height:1,channels:4,background:{r:1,g:2,b:3,alpha:1}}}).png().toBuffer()
    expect(await packFrames(staticPng,'sticker')).toBeNull()
    const source=apng()
    const oversized=new Uint8Array(STICKER_MAX_BYTES+1)
    oversized.set(source)
    expect(await packFrames(oversized,'sticker')).toBeNull()
    const padded=Buffer.concat([source.subarray(0,-12),chunk('npAd',Buffer.alloc(16*1024*1024)),source.subarray(-12)])
    expect(await packFrames(padded,'sticker')).not.toBeNull()
    expect(await packFrames(padded,'emoji')).toBeNull()
  })

  it('composites APNG over-blend and background disposal onto transparent RGBA frames',async()=>{
    const packed=await packFrames(compositedApng(),'sticker')
    expect(packed).not.toBeNull()
    const data=packed!,cols=data.readUInt16BE(8),frameCount=data.readUInt16BE(10)
    const width=data.readUInt16BE(4),height=data.readUInt16BE(6),atlasWidth=cols*width,atlasHeight=Math.ceil(frameCount/cols)*height
    const pixels=await sharp(data.subarray(12+frameCount*2)).ensureAlpha().raw().toBuffer({resolveWithObject:true})
    const frame=(index:number)=>{
      const x=(index%cols)*width,y=Math.floor(index/cols)*height
      return [...Array.from({length:height},(_,row)=>[...pixels.data.subarray(((y+row)*atlasWidth+x)*4,((y+row)*atlasWidth+x+width)*4)])].flat(2)
    }
    expect(frame(1)).toEqual([128,127,0,255,0,255,0,255])
    expect(frame(2)).toEqual([0,0,0,0,0,0,255,255])
    expect(atlasHeight).toBe(1)
  })

  it('decodes animated WebP frames and delays',async()=>{
    const raw=Buffer.from([255,0,0,255,0,0,255,255])
    const webp=await sharp(raw,{raw:{width:1,height:2,channels:4,pageHeight:1}}).webp({lossless:true,delay:[0,25]}).toBuffer()
    const packed=await packFrames(webp,'sticker')
    expect(packed).not.toBeNull()
    const data=packed!
    expect([data.readUInt16BE(12),data.readUInt16BE(14)]).toEqual([100,25])
    const pixels=await sharp(data.subarray(16)).ensureAlpha().raw().toBuffer({resolveWithObject:true})
    expect([...pixels.data]).toEqual([255,0,0,255,0,0,255,255])
  })

  it('restores previous APNG pixels after disposal',async()=>{
    const packed=await packFrames(compositedApng(2),'sticker')
    expect(packed).not.toBeNull()
    const {pixel}=await readAtlas(packed!)
    expect(pixel(2)).toEqual([0,255,0,255])
    expect(pixel(2,1)).toEqual([0,0,255,255])
  })

  it('blends offset WebP frames and clears only the disposed rectangle',async()=>{
    const green={r:0,g:255,b:0,alpha:1},red={r:255,g:0,b:0,alpha:0.5},blue={r:0,g:0,b:255,alpha:1}
    const still=(width:number,background:typeof green,lossless=true)=>sharp({create:{width,height:1,channels:4,background}}).webp({lossless,quality:100}).toBuffer()
    const [first,second,third]=await Promise.all([still(4,green),still(1,red,false),still(1,blue)])
    expect(second.includes(Buffer.from('ALPH'))).toBe(true)
    const source=webpAnimation(4,1,[
      {pixels:first,width:4,height:1,delay:20,flags:2},
      {pixels:second,width:1,height:1,x:2,delay:20,flags:1},
      {pixels:third,width:1,height:1,delay:20,flags:2},
    ])
    const packed=await packFrames(source,'sticker')
    expect(packed).not.toBeNull()
    const {pixel}=await readAtlas(packed!)
    expect(pixel(1,0)).toEqual([0,255,0,255])
    const blended=pixel(1,2)
    expect(blended[0]).toBeGreaterThan(120)
    expect(blended[1]).toBeGreaterThan(120)
    expect(blended[3]).toBe(255)
    expect(pixel(2,0)).toEqual([0,0,255,255])
    expect(pixel(2,2)).toEqual([0,0,0,0])
    expect(pixel(2,3)).toEqual([0,255,0,255])
  })

  it('scales animated sticker sources to the 128 pixel output size',async()=>{
    const apngPacked=await packFrames(apng(256),'sticker')
    expect(apngPacked).not.toBeNull()
    expect([apngPacked!.readUInt16BE(4),apngPacked!.readUInt16BE(6)]).toEqual([128,1])
    const width=256,height=128,raw=Buffer.alloc(width*height*2*4)
    raw.fill(255)
    raw.fill(0,width*height*4,width*height*8)
    for(let i=3;i<width*height*8;i+=4)raw[i]=255
    const webp=await sharp(raw,{raw:{width,height:height*2,channels:4,pageHeight:height}}).webp({lossless:true,delay:[20,40]}).toBuffer()
    const packed=await packFrames(webp,'sticker')
    expect(packed).not.toBeNull()
    expect([packed!.readUInt16BE(4),packed!.readUInt16BE(6)]).toEqual([128,64])
  })

  it('scales accepted emoji sources to 48 pixels and rejects sources above 128',async()=>{
    const accepted=await packFrames(apng(128),'emoji')
    expect(accepted).not.toBeNull()
    expect([accepted!.readUInt16BE(4),accepted!.readUInt16BE(6)]).toEqual([48,1])
    expect(await packFrames(apng(129),'emoji')).toBeNull()
  })

  it('preserves the emoji frame limit independently of the sticker limit',async()=>{
    const source=timedApng(1,1,121,1,50)
    expect(await packFrames(source,'emoji')).toBeNull()
    expect(await packFrames(source,'sticker')).not.toBeNull()
  })

  it('packs a 512 pixel APNG at 60 fps for 30 seconds into a bounded atlas',async()=>{
    const source=timedApng(512,512,STICKER_MAX_FRAMES,1,60)
    const packed=await packFrames(source,'sticker')
    expect(packed).not.toBeNull()
    const {atlas,delays,pixel}=await readAtlas(packed!)
    expect(delays.length).toBe(STICKER_MAX_FRAMES)
    expect(new Set(delays)).toEqual(new Set([16,17]))
    expect(delays.reduce((sum,delay)=>sum+delay,0)).toBe(30_000)
    expect(atlas.info.width).toBeLessThanOrEqual(2048)
    expect(atlas.info.height).toBeLessThanOrEqual(2048)
    expect(atlas.info.width*atlas.info.height).toBeLessThanOrEqual(2_097_152)
    expect(pixel(0)).toEqual([255,0,0,255])
    expect(pixel(STICKER_MAX_FRAMES-1)).toEqual([0,0,255,255])
  },30_000)

  it('packs a 30-second WebP whose full decoded frames exceed the old pixel limit',async()=>{
    const width=512,height=20
    const first=await sharp({create:{width,height,channels:4,background:{r:255,g:0,b:0,alpha:1}}}).webp({lossless:true}).toBuffer()
    const next=await sharp({create:{width:1,height:1,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).webp({lossless:true}).toBuffer()
    const frames=Array.from({length:STICKER_MAX_FRAMES},(_,i)=>({
      pixels:i===0?first:next,width:i===0?width:1,height:i===0?height:1,delay:i%3===0?16:17,flags:i===0?2:0,
    }))
    const packed=await packFrames(webpAnimation(width,height,frames),'sticker')
    expect(packed).not.toBeNull()
    const {atlas,delays,pixel}=await readAtlas(packed!)
    expect(delays.length).toBe(STICKER_MAX_FRAMES)
    expect(delays.reduce((sum,delay)=>sum+delay,0)).toBe(30_000)
    expect(atlas.info.width*atlas.info.height).toBeLessThanOrEqual(2_097_152)
    expect(pixel(STICKER_MAX_FRAMES-1)).toEqual([255,0,0,255])
  },30_000)

  it('rejects stickers over the side, frame count, duration or frame rate limits',async()=>{
    expect(await packFrames(apng(513),'sticker')).toBeNull()
    expect(await packFrames(timedApng(1,1,STICKER_MAX_FRAMES+1,1,60),'sticker')).toBeNull()
    expect(await packFrames(timedApng(1,1,2,151,10),'sticker')).toBeNull()
    expect(await packFrames(timedApng(1,1,60,1,61),'sticker')).toBeNull()
  })

  it('accepts long predecoded AVIF tiles through the unchanged atlas interface',async()=>{
    const packed=await encodeAtlas(Buffer.alloc(32*32*STICKER_MAX_FRAMES*4),32,32,Array.from({length:STICKER_MAX_FRAMES},(_,i)=>i%3===0?16:17))
    expect(packed).not.toBeNull()
    expect(packed!.readUInt16BE(10)).toBe(STICKER_MAX_FRAMES)
    expect(await encodeAtlas(Buffer.alloc(128*128*128*4),128,128,Array(128).fill(20))).not.toBeNull()
    expect(await encodeAtlas(Buffer.alloc(128*128*129*4),128,128,Array(129).fill(20))).toBeNull()
  })
})

describe('generateStickerPages',()=>{
  it('streams 512 pixel APNG tiles with contiguous offsets, alpha and globally rounded delays',async()=>{
    const total=17,source=timedApng(512,512,total,1,60,true)
    let first=0,elapsed=0
    expect(await generateStickerPages(source,'image/apng',async page=>{
      const count=Math.min(8,total-first),columns=page.readUInt16BE(8)
      expect(page.subarray(0,4).toString()).toBe('MCP1')
      expect([page.readUInt16BE(4),page.readUInt16BE(6),page.readUInt16BE(10),page.readUInt16BE(12),page.readUInt16BE(14)])
        .toEqual([512,512,count,first,total])
      expect(page.length).toBeLessThanOrEqual(9*1024*1024)
      const {atlas,delays,pixel}=await readAtlas(page,16)
      expect(atlas.info.width).toBe(512*columns)
      expect(atlas.info.height).toBe(512*Math.ceil(count/columns))
      expect(atlas.info.width).toBeLessThanOrEqual(2048)
      expect(atlas.info.height).toBeLessThanOrEqual(2048)
      expect(atlas.info.width*atlas.info.height).toBeLessThanOrEqual(2_097_152)
      for(let index=0;index<count;index++){
        elapsed+=delays[index]
        expect(elapsed).toBe(Math.round((first+index+1)*1000/60))
        expect(pixel(index,511,510)).toEqual(first+index===total-1?[0,0,255,255]:[255,0,0,255])
        expect(pixel(index,511,511)[3]).toBe(0)
      }
      first+=count
    })).toBe(true)
    expect(first).toBe(total)
  })

  it('emits completed pages before decoding later frames and stops on a rejected emit',async()=>{
    const source=timedApng(512,512,9,1,60)
    const start=source.lastIndexOf('fdAT')-4
    const corrupt=Buffer.concat([source.subarray(0,start),chunk('fdAT',Buffer.from([0,0,0,16,255])),source.subarray(-12)])
    let emitted=0
    expect(await generateStickerPages(corrupt,'image/png',async()=>{emitted++})).toBe(false)
    expect(emitted).toBe(1)

    emitted=0
    expect(await generateStickerPages(source,'image/png',async()=>{emitted++;throw new Error('Disconnected')})).toBe(false)
    expect(emitted).toBe(1)
  })

  it('preserves WebP alpha and integer delays across the 120-frame page cap',async()=>{
    const make=(color:{r:number,g:number,b:number,alpha:number})=>sharp({create:{width:1,height:1,channels:4,background:color}})
      .webp({lossless:true}).toBuffer()
    const [red,blue]=await Promise.all([make({r:255,g:0,b:0,alpha:0.5}),make({r:0,g:0,b:255,alpha:1})])
    const source=webpAnimation(1,1,Array.from({length:121},(_,index)=>({pixels:index===120?blue:red,width:1,height:1,delay:index===120?45:20,flags:2})))
    let first=0
    expect(await generateStickerPages(source,'image/webp',async page=>{
      expect(page.readUInt16BE(12)).toBe(first)
      const {delays,pixel}=await readAtlas(page,16)
      if(first===0){
        expect(delays).toEqual(Array(120).fill(20))
        expect(pixel(119)).toEqual([255,0,0,128])
      }else{
        expect(delays).toEqual([45])
        expect(pixel(0)).toEqual([0,0,255,255])
      }
      first+=delays.length
    })).toBe(true)
    expect(first).toBe(121)
  })

  it('refuses static images, unsupported types and invalid dimensions without emitting',async()=>{
    const png=await sharp({create:{width:1,height:1,channels:4,background:'red'}}).png().toBuffer()
    let emitted=0
    const emit=async()=>{emitted++}
    expect(await generateStickerPages(png,'image/png',emit)).toBe(false)
    expect(await generateStickerPages(apng(),'image/gif',emit)).toBe(false)
    expect(await generateStickerPages(apng(513),'image/apng',emit)).toBe(false)
    expect(emitted).toBe(0)
  })
})
