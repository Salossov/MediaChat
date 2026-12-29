import {test,afterAll,expect,beforeAll} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
import sharp from 'sharp'
import {createService} from './service'
import {hash,secret} from './core'
import {source as animatedAvif} from './fixtures/animated-avif'

const dir=mkdtempSync(join(tmpdir(),'mc-integration-'))
const origin='http://127.0.0.1:'.concat(String(38000+Math.floor(Math.random()*15000)))
const serverKey=secret(),exe=join(dir,'test.exe'),mods=join(dir,'mods')
const service=createService({origin,dir,exe,mods,serverKey})
const {app,db}=service
const login={name:'AdminOne',email:'a@example.org',password:secret()}
const guest={name:'PlayerOne',email:'b@example.org',password:secret()}
let a:string,b:string,id:string,owner:string
const bearer=(key:string)=>'Bearer '+key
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
  if(response.status!==status)throw Error(url+' expected '+status+' got '+response.status+' '+JSON.stringify(body).slice(0,200))
  return {body:body as any,headers:response.headers,cookie:response.headers.get('set-cookie')?.split(';')[0]||''}
}
beforeAll(async()=>{
  app.listen({hostname:'127.0.0.1',port:Number(new URL(origin).port)})
  const x=await api('/api/register','',login)
  a=x.cookie;owner=x.body.id
  const y=await api('/api/register','',guest)
  b=y.cookie;id=y.body.id
})
afterAll(async()=>{
  await app.stop()
  db.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
})
test('real HTTP login, cookie, immutable identity and CSRF',async()=>{
  expect(a).toStartWith('mc_session=')
  expect((await api('/api/me',a)).body.roleIds).toContain('owner')
  expect((await api('/api/me',b)).body.roleIds).toEqual(['everyone'])
  await api('/api/register','',guest,409)
  await api('/api/login','',{...guest,password:'incorrect'},401)
  const current=await api('/api/login','',guest)
  expect(current.body.id).toBe(id)
  await api('/api/profile',b,{email:'changed@example.org',currentPassword:'incorrect'},403)
  await api('/api/profile',b,{name:'Attacker'},403,{Origin:'https://example.org'})
  const result=await api('/api/profile',b,{name:'PlayerTwo'})
  expect(result.body.id).toBe(id)
  await api('/api/logout',current.cookie,{})
  await api('/api/me',current.cookie,undefined,401)
})
test('role precedence, hierarchy and backend checks',async()=>{
  const make=async(name:string,position:number,allow:string[],deny:string[])=>{
    const res=await api('/api/admin/roles',a,{name,color:'#abcdef',position,allow,deny})
    return res.body.id
  }
  const r1=await make('Muted',5,[],['chat.send','files.share'])
  const r2=await make('Helper',5,['roles.view','roles.manage','chat.send','roles.assign'],[])
  await api('/api/admin/users/'+id,a,{roleIds:[r1,r2,'everyone']})
  const me=(await api('/api/me',b)).body
  expect(me.permissions).not.toContain('chat.send')
  expect(me.permissions).toContain('roles.view')
  await api('/api/admin/users/'+id,b,{roleIds:[]},403)
  await api('/api/admin/users/'+owner,b,{roleIds:[]},403)
  await api('/api/admin/roles',b,{name:'Bad',color:'#abcdef',position:1,allow:['files.manage'],deny:[]},403)
  await api('/api/admin/roles/'+r2+'/delete',b,{},403)
  await api('/api/admin/users/'+id,a,{roleIds:['owner']},403)
  expect((await api('/api/game/check',bearer(serverKey),{id,permission:'chat.send'})).body.allowed).toBe(false)
  const message={id,text:'Test',messageId:crypto.randomUUID()}
  await api('/api/game/messages',bearer(serverKey),message,403)
  await api('/api/admin/users/'+id,a,{roleIds:[]})
  await api('/api/game/messages',bearer(serverKey),message)
  await api('/api/game/messages',bearer(serverKey),message)
  expect(db.all('SELECT * FROM messages').length).toBe(1)
  await api('/api/admin/roles/'+r1+'/delete',a,{})
})
const upload=(name:string,data:Buffer,status=200)=>api('/api/files',b,data,status,{'X-File-Name':encodeURIComponent(name),'Content-Type':'application/octet-stream'})
test('private video, HTTP ranges, sharing and immediate revocation',async()=>{
  const data=Buffer.from('0000ftypisom1234567890')
  const file=(await upload('Озеро 1.mp4',data)).body
  expect(file.mime).toBe('video/mp4')
  expect((await api(file.url,b)).body).toBe(data.toString())
  const head=await fetch(origin+file.url,{method:'HEAD',headers:{Cookie:b}})
  expect(head.status).toBe(200)
  expect(head.headers.get('content-length')).toBe(String(data.length))
  await api(file.url,'',undefined,401)
  const shared=await api('/api/files/'+file.id+'/share',b,{enabled:true})
  const path=shared.body.shareUrl.slice(origin.length)
  const r=await api(path,'',undefined,206,{Range:'bytes=4-7'})
  expect(r.body).toBe('ftyp')
  expect(r.headers.get('content-range')).toBe('bytes 4-7/22')
  expect((await api(path,'',undefined,206,{Range:'bytes=-5'})).body).toBe('67890')
  expect((await fetch(origin+path,{method:'HEAD'})).headers.get('content-length')).toBe('22')
  await api(path,'',undefined,416,{Range:'bytes=22-'})
  expect((await api('/api/admin/files',a)).body.files.length).toBe(1)
  await api('/api/files/'+file.id+'/share',a,{enabled:false})
  await api(path,'',undefined,404)
  await api('/api/files/'+file.id+'/delete',b,{})
})
test('simultaneous uploads cannot exceed quota',async()=>{
  await api('/api/admin/users/'+id,a,{quota:1024})
  const statuses=await Promise.all([0,1].map(async i=>{
    const res=await fetch(origin+'/api/files',{method:'POST',headers:{Cookie:b,'X-File-Name':i+'.bin'},body:Buffer.alloc(800)})
    await res.text()
    return res.status
  }))
  expect(statuses.sort()).toEqual([200,413])
  expect((await api('/api/me',b)).body.used).toBe(800)
  await api('/api/admin/users/'+id,a,{quota:1073741824})
})
test('wardrobe, uploaded PNG, user pack and server pack policy',async()=>{
  const data=await sharp({create:{width:64,height:64,channels:4,background:'#7832ed'}}).png().toBuffer()
  const skin='data:image/png;base64,'+data.toString('base64')
  const look={skin,cape:null,wings:null,thin:true}
  const saved=(await api('/api/look',b,look)).body.look
  expect(saved.thin).toBe(true)
  expect((await api(saved.skin,b)).headers.get('content-type')).toStartWith('image/png')
  await api('/api/look',b,{...look,cape:skin},400)
  const file=(await upload('sticker.png',data)).body
  const pack={name:'First',kind:'sticker',official:false}
  await api('/api/packs',b,{...pack,official:true},403)
  const path='/api/packs/'+(await api('/api/packs',b,pack)).body.id
  await api(path+'/items',b,{name:'Star',fileId:file.id})
  const x=await api('/api/register','',{...guest,name:'Third',email:'third@example.org'})
  const url=(await api('/api/packs',b)).body.packs[0].items[0].url
  await api(url,x.cookie,undefined,404)
  await api(path+'/collect',x.cookie,{added:true})
  await api(url,x.cookie)
  await api(path+'/collect',x.cookie,{added:false})
  await api(url,x.cookie,undefined,404)
  await api('/api/files/'+file.id+'/delete',b,{},409)
  await api(path+'/delete',b,{})
  await api('/api/files/'+file.id+'/delete',b,{})
})
async function device(kind:string){
  const {code,secret:proof,verificationUrl}=(await api('/api/device/start','',{kind})).body
  expect(verificationUrl).toBe(origin+'/?device='+code)
  const poll=(status=200)=>api('/api/device/poll','',{secret:proof},status)
  expect((await poll()).body.pending).toBe(true)
  await api('/api/device/'+code+'/approve',b,{})
  await api('/api/device/'+code+'/approve',a,{},410)
  const result=await poll()
  await poll(410)
  return bearer(result.body.token)
}
test('device approval, desktop pack, reports, ticket replay and revocation',async()=>{
  const desktop=await device('desktop'),game=await device('game')
  writeFileSync(join(mods,'MediaChat.jar'),'testjar')
  const mod=(await api('/api/pack',desktop)).body.mods[0]
  expect(mod.sha256).toBe(hash('testjar'))
  expect((await api(mod.url,desktop)).body).toBe('testjar')
  await api('/api/reports',desktop,{text:'approved'})
  await api('/api/admin/reports',b,undefined,403)
  expect((await api('/api/admin/reports',a)).body.reports[0].text).toBe('approved')
  await api('/api/game/ticket',desktop,{nonce:'test'},403)
  const nonce=secret()
  const {ticket}=(await api('/api/game/ticket',game,{nonce})).body
  const verify='/api/game/verify'
  await api(verify,b,{ticket,nonce},403)
  await api(verify,bearer(serverKey),{ticket,nonce:'wrong'},403)
  const profileId=crypto.randomUUID()
  const verified=await api(verify,bearer(serverKey),{ticket,nonce,profileId,onlineMode:true})
  expect(verified.body.profileId).toBe(profileId)
  expect(verified.body.id).toBe(id)
  expect(verified.body.email).toBeUndefined()
  await api(verify,bearer(serverKey),{ticket,nonce},403)
  const outstanding=(await api('/api/game/ticket',game,{nonce})).body.ticket
  await api('/api/revoke',b,{})
  await api('/api/me',game,undefined,401)
  await api('/api/me',desktop,undefined,401)
  await api(verify,bearer(serverKey),{ticket:outstanding,nonce},403)
})
test('new mixed world, permanent guest UUID despite rename, verified license and isolation',async()=>{
  const key=bearer(serverKey)
  const create=async(name:string)=>{
    const account=await api('/api/register','',{...guest,name,email:name+'@example.org'})
    const start=(await api('/api/device/start','',{kind:'game'})).body
    await api('/api/device/'+start.code+'/approve',account.cookie,{})
    const game=bearer((await api('/api/device/poll','',{secret:start.secret})).body.token)
    return {account,game}
  }
  async function resolve(game:string,status=200){
    const challenge=(await api('/api/game/begin',key,{})).body
    expect(challenge.nonce).toMatch(/^[a-f0-9]{32}$/)
    await api('/api/game/claim',game,challenge)
    await api('/api/game/claim',game,challenge,403)
    const result=await api('/api/game/resolve',key,challenge,status)
    await api('/api/game/resolve',key,challenge,403)
    return result.body
  }
  async function verify(game:string,profileId:string,status=200,onlineMode=false){
    const nonce=secret()
    const {ticket}=(await api('/api/game/ticket',game,{nonce})).body
    return (await api('/api/game/verify',key,{ticket,nonce,profileId,onlineMode},status)).body
  }
  const first=await create('Snow')
  const second=await create('Fox')
  const real=crypto.randomUUID()
  db.run('UPDATE users SET minecraft=? WHERE id=?',real.replaceAll('-',''),second.account.body.id)
  await resolve(first.game,403)
  db.config.newWorld=true
  const initial=await resolve(first.game)
  expect(initial.profileId).toBe(first.account.body.id)
  await verify(first.game,real,403)
  await verify(first.game,initial.profileId)
  await verify(first.game,initial.profileId,403)
  const licensed=await resolve(second.game)
  expect(licensed.profileId).toBe(real)
  await verify(second.game,real)
  await verify(second.game,real,200,true)
  await verify(second.game,crypto.randomUUID(),403,true)
  db.config.newWorld=false
  await api('/api/profile',first.account.cookie,{name:'Sunbeam'})
  const renamed=await resolve(first.game)
  expect(renamed.name).toBe('Sunbeam')
  expect(renamed.profileId).toBe(initial.profileId)
  await verify(first.game,renamed.profileId)
  await api('/api/unlink',second.account.cookie,{},409)
})

test.skipIf(!Bun.which('ffmpeg')||!Bun.which('ffprobe'))('AVIF upload, pack validation, game animation and legacy poster over HTTP',async()=>{
  const {body:file}=await api('/api/files',a,animatedAvif,200,{'X-File-Name':'motion.avif','Content-Type':'application/octet-stream'})
  expect(file.mime).toBe('image/avif')
  const {body:pack}=await api('/api/packs',a,{kind:'sticker',name:'AVIF',official:true})
  await api('/api/packs/'+pack.id+'/items',a,{name:'Motion',fileId:file.id})
  const item=db.one<{id:string}>('SELECT id FROM items WHERE packId=?',pack.id)!
  const token=secret()
  db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(token),owner,'game',Date.now()+60_000)
  const url=origin+'/api/chat/pack-items/'+item.id
  const frames=await fetch(url,{headers:{Authorization:bearer(token),'X-MediaChat-Frames':'1'}})
  expect(frames.status).toBe(200)
  const data=Buffer.from(await frames.arrayBuffer())
  expect(data.subarray(0,4).toString()).toBe('MCAN')
  expect(data.readUInt16BE(10)).toBe(2)
  const legacy=await fetch(url,{headers:{Authorization:bearer(token)}})
  expect(legacy.headers.get('content-type')).toBe('image/png')
  expect((await sharp(await legacy.arrayBuffer()).metadata()).width).toBe(16)
},20000)
