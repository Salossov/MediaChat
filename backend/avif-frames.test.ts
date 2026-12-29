import {describe,expect,it} from 'bun:test'
import sharp from 'sharp'
import {avifFrames} from './avif-frames'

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
})
