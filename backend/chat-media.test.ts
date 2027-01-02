import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,utimesSync,writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {hash,now,Problem,Store,uuid,type Params,type Routes} from './core'
import {chat} from './chat'
import {chatMediaDir,MAX_CHAT_IMAGE_BYTES,MAX_PACK_SOURCE_BYTES,pruneOrphanChatMedia} from './chat-media'
import {AVIF_VIDEO_VARIANT_VERSION,hasIsoBmffAlphaMarker,inspectAvifContainer,verifyWebmOutput} from './avif-video'
import {source as animatedAvifFixture} from './fixtures/animated-avif'

type Handler=(req:Request,params:Params)=>unknown
let directory:string
let store:Store
let handlers:Map<string,Handler>
const tokens={owner:'owner-game-token',guest:'guest-game-token',outsider:'outsider-game-token',limited:'limited-game-token'}

function jsonReq(user:keyof typeof tokens,body?:unknown,url='http://localhost/api/chat'){
  return new Request(url,{
    method:body===undefined?'GET':'POST',
    headers:{authorization:'Bearer '+tokens[user],...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body),
  })
}
function uploadReq(user:keyof typeof tokens,channelId:string,bytes:Uint8Array,fileName='photo.png'){
  return new Request('http://localhost/api/chat/media/upload',{
    method:'POST',
    headers:{
      authorization:'Bearer '+tokens[user],
      'x-chat-channel':channelId,
      'x-file-name':encodeURIComponent(fileName),
      'content-length':String(bytes.byteLength),
      'content-type':'application/octet-stream',
    },
    body:Buffer.from(bytes),
  })
}
async function call(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}
async function problem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected request to fail with '+status)}
  catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(status)}
}
async function makePng(width=16,height=16){
  return await sharp({create:{width,height,channels:4,background:{r:120,g:180,b:220,alpha:1}}}).png().toBuffer()
}
async function makeJpeg(width=20,height=16){
  return await sharp({create:{width,height,channels:3,background:{r:220,g:140,b:80}}}).jpeg().toBuffer()
}
async function makeWebp(width=18,height=18){
  return await sharp({create:{width,height,channels:4,background:{r:80,g:200,b:120,alpha:1}}}).webp().toBuffer()
}
function seedFile(ownerId:string,bytes:Uint8Array,name:string,mime:string,trashedAt:string|null=null){
  const id=uuid()
  mkdirSync(join(store.config.dir,'blobs'),{recursive:true})
  writeFileSync(join(store.config.dir,'blobs',id),bytes)
  store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,trashedAt) VALUES(?,?,?,?,?,?,?)',
    id,ownerId,name,bytes.byteLength,mime,now(),trashedAt)
  return id
}

beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-chatmedia-test-'))
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
  for(const [id,name,key] of [
    ['owner','Owner',tokens.owner],
    ['guest','Guest',tokens.guest],
    ['outsider','Outsider',tokens.outsider],
    ['limited','Limited',tokens.limited],
  ]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),id,'game',Date.now()+60_000)
    if(id==='limited'){
      store.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('no-packs','No packs','#8899aa',1,'[\"game.join\",\"chat.send\"]','[]',0)")
      store.run("INSERT INTO membership(userId,roleId) VALUES(?,'no-packs')",id)
    }else{
      store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",id)
    }
  }
  handlers=new Map()
  chat(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})
afterEach(async()=>{
  handlers.clear()
  store.db.close()
  for(let i=0;;i++){
    await Bun.sleep(20*(i+1))
    Bun.gc(true)
    try {await rm(directory,{recursive:true,force:true});break}
    catch(error){if(i>=5||(error as NodeJS.ErrnoException).code!=='EBUSY')throw error}
  }
})

describe('chat media uploads and privacy',()=>{
  it('accepts PNG, JPEG, and WebP and re-encodes them safely',async()=>{
    const png=await makePng()
    const uploadedPng=await call('POST','/api/chat/media/upload',uploadReq('owner','global',png,'../evil:name.png')) as {media:{id:string,mime:string,name:string,width:number,height:number}}
    expect(uploadedPng.media.mime).toBe('image/png')
    expect(uploadedPng.media.width).toBe(16)
    expect(uploadedPng.media.height).toBe(16)
    expect(uploadedPng.media.name).not.toContain('..')
    expect(uploadedPng.media.name).not.toContain('/')

    const jpg=await makeJpeg()
    const uploadedJpg=await call('POST','/api/chat/media/upload',uploadReq('owner','global',jpg,'pic.jpg')) as {media:{mime:string,name:string}}
    expect(uploadedJpg.media.mime).toBe('image/jpeg')
    expect(uploadedJpg.media.name.endsWith('.jpg')).toBe(true)

    const webp=await makeWebp()
    const uploadedWebp=await call('POST','/api/chat/media/upload',uploadReq('owner','global',webp,'sticker.webp')) as {media:{mime:string,name:string}}
    expect(uploadedWebp.media.mime).toBe('image/png')
    expect(uploadedWebp.media.name.endsWith('.png')).toBe(true)
  })

  it('rejects SVG, fake PNG bytes, empty body, and oversized images',async()=>{
    const svg=new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    await problem(()=>call('POST','/api/chat/media/upload',uploadReq('owner','global',svg,'x.svg')),415)

    const fakePng=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3,4,5,6])
    await problem(()=>call('POST','/api/chat/media/upload',uploadReq('owner','global',fakePng,'fake.png')),400)

    await problem(()=>call('POST','/api/chat/media/upload',uploadReq('owner','global',new Uint8Array(0),'empty.png')),400)

    const tooBig=new Uint8Array(MAX_CHAT_IMAGE_BYTES+1)
    await problem(()=>call('POST','/api/chat/media/upload',uploadReq('owner','global',tooBig,'big.png')),413)
  })

  it('converts real AVIF and TIFF uploads to PNG for web and game sessions',async()=>{
    const ownerWeb='owner-web-conversion'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(ownerWeb),'owner','web',Date.now()+60_000)
    const input=await makePng(24,18)
    for(const source of [await sharp(input).avif().toBuffer(),await sharp(input).tiff().toBuffer()]){
      for(const web of [false,true]){
        const request=uploadReq('owner','global',source,'source.bin')
        if(web){
          request.headers.delete('authorization')
          request.headers.set('cookie','mc_session='+ownerWeb)
        }
        const {media}=await call('POST','/api/chat/media/upload',request) as
          {media:{id:string,mime:string,name:string,width:number,height:number}}
        expect(media).toMatchObject({mime:'image/png',name:'source.png',width:24,height:18})
        expect((await sharp(join(chatMediaDir(store),media.id)).metadata()).format).toBe('png')
      }
    }
  })

  it.skipIf(!Bun.which('ffmpeg')||!Bun.which('ffprobe'))('converts animated AVIF to a chat preview with FFmpeg',async()=>{
    const {media}=await call('POST','/api/chat/media/upload',uploadReq('owner','global',animatedAvifFixture,'clip.avif')) as
      {media:{id:string,mime:string,name:string}}
    expect(media).toMatchObject({mime:'image/png',name:'clip.png'})
    const meta=await sharp(join(chatMediaDir(store),media.id)).metadata()
    expect(meta.format).toBe('png')
    expect(meta.width).toBeGreaterThan(0)
    expect(meta.height).toBeGreaterThan(0)
  })

  it('enforces strict DM and group membership on chat messages and images',async()=>{
    const dm=await call('POST','/api/chat/dm',jsonReq('owner',{userId:'guest'})) as {channel:{id:string}}
    const dmId=dm.channel.id

    await problem(()=>call('POST','/api/chat/history',jsonReq('outsider',{channelId:dmId})),403)
    await problem(()=>call('POST','/api/chat/send',jsonReq('outsider',{channelId:dmId,clientId:'spy',text:'peek'})),403)
    const png=await makePng()
    await problem(()=>call('POST','/api/chat/media/upload',uploadReq('outsider',dmId,png,'spy.png')),403)

    const up=await call('POST','/api/chat/media/upload',uploadReq('owner',dmId,png,'secret.png')) as {media:{id:string}}
    await problem(()=>call('GET','/api/chat/media/:id',jsonReq('guest'),{id:up.media.id}),403)
    await problem(()=>call('GET','/api/chat/media/:id',jsonReq('outsider'),{id:up.media.id}),403)

    const msg=await call('POST','/api/chat/send',jsonReq('owner',{
      channelId:dmId,clientId:'dm-img-1',text:'look',media:{kind:'image',mediaId:up.media.id},
    })) as {message:{id:string,media:string}}
    expect(JSON.parse(msg.message.media).kind).toBe('image')

    const res=await call('GET','/api/chat/media/:id',jsonReq('guest'),{id:up.media.id}) as Response
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    await problem(()=>call('GET','/api/chat/media/:id',jsonReq('outsider'),{id:up.media.id}),403)

    const group=await call('POST','/api/chat/group',jsonReq('owner',{
      title:'Private',access:'open',fullHistory:false,members:[],
    })) as {channel:{id:string}}
    const gUp=await call('POST','/api/chat/media/upload',uploadReq('owner',group.channel.id,png,'old.png')) as {media:{id:string}}
    await call('POST','/api/chat/send',jsonReq('owner',{
      channelId:group.channel.id,clientId:'old-msg',text:'',media:{kind:'image',mediaId:gUp.media.id},
    }))
    await new Promise(resolve=>setTimeout(resolve,15))
    await call('POST','/api/chat/join',jsonReq('guest',{channelId:group.channel.id}))
    await problem(()=>call('GET','/api/chat/media/:id',jsonReq('guest'),{id:gUp.media.id}),403)
  })

  it('prevents cross-channel attach, foreign attach, reuse, and cleans up orphans',async()=>{
    const png=await makePng()
    const up=await call('POST','/api/chat/media/upload',uploadReq('owner','server',png,'a.png')) as {media:{id:string}}
    await problem(()=>call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'global',clientId:'cross',text:'',media:{kind:'image',mediaId:up.media.id},
    })),409)
    await problem(()=>call('POST','/api/chat/send',jsonReq('guest',{
      channelId:'server',clientId:'steal',text:'',media:{kind:'image',mediaId:up.media.id},
    })),403)

    const body={channelId:'server',clientId:'img-retry',text:'hi',media:{kind:'image',mediaId:up.media.id}}
    const first=await call('POST','/api/chat/send',jsonReq('owner',body)) as {message:{id:string}}
    const retry=await call('POST','/api/chat/send',jsonReq('owner',body)) as {message:{id:string}}
    expect(retry.message.id).toBe(first.message.id)

    await problem(()=>call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'server',clientId:'reuse',text:'',media:{kind:'image',mediaId:up.media.id},
    })),409)
    await problem(()=>call('POST','/api/chat/media/:id/delete',jsonReq('owner',{}),{id:up.media.id}),409)

    const pending=await call('POST','/api/chat/media/upload',uploadReq('owner','global',png,'exp.png')) as {media:{id:string}}
    const pendingPath=join(chatMediaDir(store),pending.media.id)
    expect(existsSync(pendingPath)).toBe(true)
    store.run('UPDATE chat_media SET expiresAt=? WHERE id=?',Date.now()-1000,pending.media.id)
    const orphanFile=join(chatMediaDir(store),uuid())
    writeFileSync(orphanFile,png)
    const old=new Date(Date.now()-3_600_000)
    utimesSync(orphanFile,old,old)

    const removed=pruneOrphanChatMedia(store)
    expect(removed).toBeGreaterThanOrEqual(2)
    expect(existsSync(pendingPath)).toBe(false)
    expect(existsSync(orphanFile)).toBe(false)
    expect(existsSync(join(chatMediaDir(store),up.media.id))).toBe(true)
  })

  it('allows web cookie upload and private no-store reads while denying desktop bearer',async()=>{
    const ownerWeb='owner-web-media'
    const guestWeb='guest-web-media'
    const desktopTok='owner-desktop-media'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(ownerWeb),'owner','web',Date.now()+60_000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(guestWeb),'guest','web',Date.now()+60_000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(desktopTok),'owner','desktop',Date.now()+60_000)

    const png=await makePng()
    const webUpload=(cookieToken:string,channelId:string)=>new Request('http://localhost/api/chat/media/upload',{
      method:'POST',
      headers:{
        cookie:'mc_session='+cookieToken,
        'x-chat-channel':channelId,
        'x-file-name':'web.png',
        'content-length':String(png.byteLength),
        'content-type':'application/octet-stream',
      },
      body:Buffer.from(png),
    })
    await problem(()=>call('POST','/api/chat/media/upload',new Request('http://localhost/api/chat/media/upload',{
      method:'POST',
      headers:{authorization:'Bearer '+desktopTok,'x-chat-channel':'global','x-file-name':'x.png','content-length':String(png.byteLength)},
      body:Buffer.from(png),
    })),403)

    const up=await call('POST','/api/chat/media/upload',webUpload(ownerWeb,'global')) as {media:{id:string}}
    await problem(()=>call('GET','/api/chat/media/:id',new Request('http://localhost/api/chat/media/'+up.media.id,{
      headers:{authorization:'Bearer '+desktopTok}
    }),{id:up.media.id}),403)
    const sent=await call('POST','/api/chat/send',new Request('http://localhost/api/chat/send',{
      method:'POST',
      headers:{cookie:'mc_session='+ownerWeb,'content-type':'application/json'},
      body:JSON.stringify({channelId:'global',clientId:'web-media-1',text:'',media:{kind:'image',mediaId:up.media.id}}),
    })) as {message:{id:string}}
    expect(sent.message.id).toBeTruthy()
    const res=await call('GET','/api/chat/media/:id',new Request('http://localhost/api/chat/media/'+up.media.id,{
      headers:{cookie:'mc_session='+guestWeb}
    }),{id:up.media.id}) as Response
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })
})

describe('custom packs and permission visibility',()=>{
  it('resolves inline pack emoji in UTF-16 text and checks rights even for cached animations',async()=>{
    const raw=Buffer.from([255,0,0,255,0,0,255,255])
    const webp=await sharp(raw,{raw:{width:1,height:2,channels:4,pageHeight:1}})
      .webp({lossless:true,delay:[60,140]}).toBuffer()
    const file=seedFile('owner',webp,'wave.webp','image/webp')
    const packId=uuid(),itemId=uuid(),other=uuid(),stickerPack=uuid(),sticker=uuid()
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',packId,'owner','Private','emoji',0)
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',stickerPack,'owner','Stickers','sticker',1)
    store.run('INSERT INTO items VALUES(?,?,?,?)',itemId,packId,file,'wave')
    store.run('INSERT INTO items VALUES(?,?,?,?)',other,packId,seedFile('owner',await makePng(),'other.png','image/png'),'other')
    store.run('INSERT INTO items VALUES(?,?,?,?)',sticker,stickerPack,file,'wave')
    const text='🌊 Привет :_wave::_wave:!',start=text.indexOf(':'),end=start+7
    const first={start,end,itemId,packId,official:true,packName:'spoof'}
    const second={...first,start:end,end:end+7}
    const send=(user:keyof typeof tokens,inline:unknown[],clientId=uuid(),base:object={kind:'inline_emoji'})=>
      call('POST','/api/chat/send',jsonReq(user,{text,channelId:'global',clientId,media:{...base,inline}})) as Promise<{message:{id:string,media:string}}>
    await problem(()=>send('guest',[first]),403)
    await problem(()=>send('limited',[first]),403)
    await problem(()=>send('owner',[{...first,itemId:sticker,packId:stickerPack}]),400)
    await problem(()=>send('owner',[{...first,start:start-1}]),400)
    await problem(()=>send('owner',[{...first,packId:stickerPack}]),400)
    await problem(()=>send('owner',[first,first]),400)
    await problem(()=>send('owner',Array(25).fill(first)),400)
    const clientId=uuid()
    const {message}=await send('owner',[first,second],clientId)
    expect((await send('owner',[first,second],clientId)).message.id).toBe(message.id)
    const saved=JSON.parse(message.media)
    expect(saved.inline).toHaveLength(2)
    expect(saved.inline[0]).toMatchObject({start,end,official:false,itemId,packId,packName:'Private'})
    const history=await call('POST','/api/chat/history',jsonReq('guest',{channelId:'global'})) as {messages:{id:string,media:string}[]}
    expect(history.messages.find(m=>m.id===message.id)?.media).toBe(message.media)
    async function download(id:string,context:string,frames=true){
      const req=jsonReq('guest',undefined,'http://localhost/api/chat/pack-items/'+id+context)
      if(frames)req.headers.set('X-MediaChat-Frames','1')
      return await call('GET','/api/chat/pack-items/:id',req,{id}) as Response
    }
    const context='?channelId=global&messageId='+message.id
    for(const id of [itemId,sticker]){
      const result=await download(id,context)
      expect(result.headers.get('content-type')).toBe('application/octet-stream')
      const data=Buffer.from(await result.arrayBuffer())
      expect(data.subarray(0,4).toString()).toBe('MCAN')
      expect([data.readUInt16BE(10),data.readUInt16BE(12),data.readUInt16BE(14)]).toEqual([2,60,140])
      expect(Buffer.from(await (await download(id,context)).arrayBuffer()).equals(data)).toBe(true)
      const legacy=await download(id,context,false)
      expect(legacy.headers.get('content-type')).toBe('image/png')
      expect((await legacy.arrayBuffer()).byteLength).toBeGreaterThan(0)
    }
    await problem(()=>download(itemId,''),403)
    await problem(()=>download(other,context),403)
    const upload=await call('POST','/api/chat/media/upload',uploadReq('owner','global',await makePng())) as {media:{id:string}}
    const caption=await send('owner',[first],uuid(),{kind:'image',mediaId:upload.media.id})
    expect(JSON.parse(caption.message.media)).toMatchObject({kind:'image',mediaId:upload.media.id,inline:[saved.inline[0]]})
  })
  it('mirrors website pack permissions and gates uncollected custom stickers behind message context',async()=>{
    const png=await makePng(64,64)
    const webp=await makeWebp(64,64)
    const officialFile=seedFile('owner',png,'star.png','image/png')
    const customFile=seedFile('owner',webp,'fox.webp','image/webp')
    const trashedFile=seedFile('owner',png,'gone.png','image/png',now())

    const officialPack=uuid(),customPack=uuid(),emojiPack=uuid()
    const officialItem=uuid(),customItem=uuid(),trashedItem=uuid()
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',officialPack,'owner','Серверные','sticker',1)
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',customPack,'owner','Личный пак','sticker',0)
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',emojiPack,'owner','Эмодзи','emoji',0)
    store.run('INSERT INTO items VALUES(?,?,?,?)',officialItem,officialPack,officialFile,'Звезда')
    store.run('INSERT INTO items VALUES(?,?,?,?)',customItem,customPack,customFile,'Лиса')
    store.run('INSERT INTO items VALUES(?,?,?,?)',trashedItem,customPack,trashedFile,'Удален')

    const limited=await call('GET','/api/chat/packs',jsonReq('limited')) as {canViewPacks:boolean,packs:unknown[]}
    expect(limited.canViewPacks).toBe(false)
    expect(limited.packs).toEqual([])
    await problem(()=>call('GET','/api/chat/pack-items/:id',jsonReq('limited'),{id:officialItem}),403)
    await problem(()=>call('POST','/api/chat/send',jsonReq('limited',{
      channelId:'global',clientId:'no-perm',text:'',media:{kind:'pack_sticker',packId:officialPack,itemId:officialItem},
    })),403)

    const guestPacks=await call('GET','/api/chat/packs',jsonReq('guest')) as {
      canViewPacks:boolean,packs:Array<{id:string,visible:boolean,trusted:boolean,items:unknown[]}>
    }
    expect(guestPacks.canViewPacks).toBe(true)
    const offView=guestPacks.packs.find(p=>p.id===officialPack)!
    const custView=guestPacks.packs.find(p=>p.id===customPack)!
    expect(offView.visible).toBe(true)
    expect(offView.trusted).toBe(true)
    expect(offView.items.length).toBe(1)
    expect(custView.visible).toBe(false)
    expect(custView.trusted).toBe(false)
    expect(custView.items.length).toBe(0)

    await problem(()=>call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'global',clientId:'wrong-kind',text:'',media:{kind:'pack_emoji',packId:customPack,itemId:customItem},
    })),400)
    await problem(()=>call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'global',clientId:'trashed',text:'',media:{kind:'pack_sticker',packId:customPack,itemId:trashedItem},
    })),404)

    const sent=await call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'global',clientId:'custom-1',text:'',
      media:{kind:'pack_sticker',packId:customPack,itemId:customItem,official:true},
    })) as {message:{id:string,media:string}}
    const parsed=JSON.parse(sent.message.media)
    expect(parsed.official).toBe(false)
    expect(parsed.packName).toBe('Личный пак')

    await problem(()=>call('GET','/api/chat/pack-items/:id',jsonReq('guest'),{id:customItem}),403)

    const okRes=await call('GET','/api/chat/pack-items/:id',
      jsonReq('guest',undefined,'http://localhost/api/chat/pack-items/'+customItem+'?channelId=global&messageId='+sent.message.id),
      {id:customItem}) as Response
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('content-type')).toBe('image/png')
    expect(okRes.headers.get('vary')).toBe('X-MediaChat-Frames')
    const pngBytes=new Uint8Array(await okRes.arrayBuffer())
    expect(pngBytes[0]).toBe(0x89)
    expect(pngBytes[1]).toBe(0x50)
  })

  it('serves validated original pack item bytes only with explicit header and sets Vary on every variant',async()=>{
    const raw=Buffer.from([255,0,0,255,0,255,0,255])
    const webp=await sharp(raw,{raw:{width:1,height:2,channels:4,pageHeight:1}})
      .webp({lossless:true,delay:[70,130]}).toBuffer()
    const png=await makePng(32,32)
    const svg=new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const fakePng=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3,4,5,6])
    const animFile=seedFile('owner',webp,'wave.webp','image/webp')
    const pngFile=seedFile('owner',png,'still.png','image/png')
    const svgFile=seedFile('owner',svg,'evil.svg','image/svg+xml')
    const fakeFile=seedFile('owner',fakePng,'fake.png','image/png')

    const packId=uuid()
    const animItem=uuid(),pngItem=uuid(),svgItem=uuid(),fakeItem=uuid()
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',packId,'owner','Private','sticker',0)
    store.run('INSERT INTO items VALUES(?,?,?,?)',animItem,packId,animFile,'wave')
    store.run('INSERT INTO items VALUES(?,?,?,?)',pngItem,packId,pngFile,'still')
    store.run('INSERT INTO items VALUES(?,?,?,?)',svgItem,packId,svgFile,'evil')
    store.run('INSERT INTO items VALUES(?,?,?,?)',fakeItem,packId,fakeFile,'fake')

    const fetchItem=(user:keyof typeof tokens,id:string,frames?:string,query='')=>{
      const req=jsonReq(user,undefined,'http://localhost/api/chat/pack-items/'+id+query)
      if(frames!==undefined)req.headers.set('X-MediaChat-Frames',frames)
      return call('GET','/api/chat/pack-items/:id',req,{id}) as Promise<Response>
    }

    // Unauthorized actors cannot access original representation
    await problem(()=>fetchItem('guest',animItem,'original'),403)
    await problem(()=>fetchItem('limited',animItem,'original'),403)

    // Authorized original animated WebP returns exact bytes with Vary
    const origAnim=await fetchItem('owner',animItem,'original')
    expect(origAnim.status).toBe(200)
    expect(origAnim.headers.get('content-type')).toBe('image/webp')
    expect(origAnim.headers.get('vary')).toBe('X-MediaChat-Frames')
    expect(origAnim.headers.get('x-content-type-options')).toBe('nosniff')
    expect(origAnim.headers.get('cache-control')).toBe('private, no-store')
    expect(Buffer.from(await origAnim.arrayBuffer()).equals(webp)).toBe(true)

    // The game requests originals when WaterMedia is present. A long animation
    // should bypass that decoder and use the bounded MCAN texture directly.
    const pixels=Buffer.from(Array.from({length:150},(_,i)=>[i,0,255-i,255]).flat())
    const longWebp=await sharp(pixels,{raw:{width:1,height:150,channels:4,pageHeight:1}})
      .webp({lossless:true,delay:Array(150).fill(200)}).toBuffer()
    const longItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',longItem,packId,seedFile('owner',longWebp,'long.webp','image/webp'),'long')
    const bounded=await fetchItem('owner',longItem,'original')
    expect(bounded.headers.get('content-type')).toBe('application/octet-stream')
    const wire=Buffer.from(await bounded.arrayBuffer())
    expect(wire.toString('ascii',0,4)).toBe('MCAN')
    expect(wire.readUInt16BE(10)).toBe(150)

    await problem(()=>fetchItem('guest',longItem,'1','?stickerPart=0'),403)
    const stream=await fetchItem('owner',longItem,'original','?stickerPart=source')
    const encoded=Buffer.from(await stream.arrayBuffer())
    expect(encoded.toString('ascii',0,4)).toBe('MCS1')
    expect(encoded.readUInt16BE(4)).toBe(150)
    expect(encoded.subarray(306)).toEqual(longWebp)
    expect(stream.headers.get('cache-control')).toContain('private, max-age=')
    const validate=jsonReq('owner',undefined,'http://localhost/api/chat/pack-items/'+longItem+'?stickerPart=source')
    validate.headers.set('X-MediaChat-Frames','original')
    validate.headers.set('If-None-Match',stream.headers.get('etag')!)
    expect((await call('GET','/api/chat/pack-items/:id',validate,{id:longItem}) as Response).status).toBe(304)
    const firstPage=await fetchItem('owner',longItem,'1','?stickerPart=0')
    const firstBytes=Buffer.from(await firstPage.arrayBuffer())
    expect(firstBytes.toString('ascii',0,4)).toBe('MCP1')
    expect(firstBytes.readUInt16BE(10)).toBe(120)
    const lastPage=await fetchItem('owner',longItem,'1','?stickerPart=120')
    const lastBytes=Buffer.from(await lastPage.arrayBuffer())
    expect(lastBytes.readUInt16BE(10)).toBe(30)
    expect(lastBytes.readUInt16BE(12)).toBe(120)
    expect(lastPage.headers.get('etag')).not.toBe(firstPage.headers.get('etag'))
    await problem(()=>fetchItem('owner',longItem,'1','?stickerPart=1800'),400)
    await problem(()=>fetchItem('owner',longItem,'1','?stickerPart=149'),404)

    // MCAN and default PNG variants both include Vary: X-MediaChat-Frames
    const mcan=await fetchItem('owner',animItem,'1')
    expect(mcan.headers.get('content-type')).toBe('application/octet-stream')
    expect(mcan.headers.get('vary')).toBe('X-MediaChat-Frames')
    expect(Buffer.from(await mcan.arrayBuffer()).subarray(0,4).toString()).toBe('MCAN')

    const fallbackPng=await fetchItem('owner',pngItem,'1')
    expect(fallbackPng.headers.get('content-type')).toBe('image/png')
    expect(fallbackPng.headers.get('vary')).toBe('X-MediaChat-Frames')

    const defaultPng=await fetchItem('owner',animItem)
    expect(defaultPng.headers.get('content-type')).toBe('image/png')
    expect(defaultPng.headers.get('vary')).toBe('X-MediaChat-Frames')

    // Message-context gated user can fetch original only for referenced item
    const sent=await call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'global',clientId:'orig-ctx',text:'',
      media:{kind:'pack_sticker',packId,itemId:animItem},
    })) as {message:{id:string}}
    const ctx='?channelId=global&messageId='+sent.message.id
    const guestOrig=await fetchItem('guest',animItem,'original',ctx)
    expect(guestOrig.status).toBe(200)
    expect(Buffer.from(await guestOrig.arrayBuffer()).equals(webp)).toBe(true)
    await problem(()=>fetchItem('guest',pngItem,'original',ctx),403)

    // Disallowed formats and corrupt files are rejected
    await problem(()=>fetchItem('owner',svgItem,'original'),415)
    await problem(()=>fetchItem('owner',fakeItem,'original'),422)

    // Animated AVIF (avis) and static AVIF validation via sharp/ffprobe when ffmpeg is installed
    const ffmpegPath=Bun.which('ffmpeg')
    if(ffmpegPath){
      const makeAvif=async(args:string[])=>{
        const outFile=join(directory,'sample-'+uuid()+'.avif')
        const proc=Bun.spawn([ffmpegPath,'-y','-v','error',...args,outFile],{stdout:'ignore',stderr:'ignore'})
        expect(await proc.exited).toBe(0)
        return new Uint8Array(await Bun.file(outFile).arrayBuffer())
      }
      const animAvif=await makeAvif(['-f','lavfi','-i','testsrc2=size=128x128:rate=10','-frames:v','24','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif'])
      const stillAvif=await makeAvif(['-f','lavfi','-i','color=c=red:size=128x128:duration=1','-frames:v','1','-c:v','libaom-av1','-cpu-used','8','-still-picture','1','-f','avif'])
      const animAvifItem=uuid(),stillAvifItem=uuid()
      store.run('INSERT INTO items VALUES(?,?,?,?)',animAvifItem,packId,seedFile('owner',animAvif,'anim.avif','image/avif'),'anim')
      store.run('INSERT INTO items VALUES(?,?,?,?)',stillAvifItem,packId,seedFile('owner',stillAvif,'still.avif','image/avif'),'still-avif')

      const origAvis=await fetchItem('owner',animAvifItem,'original')
      expect(origAvis.status).toBe(200)
      expect(origAvis.headers.get('content-type')).toBe('image/avif')
      expect(origAvis.headers.get('vary')).toBe('X-MediaChat-Frames')
      expect(Buffer.from(await origAvis.arrayBuffer()).equals(Buffer.from(animAvif))).toBe(true)
      const localAvif=await fetchItem('owner',animAvifItem,'original','?stickerPart=source')
      expect(Buffer.from(await localAvif.arrayBuffer()).subarray(6+24*2)).toEqual(Buffer.from(animAvif))
      const rasterOnly=await fetchItem('owner',animAvifItem,'original','?stickerPart=raster')
      const avifPage=Buffer.from(await rasterOnly.arrayBuffer())
      expect(avifPage.toString('ascii',0,4)).toBe('MCP1')
      expect(avifPage.readUInt16BE(4)).toBe(128)

      const origStillAvif=await fetchItem('owner',stillAvifItem,'original')
      expect(origStillAvif.status).toBe(200)
      expect(origStillAvif.headers.get('content-type')).toBe('image/avif')
      expect(origStillAvif.headers.get('vary')).toBe('X-MediaChat-Frames')
      expect(Buffer.from(await origStillAvif.arrayBuffer()).equals(Buffer.from(stillAvif))).toBe(true)

      // Unauthorized access to original AVIF stays forbidden
      await problem(()=>fetchItem('guest',animAvifItem,'original'),403)
    }
  },15_000)

  it('parses AVIF container brands and ISO BMFF alpha markers without mdat false positives',()=>{
    const pngHead=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0,0,0,0,0])
    expect(inspectAvifContainer(pngHead)).toEqual({isAvif:false,isAvis:false})
    expect(inspectAvifContainer(animatedAvifFixture)).toEqual({isAvif:true,isAvis:true})
    expect(hasIsoBmffAlphaMarker(animatedAvifFixture)).toBe(false)

    // Payload bytes inside mdat must never trigger alpha detection
    const decoy=Buffer.from('auxl auxC urn:mpeg:mpegB:cicp:systems:auxiliary:alpha')
    const mdatBox=Buffer.alloc(8+decoy.length)
    mdatBox.writeUInt32BE(mdatBox.length,0)
    mdatBox.write('mdat',4,'ascii')
    decoy.copy(mdatBox,8)
    expect(hasIsoBmffAlphaMarker(new Uint8Array(mdatBox))).toBe(false)

    // Truncated box header must not throw
    expect(hasIsoBmffAlphaMarker(new Uint8Array([0,0,0,1,0x6d,0x6f,0x6f,0x76]))).toBe(false)
  })

  it.skipIf(!Bun.which('ffmpeg')||!Bun.which('ffprobe'))('serves cached silent VP9 WebM for opaque animated AVIF and refuses alpha/non-AVIF/over-limit assets',async()=>{
    const ffmpegPath=Bun.which('ffmpeg')!
    const ffprobePath=Bun.which('ffprobe')!
    const makeMedia=async(ext:string,args:string[])=>{
      const outFile=join(directory,'vid-'+uuid()+'.'+ext)
      const proc=Bun.spawn([ffmpegPath,'-y','-v','error',...args,outFile],{stdout:'ignore',stderr:'pipe'})
      const err=await new Response(proc.stderr).text()
      const code=await proc.exited
      if(code!==0)throw new Error(`ffmpeg failed (${code}): ${err}`)
      return new Uint8Array(await Bun.file(outFile).arrayBuffer())
    }
    const probeWebm=(bytes:Uint8Array)=>{
      const tmpWebm=join(directory,'probe-'+uuid()+'.webm')
      writeFileSync(tmpWebm,bytes)
      const res=Bun.spawnSync([ffprobePath,'-v','error','-show_format','-show_streams','-of','json',tmpWebm])
      expect(res.exitCode).toBe(0)
      return JSON.parse(res.stdout.toString()) as {
        format:{format_name:string;nb_streams:number;duration:string}
        streams:Array<{codec_type:string;codec_name:string;pix_fmt:string;width:number;height:number}>
      }
    }
    const fetchItem=(user:keyof typeof tokens,id:string,frames?:string,query='')=>{
      const req=jsonReq(user,undefined,'http://localhost/api/chat/pack-items/'+id+query)
      if(frames!==undefined)req.headers.set('X-MediaChat-Frames',frames)
      return call('GET','/api/chat/pack-items/:id',req,{id}) as Promise<Response>
    }

    const packId=uuid(),emojiPackId=uuid()
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',packId,'owner','PrivateAVIF','sticker',0)
    store.run('INSERT INTO packs VALUES(?,?,?,?,?)',emojiPackId,'owner','PrivateEmoji','emoji',0)

    // 1. Opaque animated AVIF fixture + odd/larger sticker AVIF
    const fixtureFile=seedFile('owner',animatedAvifFixture,'fixture.avif','image/avif')
    const fixtureItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',fixtureItem,packId,fixtureFile,'fixture')

    const largeBytes=await makeMedia('avif',['-f','lavfi','-i','testsrc2=size=321x321:rate=10','-frames:v','12','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif'])
    const largeFile=seedFile('owner',largeBytes,'large.avif','image/avif')
    const largeItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',largeItem,packId,largeFile,'large')

    // 2. Translucent animated AVIF with auxiliary alpha stream (transparent + opaque regions)
    const alphaBytes=await makeMedia('avif',[
      '-f','lavfi','-i','nullsrc=size=32x32:rate=10',
      '-filter_complex',"[0:v]format=rgba,geq=r='255':g='0':b='0':a='if(lt(X,16),255,0)',split=2[c][a];[c]format=yuv420p[color];[a]format=yuva420p,alphaextract,format=gray[alpha]",
      '-map','[color]','-map','[alpha]','-frames:v','4','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif',
    ])
    expect(hasIsoBmffAlphaMarker(alphaBytes)).toBe(true)
    const alphaFile=seedFile('owner',alphaBytes,'alpha.avif','image/avif')
    const alphaItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',alphaItem,packId,alphaFile,'alpha')

    // 3. Static AVIF, animated WebP, arbitrary MP4, trashed animated AVIF
    const stillBytes=await makeMedia('avif',['-f','lavfi','-i','color=c=blue:size=32x32:duration=1','-frames:v','1','-c:v','libaom-av1','-cpu-used','8','-still-picture','1','-f','avif'])
    const stillItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',stillItem,packId,seedFile('owner',stillBytes,'still.avif','image/avif'),'still')

    const animWebp=await sharp(Buffer.from([255,0,0,255,0,255,0,255]),{raw:{width:1,height:2,channels:4,pageHeight:1}}).webp({lossless:true,delay:[60,140]}).toBuffer()
    const webpItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',webpItem,packId,seedFile('owner',animWebp,'anim.webp','image/webp'),'webp')

    const mp4Bytes=await makeMedia('mp4',['-f','lavfi','-i','color=c=green:size=64x64:rate=10','-frames:v','5','-c:v','libx264','-pix_fmt','yuv420p','-an'])
    const mp4Item=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',mp4Item,packId,seedFile('owner',mp4Bytes,'clip.mp4','video/mp4'),'mp4')

    const trashedItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',trashedItem,packId,seedFile('owner',animatedAvifFixture,'gone.avif','image/avif',now()),'gone')

    // 4. Over-limit items (dim >512 sticker, dim >128 emoji, duration >30s, oversized >16 MiB)
    const tooWideSticker=await makeMedia('avif',['-f','lavfi','-i','color=c=red:size=520x64:rate=10','-frames:v','2','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif'])
    const tooWideStickerItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',tooWideStickerItem,packId,seedFile('owner',tooWideSticker,'wide.avif','image/avif'),'wide')

    const tooWideEmoji=await makeMedia('avif',['-f','lavfi','-i','color=c=red:size=132x64:rate=10','-frames:v','2','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif'])
    const tooWideEmojiItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',tooWideEmojiItem,emojiPackId,seedFile('owner',tooWideEmoji,'wide-emoji.avif','image/avif'),'wide-emoji')

    const tooLongBytes=await makeMedia('avif',['-f','lavfi','-i','color=c=red:size=16x16:rate=1/16','-frames:v','2','-c:v','libaom-av1','-cpu-used','8','-still-picture','0','-f','avif'])
    const tooLongItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',tooLongItem,packId,seedFile('owner',tooLongBytes,'long.avif','image/avif'),'long')

    const hugeFileId=seedFile('owner',new Uint8Array(MAX_PACK_SOURCE_BYTES+1),'huge.avif','image/avif')
    const hugeItem=uuid()
    store.run('INSERT INTO items VALUES(?,?,?,?)',hugeItem,packId,hugeFileId,'huge')

    // Auth & trash enforcement
    await problem(()=>fetchItem('guest',fixtureItem,'video'),403)
    await problem(()=>fetchItem('limited',fixtureItem,'video'),403)
    await problem(()=>fetchItem('owner',trashedItem,'video'),404)

    // Concurrent requests deduplicate and return valid silent VP9 WebM
    const [resA,resB]=await Promise.all([
      fetchItem('owner',fixtureItem,'video'),
      fetchItem('owner',fixtureItem,'video'),
    ])
    expect(resA.status).toBe(200)
    expect(resB.status).toBe(200)
    expect(resA.headers.get('content-type')).toBe('video/webm')
    expect(resA.headers.get('vary')).toBe('X-MediaChat-Frames')
    expect(resA.headers.get('x-content-type-options')).toBe('nosniff')
    expect(resA.headers.get('cache-control')).toBe('private, no-store')
    expect(resA.headers.get('content-disposition')).toContain('.webm')
    const bytesA=Buffer.from(await resA.arrayBuffer())
    const bytesB=Buffer.from(await resB.arrayBuffer())
    expect(bytesA.equals(bytesB)).toBe(true)

    const fixtureProbe=probeWebm(bytesA)
    expect(fixtureProbe.format.format_name).toContain('webm')
    expect(fixtureProbe.format.nb_streams).toBe(1)
    expect(fixtureProbe.streams).toHaveLength(1)
    expect(fixtureProbe.streams[0].codec_type).toBe('video')
    expect(fixtureProbe.streams[0].codec_name).toBe('vp9')
    expect(fixtureProbe.streams[0].pix_fmt).toBe('yuv420p')
    expect(fixtureProbe.streams.some(s=>s.codec_type==='audio')).toBe(false)
    expect(Number(fixtureProbe.format.duration)).toBeGreaterThan(0.5)

    // Cache file exists with immutable fileId + kind/cap + variant version and no stray tmp files
    const cacheDir=join(chatMediaDir(store),'pack-cache')
    const expectedCache=join(cacheDir,`${fixtureFile}-256.${AVIF_VIDEO_VARIANT_VERSION}.webm`)
    expect(existsSync(expectedCache)).toBe(true)
    expect(readdirSync(cacheDir).some(name=>name.includes('.tmp-'))).toBe(false)

    // Larger odd-dimension sticker downscales to <=256 even VP9 WebM with no audio
    const largeRes=await fetchItem('owner',largeItem,'video')
    expect(largeRes.status).toBe(200)
    const largeProbe=probeWebm(new Uint8Array(await largeRes.arrayBuffer()))
    expect(largeProbe.streams[0].codec_name).toBe('vp9')
    expect(largeProbe.format.nb_streams).toBe(1)
    expect(largeProbe.streams[0].width).toBeLessThanOrEqual(256)
    expect(largeProbe.streams[0].height).toBeLessThanOrEqual(256)
    expect(largeProbe.streams[0].width%2).toBe(0)
    expect(largeProbe.streams[0].height%2).toBe(0)

    // Original, MCAN, and default PNG variants stay intact with Vary
    const orig=await fetchItem('owner',fixtureItem,'original')
    expect(orig.headers.get('content-type')).toBe('image/avif')
    expect(orig.headers.get('vary')).toBe('X-MediaChat-Frames')
    expect(Buffer.from(await orig.arrayBuffer()).equals(animatedAvifFixture)).toBe(true)

    const mcan=await fetchItem('owner',fixtureItem,'1')
    expect(mcan.headers.get('content-type')).toBe('application/octet-stream')
    expect(mcan.headers.get('vary')).toBe('X-MediaChat-Frames')
    expect(Buffer.from(await mcan.arrayBuffer()).subarray(0,4).toString()).toBe('MCAN')

    const def=await fetchItem('owner',fixtureItem)
    expect(def.headers.get('content-type')).toBe('image/png')
    expect(def.headers.get('vary')).toBe('X-MediaChat-Frames')

    // Message-context gated user gets video only for referenced item
    const sent=await call('POST','/api/chat/send',jsonReq('owner',{
      channelId:'global',clientId:'vid-ctx',text:'',
      media:{kind:'pack_sticker',packId,itemId:fixtureItem},
    })) as {message:{id:string}}
    const ctx='?channelId=global&messageId='+sent.message.id
    const guestVid=await fetchItem('guest',fixtureItem,'video',ctx)
    expect(guestVid.status).toBe(200)
    expect(Buffer.from(await guestVid.arrayBuffer()).equals(bytesA)).toBe(true)
    await problem(()=>fetchItem('guest',largeItem,'video',ctx),403)

    // Translucent/alpha AVIF is refused cleanly and keeps faithful MCAN fallback
    const alphaRes=await fetchItem('owner',alphaItem,'video')
    expect(alphaRes.status).toBe(415)
    expect(alphaRes.headers.get('vary')).toBe('X-MediaChat-Frames')
    expect(alphaRes.headers.get('x-mediachat-video-unavailable')).toBe('alpha')
    expect(existsSync(join(cacheDir,`${alphaFile}-256.${AVIF_VIDEO_VARIANT_VERSION}.webm`))).toBe(false)
    const alphaMcan=await fetchItem('owner',alphaItem,'1')
    expect(alphaMcan.status).toBe(200)
    expect(alphaMcan.headers.get('content-type')).toBe('application/octet-stream')
    const alphaMcanBuf=Buffer.from(await alphaMcan.arrayBuffer())
    expect(alphaMcanBuf.subarray(0,4).toString()).toBe('MCAN')
    const alphaFramesCount=alphaMcanBuf.readUInt16BE(10)
    const alphaStats=await sharp(alphaMcanBuf.subarray(12+alphaFramesCount*2)).stats()
    expect(alphaStats.channels[3].min).toBeLessThan(20)
    expect(alphaStats.channels[3].max).toBeGreaterThan(240)

    // Static AVIF, non-AVIF WebP, and arbitrary MP4 are refused
    const stillRes=await fetchItem('owner',stillItem,'video')
    expect(stillRes.status).toBe(415)
    expect(stillRes.headers.get('x-mediachat-video-unavailable')).toBe('static')

    const webpRes=await fetchItem('owner',webpItem,'video')
    expect(webpRes.status).toBe(415)
    expect(webpRes.headers.get('x-mediachat-video-unavailable')).toBe('unsupported')

    const mp4Res=await fetchItem('owner',mp4Item,'video')
    expect(mp4Res.status).toBe(415)
    expect(mp4Res.headers.get('x-mediachat-video-unavailable')).toBe('unsupported')

    // Limit violations are rejected
    await problem(()=>fetchItem('owner',tooWideStickerItem,'video'),422)
    await problem(()=>fetchItem('owner',tooWideEmojiItem,'video'),422)
    await problem(()=>fetchItem('owner',tooLongItem,'video'),422)
    await problem(()=>fetchItem('owner',hugeItem,'video'),413)

    // FFmpeg -fs can exit 0 with a truncated WebM; verifyWebmOutput must reject it
    const truncatedPath=join(directory,'truncated-'+uuid()+'.webm')
    const truncProc=Bun.spawn([
      ffmpegPath,'-y','-v','error','-f','lavfi','-i','testsrc2=size=256x256:rate=10',
      '-frames:v','60','-c:v','libvpx-vp9','-pix_fmt','yuv420p','-b:v','0','-crf','20',
      '-deadline','realtime','-cpu-used','8','-auto-alt-ref','0','-fs','50000','-f','webm',truncatedPath,
    ],{stdout:'ignore',stderr:'ignore'})
    expect(await truncProc.exited).toBe(0)
    const truncCheck=await verifyWebmOutput(truncatedPath,60,256,256,4*1024*1024)
    expect(truncCheck.ok).toBe(false)
  },35_000)
})
