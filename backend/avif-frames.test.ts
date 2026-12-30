import {describe,expect,it} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {avifFrames} from './avif-frames'

import {source} from './fixtures/animated-avif'

async function makeAvif(dir:string,name:string,args:string[]){
  const ffmpeg=Bun.which('ffmpeg')!
  const out=join(dir,name)
  const proc=Bun.spawn([ffmpeg,'-y','-v','error',...args,out],{stdout:'ignore',stderr:'pipe'})
  const err=await new Response(proc.stderr).text()
  const code=await proc.exited
  if(code!==0)throw new Error(`ffmpeg failed (${code}): ${err}`)
  return new Uint8Array(await Bun.file(out).arrayBuffer())
}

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
    const dir=mkdtempSync(join(tmpdir(),'mediachat-avif-alpha-'))
    try{
      const alphaAvif=await makeAvif(dir,'alpha.avif',[
        '-f','lavfi','-i','nullsrc=size=32x32:rate=10',
        '-filter_complex',"[0:v]format=rgba,geq=r='if(lt(N,2),255,0)':g='0':b='if(lt(N,2),0,255)':a='if(lt(X,16),255,if(lt(Y,16),128,0))',split=2[c][a];[c]format=yuv420p[color];[a]format=yuva420p,alphaextract,format=gray[alpha]",
        '-map','[color]','-map','[alpha]','-frames:v','4','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif',
      ])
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

      // Mismatched alpha resolution must be refused
      const mismatchDim=await makeAvif(dir,'mismatch-dim.avif',[
        '-f','lavfi','-i','color=c=red:size=32x32:rate=10',
        '-f','lavfi','-i','color=c=gray:size=16x16:rate=10,format=gray',
        '-map','0:v','-map','1:v','-frames:v','4','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif',
      ])
      expect(await avifFrames(mismatchDim,'sticker')).toBeNull()

      // Mismatched alpha frame count must be refused
      const mismatchFrames=await makeAvif(dir,'mismatch-frames.avif',[
        '-f','lavfi','-i','color=c=red:size=32x32:rate=10,trim=end_frame=4',
        '-f','lavfi','-i','color=c=gray:size=32x32:rate=10,format=gray,trim=end_frame=2',
        '-map','0:v','-map','1:v','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif',
      ])
      expect(await avifFrames(mismatchFrames,'sticker')).toBeNull()

      // Mismatched alpha timing/PTS must be refused
      const mismatchTiming=await makeAvif(dir,'mismatch-timing.avif',[
        '-f','lavfi','-i','color=c=red:size=32x32:rate=10',
        '-f','lavfi','-i','color=c=gray:size=32x32:rate=5,format=gray',
        '-map','0:v','-map','1:v','-frames:v','4','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif',
      ])
      expect(await avifFrames(mismatchTiming,'sticker')).toBeNull()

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
    }finally{
      rmSync(dir,{recursive:true,force:true})
    }
  },20_000)
})
