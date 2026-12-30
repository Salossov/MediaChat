import {afterAll,beforeAll,expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import sharp from 'sharp'
import {createService} from './service'
import {hash,now,secret,uuid} from './core'
import {postgresSql} from './postgres'
import {PACK_BUDGET_LIMIT,classifyPackFilePoints,isAnimatedBlobSync} from './pack-items'

const dir=mkdtempSync(join(tmpdir(),'mc-pack-items-'))
const origin='http://127.0.0.1:'+String(40000+Math.floor(Math.random()*14000))
const serverKey=secret(),exe=join(dir,'test.exe'),mods=join(dir,'mods')
const service=createService({origin,dir,exe,mods,serverKey})
const {app,db}=service

let ownerCookie='',creatorCookie='',otherCookie='',managerCookie='',adminCookie='',officialCreatorCookie=''
let ownerId='',creatorId='',otherId='',managerId='',adminId='',officialCreatorId=''
let ownerGameToken='',creatorGameToken='',otherGameToken='',adminGameToken=''

function crc32(data:Buffer){
  let c=0xffffffff
  for(const byte of data){c^=byte;for(let bit=0;bit<8;bit++)c=(c>>>1)^((c&1)?0xedb88320:0)}
  return (c^0xffffffff)>>>0
}
function chunk(type:string,data:Buffer){
  const tag=Buffer.from(type),out=Buffer.alloc(12+data.length)
  out.writeUInt32BE(data.length,0);tag.copy(out,4);data.copy(out,8)
  out.writeUInt32BE(crc32(Buffer.concat([tag,data])),8+data.length)
  return out
}
async function makeStaticPng(seed=0){
  return sharp({create:{width:16,height:16,channels:4,background:{r:seed%256,g:(seed*7)%256,b:(seed*13)%256,alpha:1}}})
    .png().toBuffer()
}
async function makeApng(seed=0){
  const base=await makeStaticPng(seed)
  const frames:Buffer[]=[]
  const posList:Array<{type:string,data:Buffer}>=[]
  let offset=8
  while(offset+12<=base.length){
    const len=base.readUInt32BE(offset)
    const type=base.toString('ascii',offset+4,offset+8)
    posList.push({type,data:base.subarray(offset+8,offset+8+len)})
    offset+=12+len
  }
  const ihdr=posList.find(c=>c.type==='IHDR')!.data
  const idats=posList.filter(c=>c.type==='IDAT').map(c=>c.data)
  const idat=Buffer.concat(idats)
  const actl=Buffer.alloc(8);actl.writeUInt32BE(2,0);actl.writeUInt32BE(0,4)
  const fctl=(seq:number)=>{
    const b=Buffer.alloc(26)
    b.writeUInt32BE(seq,0);b.writeUInt32BE(16,4);b.writeUInt32BE(16,8)
    b.writeUInt32BE(0,12);b.writeUInt32BE(0,16);b.writeUInt16BE(1,20);b.writeUInt16BE(10,22)
    b[24]=0;b[25]=0
    return b
  }
  const fdat=Buffer.alloc(4+idat.length);fdat.writeUInt32BE(2,0);idat.copy(fdat,4)
  frames.push(Buffer.from([137,80,78,71,13,10,26,10]))
  frames.push(chunk('IHDR',ihdr))
  frames.push(chunk('acTL',actl))
  frames.push(chunk('fcTL',fctl(0)))
  frames.push(chunk('IDAT',idat))
  frames.push(chunk('fcTL',fctl(1)))
  frames.push(chunk('fdAT',fdat))
  frames.push(chunk('IEND',Buffer.alloc(0)))
  return Buffer.concat(frames)
}
async function makeAnimatedWebp(seed=0){
  const a=await sharp({create:{width:16,height:16,channels:4,background:{r:seed%256,g:80,b:180,alpha:1}}}).raw().toBuffer()
  const b=await sharp({create:{width:16,height:16,channels:4,background:{r:(seed+120)%256,g:200,b:40,alpha:1}}}).raw().toBuffer()
  return sharp(Buffer.concat([a,b]),{raw:{width:16,height:32,channels:4,pageHeight:16}})
    .webp({delay:[80,80],loop:0}).toBuffer()
}

async function api(url:string,auth='',data?:unknown,status=200,extra:Record<string,string>={}){
  const headers:Record<string,string>={Host:new URL(origin).host,...extra}
  if(auth.startsWith('Bearer '))headers.Authorization=auth
  else if(auth)headers.Cookie=auth
  const init:RequestInit={headers,redirect:'manual'}
  if(data!==undefined){
    init.method='POST'
    if(!auth.startsWith('Bearer '))headers.Origin=origin
    if(data instanceof Buffer){headers['Content-Length']=String(data.length);init.body=data}
    else{
      const payload=JSON.stringify(data)
      headers['Content-Type']='application/json'
      headers['Content-Length']=String(Buffer.byteLength(payload))
      init.body=payload
    }
  }
  const response=await app.handle(new Request(origin+url,init))
  const type=response.headers.get('content-type')
  const body=type?.includes('application/json')?await response.json():await response.text()
  if(response.status!==status)throw Error(url+' expected '+status+' got '+response.status+' '+JSON.stringify(body).slice(0,300))
  return {body:body as any,headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]||''}
}

function seedFile(owner:string,bytes:Buffer,name:string,mime:string){
  const id=uuid()
  writeFileSync(join(dir,'blobs',id),bytes)
  db.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES(?,?,?,?,?,?)',id,owner,name,bytes.length,mime,now())
  return id
}

function makeGameToken(userId:string){
  const token='gt-'+secret()
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(token),userId,'game',Date.now()+3600_000)
  return 'Bearer '+token
}

beforeAll(async()=>{
  const o=await api('/api/register','',{name:'ItemOwner',email:'item-owner@example.org',password:secret()})
  ownerCookie=o.cookie;ownerId=o.body.id
  const c=await api('/api/register','',{name:'ItemCreator',email:'item-creator@example.org',password:secret()})
  creatorCookie=c.cookie;creatorId=c.body.id
  const ot=await api('/api/register','',{name:'ItemOther',email:'item-other@example.org',password:secret()})
  otherCookie=ot.cookie;otherId=ot.body.id
  const m=await api('/api/register','',{name:'ItemManager',email:'item-manager@example.org',password:secret()})
  managerCookie=m.cookie;managerId=m.body.id
  const a=await api('/api/register','',{name:'ItemAdmin',email:'item-admin@example.org',password:secret()})
  adminCookie=a.cookie;adminId=a.body.id
  const oc=await api('/api/register','',{name:'OfficialCreator',email:'off-creator@example.org',password:secret()})
  officialCreatorCookie=oc.cookie;officialCreatorId=oc.body.id

  const managerRole=(await api('/api/admin/roles',ownerCookie,{
    name:'MgrOnly',color:'#3388aa',position:10,allow:['packs.manage'],deny:[]
  })).body.id as string
  const adminRole=(await api('/api/admin/roles',ownerCookie,{
    name:'PackSuperAdmin',color:'#aa4488',position:20,allow:['packs.manage','packs.official'],deny:[]
  })).body.id as string
  const offCreatorRole=(await api('/api/admin/roles',ownerCookie,{
    name:'OffCreator',color:'#88aa44',position:15,allow:['packs.official'],deny:[]
  })).body.id as string

  await api('/api/admin/users/'+managerId,ownerCookie,{roleIds:['everyone',managerRole]})
  await api('/api/admin/users/'+adminId,ownerCookie,{roleIds:['everyone',adminRole]})
  await api('/api/admin/users/'+officialCreatorId,ownerCookie,{roleIds:['everyone',offCreatorRole]})

  ownerGameToken=makeGameToken(ownerId)
  creatorGameToken=makeGameToken(creatorId)
  otherGameToken=makeGameToken(otherId)
  adminGameToken=makeGameToken(adminId)
})

afterAll(async()=>{
  db.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
})

test('classifies static PNG as 1 point and APNG / animated WebP as 3 points',async()=>{
  const staticPng=await makeStaticPng(1)
  const apng=await makeApng(2)
  const webp=await makeAnimatedWebp(3)
  const f1=seedFile(creatorId,staticPng,'s.png','image/png')
  const f2=seedFile(creatorId,apng,'a.png','image/apng')
  const f3=seedFile(creatorId,webp,'a.webp','image/webp')

  expect(isAnimatedBlobSync(join(dir,'blobs',f1),'image/png')).toBe(false)
  expect(isAnimatedBlobSync(join(dir,'blobs',f2),'image/apng')).toBe(true)
  expect(isAnimatedBlobSync(join(dir,'blobs',f3),'image/webp')).toBe(true)

  expect(await classifyPackFilePoints(join(dir,'blobs',f1),'image/png')).toBe(1)
  expect(await classifyPackFilePoints(join(dir,'blobs',f2),'image/apng')).toBe(3)
  expect(await classifyPackFilePoints(join(dir,'blobs',f3),'image/webp')).toBe(3)
  // Missing blob fallback
  expect(await classifyPackFilePoints(join(dir,'blobs','nonexistent'),'image/apng')).toBe(3)
  expect(await classifyPackFilePoints(join(dir,'blobs','nonexistent'),'image/png')).toBe(1)
})

test('enforces 150-point budget on add/replace/copy/move with legacy fallback and official bypass rules',async()=>{
  const packId=(await api('/api/packs',creatorCookie,{name:'BudgetPack',kind:'sticker',official:false})).body.id as string
  const targetId=(await api('/api/packs',creatorCookie,{name:'TargetPack',kind:'sticker',official:false})).body.id as string

  // Seed 49 animated items directly into items table (NO pack_item_meta -> tests legacy fallback: 49*3 = 147)
  const apng=await makeApng(10)
  for(let i=0;i<49;i++){
    const fId=seedFile(creatorId,apng,'legacy-'+i+'.png','image/apng')
    db.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',uuid(),packId,fId,'leg-'+String(i).padStart(2,'0'))
  }

  // Verify web & game list report used=147, limit=150, canEdit=true for creator
  const webList=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===packId)
  expect(webList).toMatchObject({canEdit:true,used:147,limit:PACK_BUDGET_LIMIT})
  const gameList=(await api('/api/chat/packs',creatorGameToken)).body.packs.find((p:any)=>p.id===packId)
  expect(gameList).toMatchObject({canEdit:true,used:147,limit:PACK_BUDGET_LIMIT})

  // Adding a 3-point animated sticker succeeds (147 + 3 = 150)
  const anim50=seedFile(creatorId,await makeApng(50),'a50.png','image/apng')
  await api('/api/packs/'+packId+'/items',creatorCookie,{name:'a50',fileId:anim50})

  // Adding even a 1-point static sticker now fails (151 > 150)
  const extraStatic=seedFile(creatorId,await makeStaticPng(60),'s60.png','image/png')
  await api('/api/packs/'+packId+'/items',creatorCookie,{name:'s60',fileId:extraStatic},409)

  // Replacing a 3-point animated item with a 1-point static item succeeds (150 -> 148)
  const anim50ItemId=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===packId).items.find((i:any)=>i.name==='a50').id as string
  await api('/api/packs/'+packId+'/items/'+anim50ItemId,creatorCookie,{fileId:extraStatic})
  expect((await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===packId).used).toBe(148)

  // Rename-only works at 148
  await api('/api/packs/'+packId+'/items/'+anim50ItemId,creatorCookie,{name:'s60-renamed'})

  // Replacing 1-point static with 3-point animated succeeds (148 -> 150)
  await api('/api/packs/'+packId+'/items/'+anim50ItemId,creatorCookie,{fileId:anim50})
  expect((await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===packId).used).toBe(150)

  // Fill targetPack to 149 (49*3 + 2*1)
  for(let i=0;i<49;i++){
    const fId=seedFile(creatorId,apng,'t-leg-'+i+'.png','image/apng')
    db.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',uuid(),targetId,fId,'tleg-'+String(i).padStart(2,'0'))
  }
  const tS1=seedFile(creatorId,await makeStaticPng(101),'ts1.png','image/png')
  const tS2=seedFile(creatorId,await makeStaticPng(102),'ts2.png','image/png')
  await api('/api/packs/'+targetId+'/items',creatorCookie,{name:'ts1',fileId:tS1})
  await api('/api/packs/'+targetId+'/items',creatorCookie,{name:'ts2',fileId:tS2})

  // Copy/move 3-point animated item into target (149 + 3 = 152 > 150) -> 409
  await api('/api/packs/'+packId+'/items/'+anim50ItemId+'/action',creatorCookie,{action:'copy',targetPackId:targetId},409)
  await api('/api/packs/'+packId+'/items/'+anim50ItemId+'/action',creatorCookie,{action:'move',targetPackId:targetId},409)

  // Delete one static from target (149 -> 148), replace anim50? No, copy into target (148 + 3 = 151) still 409!
  const ts1Id=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===targetId).items.find((i:any)=>i.name==='ts1').id as string
  await api('/api/packs/'+targetId+'/items/'+ts1Id+'/action',creatorCookie,{action:'delete'})
  await api('/api/packs/'+packId+'/items/'+anim50ItemId+'/action',creatorCookie,{action:'copy',targetPackId:targetId},409)

  // Delete second static from target (148 -> 147), copy 3-point now succeeds (147 + 3 = 150)
  const ts2Id=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===targetId).items.find((i:any)=>i.name==='ts2').id as string
  await api('/api/packs/'+targetId+'/items/'+ts2Id+'/action',creatorCookie,{action:'delete'})
  const copied=await api('/api/packs/'+packId+'/items/'+anim50ItemId+'/action',creatorCookie,{action:'copy',targetPackId:targetId})
  expect(copied.body).toMatchObject({ok:true,action:'copy',packId:targetId,targetUsed:150,limit:PACK_BUDGET_LIMIT})
  expect(copied.body.itemId).not.toBe(anim50ItemId)

  // Concurrent add safety: pack is at 148 after deleting one static? Create fresh pack at 147 and race 4 animated adds.
  const racePack=(await api('/api/packs',creatorCookie,{name:'RacePack',kind:'sticker',official:false})).body.id as string
  for(let i=0;i<49;i++){
    const fId=seedFile(creatorId,apng,'r-leg-'+i+'.png','image/apng')
    db.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',uuid(),racePack,fId,'rleg-'+String(i).padStart(2,'0'))
  }
  const raceFiles=[1,2,3,4].map(n=>seedFile(creatorId,apng,'race-'+n+'.png','image/apng'))
  const raceResults=await Promise.all(raceFiles.map(async(fId,i)=>{
    const payload=JSON.stringify({name:'race-'+i,fileId:fId})
    const res=await app.handle(new Request(origin+'/api/packs/'+racePack+'/items',{
      method:'POST',headers:{Host:new URL(origin).host,Cookie:creatorCookie,Origin:origin,'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(payload))},
      body:payload
    }))
    return res.status
  }))
  expect(raceResults.filter(s=>s===200).length).toBe(1)
  expect(raceResults.filter(s=>s===409).length).toBe(3)
  expect((await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===racePack).used).toBe(150)

  // Non-official pack: even owner cannot exceed 150
  const ownerPrivate=(await api('/api/packs',ownerCookie,{name:'OwnerPrivate',kind:'sticker',official:false})).body.id as string
  for(let i=0;i<50;i++){
    const fId=seedFile(ownerId,apng,'op-'+i+'.png','image/apng')
    db.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',uuid(),ownerPrivate,fId,'op-'+String(i).padStart(2,'0'))
  }
  const ownerExtra=seedFile(ownerId,await makeStaticPng(200),'op-extra.png','image/png')
  await api('/api/packs/'+ownerPrivate+'/items',ownerCookie,{name:'over',fileId:ownerExtra},409)

  // Official pack: owner (isOwner) CAN exceed 150
  const officialPack=(await api('/api/packs',ownerCookie,{name:'OfficialBig',kind:'sticker',official:true})).body.id as string
  for(let i=0;i<50;i++){
    const fId=seedFile(ownerId,apng,'ob-'+i+'.png','image/apng')
    db.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',uuid(),officialPack,fId,'ob-'+String(i).padStart(2,'0'))
  }
  await api('/api/packs/'+officialPack+'/items',ownerCookie,{name:'over-owner',fileId:ownerExtra})
  expect((await api('/api/packs',ownerCookie)).body.packs.find((p:any)=>p.id===officialPack).used).toBe(151)

  // Official pack: admin with packs.manage + packs.official (NOT isOwner) CAN exceed 150
  const adminExtra=seedFile(adminId,await makeApng(201),'adm-extra.png','image/apng')
  await api('/api/packs/'+officialPack+'/items',adminCookie,{name:'over-admin',fileId:adminExtra})
  expect((await api('/api/packs',adminCookie)).body.packs.find((p:any)=>p.id===officialPack).used).toBe(154)

  // Manager with ONLY packs.manage cannot edit official pack (403)
  const mgrExtra=seedFile(managerId,await makeStaticPng(202),'mgr-extra.png','image/png')
  await api('/api/packs/'+officialPack+'/items',managerCookie,{name:'over-mgr',fileId:mgrExtra},403)

  // Official creator with packs.create + packs.official (NO packs.manage, NOT isOwner) CANNOT exceed 150
  const offCreatorPack=(await api('/api/packs',officialCreatorCookie,{name:'OffCreatorPack',kind:'sticker',official:true})).body.id as string
  for(let i=0;i<50;i++){
    const fId=seedFile(officialCreatorId,apng,'oc-'+i+'.png','image/apng')
    db.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)',uuid(),offCreatorPack,fId,'oc-'+String(i).padStart(2,'0'))
  }
  const ocExtra=seedFile(officialCreatorId,await makeStaticPng(203),'oc-extra.png','image/png')
  await api('/api/packs/'+offCreatorPack+'/items',officialCreatorCookie,{name:'over-oc',fileId:ocExtra},409)
})

test('supports move (stable id + history), ordering, hide/show, privacy, and game actions',async()=>{
  const stickerPackA=(await api('/api/packs',creatorCookie,{name:'StickA',kind:'sticker',official:false})).body.id as string
  const stickerPackB=(await api('/api/packs',creatorCookie,{name:'StickB',kind:'sticker',official:false})).body.id as string
  const emojiPack=(await api('/api/packs',creatorCookie,{name:'EmojiP',kind:'emoji',official:false})).body.id as string
  const otherPack=(await api('/api/packs',otherCookie,{name:'OtherPack',kind:'sticker',official:false})).body.id as string

  const f1=seedFile(creatorId,await makeStaticPng(11),'one.png','image/png')
  const f2=seedFile(creatorId,await makeStaticPng(12),'two.png','image/png')
  const f3=seedFile(creatorId,await makeStaticPng(13),'three.png','image/png')
  await api('/api/packs/'+stickerPackA+'/items',creatorCookie,{name:'first',fileId:f1})
  await api('/api/packs/'+stickerPackA+'/items',creatorCookie,{name:'second',fileId:f2})
  await api('/api/packs/'+stickerPackA+'/items',creatorCookie,{name:'third',fileId:f3})

  const packA=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===stickerPackA)
  const [i1,i2,i3]=packA.items.map((x:any)=>x.id as string)
  expect(packA.items.map((x:any)=>x.name)).toEqual(['first','second','third'])

  // Subscribe other user to stickerPackA so they can see items before hiding
  await api('/api/packs/'+stickerPackA+'/collect',otherCookie,{added:true})

  // Send a historical chat message referencing i2 while visible
  const sent=(await api('/api/chat/send',creatorGameToken,{
    channelId:'global',clientId:'hist-i2',text:'',media:{kind:'pack_sticker',packId:stickerPackA,itemId:i2}
  })).body.message

  // Ordering via game endpoint: move i3 up, then verify on both web and game
  const upRes=await api('/api/chat/packs/'+stickerPackA+'/items/'+i3+'/action',creatorGameToken,{action:'up'})
  expect(upRes.body).toMatchObject({ok:true,action:'up',moved:true})
  expect((await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===stickerPackA).items.map((x:any)=>x.name))
    .toEqual(['first','third','second'])
  expect((await api('/api/chat/packs',otherGameToken)).body.packs.find((p:any)=>p.id===stickerPackA).items.map((x:any)=>x.name))
    .toEqual(['first','third','second'])

  // Hide i2: non-editors stop seeing it, editor sees hidden:true, budget unchanged (3)
  const hideRes=await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',creatorCookie,{action:'hide'})
  expect(hideRes.body).toMatchObject({ok:true,action:'hide',hidden:true,used:3,limit:PACK_BUDGET_LIMIT})

  const editorWebPack=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===stickerPackA)
  expect(editorWebPack.items.find((x:any)=>x.id===i2).hidden).toBe(true)
  expect(editorWebPack.items.find((x:any)=>x.id===i1).hidden).toBe(false)

  const viewerWebPack=(await api('/api/packs',otherCookie)).body.packs.find((p:any)=>p.id===stickerPackA)
  expect(viewerWebPack.canEdit).toBe(false)
  expect(viewerWebPack.used).toBeUndefined()
  expect(viewerWebPack.items.map((x:any)=>x.id)).toEqual([i1,i3])
  expect('hidden' in viewerWebPack.items[0]).toBe(false)

  const viewerGamePack=(await api('/api/chat/packs',otherGameToken)).body.packs.find((p:any)=>p.id===stickerPackA)
  expect(viewerGamePack.canEdit).toBe(false)
  expect(viewerGamePack.itemCount).toBe(2)
  expect(viewerGamePack.items.map((x:any)=>x.id)).toEqual([i1,i3])

  // Hidden item cannot be sent in new message (even by editor!)
  await api('/api/chat/send',creatorGameToken,{
    channelId:'global',clientId:'hist-i2-again',text:'',media:{kind:'pack_sticker',packId:stickerPackA,itemId:i2}
  },409)

  // Hidden item blocked directly for non-editor, allowed for editor, allowed in historical message context
  await api('/api/items/'+i2,otherCookie,undefined,404)
  await api('/api/items/'+i2,creatorCookie,undefined,200)
  await api('/api/chat/pack-items/'+i2,otherGameToken,undefined,403)
  await api('/api/chat/pack-items/'+i2,creatorGameToken,undefined,200)
  await api('/api/chat/pack-items/'+i2+'?channelId=global&messageId='+sent.id,otherGameToken,undefined,200)

  // Restore via game endpoint
  const showRes=await api('/api/chat/packs/'+stickerPackA+'/items/'+i2+'/action',creatorGameToken,{action:'show'})
  expect(showRes.body).toMatchObject({ok:true,action:'show',hidden:false,used:3})
  await api('/api/chat/pack-items/'+i2,otherGameToken,undefined,200)

  // Move validation: cross-kind rejected, non-editable target rejected
  await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',creatorCookie,{action:'move',targetPackId:emojiPack},400)
  await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',creatorCookie,{action:'move',targetPackId:otherPack},403)
  await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',otherCookie,{action:'move',targetPackId:stickerPackB},403)

  // Privacy: manager/admin who does NOT own creator's file cannot move it into another user's pack
  await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',adminCookie,{action:'move',targetPackId:otherPack},403)
  await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',adminCookie,{action:'copy',targetPackId:otherPack},403)

  // Move i2 from stickerPackA -> stickerPackB (private, NOT subscribed by other user): preserves stable itemId and historical rendering!
  const moveRes=await api('/api/packs/'+stickerPackA+'/items/'+i2+'/action',creatorCookie,{action:'move',targetPackId:stickerPackB})
  expect(moveRes.body).toMatchObject({ok:true,action:'move',itemId:i2,packId:stickerPackB,sourcePackId:stickerPackA,moved:true,used:2,targetUsed:1})

  // Historical message still renders i2 for other user!
  await api('/api/chat/pack-items/'+i2+'?channelId=global&messageId='+sent.id,otherGameToken,undefined,200)
  // Direct fetch without history context is denied because stickerPackB is private
  await api('/api/chat/pack-items/'+i2,otherGameToken,undefined,403)
  // New send with old packId is rejected
  await api('/api/chat/send',creatorGameToken,{
    channelId:'global',clientId:'stale-pack',text:'',media:{kind:'pack_sticker',packId:stickerPackA,itemId:i2}
  },400)
})

test('pack_item_meta and action SQL translate cleanly for PostgreSQL',()=>{
  expect(postgresSql(`CREATE TABLE IF NOT EXISTS pack_item_meta(
    itemId TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    sortOrder INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
    points INTEGER NOT NULL DEFAULT 1 CHECK(points IN (1,3)))`))
    .toContain('"itemId" TEXT PRIMARY KEY')
  expect(postgresSql(`INSERT INTO pack_item_meta(itemId,sortOrder,hidden,points) VALUES(?,?,?,?)
    ON CONFLICT(itemId) DO UPDATE SET sortOrder=excluded.sortOrder,hidden=excluded.hidden,points=excluded.points`))
    .toBe('INSERT INTO pack_item_meta("itemId","sortOrder",hidden,points) VALUES($1,$2,$3,$4)\n    ON CONFLICT("itemId") DO UPDATE SET "sortOrder"=excluded."sortOrder",hidden=excluded.hidden,points=excluded.points')
  expect(postgresSql('UPDATE packs SET name=name WHERE id=?')).toBe('UPDATE packs SET name=name WHERE id=$1')
})
