type MediaInfo = import('./src/media').Media
type Conversion = import('./src/media').Options
type Packet = import('./src/media').Request | import('./src/render').RenderRequest
type Bytes = Uint8Array<ArrayBuffer>
type FFmpeg = {
  FS:{
    analyzePath(path:string):{exists:boolean}
    unlink(path:string):void
    writeFile(path:string,bytes:Bytes):void
    readFile(path:string):Bytes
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

const MAX_PLAY_FRAMES = 60
const MAX_PLAY_BYTES = 12 * 1024 * 1024

let ff:FFmpeg, avif:AvifEncoder, source:ImageDecoder|ImageBitmap|undefined, info:MediaInfo|undefined
let busy = false
let pendingFile:File|undefined
let pendingEncode:Conversion|undefined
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
    say('Запуск локального кодека')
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
  const dw0=Math.round(w*factor),dh0=Math.round(h*factor)
  if(dw0<=0||dh0<=0)return null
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
  const bytes=new Uint8Array(await file.arrayBuffer())
  if(mime){
    if(!self.ImageDecoder || !await ImageDecoder.isTypeSupported(mime)){
      if(mime!=='image/jpeg')throw Error('Для этого изображения нужен браузер с ImageDecoder. Откройте сайт в актуальном Chrome или Edge.')
      source=await createImageBitmap(file)
      checkSize(source.width,source.height)
      return {width:source.width,height:source.height,duration:0}
    }
    source=new ImageDecoder({type:mime,data:bytes})
    await source.tracks.ready
    const {image}=await source.decode({frameIndex:0})
    const {displayWidth:width,displayHeight:height}=image
    checkSize(width,height)
    image.close()
    const count=source.tracks.selectedTrack!.frameCount
    const ends:number[]=[]
    if(count>1){
      let time=0
      for(let i=0;i<Math.min(count,300)&&time<30;i++){
        const {image}=await source.decode({frameIndex:i})
        time+=(image.duration||100000)/1e6
        image.close()
        ends.push(time)
      }
    }
    const duration=ends.at(-1)||0
    const sourceFps=duration>0&&ends.length>1?Math.max(1,Math.min(60,Math.round((ends.length/duration)*100)/100)):undefined
    return {width,height,duration,ends,truncated:count>1&&ends.length<count,sourceFps}
  }
  if(!/\.(mp4|mkv|avi)$/i.test(file.name))throw Error('Выберите PNG, JPEG, WebP, AVIF или видео MP4, MKV, AVI.')
  await engine()
  ff.FS.writeFile('input',bytes)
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
async function frames(options:Omit<Conversion,'quality'|'format'|'seconds'|'fps'> & {seconds?:number,fps?:number}){
  if(!info)throw Error('Исходник не загружен.')
  const {size:n,width,height,fill,start,seconds=0,fps=1,animated}=options
  const tw=Math.round(width||n),th=Math.round(height||n)
  if(!Number.isInteger(tw)||!Number.isInteger(th)||tw<1||th<1||tw>512||th>512)
    throw Error('Укажите размеры от 1 до 512 пикселей.')
  const tf=normalizeTransform(options)
  const count=animated?Math.max(1,Math.round(seconds*fps)):1
  if(animated&&count>120)throw Error('Слишком много кадров. Максимум для наборов — 120.')
  if(count*tw*th*4>64*1024*1024)throw Error('Слишком много кадров. Уменьшите размер, длительность или частоту.')
  if(info.video){
    const prefix=animated?'fps='+fps+',':''
    if(tf.identity){
      const resize=fill?'scale='+tw+':'+th+':force_original_aspect_ratio=increase,crop='+tw+':'+th:
        'scale='+tw+':'+th+':force_original_aspect_ratio=decrease,format=rgba,pad='+tw+':'+th+':(ow-iw)/2:(oh-ih)/2:color=black@0'
      return run(['-protocol_whitelist','file','-threads','1','-ss',String(start),'-i','input','-map','0:v:0','-an','-sn',
        '-vf',prefix+resize+',format=rgba','-frames:v',String(count),'-threads','1','-f','rawvideo','frames'],'frames')
    }
    const vf=videoTransform(info.width,info.height,tw,th,fill,tf)
    if(!vf){
      const probe=await run(['-protocol_whitelist','file','-threads','1','-ss',String(start),'-i','input','-map','0:v:0','-an','-sn',
        '-vf',prefix+'scale=1:1,format=gray','-frames:v',String(count),'-threads','1','-f','rawvideo','frames'],'frames')
      return new Uint8Array(probe.length*tw*th*4)
    }
    return run(['-protocol_whitelist','file','-threads','1','-ss',String(start),'-i','input','-map','0:v:0','-an','-sn',
      '-vf',prefix+vf,'-frames:v',String(count),'-threads','1','-f','rawvideo','frames'],'frames')
  }
  const src=source
  if(!src)throw Error('Исходник не загружен.')
  const ctx=new OffscreenCanvas(tw,th).getContext('2d',{willReadFrequently:true})!
  const data=new Uint8Array(count*tw*th*4)
  let last=-1
  for(let i=0;i<count;i++){
    const frame=info.ends?.length?info.ends.findIndex(t=>t>start+i/fps):0
    const idx=frame<0?info.ends!.length-1:frame
    if(last!==idx){
      const image:VideoFrame|ImageBitmap='decode' in src?(await src.decode({frameIndex:idx})).image:src
      paint(ctx,image,fill,tf)
      if(image!==src)image.close()
      last=idx
    }
    data.set(ctx.getImageData(0,0,tw,th).data,i*tw*th*4)
  }
  return data
}
async function encodeAV1(data:Bytes,tw:number,th:number,fps:number,quality:number){
  const config:VideoEncoderConfig={codec:'av01.0.04M.08',width:tw,height:th,framerate:fps,hardwareAcceleration:'prefer-software',
    bitrate:Math.max(80000,Math.round(tw*th*fps*(0.1+quality*quality/6800)))}
  if(!self.VideoEncoder||!(await VideoEncoder.isConfigSupported(config)).supported){
    if(tw%2||th%2)throw Error('AV1-анимация требует четных ширины и высоты в этом браузере. Выберите WebP/APNG или четные размеры.')
    throw Error('В браузере нет кодека AV1 для анимации. Выберите WebP или APNG.')
  }
  const ivf=new Uint8Array(32)
  ivf.set([68,75,73,70,0,0,32,0,65,86,48,49])
  const header=new DataView(ivf.buffer)
  header.setUint16(12,tw,true); header.setUint16(14,th,true)
  header.setUint32(16,fps,true); header.setUint32(20,1,true)
  const chunks=[ivf]
  let failure:DOMException|undefined
  const encoder=new VideoEncoder({error:e=>failure=e,output:chunk=>{
    const packet=new Uint8Array(12+chunk.byteLength)
    const view=new DataView(packet.buffer)
    view.setUint32(0,chunk.byteLength,true)
    view.setUint32(4,Math.round(chunk.timestamp*fps/1e6),true)
    chunk.copyTo(packet.subarray(12)); chunks.push(packet)
  }})
  try{
    encoder.configure(config)
    const stride=tw*th*4
    for(let i=0;i<data.length/stride;i++){
      const buf=data.subarray(i*stride,(i+1)*stride)
      for(let j=0;j<stride;j+=4){
        const alpha=buf[j+3]/255
        if(alpha<1){
          for(let k=0;k<3;k++)buf[j+k]=Math.round(buf[j+k]*alpha+[24,24,40][k]*(1-alpha))
          buf[j+3]=255
        }
      }
      const frame=new VideoFrame(buf,{format:'RGBA',codedWidth:tw,codedHeight:th,timestamp:Math.round(i*1e6/fps)})
      encoder.encode(frame,{keyFrame:i===0})
      frame.close()
      if(encoder.encodeQueueSize>5)await encoder.flush()
      if(failure)throw failure
    }
    await encoder.flush()
    if(failure)throw failure
  }finally{if(encoder.state!=='closed')encoder.close()}
  header.setUint32(24,chunks.length-1,true)
  await engine()
  ff.FS.writeFile('av1.ivf',new Uint8Array(await new Blob(chunks).arrayBuffer()))
  return run(['-i','av1.ivf','-c:v','copy','-f','avif','out.avif'],'out.avif')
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
async function handleEncode(options:Conversion){
  const {size:n,width,height,fps,quality,format}=options
  const tw=Math.round(width||n),th=Math.round(height||n)
  if(!Number.isInteger(tw)||!Number.isInteger(th)||tw<1||th<1||tw>512||th>512)
    throw Error('Укажите размеры от 1 до 512 пикселей.')
  say('Подготовка кадров')
  const rgba=await frames(options)
  const count=rgba.length/(4*tw*th)
  const anim=count>1
  const ext=format==='png'&&anim?'apng':format
  say('Кодирование '+ext.toUpperCase())
  let bytes
  if(format==='avif'){
    if(anim)bytes=await encodeAV1(rgba,tw,th,fps,quality)
    else{
      avif??=await Module({wasmBinary:await unpack(avData),locateFile:name=>name})
      const output=avif.encode(rgba,tw,th,{quality,qualityAlpha:-1,denoiseLevel:0,tileColsLog2:0,tileRowsLog2:0,
        speed:7,subsample:1,chromaDeltaQ:false,sharpness:0,tune:0,enableSharpYUV:false,bitDepth:8})
      if(!output)throw Error('Не удалось записать AVIF.')
      bytes=new Uint8Array(output)
    }
  }else if(ext==='png'){
    const ctx=new OffscreenCanvas(tw,th).getContext('2d')!
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer),tw,th),0,0)
    bytes=new Uint8Array(await (await ctx.canvas.convertToBlob()).arrayBuffer())
  }else{
    await engine()
    ff.FS.writeFile('raw',rgba)
    const opts=ext==='apng'?['-c:v','apng','-plays','0','-f','apng']:
      ['-c:v',anim?'libwebp_anim':'libwebp','-quality',String(quality),'-loop','0','-f','webp']
    bytes=await run(['-f','rawvideo','-pix_fmt','rgba','-s',tw+'x'+th,'-r',String(fps),'-i','raw',...opts,'out'],'out')
  }
  postMessage({result:new Blob([bytes],{type:'image/'+ext}),ext,count})
}
async function handleFile(file:File){
  try{
    info=await inspect(file)
    const rgba=await frames({size:384,fill:false,start:0,animated:false})
    const preview=await createImageBitmap(new ImageData(new Uint8ClampedArray(rgba.buffer),384,384))
    postMessage({info,preview},[preview])
  }catch(error){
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
        if(pendingFile||pendingEncode||pendingPreview||pendingPlay){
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
      if(pendingFile||pendingEncode||pendingPreview||pendingPlay){
        pendingStrip={...job,resumeFrom:i}
        return
      }
      const t=count>1?(i/(count-1))*Math.max(0,info.duration-0.001):0
      const found=info.ends.findIndex(end=>end>t)
      const idx=found<0?info.ends.length-1:found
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
    const seconds=Math.max(0.1,Math.min(5,job.seconds))
    const rawCount=Math.max(1,Math.round(seconds*job.fps))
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
      const vf='fps='+effFps.toFixed(3)+',scale='+pw+':'+ph+',format=rgba'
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
      const found=info.ends.findIndex(end=>end>time)
      const idx=found<0?info.ends.length-1:found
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
    while(pendingFile||pendingEncode||pendingPreview||pendingPlay||pendingStrip){
      if(pendingFile){
        const file=pendingFile; pendingFile=undefined
        pendingEncode=pendingPreview=pendingPlay=pendingStrip=undefined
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
      }else if(pendingStrip){
        const job=pendingStrip; pendingStrip=undefined
        await handleFilmstrip(job)
      }
    }
  }finally{
    for(const name of ['raw','av1.ivf','out','out.avif','frames','meta.json','strip','thumb','play'])remove(name)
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
  }else{
    playToken++
    pendingPlay=undefined
    pendingEncode=data
  }
  void drain()
}
