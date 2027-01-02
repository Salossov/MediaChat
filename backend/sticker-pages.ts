import {readStickerAvif} from './avif-frames'
import {copyTile,createAtlas,encodeAtlasPng,MAX_ATLAS_BYTES,readStickerImage} from './pack-frames'

const MAX_PAGE_FRAMES=120
const PAGE_HEADER_BYTES=16

export async function generateStickerPages(raw:Uint8Array,mime:string,emit:(page:Buffer)=>Promise<void>):Promise<boolean>{
  try{
    const type=mime.split(';',1)[0].trim().toLowerCase()
    const animation=type==='image/avif'?await readStickerAvif(raw):readStickerImage(raw,type)
    if(!animation)return false
    const {width,height,delays}=animation,total=delays.length
    let count=Math.min(MAX_PAGE_FRAMES,total)
    let atlas=createAtlas(width,height,count)
    while(!atlas&&count>1)atlas=createAtlas(width,height,--count)
    if(!atlas)return false

    let page=atlas,first=0,pageCount=count
    const emitPage=async()=>{
      const png=await encodeAtlasPng(page)
      const headerBytes=PAGE_HEADER_BYTES+pageCount*2
      if(headerBytes+png.length>MAX_ATLAS_BYTES)throw new Error('Sticker page exceeds byte limit')
      const payload=Buffer.allocUnsafe(headerBytes+png.length)
      payload.write('MCP1',0,'ascii')
      payload.writeUInt16BE(width,4)
      payload.writeUInt16BE(height,6)
      payload.writeUInt16BE(page.columns,8)
      payload.writeUInt16BE(pageCount,10)
      payload.writeUInt16BE(first,12)
      payload.writeUInt16BE(total,14)
      for(let index=0;index<pageCount;index++)payload.writeUInt16BE(delays[first+index],PAGE_HEADER_BYTES+index*2)
      png.copy(payload,headerBytes)
      await emit(payload)
    }

    await animation.decode(async(frame,index)=>{
      copyTile(page,frame,index-first)
      if(index+1===first+pageCount&&index+1<total){
        await emitPage()
        first=index+1
        if(total-first<count){
          pageCount=total-first
          const lastPage=createAtlas(width,height,pageCount)
          if(!lastPage)throw new Error('Invalid final sticker page layout')
          page=lastPage
        }
      }
    })
    await emitPage()
    return true
  }catch{return false}
}
