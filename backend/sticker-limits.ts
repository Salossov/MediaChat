export const STICKER_MAX_BYTES=64*1024*1024
export const STICKER_MAX_FRAMES=1800
export const STICKER_MAX_MS=30_000
export const STICKER_MAX_FPS=60

// MCAN stores a single tiled texture. Include the unused tiles in the last row.
export function stickerFrameSize(width:number,height:number,count:number){
  const longest=Math.max(width,height)
  for(let side=Math.min(128,longest);side>=1;side--){
    const w=Math.max(1,Math.round(width*side/longest))
    const h=Math.max(1,Math.round(height*side/longest))
    if(w*h*count>2_097_152)continue
    for(let cols=Math.min(count,Math.floor(2048/w));cols>=1;cols--){
      const rows=Math.ceil(count/cols)
      if(rows*h>2048)break
      if(cols*w*rows*h<=2_097_152)return {width:w,height:h}
    }
  }
  return {width:1,height:1}
}

// Round timestamps, not individual delays. At 60 fps a frame takes 16 or 17 ms.
export function stickerDelays(delaysMs:number[]):number[]|null{
  if(delaysMs.length<2||delaysMs.length>STICKER_MAX_FRAMES)return null
  let elapsed=0,previous=0
  const delays:number[]=[]
  for(const ms of delaysMs){
    if(!Number.isFinite(ms)||ms<0)return null
    elapsed+=Math.max(10,ms)
    const end=Math.round(elapsed)
    if(end>STICKER_MAX_MS)return null
    delays.push(end-previous)
    previous=end
  }
  const minimum=delays.length*1000/STICKER_MAX_FPS
  // WebP stores integer milliseconds. APNG and AVIF have fractional time bases.
  if(elapsed+1e-6<(delaysMs.every(Number.isInteger)?Math.floor(minimum):minimum))return null
  return delays
}
