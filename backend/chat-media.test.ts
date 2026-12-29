import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {existsSync,mkdirSync,mkdtempSync,utimesSync,writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {hash,now,Problem,Store,uuid,type Params,type Routes} from './core'
import {chat} from './chat'
import {chatMediaDir,MAX_CHAT_IMAGE_BYTES,pruneOrphanChatMedia} from './chat-media'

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
    const pngBytes=new Uint8Array(await okRes.arrayBuffer())
    expect(pngBytes[0]).toBe(0x89)
    expect(pngBytes[1]).toBe(0x50)
  })
})
