import {describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {avifFrames} from './avif-frames'
import {transcodeAvifToWebmVideo,verifyWebmOutput} from './avif-video'

import {source} from './fixtures/animated-avif'

describe('avifFrames',()=>{
  it('returns null for static, malformed, and oversized inputs',async()=>{
    const staticPng=await sharp({create:{width:1,height:1,channels:4,background:{r:1,g:2,b:3,alpha:1}}}).png().toBuffer()
    expect(await avifFrames(staticPng,'sticker')).toBeNull()
    expect(await avifFrames(new Uint8Array([0,1,2]),'sticker')).toBeNull()
    expect(await avifFrames(new Uint8Array(16*1024*1024+1),'sticker')).toBeNull()
  })

  it.skipIf(!Bun.which('ffmpeg')||!Bun.which('ffprobe'))('decodes an animated AVIF with visible frame motion and timing',async()=>{
    const packed=await avifFrames(source,'sticker')
    expect(packed).not.toBeNull()
    const data=packed!,width=data.readUInt16BE(4),height=data.readUInt16BE(6),columns=data.readUInt16BE(8)
    expect(data.subarray(0,4).toString()).toBe('MCAN')
    expect(data.readUInt16BE(10)).toBe(2)
    expect(data.readUInt16BE(12)).toBe(500)
    const atlas=await sharp(data.subarray(16)).ensureAlpha().raw().toBuffer({resolveWithObject:true})
    const firstX=0,secondX=(1%columns)*width,secondY=Math.floor(1/columns)*height
    const pixel=(x:number,y:number)=>[...atlas.data.subarray((y*atlas.info.width+x)*4,(y*atlas.info.width+x)*4+3)]
    expect(pixel(firstX,0)[0]).toBeGreaterThan(pixel(firstX,0)[2])
    expect(pixel(secondX,secondY)[2]).toBeGreaterThan(pixel(secondX,secondY)[0])
  })

  it.skipIf(!Bun.which('ffmpeg')||!Bun.which('ffprobe'))('merges matching auxiliary alpha into MCAN and refuses corrupt or unmatched alpha',async()=>{
    const alphaAvif=await Bun.file(new URL('./fixtures/animated-alpha.avif',import.meta.url)).bytes()
    const packed=await avifFrames(alphaAvif,'sticker')
    expect(packed).not.toBeNull()
    const data=packed!,width=data.readUInt16BE(4),height=data.readUInt16BE(6),columns=data.readUInt16BE(8),frames=data.readUInt16BE(10)
    expect(data.subarray(0,4).toString()).toBe('MCAN')
    expect(frames).toBe(4)
    const atlas=await sharp(data.subarray(12+frames*2)).ensureAlpha().raw().toBuffer({resolveWithObject:true})
    const px=(frame:number,x:number,y:number)=>{
      const ox=(frame%columns)*width+x,oy=Math.floor(frame/columns)*height+y
      const off=(oy*atlas.info.width+ox)*4
      return [...atlas.data.subarray(off,off+4)]
    }
    // Frame 0: red color with opaque left, semi-transparent top-right, transparent bottom-right
    expect(px(0,4,4)[0]).toBeGreaterThan(px(0,4,4)[2])
    expect(px(0,4,4)[3]).toBeGreaterThanOrEqual(245)
    expect(px(0,24,4)[3]).toBeGreaterThanOrEqual(105)
    expect(px(0,24,4)[3]).toBeLessThanOrEqual(150)
    expect(px(0,24,24)[3]).toBeLessThanOrEqual(10)
    // Frame 2: blue color with preserved alpha
    expect(px(2,4,4)[2]).toBeGreaterThan(px(2,4,4)[0])
    expect(px(2,4,4)[3]).toBeGreaterThanOrEqual(245)
    expect(px(2,24,24)[3]).toBeLessThanOrEqual(10)

    for(const mismatch of ['size','frames','timing']){
      const fixture=new URL(`./fixtures/animated-alpha-mismatched-${mismatch}.avif`,import.meta.url)
      expect(await avifFrames(await Bun.file(fixture).bytes(),'sticker')).toBeNull()
    }

    // Auxiliary alpha marker without a matching animated alpha track must be refused
    const urn=Buffer.from('urn:mpeg:mpegB:cicp:systems:auxiliary:alpha\0','ascii')
    const auxC=Buffer.alloc(12+urn.length)
    auxC.writeUInt32BE(auxC.length,0)
    auxC.write('auxC',4,'ascii')
    urn.copy(auxC,12)
    const ipco=Buffer.alloc(8+auxC.length)
    ipco.writeUInt32BE(ipco.length,0)
    ipco.write('ipco',4,'ascii')
    auxC.copy(ipco,8)
    const iprp=Buffer.alloc(8+ipco.length)
    iprp.writeUInt32BE(iprp.length,0)
    iprp.write('iprp',4,'ascii')
    ipco.copy(iprp,8)
    const spoofed=Buffer.concat([source,iprp])
    expect(await avifFrames(spoofed,'sticker')).toBeNull()
  },20_000)

  it.skipIf(!Bun.which('ffmpeg')||!Bun.which('ffprobe'))('transcodes opaque AVIF into silent VP9 WebM',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'mediachat-avif-video-'))
    try{
      const input=join(dir,'input.avif')
      const output=join(dir,'output.webm')
      await Bun.write(input,source)
      expect(await transcodeAvifToWebmVideo(input,output,'sticker')).toEqual({status:'ok'})
      expect(await verifyWebmOutput(output,2,16,16)).toMatchObject({ok:true,frames:2})
    }finally{
      rmSync(dir,{recursive:true,force:true})
    }
  },20_000)
})
