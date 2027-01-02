export type Media={
  width:number,
  height:number,
  duration:number,
  codec?:string,
  video?:boolean,
  ends?:number[],
  truncated?:boolean,
  sourceFps?:number
}
export type ThumbData={index:number,time:number,bitmap:ImageBitmap,count:number,width:number,height:number}
export type PlayFrameData={index:number,time:number,bitmap:ImageBitmap}
export type Reply={
  estimateId?:number,
  estimatedBytes?:number,
  status?:string,
  failure?:string,
  info?:Media,
  preview?:ImageBitmap,
  reqId?:number,
  result?:Blob,
  ext?:string,
  count?:number,
  thumb?:ThumbData,
  filmstripDone?:boolean,
  token?:number,
  playFrame?:PlayFrameData,
  playReady?:boolean,
  playCount?:number,
  playFps?:number,
  playWidth?:number,
  playHeight?:number,
  playError?:string
}
export type Options={
  kind?:'sticker'|'emoji',
  size:number, width?:number, height?:number, format:'webp'|'png'|'avif', quality:number, start:number,
  fill:boolean, animated:boolean, fps:number, seconds:number,
  zoom?:number, panX?:number, panY?:number, rotation?:number, flip?:boolean
}
export type Request =
  | {estimate:Options,estimateId:number}
  | {file:File}
  | {previewAt:number, reqId?:number}
  | {filmstrip:true, count:number, width:number, height:number, token:number}
  | {playClip:true, start:number, seconds:number, fps:number, token:number}
  | {cancelPlay:true}
  | Options
