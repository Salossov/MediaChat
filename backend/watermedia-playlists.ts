import {mkdir,readdir,readFile,rm,unlink,writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {actor,check,json,now,ok,Problem,secret,str,uuid,type Routes,type Store} from './core'

const MAX_FILES=20
const MAX_PLAYLISTS=5
const MAX_PENDING=12
const MAX_DURATION=6*60*60
const SEGMENT_SECONDS=6
const LEASE_MS=120_000
const MISSING_SOURCE='Исходное видео больше недоступно.'
const ID=/^[A-Za-z0-9_-]{43}$/
const SEGMENT=/^part-\d{5}\.ts$/
const PUBLIC_PATH='/watermedia/playlists/'
const inputOptions=['-protocol_whitelist','file','-format_whitelist','mov,matroska,avi,flv,mpegts,ogg','-max_alloc','268435456']
const publicHeaders={'Access-Control-Allow-Origin':'*','Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}

type State='queued'|'processing'|'ready'|'error'
type Playlist={id:string,ownerId:string,state:State,createdAt:string,error:string|null,attempt:string|null}
type Source={id:string,name:string,mime:string,ownerId:string,trashedAt:string|null}
type PlaylistFile={id:string,name:string}
type Clip={fileId:string,duration:number,hasAudio:boolean}

const ffmpeg=()=>process.env.MEDIA_CHAT_HLS_FFMPEG||Bun.which('ffmpeg')
const ffprobe=()=>process.env.MEDIA_CHAT_HLS_FFPROBE||Bun.which('ffprobe')
const ffmpegEnvironment=()=>{
  const lib=process.env.MEDIA_CHAT_HLS_LIBRARY_PATH
  return lib?{...process.env,LD_LIBRARY_PATH:lib}:undefined
}
const folder=(s:Store,id:string)=>join(s.config.dir,'watermedia-playlists',id)
const generation=(s:Store,id:string,attempt:string)=>join(folder(s,id),attempt)
const workers=new WeakMap<Store,Map<string,AbortController>>()
const invalidSource=`EXISTS(SELECT 1 FROM watermedia_playlist_files pf
  LEFT JOIN files f ON f.id=pf.fileId AND f.ownerId=p.ownerId AND f.trashedAt IS NULL
  WHERE pf.playlistId=p.id AND f.id IS NULL)`
export const waterMediaPlaylistLinkActive=`EXISTS(SELECT 1 FROM watermedia_playlist_files source
  JOIN watermedia_playlists p ON p.id=source.playlistId
  WHERE source.fileId=f.id AND p.state='ready' AND NOT ${invalidSource})`

function playlistFiles(s:Store,id:string){
  return s.all<PlaylistFile>('SELECT fileId id,name FROM watermedia_playlist_files WHERE playlistId=? ORDER BY position',id)
}

async function remove(path:string){
  try{await rm(path,{recursive:true,force:true,maxRetries:3,retryDelay:100})}
  catch{console.warn('MediaChat: unable to remove an unused WaterMedia playlist directory')}
}

export function invalidateWaterMediaPlaylists(s:Store,ownerId?:string,revokedFileId?:string){
  const owner=ownerId?' AND p.ownerId=?':''
  const args=[...(ownerId?[ownerId]:[]),...(revokedFileId?[revokedFileId]:[])]
  const predicate=revokedFileId
    ?'EXISTS(SELECT 1 FROM watermedia_playlist_files pf WHERE pf.playlistId=p.id AND pf.fileId=?)'
    :invalidSource
  const disabled=s.atomic(()=>{
    const rows=s.all<Playlist>(`SELECT p.* FROM watermedia_playlists p WHERE p.state<>'error'${owner} AND ${predicate}`,...args)
    return rows.filter(row=>s.run(`UPDATE watermedia_playlists SET state='error',error=?,attempt=NULL,leaseUntil=NULL
      WHERE id=? AND state<>'error'`,revokedFileId?'Публикация одного из видео отозвана.':MISSING_SOURCE,row.id).changes>0)
  })
  for(const row of disabled){
    const active=workers.get(s)?.get(row.id)
    if(active)active.abort()
    else void remove(folder(s,row.id))
  }
}

function serve(req:Request,path:string,mime:string){
  const file=Bun.file(path)
  if(file.size===0)return new Response(null,{status:404,headers:publicHeaders})
  return new Response(req.method==='HEAD'?null:file,{headers:{...publicHeaders,'Content-Type':mime,'Content-Length':String(file.size)}})
}

async function inspect(input:string,signal:AbortSignal){
  const probe=Bun.spawn([ffprobe()!,'-v','error',...inputOptions,'-show_entries','format=duration:stream=codec_type',
    '-of','json','-i',input],{stdout:'pipe',stderr:'ignore',signal,env:ffmpegEnvironment(),timeout:20_000})
  const [output,code]=await Promise.all([new Response(probe.stdout).json().catch(()=>null),probe.exited])
  const result=output as {format?:{duration?:string},streams?:Array<{codec_type?:string}>}|null
  const duration=Number(result?.format?.duration)
  return code===0&&Number.isFinite(duration)&&duration>0&&result?.streams?.some(stream=>stream.codec_type==='video')
    ?{duration,hasAudio:result.streams.some(stream=>stream.codec_type==='audio')}:null
}

async function encode(input:string,clip:Clip,index:number,output:string,signal:AbortSignal){
  const filter='scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30'
  const proc=Bun.spawn([ffmpeg()!,'-v','error','-nostdin','-threads','2','-filter_threads','1',...inputOptions,
    '-max_pixels','16777216','-i',input,
    ...(!clip.hasAudio?['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']:[]),
    '-map','0:v:0','-map',clip.hasAudio?'0:a:0':'1:a:0','-af','apad','-shortest','-t',String(clip.duration+1),
    '-vf',filter,'-c:v','libx264','-preset','veryfast','-crf','25','-maxrate','1400k','-bufsize','2800k',
    '-pix_fmt','yuv420p','-g',String(30*SEGMENT_SECONDS),'-sc_threshold','0','-threads','2',
    '-c:a','aac','-b:a','96k','-ac','2','-ar','48000','-map_metadata','-1','-map_chapters','-1',
    `clip-${index}.mp4`],{
    cwd:output,stdout:'ignore',stderr:'ignore',signal,env:ffmpegEnvironment(),timeout:Math.max(120_000,Math.ceil(clip.duration*3_000)),
  })
  check(await proc.exited===0,'Не удалось подготовить один из роликов для WaterMedia.',422)
}

async function packHls(output:string,clipCount:number,duration:number,signal:AbortSignal){
  const clips=Array.from({length:clipCount},(_,index)=>`clip-${index}.mp4`)
  const source='clips.ffconcat'
  await writeFile(join(output,source),`ffconcat version 1.0\n${clips.map(clip=>`file ${clip}\n`).join('')}`)
  // The concat demuxer gives all clips a continuous timeline before HLS packaging.
  const proc=Bun.spawn([ffmpeg()!,'-v','error','-nostdin','-f','concat','-safe','1','-protocol_whitelist','file',
    '-i',source,'-map','0:v:0','-map','0:a:0','-c','copy','-f','hls','-hls_time',String(SEGMENT_SECONDS),
    '-hls_playlist_type','vod','-hls_flags','independent_segments','-hls_segment_filename','part-%05d.ts','index.m3u8'],{
    cwd:output,stdout:'ignore',stderr:'ignore',signal,env:ffmpegEnvironment(),timeout:Math.max(120_000,Math.ceil(duration*500)),
  })
  check(await proc.exited===0,'Не удалось собрать поток WaterMedia.',422)
  const manifest=await readFile(join(output,'index.m3u8'),'utf8')
  check(manifest.includes('#EXT-X-ENDLIST')&&manifest.includes('part-00000.ts'),'Не удалось подготовить полное видео.',422)
  await Promise.all([...clips,source].map(file=>unlink(join(output,file))))
}

export function watermediaPlaylists(s:Store,route:Routes){
  const active=new Map<string,AbortController>()
  workers.set(s,active)
  const view=(item:Playlist)=>({id:item.id,files:playlistFiles(s,item.id),state:item.state,
    url:item.state==='ready'?s.config.origin+PUBLIC_PATH+item.id+'/index.m3u8':null,
    error:item.error,createdAt:item.createdAt})

  function recoverMissingArtifacts(rows:Playlist[]){
    for(const row of rows){
      if(row.state!=='ready'||!row.attempt||existsSync(join(generation(s,row.id,row.attempt),'index.m3u8')))continue
      if(s.run(`UPDATE watermedia_playlists SET state='queued',leaseUntil=NULL WHERE id=? AND state='ready' AND attempt=?`,row.id,row.attempt).changes)row.state='queued'
    }
  }

  function claim(){
    return s.atomic(()=>{
      const current=now()
      const row=s.one<Playlist>(`SELECT * FROM watermedia_playlists WHERE state='queued'
        OR (state='processing' AND leaseUntil<?) ORDER BY createdAt,id LIMIT 1`,current)
      if(!row)return null
      const attempt=uuid()
      const taken=s.run(`UPDATE watermedia_playlists SET state='processing',attempt=?,leaseUntil=?
        WHERE id=? AND (state='queued' OR (state='processing' AND leaseUntil<?))`,
        attempt,new Date(Date.now()+LEASE_MS).toISOString(),row.id,current)
      return taken.changes?{...row,attempt,previousAttempt:row.attempt}:null
    })
  }

  async function prepare(row:Playlist&{attempt:string;previousAttempt:string|null}){
    const {id,ownerId,attempt,previousAttempt}=row
    const output=generation(s,id,attempt)
    const controller=new AbortController()
    active.set(id,controller)
    let keep=false
    const lease=setInterval(()=>{
      try{
        invalidateWaterMediaPlaylists(s,ownerId)
        const renewed=s.run(`UPDATE watermedia_playlists SET leaseUntil=? WHERE id=? AND state='processing' AND attempt=?`,
          new Date(Date.now()+LEASE_MS).toISOString(),id,attempt)
        if(!renewed.changes)controller.abort()
      }catch{controller.abort()}
    },30_000)
    try{
      if(previousAttempt)await remove(generation(s,id,previousAttempt))
      check(ffmpeg()&&ffprobe(),'Серверу нужны FFmpeg и FFprobe для плейлистов.',503)
      invalidateWaterMediaPlaylists(s,ownerId)
      controller.signal.throwIfAborted()
      const clips:Clip[]=[]
      let total=0
      for(const file of playlistFiles(s,id)){
        controller.signal.throwIfAborted()
        const info=await inspect(join(s.config.dir,'blobs',file.id),controller.signal)
        check(info,'Не удалось прочитать видео «'+file.name+'».',422)
        total+=info.duration
        check(total<=MAX_DURATION,'Общая продолжительность видео превышает 6 часов.',413)
        clips.push({fileId:file.id,...info})
      }
      await mkdir(output,{recursive:true})
      for(const [index,clip] of clips.entries()){
        controller.signal.throwIfAborted()
        await encode(join(s.config.dir,'blobs',clip.fileId),clip,index,output,controller.signal)
      }
      await packHls(output,clips.length,total,controller.signal)
      invalidateWaterMediaPlaylists(s,ownerId)
      controller.signal.throwIfAborted()
      keep=s.run(`UPDATE watermedia_playlists SET state='ready',leaseUntil=NULL WHERE id=? AND state='processing' AND attempt=?`,id,attempt).changes>0
    }catch(cause){
      s.run(`UPDATE watermedia_playlists SET state='error',error=?,attempt=NULL,leaseUntil=NULL WHERE id=? AND state='processing' AND attempt=?`,
        cause instanceof Problem?cause.message:'Не удалось подготовить плейлист.',id,attempt)
    }finally{
      clearInterval(lease)
      active.delete(id)
      if(!keep){
        const remaining=s.one<Playlist>('SELECT * FROM watermedia_playlists WHERE id=?',id)
        await remove(!remaining||remaining.state==='error'?folder(s,id):output)
      }
    }
  }

  let running=false
  let recovery:ReturnType<typeof setTimeout>|undefined
  function scheduleRecovery(){
    clearTimeout(recovery)
    const lease=s.one<{leaseUntil:string}>(`SELECT leaseUntil FROM watermedia_playlists
      WHERE state='processing' ORDER BY leaseUntil LIMIT 1`)?.leaseUntil
    if(lease)recovery=setTimeout(start,Math.max(500,Date.parse(lease)-Date.now()+100)).unref()
  }
  function start(){
    if(running)return
    const first=claim()
    if(!first){scheduleRecovery();return}
    clearTimeout(recovery)
    running=true
    void (async()=>{
      let job:ReturnType<typeof claim>=first
      while(job){await prepare(job);job=claim()}
      scheduleRecovery()
    })().catch(()=>console.error('MediaChat: WaterMedia playlist worker failed')).finally(()=>{running=false})
  }

  route('GET','/api/drive/watermedia-playlists',req=>{
    const me=actor(s,req)
    invalidateWaterMediaPlaylists(s,me.id)
    const rows=s.all<Playlist>('SELECT * FROM watermedia_playlists WHERE ownerId=? ORDER BY createdAt DESC,id',me.id)
    recoverMissingArtifacts(rows)
    const playlists=rows.map(view)
    start()
    return {playlists}
  })

  route('POST','/api/drive/watermedia-playlists',async req=>{
    const me=actor(s,req,'files.share')
    const {fileIds}=await json(req,8192)
    check(Array.isArray(fileIds)&&fileIds.length>=2&&fileIds.length<=MAX_FILES,'Выберите от 2 до 20 видео.')
    const ids=fileIds.map(value=>str(value,80))
    check(new Set(ids).size===ids.length,'Видео повторяются в списке.')
    check(ffmpeg()&&ffprobe(),'Серверу нужны FFmpeg и FFprobe для плейлистов.',503)
    const id=secret(),createdAt=now()
    const playlist=s.atomic(()=>{
      s.run('UPDATE users SET quota=quota WHERE id=?',me.id)
      const count=s.one<{count:number}>('SELECT count(*) count FROM watermedia_playlists WHERE ownerId=?',me.id)
      check(Number(count?.count)<MAX_PLAYLISTS,'Отзовите один из пяти плейлистов, чтобы создать новый.',409)
      const pending=s.one<{count:number}>(`SELECT count(*) count FROM watermedia_playlists WHERE state IN ('queued','processing')`)
      check(Number(pending?.count)<MAX_PENDING,'Очередь подготовки плейлистов заполнена. Повторите позже.',503)
      const files=ids.map(fileId=>{
        const row=s.one<Source>('SELECT id,name,mime,ownerId,trashedAt FROM files WHERE id=?',fileId)
        check(row&&row.ownerId===me.id&&!row.trashedAt,'Выбирать можно только свои видео вне корзины.',403)
        check(row.mime.startsWith('video/')&&existsSync(join(s.config.dir,'blobs',row.id)),'Выберите доступные видеофайлы.')
        return {id:row.id,name:row.name}
      })
      s.run(`INSERT INTO watermedia_playlists(id,ownerId,state,createdAt) VALUES(?,?,'queued',?)`,id,me.id,createdAt)
      files.forEach((file,index)=>s.run('INSERT INTO watermedia_playlist_files(playlistId,fileId,name,position) VALUES(?,?,?,?)',id,file.id,file.name,index))
      s.audit(me.id,'watermedia.playlist.create',me.id,`${files.length} files`)
      return {id,files,state:'queued',url:null,error:null,createdAt}
    })
    start()
    return {playlist}
  })

  route('POST','/api/drive/watermedia-playlists/:id/revoke',async(req,{id})=>{
    const me=actor(s,req)
    check(ID.test(id),'Плейлист не найден.',404)
    s.atomic(()=>{
      check(s.run('DELETE FROM watermedia_playlists WHERE id=? AND ownerId=?',id,me.id).changes,'Плейлист не найден.',404)
      s.audit(me.id,'watermedia.playlist.revoke',me.id)
    })
    const controller=active.get(id)
    if(controller)controller.abort()
    else await remove(folder(s,id))
    return ok
  })

  for(const method of ['GET','HEAD'] as const)route(method,PUBLIC_PATH+':id/:asset',(req,{id,asset})=>{
    check(ID.test(id)&&(asset==='index.m3u8'||SEGMENT.test(asset)),'Плейлист не найден.',404)
    const row=s.one<Playlist>(`SELECT p.* FROM watermedia_playlists p WHERE p.id=? AND p.state='ready' AND NOT ${invalidSource}`,id)
    if(!row?.attempt)return new Response(null,{status:404,headers:publicHeaders})
    const file=join(generation(s,id,row.attempt),asset)
    return serve(req,file,asset==='index.m3u8'?'application/vnd.apple.mpegurl':'video/mp2t')
  })
  route('OPTIONS',PUBLIC_PATH+':id/:asset',(_req,{id,asset})=>{
    check(ID.test(id)&&(asset==='index.m3u8'||SEGMENT.test(asset)),'Плейлист не найден.',404)
    return new Response(null,{status:204,headers:{...publicHeaders,'Access-Control-Allow-Methods':'GET, HEAD, OPTIONS'}})
  })

  invalidateWaterMediaPlaylists(s)
  // Generated files can be rebuilt after restoration from a database and disk backup.
  recoverMissingArtifacts(s.all<Playlist>(`SELECT * FROM watermedia_playlists WHERE state='ready'`))
  start()
  const root=join(s.config.dir,'watermedia-playlists')
  if(existsSync(root))void readdir(root).then(entries=>Promise.all(entries.filter(id=>ID.test(id)&&!s.one('SELECT 1 FROM watermedia_playlists WHERE id=?',id))
    .map(id=>remove(folder(s,id))))).catch(()=>{})
}
