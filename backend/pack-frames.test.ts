import {describe,expect,it} from 'bun:test'
import {deflateSync} from 'node:zlib'
import sharp from 'sharp'
import {packFrames} from './pack-frames'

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
function compositedApng(){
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
  return Buffer.concat([signature,chunk('IHDR',ihdr),chunk('acTL',actl),chunk('fcTL',control(0,2,0,0,0)),chunk('IDAT',first),chunk('fcTL',control(1,1,0,1,1)),chunk('fdAT',fdat(2,second)),chunk('fcTL',control(3,1,1,0,0)),chunk('fdAT',fdat(4,third)),chunk('IEND',Buffer.alloc(0))])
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
    expect(await packFrames(new Uint8Array(16*1024*1024+1),'sticker')).toBeNull()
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

  it('rejects frames over the emoji frame limit',async()=>{
    expect(await packFrames(apng(129),'emoji')).toBeNull()
  })
})
