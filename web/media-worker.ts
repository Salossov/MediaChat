type MediaInfo = import('./src/media').Media
type Conversion = import('./src/media').Options
type EstimateRequest = Extract<import('./src/media').Request,{estimate:Conversion}>
type Packet = import('./src/media').Request | import('./src/render').RenderRequest
type Bytes = Uint8Array<ArrayBuffer>
type FFmpeg = {
  FS:{
    analyzePath(path:string):{exists:boolean}
    unlink(path:string):void
    writeFile(path:string,bytes:Bytes):void
    readFile(path:string):Bytes
    filesystems:{WORKERFS:unknown}
    mkdir(path:string):void
    rmdir(path:string):void
    mount(type:unknown,options:{blobs:{name:string,data:Blob}[]},mountpoint:string):void
    unmount(path:string):void
  }
  setThreads(n:number):void
  reset():void
  setLogger(callback:(line:{message:string})=>void):void
  exec(...args:string[]):number
  ffprobe(...args:string[]):number
}
type AvifEncoder = import('@jsquash/avif/codec/enc/avif_enc').AVIFModule
declare const ffData:string,avData:string
declare function createFFmpegCore(config:{mainScriptUrlOrBlob:string}):Promise<FFmpeg>
declare function Module(config:{wasmBinary:Bytes,locateFile:(name:string)=>string}):Promise<AvifEncoder>

const MiB = 1024 * 1024
const MAX_STICKER_SECONDS = 30
const MAX_STICKER_FPS = 60
const MAX_STICKER_FRAMES = MAX_STICKER_SECONDS * MAX_STICKER_FPS
const MAX_OUTPUT_BYTES = 64 * MiB
const OUTPUT_LIMIT_ERROR = 'Размер сжатого файла превышает 64 МиБ. Снизьте качество, размер, частоту или длительность.'
const MAX_BATCH_BYTES = 16 * MiB
const MAX_PLAY_FRAMES = 240
const MAX_PLAY_BYTES = 12 * 1024 * 1024

let ff:FFmpeg, avif:AvifEncoder, source:ImageDecoder|ImageBitmap|undefined, info:MediaInfo|undefined
let busy = false
let pendingFile:File|undefined
let pendingEncode:Conversion|undefined
let pendingEstimate:EstimateRequest|undefined
let pendingPreview:{previewAt:number,reqId?:number}|undefined
let pendingPlay:{start:number,seconds:number,fps:number,token:number}|undefined
let pendingStrip:{count:number,width:number,height:number,token:number,resumeFrom?:number}|undefined
let stripToken = 0
let playToken = 0

const say = (status:string) => postMessage({status})
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const unpack = async (encoded:string) => {
  const compressed = 'fromBase64' in Uint8Array ? (Uint8Array.fromBase64 as (data:string)=>Bytes)(encoded)
    : Uint8Array.from(atob(encoded), c=>c.charCodeAt(0))
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
async function engine(){
  if(!ff) {
    const wasmURL=URL.createObjectURL(new Blob([await unpack(ffData)],{type:'application/wasm'}))
    try { ff=await createFFmpegCore({mainScriptUrlOrBlob:'#'+btoa(JSON.stringify({wasmURL}))}) }
    finally { URL.revokeObjectURL(wasmURL) }
    ff.setThreads(1)
  }
  return ff
}
function remove(name:string){
  if(ff?.FS.analyzePath(name).exists)ff.FS.unlink(name)
}
function closeSource(){
  if(source){
    if('close' in source)source.close()
    source=undefined
  }
  info=undefined
  remove('input')
}
async function run(args:string[],output:string,probe=false,keepOutput=false){
  await engine()
  remove(output)
  ff.reset()
  const reason:string[]=[]
  ff.setLogger(({message})=>{if(message.trim()){reason.push(message.trim());if(reason.length>12)reason.shift()}})
  const result=await ff[probe?'ffprobe':'exec']('-v','error',...args)
  if(result!==0 || !ff.FS.analyzePath(output).exists){
    throw Error('Кодек не смог обработать файл. '+reason.slice(-4).join(' ').slice(0,240))
  }
  const bytes=ff.FS.readFile(output)
  if(!keepOutput)remove(output)
  if(!bytes.length)throw Error('В этом фрагменте нет доступных кадров.')
  return bytes
}
function checkSize(w:number,h:number){
  if(!w||!h||w*h>16777216||w>8192||h>8192)throw Error('Исходник превышает 16 Мп или 8192 пикселя по стороне.')
}
function parseRate(value:unknown):number|undefined{
  if(typeof value!=='string'||!value.includes('/'))return undefined
  const [num,den]=value.split('/').map(Number)
  if(!Number.isFinite(num)||!Number.isFinite(den)||den<=0||num<=0)return undefined
  const rate=num/den
  if(!Number.isFinite(rate)||rate<1||rate>240)return undefined
  return Math.round(rate*100)/100
}
type Transform={zoom:number,panX:number,panY:number,rotation:number,flip:boolean,identity:boolean}
function normalizeTransform(o:Pick<Conversion,'zoom'|'panX'|'panY'|'rotation'|'flip'>):Transform{
  const zoom=typeof o.zoom==='number'&&Number.isFinite(o.zoom)?Math.min(3,Math.max(1,o.zoom)):1
  const panX=typeof o.panX==='number'&&Number.isFinite(o.panX)?o.panX:0
  const panY=typeof o.panY==='number'&&Number.isFinite(o.panY)?o.panY:0
  const rotation=typeof o.rotation==='number'&&Number.isFinite(o.rotation)?(((Math.round(o.rotation/90)%4)+4)%4)*90:0
  const flip=Boolean(o.flip)
  return {zoom,panX,panY,rotation,flip,identity:zoom===1&&panX===0&&panY===0&&rotation===0&&!flip}
}
function paint(ctx:OffscreenCanvasRenderingContext2D,frame:VideoFrame|ImageBitmap,fill:boolean,tf:Transform){
  const tw=ctx.canvas.width,th=ctx.canvas.height
  const w='displayWidth' in frame?frame.displayWidth:frame.width,h='displayHeight' in frame?frame.displayHeight:frame.height
  const factor=(fill?Math.max(tw/w,th/h):Math.min(tw/w,th/h))*tf.zoom
  const dw=Math.round(w*factor),dh=Math.round(h*factor)
  ctx.clearRect(0,0,tw,th)
  if(tf.identity){
    ctx.drawImage(frame,Math.floor((tw-dw)/2),Math.floor((th-dh)/2),dw,dh)
    return
  }
  ctx.save()
  ctx.translate(tw*(0.5+tf.panX),th*(0.5+tf.panY))
  ctx.scale(tf.flip?-1:1,1)
  ctx.rotate(tf.rotation*Math.PI/180)
  ctx.drawImage(frame,-dw/2,-dh/2,dw,dh)
  ctx.restore()
}
function drawCover(ctx:OffscreenCanvasRenderingContext2D,frame:VideoFrame|ImageBitmap,tw:number,th:number){
  const w='displayWidth' in frame?frame.displayWidth:frame.width
  const h='displayHeight' in frame?frame.displayHeight:frame.height
  const scale=Math.max(tw/w,th/h)
  const sw=tw/scale,sh=th/scale
  const sx=(w-sw)/2,sy=(h-sh)/2
  ctx.clearRect(0,0,tw,th)
  ctx.drawImage(frame,sx,sy,sw,sh,0,0,tw,th)
}
function videoTransform(w:number,h:number,tw:number,th:number,fill:boolean,tf:Transform):string|null{
  const {zoom,panX,panY,rotation,flip}=tf
  const factor=(fill?Math.max(tw/w,th/h):Math.min(tw/w,th/h))*zoom
  const swap=rotation===90||rotation===270
  const dw0=Math.max(1,Math.round(w*factor)),dh0=Math.max(1,Math.round(h*factor))
  const rw=swap?h:w,rh=swap?w:h
  const dw=swap?dh0:dw0,dh=swap?dw0:dh0
  const left=tw*(0.5+panX)-dw/2,top=th*(0.5+panY)-dh/2
  const vx0=Math.max(0,left),vy0=Math.max(0,top)
  const vx1=Math.min(tw,left+dw),vy1=Math.min(th,top+dh)
  if(vx1<=vx0||vy1<=vy0)return null
  const dx0=Math.max(0,Math.round(vx0)),dy0=Math.max(0,Math.round(vy0))
  const dx1=Math.min(tw,Math.round(vx1)),dy1=Math.min(th,Math.round(vy1))
  if(dx1<=dx0||dy1<=dy0)return null
  const scaleX=dw/rw,scaleY=dh/rh
  const ox0=Math.max(0,(dx0-left)/scaleX),oy0=Math.max(0,(dy0-top)/scaleY)
  const ox1=Math.min(rw,(dx1-left)/scaleX),oy1=Math.min(rh,(dy1-top)/scaleY)
  if(ox1<=ox0||oy1<=oy0)return null
  const ax0=flip?rw-ox1:ox0,ax1=flip?rw-ox0:ox1
  const ay0=oy0,ay1=oy1
  let ux0:number,ux1:number,uy0:number,uy1:number
  if(rotation===90){ux0=ay0;ux1=ay1;uy0=h-ax1;uy1=h-ax0}
  else if(rotation===180){ux0=w-ax1;ux1=w-ax0;uy0=h-ay1;uy1=h-ay0}
  else if(rotation===270){ux0=w-ay1;ux1=w-ay0;uy0=ax0;uy1=ax1}
  else{ux0=ax0;ux1=ax1;uy0=ay0;uy1=ay1}
  const preRgba=w*h<=1048576
  const align=preRgba?1:2
  let cx0=Math.max(0,Math.floor(ux0/align)*align),cx1=Math.min(w,Math.ceil(ux1/align)*align)
  let cy0=Math.max(0,Math.floor(uy0/align)*align),cy1=Math.min(h,Math.ceil(uy1/align)*align)
  let cw=cx1-cx0,ch=cy1-cy0
  if(!preRgba&&(cw<w||ch<h)&&(cw%2||ch%2)){cx0=0;cy0=0;cx1=w;cy1=h;cw=w;ch=h}
  if(cw<=0||ch<=0)return null
  const filters:string[]=[]
  if(cw<w||ch<h){
    if(preRgba)filters.push('format=rgba')
    filters.push('crop='+cw+':'+ch+':'+cx0+':'+cy0)
  }
  if(rotation===90)filters.push('transpose=1')
  else if(rotation===180)filters.push(flip?'vflip':'hflip,vflip')
  else if(rotation===270)filters.push('transpose=2')
  if(flip&&rotation!==180)filters.push('hflip')
  let bx0:number,bx1:number,by0:number,by1:number
  if(rotation===90){bx0=h-cy1;bx1=h-cy0;by0=cx0;by1=cx1}
  else if(rotation===180){bx0=w-cx1;bx1=w-cx0;by0=h-cy1;by1=h-cy0}
  else if(rotation===270){bx0=cy0;bx1=cy1;by0=w-cx1;by1=w-cx0}
  else{bx0=cx0;bx1=cx1;by0=cy0;by1=cy1}
  if(flip){const t=bx0;bx0=rw-bx1;bx1=rw-t}
  const sw=Math.max(1,Math.round((bx1-bx0)*scaleX)),sh=Math.max(1,Math.round((by1-by0)*scaleY))
  filters.push('scale='+sw+':'+sh,'format=rgba')
  const dl=Math.round(left+bx0*scaleX),dt=Math.round(top+by0*scaleY)
  const fx=Math.max(0,-dl),fy=Math.max(0,-dt)
  const fw=Math.min(sw,tw-dl)-fx,fh=Math.min(sh,th-dt)-fy
  if(fw<=0||fh<=0)return null
  if(fw<sw||fh<sh)filters.push('crop='+fw+':'+fh+':'+fx+':'+fy)
  if(fw<tw||fh<th)filters.push('pad='+tw+':'+th+':'+Math.max(0,dl)+':'+Math.max(0,dt)+':color=black@0')
  return filters.join(',')
}
async function inspect(file:File):Promise<MediaInfo>{
  closeSource()
  const header=new Uint8Array(await file.slice(0,32).arrayBuffer())
  const magic=String.fromCharCode(...header)
  if(magic.startsWith('GIF'))throw Error('GIF не поддерживается. Используйте PNG, WebP или AVIF.')
  const mime=magic.startsWith('\x89PNG')?'image/png':magic.startsWith('RIFF')&&magic.slice(8,12)==='WEBP'?'image/webp':
    magic.slice(4,8)==='ftyp'&&/avi[fs]/.test(magic)?'image/avif':
    header[0]===255&&header[1]===216?'image/jpeg':''
  if(file.size>64*MiB)throw Error('Выберите файл до 64 МиБ.')
  if(mime){
    if(!self.ImageDecoder || !await ImageDecoder.isTypeSupported(mime)){
      if(mime!=='image/jpeg')throw Error('Для этого изображения нужен браузер с ImageDecoder. Откройте сайт в актуальном Chrome или Edge.')
      source=await createImageBitmap(file)
      checkSize(source.width,source.height)
      return {width:source.width,height:source.height,duration:0}
    }
    source=new ImageDecoder({type:mime,data:new Uint8Array(await file.arrayBuffer())})
    await source.tracks.ready
    const {image}=await source.decode({frameIndex:0})
    const {displayWidth:width,displayHeight:height}=image
    const firstDuration=(image.duration||100000)/1e6
    image.close()
    checkSize(width,height)
    const count=source.tracks.selectedTrack!.frameCount
    const ends:number[]=[]
    let truncated=false
    if(count>1){
      let time=0
      for(let i=0;i<Math.min(count,MAX_STICKER_FRAMES)&&time<MAX_STICKER_SECONDS;i++){
        if(i>0){
          const {image}=await source.decode({frameIndex:i})
          const duration=(image.duration||100000)/1e6
          time=image.timestamp>0?image.timestamp/1e6+duration:time+duration
          image.close()
        }else time=firstDuration
        ends.push(Math.min(time,MAX_STICKER_SECONDS))
      }
      truncated=ends.length<count||time>MAX_STICKER_SECONDS+0.000001
    }
    const duration=Math.round((ends.at(-1)||0)*1000)/1000
    const sourceFps=duration>0&&ends.length>1?Math.max(1,Math.min(60,Math.round((ends.length/duration)*100)/100)):undefined
    return {width,height,duration,ends,truncated,sourceFps}
  }
  if(!/\.(mp4|mkv|avi)$/i.test(file.name))throw Error('Выберите PNG, JPEG, WebP, AVIF или видео MP4, MKV, AVI.')
  await engine()
  ff.FS.writeFile('input',new Uint8Array(await file.arrayBuffer()))
  const json=await run(['-protocol_whitelist','file','-select_streams','v:0','-show_entries',
    'stream=codec_name,width,height,duration,avg_frame_rate,r_frame_rate:format=format_name,duration','-of','json','-o','meta.json','input'],'meta.json',true)
  const {streams,format}=JSON.parse(new TextDecoder().decode(json))
  const video=streams?.[0]
  if(!video||!/(^|,)(mov|mp4|matroska|avi)(,|$)/.test(format?.format_name)||video.codec_name==='gif')
    throw Error('Нет видеодорожки в поддерживаемом контейнере.')
  checkSize(video.width,video.height)
  const sourceFps=parseRate(video.avg_frame_rate)||parseRate(video.r_frame_rate)
  return {video:true,width:video.width,height:video.height,duration:Number(video.duration||format.duration)||0,codec:video.codec_name,sourceFps}
}
function clampPreviewStart(start:number){
  if(!info||!info.duration)return 0
  const safeMax=info.duration>0.06?info.duration-0.04:0
  return Math.max(0,Math.min(safeMax,start))
}
type FrameOptions=Pick<Conversion,'size'|'width'|'height'|'fill'|'start'|'animated'|'zoom'|'panX'|'panY'|'rotation'|'flip'|'kind'>
  & Partial<Pick<Conversion,'seconds'|'fps'>>
function framePlan(options:FrameOptions){
  if(!info)throw Error('Исходник не загружен.')
  const {size:n,width,height,start,seconds=0,fps=1,animated}=options
  const tw=Math.round(width||n),th=Math.round(height||n)
  const emoji=options.kind==='emoji'
  const maxSide=emoji?128:512
  const maxSeconds=emoji?5:MAX_STICKER_SECONDS
  const maxFps=emoji?24:MAX_STICKER_FPS
  const maxFrames=emoji?120:MAX_STICKER_FRAMES
  if(!Number.isInteger(tw)||!Number.isInteger(th)||tw<1||th<1||tw>maxSide||th>maxSide)
    throw Error('Укажите размеры от 1 до '+maxSide+' пикселей.')
  if(!Number.isFinite(start)||start<0)throw Error('Укажите время начала фрагмента.')
  if(animated&&(!Number.isFinite(seconds)||seconds<=0||seconds>maxSeconds||!Number.isInteger(fps)||fps<1||fps>maxFps))
    throw Error('Длительность анимации до '+maxSeconds+' с, частота от 1 до '+maxFps+' к/с.')
  const count=animated?Math.max(1,Math.round(seconds*fps)):1
  if(count>maxFrames)throw Error('Слишком много кадров. Максимум '+maxFrames+'.')
  return {tw,th,count,fps:animated?fps:1,start}
}
type FramePlan=ReturnType<typeof framePlan>
type EstimateRange={first:number,length:number}
function frameAt(ends:number[]|undefined,time:number){
  if(!ends?.length)return 0
  let low=0,high=ends.length-1
  while(low<high){
    const middle=(low+high)>>>1
    if(ends[middle]>time+1e-9)high=middle
    else low=middle+1
  }
  return low
}
async function* frameBatches(options:FrameOptions,plan:FramePlan,sample?:EstimateRange){
  const media=info
  if(!media)throw Error('Исходник не загружен.')
  const {tw,th,fps,start}=plan
  const {fill,animated}=options
  const {first,length}=sample??{first:0,length:plan.count}
  const tf=normalizeTransform(options)
  const stride=tw*th*4
  const batchSize=Math.min(120,Math.floor(MAX_BATCH_BYTES/stride))
  const checkEstimate=()=>{
    if(sample&&(pendingFile||pendingEncode||pendingPreview||pendingPlay||pendingEstimate))
      throw Error('Расчет размера прерван.')
  }
  checkEstimate()
  if(media.video){
    const scale=fill?Math.max(tw/media.width,th/media.height):Math.min(tw/media.width,th/media.height)
    const scaledSide=Math.max(media.width,media.height)*scale
    const resize=tf.identity&&scaledSide<=8192&&Math.min(media.width,media.height)*scale>=1
      ?fill?'scale='+tw+':'+th+':force_original_aspect_ratio=increase,crop='+tw+':'+th+',format=rgba':
        'scale='+tw+':'+th+':force_original_aspect_ratio=decrease,format=rgba,pad='+tw+':'+th+':(ow-iw)/2:(oh-ih)/2:color=black@0'
      :videoTransform(media.width,media.height,tw,th,fill,tf)
    for(let offset=first;offset<first+length;offset+=batchSize){
      checkEstimate()
      const count=Math.min(batchSize,first+length-offset)
      const warmup=animated?Math.min(offset,Math.ceil(fps/4)):0
      const time=start+(offset-warmup)/fps
      const prefix=animated?'fps='+fps+':start_time=0:eof_action=pass,':''
      const trim=warmup?'trim=start_frame='+warmup+',':''
      const filter=prefix+trim+(resize||'scale=1:1,format=gray')
      const raw=await run(['-protocol_whitelist','file','-threads','1','-ss',String(time),'-i','input','-map','0:v:0','-an','-sn',
        '-vf',filter,'-frames:v',String(count),'-threads','1','-f','rawvideo','frames'],'frames')
      yield resize?raw:new Uint8Array(raw.length*stride)
      if(raw.length<(resize?stride:1)*count)break
    }
    return
  }
  const src=source
  if(!src)throw Error('Исходник не загружен.')
  const ctx=new OffscreenCanvas(tw,th).getContext('2d',{willReadFrequently:true})!
  let last=-1
  let pixels:Uint8ClampedArray|undefined
  for(let offset=first;offset<first+length;offset+=batchSize){
    checkEstimate()
    const count=Math.min(batchSize,first+length-offset)
    const data=new Uint8Array(count*stride)
    for(let i=0;i<count;i++){
      // Границы кадров APNG и WebP округлены до миллисекунд.
      const idx=frameAt(media.ends,start+(offset+i)/fps+(animated?0.0005:0))
      if(last!==idx||!pixels){
        const image:VideoFrame|ImageBitmap='decode' in src?(await src.decode({frameIndex:idx})).image:src
        try{paint(ctx,image,fill,tf)}
        finally{if(image!==src)image.close()}
        pixels=ctx.getImageData(0,0,tw,th).data
        last=idx
      }
      data.set(pixels,i*stride)
    }
    yield data
  }
}
async function frames(options:FrameOptions){
  const batch=await frameBatches(options,framePlan(options)).next()
  if(!batch.value)throw Error('В этом фрагменте нет доступных кадров.')
  return batch.value
}
function outputLimit(size:number){
  if(size>MAX_OUTPUT_BYTES)throw Error(OUTPUT_LIMIT_ERROR)
}
function imageChunks(bytes:Bytes,container:'PNG'|'WEBP'){
  const png=container==='PNG'
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const chunks:{type:string,data:Bytes,whole:Bytes}[]=[]
  for(let offset=png?8:12;offset+8<=bytes.length;){
    const typeOffset=offset+(png?4:0)
    const type=String.fromCharCode(...bytes.subarray(typeOffset,typeOffset+4))
    const size=view.getUint32(offset+(png?0:4),!png)
    const end=offset+8+size+(png?4:size%2)
    if(end>bytes.length)throw Error('Повреждены данные '+container+'.')
    chunks.push({type,data:bytes.subarray(offset+8,offset+8+size),whole:bytes.subarray(offset,end)})
    offset=end
  }
  return chunks
}
const crcTable=Uint32Array.from({length:256},(_,value)=>{
  for(let i=0;i<8;i++)value=value&1?(value>>>1)^0xedb88320:value>>>1
  return value
})
function pngChunk(type:string,data:Bytes,sequence?:number){
  const prefix=sequence===undefined?0:4
  const chunk=new Uint8Array(12+prefix+data.length)
  const view=new DataView(chunk.buffer)
  view.setUint32(0,prefix+data.length)
  for(let i=0;i<4;i++)chunk[4+i]=type.charCodeAt(i)
  if(sequence!==undefined)view.setUint32(8,sequence)
  chunk.set(data,8+prefix)
  let crc=0xffffffff
  for(let i=4;i<chunk.length-4;i++)crc=(crc>>>8)^crcTable[(crc^chunk[i])&255]
  view.setUint32(chunk.length-4,crc^0xffffffff)
  return chunk
}
function animatedPng(tw:number,th:number,fps:number){
  const parts:Bytes[]=[]
  const control=new Uint8Array(8)
  let count=0,sequence=0,size=0
  const append=(part:Bytes)=>{
    size+=part.byteLength
    outputLimit(size)
    parts.push(part)
  }
  const appendFrame=(data:Bytes)=>{
    const frame=data.slice()
    const view=new DataView(frame.buffer)
    view.setUint32(0,sequence++)
    view.setUint16(20,Math.round((count+1)*1000/fps)-Math.round(count*1000/fps))
    view.setUint16(22,1000)
    if(firstInBatch)frame[25]=0
    count++
    append(pngChunk('fcTL',frame))
  }
  let firstInBatch=false
  return {
    add(bytes:Bytes){
      firstInBatch=true
      const startCount=count
      for(const {type,data,whole} of imageChunks(bytes,'PNG')){
        if(type==='IHDR'&&startCount===0){
          append(bytes.subarray(0,8))
          append(whole)
          append(pngChunk('acTL',control))
        }else if(type==='fcTL')appendFrame(data)
        else if(type==='IDAT'){
          if(firstInBatch&&count===startCount){
            const frame=new Uint8Array(26)
            const view=new DataView(frame.buffer)
            view.setUint32(4,tw)
            view.setUint32(8,th)
            appendFrame(frame)
          }
          append(startCount===0?whole:pngChunk('fdAT',data,sequence++))
          firstInBatch=false
        }else if(type==='fdAT')append(pngChunk('fdAT',data.subarray(4),sequence++))
        else if(startCount===0&&count===0&&type!=='acTL'&&type!=='IEND')append(whole)
      }
    },
    finish(){
      new DataView(control.buffer).setUint32(0,count)
      parts[2]=pngChunk('acTL',control)
      append(pngChunk('IEND',new Uint8Array(0)))
      return new Blob(parts,{type:'image/apng'})
    }
  }
}
function write24(bytes:Bytes,offset:number,value:number){
  bytes[offset]=value
  bytes[offset+1]=value>>>8
  bytes[offset+2]=value>>>16
}
function read24(bytes:Bytes,offset:number){
  return bytes[offset]|(bytes[offset+1]<<8)|(bytes[offset+2]<<16)
}
function webpHeader(type:string,size:number){
  const header=new Uint8Array(8)
  for(let i=0;i<4;i++)header[i]=type.charCodeAt(i)
  new DataView(header.buffer).setUint32(4,size,true)
  return header
}
function animatedWebp(tw:number,th:number,fps:number){
  const parts:Bytes[]=[]
  let size=44,offset=0,alpha=false
  const at=(frame:number)=>Math.round(frame*1000/fps)
  const append=(...chunks:Bytes[])=>{
    for(const chunk of chunks){
      size+=chunk.byteLength
      outputLimit(size)
      parts.push(chunk)
    }
  }
  function stillChunks(bytes:Bytes){
    const chunks=imageChunks(bytes,'WEBP').filter(({type})=>type==='VP8 '||type==='VP8L'||type==='ALPH')
    alpha||=chunks.some(({type,data})=>type==='ALPH'||(type==='VP8L'&&(data[4]&16)!==0))
    return chunks.map(({whole})=>whole)
  }
  function appendStill(chunks:Bytes[],duration:number,dispose=0){
    const header=new Uint8Array(16)
    write24(header,6,tw-1);write24(header,9,th-1);write24(header,12,duration)
    header[15]=2|dispose
    append(webpHeader('ANMF',16+chunks.reduce((total,part)=>total+part.length,0)),header,...chunks)
  }
  return {
    async add(bytes:Bytes,count:number,firstFrame:()=>Promise<Bytes>){
      const chunks=imageChunks(bytes,'WEBP')
      alpha||=chunks.some(({type,data})=>type==='VP8X'&&(data[0]&16)!==0)
      const frames=chunks.filter(({type})=>type==='ANMF')
      if(!frames.length){
        appendStill(stillChunks(bytes),at(offset+count)-at(offset))
      }else{
        let time=0,consumed=0
        for(let i=0;i<frames.length;i++){
          const {data,whole}=frames[i]
          time+=read24(data,12)
          const next=i===frames.length-1?count:Math.min(count-frames.length+i+1,Math.max(consumed+1,Math.round(time*fps/1000)))
          const duration=at(offset+next)-at(offset+consumed)
          if(i===0&&(read24(data,0)||read24(data,3)||read24(data,6)!==tw-1||read24(data,9)!==th-1)){
            appendStill(stillChunks(await firstFrame()),duration,data[15]&1)
          }else{
            write24(data,12,duration)
            if(i===0)data[15]|=2
            append(whole)
          }
          consumed=next
        }
      }
      offset+=count
    },
    finish(){
      const canvas=new Uint8Array(10)
      canvas[0]=2|(alpha?16:0)
      write24(canvas,4,tw-1);write24(canvas,7,th-1)
      return new Blob([webpHeader('RIFF',size-8),new Uint8Array([87,69,66,80]),
        webpHeader('VP8X',10),canvas,webpHeader('ANIM',6),new Uint8Array(6),...parts],{type:'image/webp'})
    }
  }
}
function ivfStream(tw:number,th:number,fps:number){
  const ivf=new Uint8Array(32)
  ivf.set([68,75,73,70,0,0,32,0,65,86,48,49])
  const header=new DataView(ivf.buffer)
  header.setUint16(12,tw,true); header.setUint16(14,th,true)
  header.setUint32(16,fps,true); header.setUint32(20,1,true)
  const chunks:Bytes[]=[ivf]
  let count=0
  return {
    add(frame:number,payload:Bytes){
      const packet=new Uint8Array(12)
      const view=new DataView(packet.buffer)
      view.setUint32(0,payload.length,true)
      view.setUint32(4,frame,true)
      chunks.push(packet,payload)
      count++
    },
    finish(){
      header.setUint32(24,count,true)
      return new Blob(chunks)
    }
  }
}
async function encodeAlphaFrame(mask:Bytes,tw:number,th:number){
  // В mdat монохромного AVIF хранится один кадр AV1.
  const bytes=await encodeAvifImage(mask,tw,th,100,-1,10,0)
  const view=new DataView(bytes.buffer)
  for(let offset=0;offset+8<=bytes.length;){
    const size=view.getUint32(offset)
    if(size<8||offset+size>bytes.length)break
    if(view.getUint32(offset+4)===0x6d646174)return bytes.subarray(offset+8,offset+size)
    offset+=size
  }
  throw Error('Не удалось записать альфа-канал AVIF.')
}
async function encodeAV1(batches:AsyncIterable<Bytes>,tw:number,th:number,fps:number,quality:number){
  const config:VideoEncoderConfig={codec:'av01.0.04M.08',width:tw,height:th,framerate:fps,hardwareAcceleration:'prefer-software',
    bitrate:Math.max(80000,Math.round(tw*th*fps*(0.1+quality*quality/6800)))}
  if(!self.VideoEncoder||!(await VideoEncoder.isConfigSupported(config)).supported){
    if(tw%2||th%2)throw Error('AV1-анимация требует четных ширины и высоты в этом браузере. Выберите WebP/APNG или четные размеры.')
    throw Error('В браузере нет кодека AV1 для анимации. Выберите WebP или APNG.')
  }
  const color=ivfStream(tw,th,fps)
  let alpha:ReturnType<typeof ivfStream>|undefined
  let failure:Error|undefined
  let resume:(()=>void)|undefined
  let size=32,count=0
  const encoder=new VideoEncoder({error:e=>{failure=e;resume?.()},output:chunk=>{
    if(failure)return
    size+=12+chunk.byteLength
    if(size>MAX_OUTPUT_BYTES){
      failure=Error(OUTPUT_LIMIT_ERROR)
      return
    }
    const packet=new Uint8Array(chunk.byteLength)
    chunk.copyTo(packet)
    color.add(Math.round(chunk.timestamp*fps/1e6),packet)
  }})
  encoder.ondequeue=()=>{resume?.();resume=undefined}
  try{
    encoder.configure(config)
    const stride=tw*th*4
    let mask:Bytes|undefined
    let alphaSample:Bytes|undefined
    for await(const data of batches)for(let i=0;i<data.length/stride;i++){
      const buf=data.subarray(i*stride,(i+1)*stride)
      if(!mask){
        for(let j=3;j<stride;j+=4){
          if(buf[j]===255)continue
          mask=new Uint8Array(stride).fill(255)
          alpha=ivfStream(tw,th,fps)
          size+=32
          if(count){
            const opaque=await encodeAlphaFrame(mask,tw,th)
            for(let k=0;k<count;k++)alpha.add(k,opaque)
            size+=count*(12+opaque.length)
          }
          break
        }
      }
      if(mask&&alpha){
        let changed=false
        for(let j=0;j<stride;j+=4){
          const value=buf[j+3]
          if(mask[j]!==value){
            mask[j]=mask[j+1]=mask[j+2]=value
            changed=true
          }
        }
        if(changed||!alphaSample)alphaSample=await encodeAlphaFrame(mask,tw,th)
        size+=12+alphaSample.length
        outputLimit(size)
        alpha.add(count,alphaSample)
      }
      const frame=new VideoFrame(buf,{format:'RGBX',codedWidth:tw,codedHeight:th,timestamp:Math.round(count*1e6/fps)})
      try{encoder.encode(frame,{keyFrame:count===0})}
      finally{frame.close()}
      count++
      if(encoder.encodeQueueSize>5)await new Promise<void>(resolve=>{resume=resolve})
      if(failure)throw failure
    }
    await encoder.flush()
    if(failure)throw failure
  }finally{if(encoder.state!=='closed')encoder.close()}
  await engine()
  const blobs=[{name:'color.ivf',data:color.finish()}]
  if(alpha)blobs.push({name:'alpha.ivf',data:alpha.finish()})
  const dir='/sticker-av1'
  ff.FS.mkdir(dir)
  try{
    ff.FS.mount(ff.FS.filesystems.WORKERFS,{blobs},dir)
    try{
      const inputs=['-i',dir+'/color.ivf']
      const maps=['-map','0:v']
      if(alpha){
        inputs.push('-i',dir+'/alpha.ivf')
        maps.push('-map','1:v')
      }
      const bytes=await run([...inputs,...maps,'-c:v','copy','-f','avif','out.avif'],'out.avif')
      return {blob:new Blob([bytes],{type:'image/avif'}),count}
    }finally{ff.FS.unmount(dir)}
  }finally{ff.FS.rmdir(dir);remove('out.avif')}
}
function numberArg(value:number,min:number,max:number,fallback:number){
  return Number.isFinite(value)?Math.min(max,Math.max(min,value)):fallback
}
function mediaExtension(file:File){
  const match=/\.([a-z0-9]{1,8})$/i.exec(file.name)
  return match?.[1]?.toLowerCase()||'bin'
}
async function probeAudio(path:string){
  const data=await run(['-protocol_whitelist','file','-i',path,'-show_entries','stream=codec_type','-of','json','-o','probe.json'],'probe.json',true)
  const parsed=JSON.parse(new TextDecoder().decode(data)) as {streams?:{codec_type?:string}[]}
  return !!parsed.streams?.some(stream=>stream.codec_type==='audio')
}
type ProjectPacket=import('./src/render').RenderJob
type ExportContainer='mp4'|'mkv'|'webm'
type ExportVideoCodec='h264'|'hevc'|'av1'|'vp9'
type ExportAudioCodec='aac'|'opus'
type ResolvedExport={container:ExportContainer,codec:ExportVideoCodec,audioCodec:ExportAudioCodec,ext:string,mime:string,ffmpegFormat:'mp4'|'matroska'|'webm'}
function resolveVideoExport(rawContainer?:string,rawCodec?:string,rawAudio?:string):ResolvedExport{
  const container:ExportContainer=rawContainer==='mkv'||rawContainer==='webm'?rawContainer:'mp4'
  const allowed:Record<ExportContainer,ExportVideoCodec[]>={
    mp4:['h264','hevc','av1'],
    mkv:['h264','hevc','av1','vp9'],
    webm:['vp9','av1']
  }
  const codec:ExportVideoCodec=rawCodec&&allowed[container].includes(rawCodec as ExportVideoCodec)
    ?rawCodec as ExportVideoCodec:allowed[container][0]
  const audioCodec:ExportAudioCodec=container==='webm'||(container==='mkv'&&(codec==='vp9'||codec==='av1'||rawAudio==='opus'))
    ?'opus':'aac'
  const meta:Record<ExportContainer,{ext:string,mime:string,ffmpegFormat:'mp4'|'matroska'|'webm'}>={
    mp4:{ext:'mp4',mime:'video/mp4',ffmpegFormat:'mp4'},
    mkv:{ext:'mkv',mime:'video/x-matroska',ffmpegFormat:'matroska'},
    webm:{ext:'webm',mime:'video/webm',ffmpegFormat:'webm'}
  }
  return {container,codec,audioCodec,...meta[container]}
}
async function pickVideoEncoderConfig(codec:'hevc'|'av1',width:number,height:number,fps:number):Promise<VideoEncoderConfig>{
  if(!self.VideoEncoder||typeof VideoEncoder.isConfigSupported!=='function'){
    throw Error('Браузер не поддерживает WebCodecs для кодека '+codec.toUpperCase()+'. Выберите H.264 или VP9.')
  }
  const candidates=codec==='hevc'
    ?['hvc1.1.6.L93.B0','hvc1.1.6.L120.B0','hvc1.1.6.L123.B0','hvc1.1.6.L150.B0','hev1.1.6.L93.B0','hev1.1.6.L120.B0','hev1.1.6.L123.B0']
    :['av01.0.04M.08','av01.0.05M.08','av01.0.08M.08','av01.0.09M.08','av01.0.12M.08']
  const bpp=codec==='av1'?0.08:0.1
  const bitrate=Math.max(250000,Math.min(24000000,Math.round(width*height*fps*bpp)))
  for(const mode of ['prefer-hardware','no-preference','prefer-software'] as HardwareAcceleration[]){
    for(const codecString of candidates){
      try{
        const config={
          codec:codecString,width,height,framerate:fps,bitrate,hardwareAcceleration:mode,
          ...(codec==='hevc'?{hevc:{format:'annexb'}}:{})
        } as VideoEncoderConfig
        const support=await VideoEncoder.isConfigSupported(config)
        if(support.supported)return support.config||config
      }catch{}
    }
  }
  throw Error(codec==='hevc'
    ?'Кодек HEVC недоступен в этом браузере (нет WebCodecs-энкодера HEVC и libx265).'
    :'Кодек AV1 недоступен в этом браузере (нет WebCodecs-энкодера AV1).')
}
async function encodeProjectWebCodecs(interFile:string,total:number,width:number,height:number,fps:number,codec:'hevc'|'av1',config:VideoEncoderConfig){
  const totalFrames=Math.max(1,Math.round(total*fps))
  const frameBytes=Math.round(width*height*3/2)
  const batchFrames=Math.max(1,Math.min(30,Math.floor((16*1024*1024)/frameBytes)))
  const chunks:Uint8Array[]=[]
  let ivfHeader:DataView|undefined
  let frameCount=0
  if(codec==='av1'){
    const ivf=new Uint8Array(32)
    ivf.set([68,75,73,70,0,0,32,0,65,86,48,49])
    ivfHeader=new DataView(ivf.buffer)
    ivfHeader.setUint16(12,width,true);ivfHeader.setUint16(14,height,true)
    ivfHeader.setUint32(16,fps,true);ivfHeader.setUint32(20,1,true)
    chunks.push(ivf)
  }
  let failure:DOMException|undefined
  const encoder=new VideoEncoder({
    error:e=>failure=e,
    output:chunk=>{
      if(codec==='av1'){
        const packet=new Uint8Array(12+chunk.byteLength)
        const view=new DataView(packet.buffer)
        view.setUint32(0,chunk.byteLength,true)
        view.setUint32(4,Math.round(chunk.timestamp*fps/1e6),true)
        chunk.copyTo(packet.subarray(12))
        chunks.push(packet)
        frameCount++
      }else{
        const packet=new Uint8Array(chunk.byteLength)
        chunk.copyTo(packet)
        chunks.push(packet)
      }
    }
  })
  const keyInterval=Math.max(1,Math.round(fps*2))
  let encoded=0
  try{
    encoder.configure(config)
    for(let start=0;start<totalFrames;start+=batchFrames){
      const end=Math.min(totalFrames,start+batchFrames)
      postMessage({status:'Кодирование '+codec.toUpperCase()+' '+Math.round((start/totalFrames)*100)+'%'})
      const raw=await run([
        '-i',interFile,'-map','0:v:0','-an',
        '-vf','trim=start_frame='+start+':end_frame='+end+',setpts=PTS-STARTPTS,format=yuv420p',
        '-f','rawvideo','-pix_fmt','yuv420p','chunk.yuv'
      ],'chunk.yuv')
      const got=Math.floor(raw.byteLength/frameBytes)
      for(let i=0;i<got;i++){
        const slice=raw.subarray(i*frameBytes,(i+1)*frameBytes)
        const frame=new VideoFrame(slice,{
          format:'I420',codedWidth:width,codedHeight:height,
          timestamp:Math.round(encoded*1e6/fps),duration:Math.round(1e6/fps)
        })
        encoder.encode(frame,{keyFrame:encoded%keyInterval===0})
        frame.close()
        encoded++
        if(encoder.encodeQueueSize>4)await encoder.flush()
        if(failure)throw failure
      }
      await tick()
    }
    await encoder.flush()
    if(failure)throw failure
  }finally{
    remove('chunk.yuv')
    if(encoder.state!=='closed')encoder.close()
  }
  if(!encoded||chunks.length<=(codec==='av1'?1:0))throw Error('WebCodecs не вернул видеопоток для '+codec.toUpperCase()+'.')
  if(ivfHeader)ivfHeader.setUint32(24,frameCount,true)
  return new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer())
}
async function handleProject(job:ProjectPacket){
  if(!job.clips.length)throw Error('Добавьте видео или изображение на таймлайн.')
  const spec=resolveVideoExport(job.container,job.videoCodec,job.audioCodec)
  const width=Math.round(numberArg(job.width,16,3840,1280)/2)*2
  const height=Math.round(numberArg(job.height,16,2160,720)/2)*2
  const fps=numberArg(job.fps,1,60,30)
  let webCodecsConfig:VideoEncoderConfig|undefined
  if(spec.codec==='hevc'||spec.codec==='av1'){
    postMessage({status:'Проверка кодека '+spec.codec.toUpperCase()})
    webCodecsConfig=await pickVideoEncoderConfig(spec.codec,width,height,fps)
  }
  const clips=job.clips.map(clip=>({
    ...clip,
    start:numberArg(clip.start,0,86400,0),
    duration:numberArg(clip.duration,0.04,1800,1),
    speed:numberArg(clip.speed,0.5,2,1),
    at:numberArg(clip.at,0,1800,0),
    volume:numberArg(clip.volume,0,2,1),
    zoom:numberArg(clip.zoom,0.1,10,1),
    x:numberArg(clip.x,-0.5,0.5,0),
    y:numberArg(clip.y,-0.5,0.5,0),
    rotation:((Math.round(numberArg(clip.rotation,0,270,0)/90)%4)+4)%4*90,
    brightness:numberArg(clip.brightness,0,2,1),
    contrast:numberArg(clip.contrast,0,2,1),
    saturation:numberArg(clip.saturation,0,2,1)
  }))
  const audio=job.audio.map(item=>({...item,at:numberArg(item.at,0,1800,0),start:numberArg(item.start,0,86400,0),
    duration:numberArg(item.duration,0.01,1800,1),volume:numberArg(item.volume,0,2,1)}))
  const overlays=job.overlays.map(item=>({...item,at:numberArg(item.at,0,1800,0),duration:numberArg(item.duration,0.01,1800,1)}))
  const total=Math.max(...clips.map(item=>item.at+item.duration),...audio.map(item=>item.at+item.duration),
    ...overlays.map(item=>item.at+item.duration))
  if(!Number.isFinite(total)||total<=0||total>1800)throw Error('Длительность проекта должна быть от 0 до 30 минут.')
  const inputs=[...clips.map(item=>item.file),...audio.map(item=>item.file),...overlays.map(item=>item.file)]
  const cached=new Map<File,string>()
  const paths:string[]=[]
  for(const [i,file] of inputs.entries()){
    let path=cached.get(file)
    if(!path){
      path='input'+i+'.'+mediaExtension(file)
      postMessage({status:'Подготовка файлов '+(i+1)+'/'+inputs.length})
      ff.FS.writeFile(path,new Uint8Array(await file.arrayBuffer()))
      cached.set(file,path)
    }
    paths.push(path)
  }
  await engine()
  const hasAudio:boolean[]=[]
  for(let i=0;i<clips.length;i++){
    hasAudio.push(clips[i].kind==='video'&&await probeAudio(paths[i]))
  }
  for(let i=0;i<audio.length;i++)hasAudio.push(await probeAudio(paths[clips.length+i]))
  const args:string[]=[]
  const filters:string[]=[]
  for(let i=0;i<clips.length;i++){
    const clip=clips[i],path=paths[i],sourceDuration=clip.duration*clip.speed
    if(clip.kind==='image')args.push('-loop','1','-framerate',String(fps),'-t',String(sourceDuration),'-i',path)
    else args.push('-ss',String(clip.start),'-t',String(sourceDuration),'-i',path)
  }
  for(let i=0;i<audio.length;i++){
    const item=audio[i]
    args.push('-ss',String(item.start),'-t',String(item.duration),'-i',paths[clips.length+i])
  }
  for(let i=0;i<overlays.length;i++)args.push('-loop','1','-framerate',String(fps),'-t',String(overlays[i].duration),'-i',paths[clips.length+audio.length+i])

  filters.push('color=c=black:s='+width+'x'+height+':r='+fps+':d='+total+',format=rgba[base0]')
  let base='base0',overlayN=0
  clips.forEach((clip,i)=>{
    const scaledW=Math.max(2,Math.round(width*clip.zoom/2)*2)
    const scaledH=Math.max(2,Math.round(height*clip.zoom/2)*2)
    const fit=clip.fill?'increase':'decrease'
    const chain:string[]=['setpts=(PTS-STARTPTS)/'+clip.speed+'+'+clip.at+'/TB']
    if(clip.rotation===90)chain.push('transpose=clock')
    else if(clip.rotation===180)chain.push('hflip','vflip')
    else if(clip.rotation===270)chain.push('transpose=cclock')
    if(clip.flip)chain.push('hflip')
    chain.push('scale='+scaledW+':'+scaledH+':force_original_aspect_ratio='+fit+':force_divisible_by=2')
    chain.push('setsar=1','eq=brightness='+(clip.brightness-1).toFixed(3)+':contrast='+clip.contrast.toFixed(3)+':saturation='+clip.saturation.toFixed(3),
      'fps='+fps,'format=rgba')
    filters.push('['+i+':v:0]'+chain.join(',')+'[clip'+i+']')
    const next='base'+(++overlayN)
    const position=':x=(W-w)/2+'+Math.round(clip.x*width)+':y=(H-h)/2+'+Math.round(clip.y*height)
    filters.push('['+base+'][clip'+i+']overlay=eof_action=pass:repeatlast=0'+position+":enable='between(t\\,"+clip.at+'\\,'+(clip.at+clip.duration)+")'["+next+']')
    base=next
  })
  overlays.forEach((item,i)=>{
    const input=clips.length+audio.length+i
    filters.push('['+input+':v:0]setpts=PTS-STARTPTS+'+item.at+'/TB[stamp'+i+']')
    const next='base'+(++overlayN)
    filters.push('['+base+'][stamp'+i+']overlay=eof_action=pass:repeatlast=0:enable=between(t\\,'+item.at+'\\,'+(item.at+item.duration)+')['+next+']')
    base=next
  })

  const audioLabels:string[]=[]
  clips.forEach((clip,i)=>{
    if(!hasAudio[i]||clip.volume===0)return
    filters.push('['+i+':a:0]atrim=duration='+(clip.duration*clip.speed)+',asetpts=PTS-STARTPTS,atempo='+clip.speed+
      ',volume='+clip.volume+',adelay='+Math.round(clip.at*1000)+':all=1[clipa'+i+']')
    audioLabels.push('[clipa'+i+']')
  })
  audio.forEach((item,i)=>{
    const input=clips.length+i
    const has=hasAudio[clips.length+i]
    if(!has||item.volume===0)return
    filters.push('['+input+':a:0]atrim=duration='+item.duration+',asetpts=PTS-STARTPTS,volume='+item.volume+
      ',adelay='+Math.round(item.at*1000)+':all=1[audio'+i+']')
    audioLabels.push('[audio'+i+']')
  })
  filters.push('anullsrc=r=48000:cl=stereo:d='+total+'[silence]')
  audioLabels.push('[silence]')
  filters.push(audioLabels.join('')+'amix=inputs='+audioLabels.length+':duration=longest:normalize=0,atrim=duration='+total+',aresample=async=1:first_pts=0[mixa]')

  const audioArgs=spec.audioCodec==='opus'
    ?['-c:a','libopus','-b:a','128k','-ar','48000','-ac','2']
    :['-c:a','aac','-b:a','192k','-ar','48000','-ac','2']
  const outName='project.'+spec.ext

  if(spec.codec==='h264'||spec.codec==='vp9'){
    postMessage({status:'Монтаж видео и микширование звука ('+spec.codec.toUpperCase()+' → '+spec.container.toUpperCase()+')'})
    const videoArgs=spec.codec==='vp9'
      ?['-c:v','libvpx-vp9','-deadline','realtime','-cpu-used','6','-b:v','0','-crf','32','-pix_fmt','yuv420p']
      :['-c:v','libx264','-preset','ultrafast','-crf','20','-pix_fmt','yuv420p']
    const muxFlags=spec.container==='mp4'?['-movflags','+faststart']:[]
    const bytes=await run([...args,'-filter_complex',filters.join(';'),'-map','['+base+']','-map','[mixa]',
      '-t',String(total),'-r',String(fps),...videoArgs,...audioArgs,...muxFlags,'-f',spec.ffmpegFormat,outName],outName)
    postMessage({result:new Blob([bytes],{type:spec.mime}),ext:spec.ext,count:1})
    return
  }

  const audioFile=spec.audioCodec==='opus'?'mixa.ogg':'mixa.m4a'
  const audioFormat=spec.audioCodec==='opus'?'ogg':'mp4'
  const interFile='inter.mp4'
  const elemFile=spec.codec==='hevc'?'stream.h265':'stream.ivf'
  try{
    postMessage({status:'Сборка промежуточного видео и звука'})
    await run([...args,'-filter_complex',filters.join(';'),
      '-map','['+base+']','-t',String(total),'-r',String(fps),'-c:v','libx264','-preset','ultrafast','-crf','15','-pix_fmt','yuv420p','-f','mp4',interFile,
      '-map','[mixa]','-t',String(total),...audioArgs,'-f',audioFormat,audioFile],audioFile,false,true)
    const encoded=await encodeProjectWebCodecs(interFile,total,width,height,fps,spec.codec,webCodecsConfig!)
    remove(interFile)
    ff.FS.writeFile(elemFile,encoded)
    postMessage({status:'Упаковка в '+spec.container.toUpperCase()})
    let bytes:Bytes
    if(spec.codec==='hevc'){
      await run(['-r',String(fps),'-f','hevc','-i',elemFile,'-c:v','copy','-tag:v','hvc1','-f','mp4','hevc-pts.mp4'],'hevc-pts.mp4',false,true)
      const muxFlags=spec.container==='mp4'?['-movflags','+faststart']:[]
      bytes=await run(['-i','hevc-pts.mp4','-i',audioFile,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','copy','-shortest',...muxFlags,'-f',spec.ffmpegFormat,outName],outName)
    }else{
      const muxFlags=spec.container==='mp4'?['-movflags','+faststart']:[]
      bytes=await run(['-i',elemFile,'-i',audioFile,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','copy','-shortest',...muxFlags,'-f',spec.ffmpegFormat,outName],outName)
    }
    postMessage({result:new Blob([bytes],{type:spec.mime}),ext:spec.ext,count:1})
  }finally{
    for(const name of [interFile,audioFile,elemFile,'hevc-pts.mp4',outName])remove(name)
  }
}
async function handleProxy(file:File){
  await engine()
  const path='proxy-input.'+mediaExtension(file)
  ff.FS.writeFile(path,new Uint8Array(await file.arrayBuffer()))
  postMessage({status:'Перекодирование в MP4'})
  const bytes=await run(['-i',path,'-map','0:v:0','-map','0:a:0?','-c:v','libx264','-preset','ultrafast','-crf','20',
    '-pix_fmt','yuv420p','-c:a','aac','-b:a','160k','-ar','48000','-movflags','+faststart','-f','mp4','proxy.mp4'],'proxy.mp4')
  postMessage({result:new Blob([bytes],{type:'video/mp4'}),ext:'mp4',count:1})
}
async function encodeAvifImage(rgba:Bytes,tw:number,th:number,quality:number,qualityAlpha=-1,speed=7,subsample=1){
  avif??=await Module({wasmBinary:await unpack(avData),locateFile:name=>name})
  const output=avif.encode(rgba,tw,th,{quality,qualityAlpha,denoiseLevel:0,tileColsLog2:0,tileRowsLog2:0,
    speed,subsample,chromaDeltaQ:false,sharpness:0,tune:0,enableSharpYUV:false,bitDepth:8})
  if(!output)throw Error('Не удалось записать AVIF.')
  return new Uint8Array(output)
}
async function encodeRasterBatch(rgba:Bytes,tw:number,th:number,fps:number,quality:number,ext:'apng'|'webp',animated:boolean){
  await engine()
  ff.FS.writeFile('sticker.rgba',rgba)
  try{
    const opts=ext==='apng'?['-c:v','apng','-pix_fmt','rgba','-plays','0','-f','apng']:
      ['-c:v',animated?'libwebp_anim':'libwebp','-quality',String(quality),'-loop','0','-f','webp']
    return await run(['-f','rawvideo','-pix_fmt','rgba','-s',tw+'x'+th,'-r',String(fps),'-i','sticker.rgba',
      ...opts,'-threads','1','sticker-image'],'sticker-image')
  }finally{remove('sticker.rgba');remove('sticker-image')}
}
async function encodeConversion(options:Conversion,plan:FramePlan,sample?:EstimateRange){
  const {tw,th,fps}=plan
  const {format}=options
  const quality=numberArg(options.quality,0,100,82)
  const animated=(sample?.length??plan.count)>1
  const ext=format==='png'&&animated?'apng':format
  const batches=frameBatches(options,plan,sample)
  if(ext==='avif'&&animated)return {...await encodeAV1(batches,tw,th,fps,quality),ext}
  if(ext==='apng'||(ext==='webp'&&animated)){
    const png=ext==='apng'?animatedPng(tw,th,fps):undefined
    const webp=ext==='webp'?animatedWebp(tw,th,fps):undefined
    let count=0
    const stride=tw*th*4
    for await(const rgba of batches){
      const batchCount=rgba.length/stride
      const bytes=await encodeRasterBatch(rgba,tw,th,fps,quality,ext,batchCount>1)
      if(png)png.add(bytes)
      if(webp)await webp.add(bytes,batchCount,()=>encodeRasterBatch(rgba.subarray(0,stride),tw,th,fps,quality,'webp',false))
      count+=batchCount
      await tick()
    }
    return {blob:png?png.finish():webp!.finish(),ext,count}
  }
  const frame=await batches.next()
  if(!frame.value)throw Error('В этом фрагменте нет доступных кадров.')
  const rgba=frame.value
  let blob:Blob
  if(ext==='avif')blob=new Blob([await encodeAvifImage(rgba,tw,th,quality)],{type:'image/avif'})
  else if(ext==='png'){
    const ctx=new OffscreenCanvas(tw,th).getContext('2d')!
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer,rgba.byteOffset,rgba.byteLength),tw,th),0,0)
    blob=await ctx.canvas.convertToBlob()
  }else blob=new Blob([await encodeRasterBatch(rgba,tw,th,fps,quality,'webp',false)],{type:'image/webp'})
  return {blob,ext,count:1}
}
async function handleEncode(options:Conversion){
  const plan=framePlan(options)
  const ext=options.format==='png'&&plan.count>1?'apng':options.format
  say('Кодирование '+ext.toUpperCase())
  const {blob,ext:encodedExt,count}=await encodeConversion(options,plan)
  outputLimit(blob.size)
  postMessage({result:blob,ext:encodedExt,count})
}
async function handleEstimate(job:EstimateRequest){
  let estimatedBytes=0
  try{
    const plan=framePlan(job.estimate)
    const length=Math.min(plan.count,Math.max(2,Math.round(plan.fps*0.75)))
    const first=Math.floor((plan.count-length)/2)
    const {blob,count}=await encodeConversion(job.estimate,plan,{first,length})
    estimatedBytes=Math.ceil(blob.size*plan.count/count)
  }catch{}
  postMessage({estimatedBytes,estimateId:job.estimateId})
}
async function handleFile(file:File){
  try{
    info=await inspect(file)
    const rgba=await frames({size:384,fill:false,start:0,animated:false})
    const preview=await createImageBitmap(new ImageData(new Uint8ClampedArray(rgba.buffer),384,384))
    postMessage({info,preview},[preview])
  }catch(error){
    closeSource()
    postMessage({failure:error instanceof Error?error.message:'Не удалось обработать файл.'})
  }
}
async function handlePreview(previewAt:number,reqId?:number){
  if(!info)return
  try{
    const start=info.video?clampPreviewStart(previewAt):Math.max(0,Math.min(info.duration,previewAt))
    const rgba=await frames({size:384,fill:false,start,animated:false})
    const preview=await createImageBitmap(new ImageData(new Uint8ClampedArray(rgba.buffer),384,384))
    postMessage({preview,reqId},[preview])
  }catch(error){
    postMessage({failure:error instanceof Error?error.message:'Не удалось прочитать кадр.',reqId})
  }
}
async function handleFilmstrip(job:{count:number,width:number,height:number,token:number,resumeFrom?:number}){
  if(!info||!info.duration||job.token!==stripToken){
    postMessage({filmstripDone:true,token:job.token})
    return
  }
  const count=Math.max(2,Math.min(16,Math.round(job.count)))
  const tw=Math.max(24,Math.min(128,Math.round(job.width/2)*2))
  const th=Math.max(24,Math.min(96,Math.round(job.height/2)*2))
  const startIndex=job.resumeFrom||0
  const stride=tw*th*4
  try{
    if(info.video){
      if(info.duration<=15&&startIndex===0){
        const vf='fps='+(count/info.duration).toFixed(4)+',scale='+tw+':'+th+':force_original_aspect_ratio=increase,crop='+tw+':'+th+',format=rgba'
        const raw=await run(['-protocol_whitelist','file','-threads','1','-i','input','-map','0:v:0','-an','-sn',
          '-vf',vf,'-frames:v',String(count),'-threads','1','-f','rawvideo','strip'],'strip')
        const got=Math.floor(raw.length/stride)
        for(let i=0;i<got;i++){
          if(job.token!==stripToken)return
          const slice=new Uint8ClampedArray(raw.subarray(i*stride,(i+1)*stride))
          const bitmap=await createImageBitmap(new ImageData(slice,tw,th))
          const time=got>1?(i/(got-1))*info.duration:0
          postMessage({thumb:{index:i,time,bitmap,count:got,width:tw,height:th},token:job.token},[bitmap])
        }
        postMessage({filmstripDone:true,token:job.token})
        return
      }
      for(let i=startIndex;i<count;i++){
        if(job.token!==stripToken)return
        if(pendingFile||pendingEncode||pendingPreview||pendingPlay||pendingEstimate){
          pendingStrip={...job,resumeFrom:i}
          return
        }
        const t=count>1?clampPreviewStart((i/(count-1))*info.duration):0
        const vf='scale='+tw+':'+th+':force_original_aspect_ratio=increase,crop='+tw+':'+th+',format=rgba'
        const raw=await run(['-protocol_whitelist','file','-threads','1','-ss',t.toFixed(3),'-i','input','-map','0:v:0','-an','-sn',
          '-vf',vf,'-frames:v','1','-threads','1','-f','rawvideo','thumb'],'thumb')
        if(raw.length>=stride){
          const slice=new Uint8ClampedArray(raw.subarray(0,stride))
          const bitmap=await createImageBitmap(new ImageData(slice,tw,th))
          postMessage({thumb:{index:i,time:t,bitmap,count,width:tw,height:th},token:job.token},[bitmap])
        }
        await tick()
      }
      postMessage({filmstripDone:true,token:job.token})
      return
    }
    const src=source
    if(!src||!info.ends?.length){
      postMessage({filmstripDone:true,token:job.token})
      return
    }
    const ctx=new OffscreenCanvas(tw,th).getContext('2d')!
    let lastIdx=-1
    for(let i=startIndex;i<count;i++){
      if(job.token!==stripToken)return
      if(pendingFile||pendingEncode||pendingPreview||pendingPlay||pendingEstimate){
        pendingStrip={...job,resumeFrom:i}
        return
      }
      const t=count>1?(i/(count-1))*Math.max(0,info.duration-0.001):0
      const idx=frameAt(info.ends,t)
      if(lastIdx!==idx){
        const image:VideoFrame|ImageBitmap='decode' in src?(await src.decode({frameIndex:idx})).image:src
        drawCover(ctx,image,tw,th)
        if(image!==src)image.close()
        lastIdx=idx
      }
      const bitmap=await createImageBitmap(ctx.canvas)
      postMessage({thumb:{index:i,time:t,bitmap,count,width:tw,height:th},token:job.token},[bitmap])
      await tick()
    }
    postMessage({filmstripDone:true,token:job.token})
  }catch{
    postMessage({filmstripDone:true,token:job.token})
  }finally{
    remove('strip')
    remove('thumb')
  }
}
async function handlePlay(job:{start:number,seconds:number,fps:number,token:number}){
  if(!info||!info.duration||job.token!==playToken)return
  try{
    const seconds=numberArg(job.seconds,0.1,MAX_STICKER_SECONDS,0.1)
    const rawCount=Math.max(1,Math.round(seconds*numberArg(job.fps,1,MAX_STICKER_FPS,1)))
    const frameCount=Math.min(MAX_PLAY_FRAMES,rawCount)
    const effFps=Math.max(1,frameCount/seconds)
    const aspect=info.width/info.height
    const box=frameCount>36?240:320
    let pw=aspect>=1?box:Math.max(16,Math.round(box*aspect))
    let ph=aspect>=1?Math.max(16,Math.round(box/aspect)):box
    const maxPixels=Math.floor(MAX_PLAY_BYTES/(4*frameCount))
    if(pw*ph>maxPixels){
      const scale=Math.sqrt(maxPixels/(pw*ph))
      pw=Math.max(16,Math.floor(pw*scale))
      ph=Math.max(16,Math.floor(ph*scale))
    }
    pw=Math.max(16,pw-(pw%2))
    ph=Math.max(16,ph-(ph%2))
    const stride=pw*ph*4
    if(info.video){
      const start=clampPreviewStart(job.start)
      const vf='fps='+effFps+':start_time=0:eof_action=pass,scale='+pw+':'+ph+',format=rgba'
      const raw=await run(['-protocol_whitelist','file','-threads','1','-ss',String(start),'-i','input','-map','0:v:0','-an','-sn',
        '-vf',vf,'-frames:v',String(frameCount),'-threads','1','-f','rawvideo','play'],'play')
      const got=Math.floor(raw.length/stride)
      if(!got)throw Error('В этом фрагменте нет кадров.')
      for(let i=0;i<got;i++){
        if(job.token!==playToken)return
        const slice=new Uint8ClampedArray(raw.subarray(i*stride,(i+1)*stride))
        const bitmap=await createImageBitmap(new ImageData(slice,pw,ph))
        postMessage({playFrame:{index:i,time:start+i/effFps,bitmap},token:job.token},[bitmap])
      }
      postMessage({playReady:true,token:job.token,playCount:got,playFps:effFps,playWidth:pw,playHeight:ph})
      return
    }
    const src=source
    if(!src||!info.ends?.length)throw Error('В этом фрагменте нет кадров.')
    const ctx=new OffscreenCanvas(pw,ph).getContext('2d')!
    let lastIdx=-1
    for(let i=0;i<frameCount;i++){
      if(job.token!==playToken)return
      if(pendingFile||pendingEncode||pendingPreview)return
      const time=job.start+i/effFps
      const idx=frameAt(info.ends,time)
      if(lastIdx!==idx){
        const image:VideoFrame|ImageBitmap='decode' in src?(await src.decode({frameIndex:idx})).image:src
        ctx.clearRect(0,0,pw,ph)
        ctx.drawImage(image,0,0,pw,ph)
        if(image!==src)image.close()
        lastIdx=idx
      }
      const bitmap=await createImageBitmap(ctx.canvas)
      postMessage({playFrame:{index:i,time,bitmap},token:job.token},[bitmap])
      if(i%6===5)await tick()
    }
    postMessage({playReady:true,token:job.token,playCount:frameCount,playFps:effFps,playWidth:pw,playHeight:ph})
  }catch(error){
    if(job.token===playToken){
      postMessage({playError:error instanceof Error?error.message:'Не удалось подготовить предпросмотр.',token:job.token})
    }
  }finally{
    remove('play')
  }
}
async function drain(){
  if(busy)return
  busy=true
  try{
    while(pendingFile||pendingEncode||pendingPreview||pendingPlay||pendingEstimate||pendingStrip){
      if(pendingFile){
        const file=pendingFile; pendingFile=undefined
        pendingEncode=pendingPreview=pendingPlay=pendingStrip=pendingEstimate=undefined
        await handleFile(file)
      }else if(pendingEncode){
        const job=pendingEncode; pendingEncode=undefined
        try{await handleEncode(job)}
        catch(error){postMessage({failure:error instanceof Error?error.message:'Не удалось обработать файл.'})}
      }else if(pendingPreview){
        const job=pendingPreview; pendingPreview=undefined
        await handlePreview(job.previewAt,job.reqId)
      }else if(pendingPlay){
        const job=pendingPlay; pendingPlay=undefined
        await handlePlay(job)
      }else if(pendingEstimate){
        const job=pendingEstimate; pendingEstimate=undefined
        await handleEstimate(job)
      }else if(pendingStrip){
        const job=pendingStrip; pendingStrip=undefined
        await handleFilmstrip(job)
      }
    }
  }finally{
    for(const name of ['frames','meta.json','strip','thumb','play'])remove(name)
    busy=false
  }
}
onmessage=({data}:MessageEvent<Packet>)=>{
  if('renderProject' in data){
    void engine().then(()=>handleProject(data.renderProject)).catch(error=>
      postMessage({failure:error instanceof Error?error.message:'Не удалось собрать видео.'}))
  }else if('proxyMedia' in data){
    void engine().then(()=>handleProxy(data.proxyMedia)).catch(error=>
      postMessage({failure:error instanceof Error?error.message:'Не удалось перекодировать видео.'}))
  }else if('file' in data){
    stripToken++
    playToken++
    pendingFile=data.file
  }else if('previewAt' in data){
    pendingPreview={previewAt:data.previewAt,reqId:data.reqId}
  }else if('filmstrip' in data){
    stripToken=data.token
    pendingStrip={count:data.count,width:data.width,height:data.height,token:data.token}
  }else if('playClip' in data){
    playToken=data.token
    pendingPlay={start:data.start,seconds:data.seconds,fps:data.fps,token:data.token}
  }else if('cancelPlay' in data){
    playToken++
    pendingPlay=undefined
  }else if('estimate' in data){
    pendingEstimate=data
  }else{
    playToken++
    pendingPlay=undefined
    pendingEncode=data
  }
  void drain()
}
