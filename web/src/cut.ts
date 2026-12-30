import { proxyMedia, type RenderClip, type RenderJob } from './render'
import type { AudioCodec, VideoCodec, VideoContainer } from './videoExport'

export type Lane='video'|'layer'|'text'|'audio'
export type Asset={id:string,file:File,url:string,kind:'image'|'video'|'audio',duration:number,thumbs:string[],wave:string}
export type Clip=Omit<RenderClip,'kind'|'file'>&{id:string,source:string,lane:Lane,text:string,color:string,font:number}
export const defaults={zoom:1,x:0,y:0,rotation:0,flip:false,fill:false,brightness:1,contrast:1,saturation:1}
export const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n))
export const round=(n:number)=>Math.round(n*1000)/1000
export function time(t:number){
  const n=Math.max(0,Math.round(t*100))
  return [Math.floor(n/6000),Math.floor(n/100)%60,n%100].map(v=>String(v).padStart(2,'0')).join(':')
}
export function newClip(lane:Lane,at:number,source?:Asset):Clip{
  return {id:crypto.randomUUID(),source:source?.id||'',lane,at,start:0,duration:source?.duration??3,
    speed:1,volume:1,text:'Ваш текст',color:'#ffffff',font:8,...defaults,...(lane==='layer'?{zoom:.42,x:.23,y:.2}:{})}
}
function wait(el:HTMLMediaElement,event:string){
  return new Promise<void>((resolve,reject)=>{
    const done=()=>{clean();resolve()}
    const fail=()=>{clean();reject(new Error('Не удалось прочитать медиафайл.'))}
    const timer=setTimeout(fail,12000)
    function clean(){clearTimeout(timer);el.removeEventListener(event,done);el.removeEventListener('error',fail)}
    el.addEventListener(event,done);el.addEventListener('error',fail)
  })
}
function thumbnail(source:HTMLVideoElement|HTMLImageElement){
  const c=document.createElement('canvas'),ctx=c.getContext('2d')!
  c.width=160;c.height=90
  const w=source instanceof HTMLVideoElement?source.videoWidth:source.naturalWidth
  const h=source instanceof HTMLVideoElement?source.videoHeight:source.naturalHeight
  const s=Math.max(c.width/w,c.height/h)
  ctx.drawImage(source,(c.width-w*s)/2,(c.height-h*s)/2,w*s,h*s)
  return c.toDataURL('image/jpeg',.76)
}
async function wave(file:File){
  const ctx=new OfflineAudioContext(1,1,12000)
  const data=(await ctx.decodeAudioData(await file.arrayBuffer())).getChannelData(0)
  const bars=[]
  for(let i=0;i<320;i++){
    let amplitude=0
    for(let j=Math.floor(i*data.length/320);j<(i+1)*data.length/320;j+=Math.max(1,Math.floor(data.length/64000)))amplitude=Math.max(amplitude,Math.abs(data[j]))
    const y=clamp(Math.round(amplitude*50),1,19)
    bars.push('M'+(i*2)+' '+(20-y)+'v'+2*y)
  }
  return bars.join('')
}
export async function inspect(input:File,signal:AbortSignal):Promise<Asset>{
  if(!input.size||input.size>256*1024**2)throw Error('Нужен непустой файл до 256 МиБ.')
  const kind=/\.(png|jpe?g|webp|avif)$/i.test(input.name)?'image':/\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(input.name)?'audio':/\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(input.name)?'video':null
  if(!kind)throw Error('Этот формат не поддерживается в видеомонтаже.')
  const a:Asset={file:input,id:crypto.randomUUID(),kind,duration:3,url:URL.createObjectURL(input),wave:'',thumbs:[]}
  try{
    if(kind==='image'){
      const image=new Image();image.src=a.url;await image.decode()
      a.thumbs.push(thumbnail(image))
      const c=document.createElement('canvas')
      const scale=Math.min(1,4096/Math.max(image.naturalWidth,image.naturalHeight))
      c.width=Math.round(image.naturalWidth*scale);c.height=Math.round(image.naturalHeight*scale)
      c.getContext('2d')!.drawImage(image,0,0,c.width,c.height)
      a.file=await png(c,input.name.replace(/\.[^.]+$/,'.png'))
      URL.revokeObjectURL(a.url);a.url=URL.createObjectURL(a.file)
    }else{
      const el=document.createElement('video');el.preload='auto';el.muted=true
      async function load(){el.src=a.url;await wait(el,'loadeddata');if(kind==='video'&&!el.videoWidth)throw Error('Нет видеопотока.')}
      try{await load()}catch(e){
        if(kind!=='video')throw e
        const proxy=await proxyMedia(input,signal)
        URL.revokeObjectURL(a.url)
        a.file=new File([proxy],input.name.replace(/\.[^.]+$/,'.mp4'),{type:'video/mp4'})
        a.url=URL.createObjectURL(proxy);await load()
      }
      if(!Number.isFinite(el.duration)||el.duration<.04||el.duration>1800)throw Error('Поддерживаются клипы длительностью от 0,04 с до 30 минут.')
      a.duration=round(el.duration)
      if(kind==='video'){
        for(let i=0;i<8;i++){
          signal.throwIfAborted()
          el.currentTime=(i+.25)*el.duration/8
          await wait(el,'seeked')
          a.thumbs.push(thumbnail(el))
        }
      }else a.wave=await wave(input).catch(()=>'')
      el.removeAttribute('src');el.load()
    }
    signal.throwIfAborted()
    return a
  }catch(e){URL.revokeObjectURL(a.url);throw e}
}
function png(c:HTMLCanvasElement,name:string){
  return new Promise<File>((resolve,reject)=>c.toBlob(blob=>blob?resolve(new File([blob],name,{type:'image/png'})):reject(Error('Не удалось создать кадр.'))))
}
export function caption(ctx:CanvasRenderingContext2D,c:Clip){
  const {width:w,height:h}=ctx.canvas
  const size=Math.round(h*c.font/100)
  ctx.save()
  ctx.font='700 '+size+'px "Segoe UI",sans-serif';ctx.textAlign='center';ctx.textBaseline='middle'
  ctx.lineWidth=Math.max(1,size*.08);ctx.strokeStyle='#000b';ctx.fillStyle=c.color;ctx.lineJoin='round'
  const lines=c.text.split('\n')
  for(const [i,line] of lines.entries()){
    const x=(.5+c.x)*w,y=(.5+c.y)*h+(i-(lines.length-1)/2)*size*1.12
    ctx.strokeText(line,x,y,w*.96);ctx.fillText(line,x,y,w*.96)
  }
  ctx.restore()
}
export async function renderData(
  items:Clip[],
  assets:Asset[],
  width:number,
  height:number,
  fps:number,
  exportOptions?:{container?:VideoContainer,videoCodec?:VideoCodec,audioCodec?:AudioCodec}
){
  const job:RenderJob={width,height,fps,...exportOptions,clips:[],overlays:[],audio:[]}
  for(const c of items){
    const {at,start,duration,volume}=c
    if(c.lane==='text'){
      const canvas=document.createElement('canvas')
      canvas.width=width;canvas.height=height
      caption(canvas.getContext('2d')!,c)
      job.overlays.push({at,duration,file:await png(canvas,'text.png')})
    }else{
      const {file,kind}=assets.find(a=>a.id===c.source)!
      if(kind==='audio')job.audio.push({file,at,start,duration,volume})
      else job.clips.push({...c,file,kind})
    }
  }
  return job
}
