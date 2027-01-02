import {afterAll,beforeAll,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import sharp from 'sharp'
import {createService} from './service'
import {hash,secret} from './core'

const dir=mkdtempSync(join(tmpdir(),'mc-packs-'))
const origin='http://127.0.0.1:'+String(39000+Math.floor(Math.random()*14000))
const serverKey=secret(),exe=join(dir,'test.exe'),mods=join(dir,'mods')
const service=createService({origin,dir,exe,mods,serverKey})
const {app,db}=service

let ownerCookie='',creatorCookie='',managerCookie='',viewerCookie=''
let ownerId='',creatorId='',managerId='',viewerId=''
let viewerGameToken=''

async function api(url:string,auth='',data?:unknown,status=200,extra:Record<string,string>={}){
  const headers:Record<string,string>={...extra}
  if(auth.startsWith('Bearer '))headers.Authorization=auth
  else if(auth)headers.Cookie=auth
  const init:RequestInit={headers,redirect:'manual'}
  if(data!==undefined){
    init.method='POST'
    if(data instanceof Buffer)init.body=data
    else{headers['Content-Type']='application/json';init.body=JSON.stringify(data)}
  }
  const response=await fetch(origin+url,init)
  const type=response.headers.get('content-type')
  const body=type?.includes('application/json')?await response.json():await response.text()
  if(response.status!==status)throw Error(url+' expected '+status+' got '+response.status+' '+JSON.stringify(body).slice(0,250))
  return {body:body as any,headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]||''}
}

async function uploadPng(cookie:string,name='sticker.png',size=64){
  const data=await sharp({create:{width:size,height:size,channels:4,background:{r:40,g:180,b:130,alpha:1}}}).png().toBuffer()
  return (await api('/api/files',cookie,data,200,{'Content-Type':'image/png','X-File-Name':encodeURIComponent(name)})).body as {id:string}
}

beforeAll(async()=>{
  app.listen({hostname:'127.0.0.1',port:Number(new URL(origin).port)})
  const o=await api('/api/register','',{name:'PackOwner',email:'pack-owner@example.org',password:secret()})
  ownerCookie=o.cookie;ownerId=o.body.id
  const c=await api('/api/register','',{name:'PackCreator',email:'pack-creator@example.org',password:secret()})
  creatorCookie=c.cookie;creatorId=c.body.id
  const m=await api('/api/register','',{name:'PackManager',email:'pack-manager@example.org',password:secret()})
  managerCookie=m.cookie;managerId=m.body.id
  const v=await api('/api/register','',{name:'PackViewer',email:'pack-viewer@example.org',password:secret()})
  viewerCookie=v.cookie;viewerId=v.body.id

  const managerRole=(await api('/api/admin/roles',ownerCookie,{
    name:'PackManagers',color:'#22aa88',position:10,allow:['packs.manage'],deny:[]
  })).body.id as string
  await api('/api/admin/users/'+managerId,ownerCookie,{roleIds:['everyone',managerRole]})

  viewerGameToken='viewer-game-'+secret()
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',
    hash(viewerGameToken),viewerId,'game',Date.now()+60*60*1000)
})

afterAll(async()=>{
  await app.stop()
  db.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
})

test('a pack limit requires its own permission and applies to item writes',async()=>{
  const {id}=await uploadPng(creatorCookie,'limited.png')
  const pack=(await api('/api/packs',creatorCookie,{name:'Limited pack',kind:'sticker',official:false})).body
  const endpoint='/api/packs/'+pack.id
  await api(endpoint,creatorCookie,{limit:0},403)
  await api(endpoint,managerCookie,{limit:0},403)
  const role=(await api('/api/admin/roles',ownerCookie,{
    name:'Pack limits only',color:'#223345',position:11,allow:['packs.limit.manage'],deny:[]
  })).body.id
  const adminRole=(await api('/api/admin/roles',ownerCookie,{
    name:'Pack limits',color:'#223344',position:12,allow:['packs.manage','packs.limit.manage'],deny:[]
  })).body.id
  await api('/api/admin/users/'+viewerId,ownerCookie,{roleIds:['everyone',role]})
  try{
    await api(endpoint,viewerCookie,{name:'Unauthorized rename'},403)
    await api(endpoint,viewerCookie,{limit:0},403)
    await api('/api/admin/users/'+viewerId,ownerCookie,{roleIds:['everyone',adminRole]})
    await api(endpoint,viewerCookie,{limit:-1},400)
    await api(endpoint,viewerCookie,{limit:0})
    await api(endpoint+'/items',creatorCookie,{fileId:id,name:'Limited'},409)
    await api(endpoint,viewerCookie,{limit:1})
    await api(endpoint+'/items',creatorCookie,{fileId:id,name:'Limited'})
    const packs=(await api('/api/packs',creatorCookie)).body.packs
    expect(packs.find((row:{id:string})=>row.id===pack.id)).toMatchObject({used:1,limit:1,limitOverride:1})
    const reset=(await api(endpoint,viewerCookie,{limit:null})).body
    expect(reset).toMatchObject({limit:150,limitOverride:null})
  }finally{
    await api('/api/admin/users/'+viewerId,ownerCookie,{roleIds:['everyone']})
  }
})

test('official flag updates on existing packs with preserved publish rights and no exclusivity/auto-subscribe',async()=>{
  const fileA=await uploadPng(creatorCookie,'alpha.png')
  const fileB=await uploadPng(ownerCookie,'beta.png')

  // Multiple packs of the same kind can be official (no exclusivity)
  const officialA=(await api('/api/packs',ownerCookie,{name:'Trusted A',kind:'sticker',official:true})).body.id as string
  const officialB=(await api('/api/packs',ownerCookie,{name:'Trusted B',kind:'sticker',official:true})).body.id as string
  expect(officialA).not.toBe(officialB)
  await api(('/api/packs/'+officialB+'/items'),ownerCookie,{name:'Beta',fileId:fileB.id})

  // Creator without packs.official can create unmarked pack and rename it, but cannot mark official
  const customId=(await api('/api/packs',creatorCookie,{name:'Creator Pack',kind:'sticker',official:false})).body.id as string
  await api('/api/packs/'+customId+'/items',creatorCookie,{name:'Alpha',fileId:fileA.id})
  await api('/api/packs/'+customId,creatorCookie,{name:'Creator Renamed',official:false})
  await api('/api/packs/'+customId,creatorCookie,{official:true},403)
  await api('/api/packs/'+customId,creatorCookie,{},400)
  await api('/api/packs/'+customId,creatorCookie,{official:'yes'},400)
  await api('/api/packs/nonexistent-pack-id',ownerCookie,{official:true},404)

  // Viewer (neither owner nor packs.manage) cannot edit
  await api('/api/packs/'+customId,viewerCookie,{name:'Hijack'},403)
  await api('/api/packs/'+customId,viewerCookie,{official:true},403)

  // Manager with packs.manage but without packs.official can rename unmarked pack, cannot toggle official
  await api('/api/packs/'+customId,managerCookie,{name:'Manager Renamed'})
  await api('/api/packs/'+customId,managerCookie,{official:true},403)

  // Unmarked pack stays hidden and untrusted in /api/chat/packs for viewer
  const before=(await api('/api/chat/packs','Bearer '+viewerGameToken)).body as {packs:Array<{id:string,official:boolean,visible:boolean,trusted:boolean,items:unknown[]}>}
  const beforeCustom=before.packs.find(p=>p.id===customId)!
  expect(beforeCustom).toMatchObject({official:false,visible:false,trusted:false,items:[]})

  // Owner (has packs.official + packs.manage) marks existing pack official; ownerId/items preserved, no collection row added
  const updated=await api('/api/packs/'+customId,ownerCookie,{official:true})
  expect(updated.body).toMatchObject({ok:true,id:customId,name:'Manager Renamed',official:true})
  expect(db.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',viewerId,customId)).toBeNull()
  expect(db.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',ownerId,customId)).toBeNull()

  const after=(await api('/api/chat/packs','Bearer '+viewerGameToken)).body as {packs:Array<{id:string,official:boolean,visible:boolean,trusted:boolean,ownerId:string,items:unknown[]}>}
  const afterCustom=after.packs.find(p=>p.id===customId)!
  expect(afterCustom).toMatchObject({official:true,visible:true,trusted:true,ownerId:creatorId})
  expect(afterCustom.items.length).toBe(1)

  // Creator and manager without packs.official cannot mutate or unset an official pack
  await api('/api/packs/'+customId,creatorCookie,{official:false},403)
  await api('/api/packs/'+customId,creatorCookie,{name:'Blocked'},403)
  await api('/api/packs/'+customId,managerCookie,{official:false},403)
  await api('/api/packs/'+customId,managerCookie,{name:'Blocked'},403)

  // Turning official back off preserves ownerId, items, and leaves no collection row; warning gate returns for viewer
  await api('/api/packs/'+customId,ownerCookie,{official:false})
  const reverted=(await api('/api/chat/packs','Bearer '+viewerGameToken)).body as {packs:Array<{id:string,official:boolean,visible:boolean,trusted:boolean,ownerId:string,items:unknown[]}>}
  const revertedCustom=reverted.packs.find(p=>p.id===customId)!
  expect(revertedCustom).toMatchObject({official:false,visible:false,trusted:false,ownerId:creatorId,items:[]})

  // Existing collection row is preserved across official toggles
  await api('/api/packs/'+customId+'/collect',viewerCookie,{added:true})
  await api('/api/packs/'+customId,ownerCookie,{official:true})
  await api('/api/packs/'+customId,ownerCookie,{official:false})
  expect(db.one('SELECT 1 FROM collection WHERE userId=? AND packId=?',viewerId,customId)).not.toBeNull()
  await api('/api/packs/'+customId+'/collect',viewerCookie,{added:false})

  // Creator regains rename access once official is turned off
  await api('/api/packs/'+customId,creatorCookie,{name:'Creator Again'})
  const auditRows=db.all<{operation:string}>('SELECT operation FROM audit WHERE target=? ORDER BY id',customId)
  expect(auditRows.some(r=>r.operation==='pack.update')).toBe(true)

  // Unmarked pack still cannot spoof official:true when sending sticker in chat
  const creatorGameToken='creator-game-'+secret()
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',
    hash(creatorGameToken),creatorId,'game',Date.now()+60*60*1000)
  const itemId=(await api('/api/packs',creatorCookie)).body.packs.find((p:any)=>p.id===customId).items[0].id as string
  const sent=await api('/api/chat/send','Bearer '+creatorGameToken,{
    channelId:'global',clientId:'spoof-check',text:'',
    media:{kind:'pack_sticker',packId:customId,itemId,official:true}
  })
  expect(JSON.parse(sent.body.message.media)).toMatchObject({kind:'pack_sticker',packId:customId,itemId,official:false})
})
