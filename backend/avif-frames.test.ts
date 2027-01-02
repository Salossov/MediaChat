import {describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {avifFrames} from './avif-frames'
import {transcodeAvifToWebmVideo,verifyWebmOutput} from './avif-video'
import {STICKER_MAX_BYTES,STICKER_MAX_FRAMES,stickerFrameSize} from './sticker-limits'
import {generateStickerPages} from './sticker-pages'

import {source} from './fixtures/animated-avif'

const ffmpeg=Bun.which('ffmpeg')
const missingTools=!ffmpeg||!Bun.which('ffprobe')

async function generateAvif(output:string,size:number,fps:number,frames:number){
  const result=Bun.spawnSync([ffmpeg!,'-v','error','-f','lavfi','-i',`color=red:s=${size}x${size}:r=${fps}`,
    '-frames:v',String(frames),'-c:v','libaom-av1','-cpu-used','8','-threads','2','-crf','40',output])
  if(result.exitCode!==0)throw new Error(new TextDecoder().decode(result.stderr))
  return Bun.file(output).bytes()
}

describe('avifFrames',()=>{
  it('returns null for static, malformed, and oversized inputs',async()=>{
    const staticPng=await sharp({create:{width:1,height:1,channels:4,background:{r:1,g:2,b:3,alpha:1}}}).png().toBuffer()
    expect(await avifFrames(staticPng,'sticker')).toBeNull()
    expect(await avifFrames(new Uint8Array([0,1,2]),'sticker')).toBeNull()
    expect(await avifFrames(new Uint8Array(STICKER_MAX_BYTES+1),'sticker')).toBeNull()
    expect(await avifFrames(new Uint8Array(16*1024*1024+1),'emoji')).toBeNull()
  })

  it.skipIf(missingTools)('decodes an animated AVIF with visible frame motion and timing',async()=>{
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

  it.skipIf(missingTools)('accepts a sticker at the compressed byte limit',async()=>{
    const input=Buffer.alloc(STICKER_MAX_BYTES)
    input.set(source)
    input.writeUInt32BE(input.length-source.length,source.length)
    input.write('free',source.length+4,'ascii')
    expect(await avifFrames(input,'sticker')).not.toBeNull()
    expect(await avifFrames(input,'emoji')).toBeNull()
  },20_000)

  it.skipIf(missingTools)('packs a 512px sticker with 1800 frames at 60 fps for 30 seconds',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'mediachat-avif-long-'))
    try{
      const input=await generateAvif(join(dir,'long.avif'),512,60,STICKER_MAX_FRAMES)
      const packed=await avifFrames(input,'sticker')
      expect(packed).not.toBeNull()
      const data=packed!,frames=data.readUInt16BE(10)
      const size=stickerFrameSize(512,512,frames)
      expect(data.subarray(0,4).toString()).toBe('MCAN')
      expect(frames).toBe(STICKER_MAX_FRAMES)
      expect(data.readUInt16BE(4)).toBe(size.width)
      expect(data.readUInt16BE(6)).toBe(size.height)
      let duration=0
      for(let index=0;index<frames;index++)duration+=data.readUInt16BE(12+index*2)
      expect(duration).toBe(30_000)
    }finally{
      rmSync(dir,{recursive:true,force:true})
    }
  },60_000)

  it.skipIf(missingTools)('rejects stickers beyond playback or source dimensions and retains the emoji frame limit',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'mediachat-avif-limits-'))
    try{
      const cases=[
        {name:'frame-count',size:16,fps:60,frames:STICKER_MAX_FRAMES+1},
        {name:'duration',size:16,fps:1,frames:31},
        {name:'frame-rate',size:16,fps:61,frames:2},
        {name:'width-and-height',size:514,fps:1,frames:2},
      ]
      for(const {name,size,fps,frames} of cases){
        const input=await generateAvif(join(dir,`${name}.avif`),size,fps,frames)
        expect(await avifFrames(input,'sticker'),name).toBeNull()
      }
      const input=await generateAvif(join(dir,'emoji.avif'),16,6,121)
      expect(await avifFrames(input,'sticker')).not.toBeNull()
      expect(await avifFrames(input,'emoji')).toBeNull()
    }finally{
      rmSync(dir,{recursive:true,force:true})
    }
  },30_000)

  it.skipIf(missingTools)('merges matching auxiliary alpha into MCAN and refuses corrupt or unmatched alpha',async()=>{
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

    const poster=await avifFrames(alphaAvif,'poster')
    expect(poster).not.toBeNull()
    const first=await sharp(poster!).raw().toBuffer({resolveWithObject:true})
    expect(first.info).toMatchObject({width,height,channels:4})
    const transparentPixel=(24*width+24)*4+3
    expect(first.data[transparentPixel]).toBeLessThanOrEqual(10)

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

  it.skipIf(missingTools)('transcodes opaque AVIF into silent VP9 WebM',async()=>{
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

describe('animated AVIF sticker pages',()=>{
  it.skipIf(missingTools)('streams full-resolution pages with exact cumulative packet timing',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'mediachat-avif-pages-'))
    try{
      const input=await generateAvif(join(dir,'pages.avif'),512,60,17)
      let first=0,elapsed=0
      expect(await generateStickerPages(input,'image/avif',async page=>{
        const count=Math.min(8,17-first),columns=page.readUInt16BE(8)
        expect(page.subarray(0,4).toString()).toBe('MCP1')
        expect([page.readUInt16BE(4),page.readUInt16BE(6),page.readUInt16BE(10),page.readUInt16BE(12),page.readUInt16BE(14)])
          .toEqual([512,512,count,first,17])
        const atlas=await sharp(page.subarray(16+count*2)).raw().toBuffer({resolveWithObject:true})
        expect(atlas.info).toMatchObject({width:512*columns,height:512*Math.ceil(count/columns),channels:4})
        expect(atlas.data[0]).toBeGreaterThan(240)
        expect(atlas.data[3]).toBe(255)
        for(let index=0;index<count;index++){
          elapsed+=page.readUInt16BE(16+index*2)
          expect(elapsed).toBe(Math.round((first+index+1)*1000/60))
        }
        first+=count
      })).toBe(true)
      expect(first).toBe(17)

      let emitted=0
      expect(await generateStickerPages(input,'image/avif',async()=>{emitted++;throw new Error('Disconnected')})).toBe(false)
      expect(emitted).toBe(1)
    }finally{
      rmSync(dir,{recursive:true,force:true})
    }
  },20_000)

  it.skipIf(missingTools)('merges AVIF auxiliary alpha and rejects mismatched timing before emitting',async()=>{
    const input=await Bun.file(new URL('./fixtures/animated-alpha.avif',import.meta.url)).bytes()
    let emitted=0
    expect(await generateStickerPages(input,'image/avif',async page=>{
      emitted++
      const width=page.readUInt16BE(4),height=page.readUInt16BE(6),columns=page.readUInt16BE(8),count=page.readUInt16BE(10)
      expect([width,height,count]).toEqual([32,32,4])
      const atlas=await sharp(page.subarray(16+count*2)).raw().toBuffer({resolveWithObject:true})
      const pixel=(frame:number,x:number,y:number)=>{
        const offset=((Math.floor(frame/columns)*height+y)*atlas.info.width+frame%columns*width+x)*4
        return atlas.data.subarray(offset,offset+4)
      }
      expect(pixel(0,4,4)[3]).toBeGreaterThanOrEqual(245)
      expect(pixel(0,24,4)[3]).toBeGreaterThanOrEqual(105)
      expect(pixel(0,24,4)[3]).toBeLessThanOrEqual(150)
      expect(pixel(2,24,24)[3]).toBeLessThanOrEqual(10)
      expect(pixel(2,4,4)[2]).toBeGreaterThan(pixel(2,4,4)[0])
    })).toBe(true)
    expect(emitted).toBe(1)

    const mismatched=await Bun.file(new URL('./fixtures/animated-alpha-mismatched-timing.avif',import.meta.url)).bytes()
    expect(await generateStickerPages(mismatched,'image/avif',async()=>{emitted++})).toBe(false)
    expect(emitted).toBe(1)
  },20_000)
})
