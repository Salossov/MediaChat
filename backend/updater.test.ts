import {afterEach,expect,test} from 'bun:test'
import {createHash,generateKeyPairSync,sign} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store,type Routes} from './core'
import {canonicalUpdaterPayload,computeUpdaterKeyId,updater,updaterAlgorithm,updaterFileName,updaterFormat,type UpdaterEnvelope,type UpdaterMetadata} from './updater'

const stores:Store[]=[]
const dirs:string[]=[]
const priorDir=process.env.MEDIA_CHAT_UPDATER_DIR
const priorKey=process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY
const priorChannel=process.env.MEDIA_CHAT_UPDATER_CHANNEL
const priorSource=process.env.MEDIA_CHAT_UPDATER_SOURCE

afterEach(async()=>{
  for(const store of stores.splice(0))store.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  if(priorDir===undefined)delete process.env.MEDIA_CHAT_UPDATER_DIR
  else process.env.MEDIA_CHAT_UPDATER_DIR=priorDir
  if(priorKey===undefined)delete process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY
  else process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY=priorKey
  if(priorChannel===undefined)delete process.env.MEDIA_CHAT_UPDATER_CHANNEL
  else process.env.MEDIA_CHAT_UPDATER_CHANNEL=priorChannel
  if(priorSource===undefined)delete process.env.MEDIA_CHAT_UPDATER_SOURCE
  else process.env.MEDIA_CHAT_UPDATER_SOURCE=priorSource
})

function makeKey(){
  const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
  const jwk=pair.publicKey.export({format:'jwk'}) as {kty:string,crv:string,x:string,y:string}
  const keyId=computeUpdaterKeyId(jwk.x,jwk.y)
  return {...pair,jwk,keyId}
}

function sha256(bytes:Buffer){
  return createHash('sha256').update(bytes).digest('hex')
}

function signEnvelope(key:ReturnType<typeof makeKey>,metadata:UpdaterMetadata):UpdaterEnvelope{
  const payload=canonicalUpdaterPayload(metadata,key.keyId)
  const signature=sign('sha256',payload,{key:key.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url')
  return {format:updaterFormat,keyId:key.keyId,algorithm:updaterAlgorithm,signature,metadata}
}

function setup(options:{pubKey?:string,channel?:string,download?:Parameters<typeof updater>[2]}={}){
  const dir=mkdtempSync(join(tmpdir(),'mc-updater-'))
  dirs.push(dir)
  const updaterDir=join(dir,'updater')
  mkdirSync(join(updaterDir,'files'),{recursive:true})
  if(options.download){
    delete process.env.MEDIA_CHAT_UPDATER_DIR
    process.env.MEDIA_CHAT_UPDATER_SOURCE='github'
  }
  else process.env.MEDIA_CHAT_UPDATER_DIR=updaterDir
  if(options.pubKey===undefined)delete process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY
  else process.env.MEDIA_CHAT_UPDATER_PUBLIC_KEY=options.pubKey
  if(options.channel===undefined)delete process.env.MEDIA_CHAT_UPDATER_CHANNEL
  else process.env.MEDIA_CHAT_UPDATER_CHANNEL=options.channel
  const store=new Store({dir,origin:'https://media.example.test',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')})
  stores.push(store)
  const routes=new Map<string,(req:Request,params:Record<string,string>)=>unknown>()
  const route:Routes=(method,path,fn)=>routes.set(method+' '+path,fn)
  updater(store,route,options.download)
  const call=(method:string,path:string,params:Record<string,string>={},headers:Record<string,string>={})=>{
    const handler=routes.get(method+' '+path)
    if(!handler)throw new Error('Missing '+method+' '+path)
    return handler(new Request('https://media.example.test'+path,{method,headers}),params)
  }
  return {dir,updaterDir,call}
}

function validMetadata(bytes:Buffer,overrides:Partial<UpdaterMetadata>={}):UpdaterMetadata{
  const digest=sha256(bytes)
  const now=Date.now()
  return {
    channel:'stable',
    version:'0.4.0.0',
    minVersion:'0.3.0.0',
    fileName:updaterFileName,
    size:bytes.length,
    sha256:digest,
    url:'/api/updater/files/'+digest,
    publishedAt:new Date(now-60_000).toISOString(),
    expiresAt:new Date(now+86_400_000).toISOString(),
    notes:'Тестовый выпуск обновления.',
    ...overrides
  }
}

test('updater fails closed when public key or manifest is missing',async()=>{
  const {call}=setup()
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))
  const key=makeKey()
  const withKey=setup({pubKey:JSON.stringify(key.jwk)})
  expect(()=>withKey.call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))
  const privateJwk=key.privateKey.export({format:'jwk'})
  const withPrivate=setup({pubKey:JSON.stringify(privateJwk)})
  expect(()=>withPrivate.call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))
})

test('updater serves verified signed manifest and matching artifact',async()=>{
  const key=makeKey()
  const {updaterDir,call}=setup({pubKey:JSON.stringify(key.jwk)})
  const bytes=Buffer.from('MZ-fixture-binary-v0.4.0.0')
  const meta=validMetadata(bytes)
  const env=signEnvelope(key,meta)
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(env))
  writeFileSync(join(updaterDir,'files',meta.sha256+'.exe'),bytes)

  const manifest=await call('GET','/api/updater/manifest') as UpdaterEnvelope
  expect(manifest.keyId).toBe(key.keyId)
  expect(manifest.metadata.version).toBe('0.4.0.0')

  const response=await call('GET','/api/updater/files/:digest',{digest:meta.sha256}) as Response
  expect(response.status).toBe(200)
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
  expect(response.headers.get('content-disposition')).toContain('MediaChat.exe')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
})

test('stable clients share a single verified GitHub release with the site',async()=>{
  const key=makeKey(),bytes=Buffer.from('MZ-release')
  const meta=validMetadata(bytes,{version:'12.4.1.0'})
  const raw=Buffer.from(JSON.stringify(signEnvelope(key,meta)))
  const urls:string[]=[]
  const {call}=setup({pubKey:JSON.stringify(key.jwk),download:async(url,limit)=>{
    urls.push(url)
    if(url.endsWith('manifest.json'))return raw
    expect(limit).toBe(bytes.length)
    return bytes
  }})
  const manifests=await Promise.all(Array.from({length:6},()=>call('GET','/api/updater/manifest'))) as UpdaterEnvelope[]
  expect(manifests.every(m=>m.metadata.version===meta.version)).toBe(true)
  for(const path of ['/download/MediaChat.exe','/api/updater/files/:digest']){
    const response=await call('GET',path,{digest:meta.sha256}) as Response
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
  }
  expect(urls).toEqual(['https://github.com/Salossov/MediaChat/releases/latest/download/manifest.json',
    'https://github.com/Salossov/MediaChat/releases/download/v12.4.1.0/MediaChat.exe'])
})

for(const failure of ['network','signature','binary','rollback','conflict']){
  test('release cache survives '+failure,async()=>{
    const key=makeKey(),prior=Buffer.from('last known good')
    const meta=validMetadata(prior,{version:'12.4.0.0'})
    const bytes=Buffer.from('candidate'),newMeta=validMetadata(bytes,{
      version:failure==='rollback'?'12.3.0.0':failure==='conflict'?meta.version:'12.5.0.0'})
    const raw=Buffer.from(JSON.stringify(signEnvelope(failure==='signature'?makeKey():key,newMeta)))
    let attempts=0
    const {call,updaterDir}=setup({pubKey:JSON.stringify(key.jwk),download:async url=>{
      attempts++
      if(failure==='network')throw Error('offline')
      if(url.endsWith('manifest.json'))return raw
      return failure==='binary'?Buffer.from('corrupted'):bytes
    }})
    writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(key,meta)))
    writeFileSync(join(updaterDir,'files',meta.sha256+'.exe'),prior)
    const result=await call('GET','/api/updater/manifest') as UpdaterEnvelope
    expect(result.metadata.sha256).toBe(meta.sha256)
    const file=await call('GET','/download/MediaChat.exe') as Response
    expect(Buffer.from(await file.arrayBuffer())).toEqual(prior)
    expect(attempts).toBe(['network','signature'].includes(failure)?1:2)
  })
}

test('updater accepts valid P256 SPKI PEM and rejects non-P256 PEM',async()=>{
  const key=makeKey()
  const pem=key.publicKey.export({type:'spki',format:'pem'}).toString()
  const {updaterDir,call}=setup({pubKey:pem})
  const bytes=Buffer.from('pem-fixture-binary')
  const meta=validMetadata(bytes)
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(key,meta)))
  const manifest=await call('GET','/api/updater/manifest') as UpdaterEnvelope
  expect(manifest.metadata.sha256).toBe(meta.sha256)

  const p384=generateKeyPairSync('ec',{namedCurve:'secp384r1'})
  const p384Pem=p384.publicKey.export({type:'spki',format:'pem'}).toString()
  const rejected=setup({pubKey:p384Pem})
  expect(()=>rejected.call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))
})

test('updater rejects tampered metadata, wrong key, expired manifest, and wrong channel',async()=>{
  const trusted=makeKey()
  const attacker=makeKey()
  const {updaterDir,call}=setup({pubKey:JSON.stringify(trusted.jwk),channel:'stable'})
  const bytes=Buffer.from('artifact-v1')
  const meta=validMetadata(bytes)

  const tampered=signEnvelope(trusted,meta)
  tampered.metadata.notes='Подмененное описание'
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(tampered))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))

  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(attacker,meta)))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))

  const expired=validMetadata(bytes,{
    publishedAt:new Date(Date.now()-3*86_400_000).toISOString(),
    expiresAt:new Date(Date.now()-86_400_000).toISOString()
  })
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(trusted,expired)))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))

  const future=validMetadata(bytes,{
    publishedAt:new Date(Date.now()+60*60_000).toISOString(),
    expiresAt:new Date(Date.now()+86_400_000).toISOString()
  })
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(trusted,future)))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))

  const beta=validMetadata(bytes,{channel:'beta'})
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(trusted,beta)))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))

  const badDate=validMetadata(bytes,{publishedAt:'2026-02-31T00:00:00.000Z'})
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(trusted,badDate)))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))

  const badName=validMetadata(bytes,{fileName:'evil.exe'})
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(trusted,badName)))
  expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))
})

test('updater rejects invalid digest, mismatched artifact hash, and stale digest',async()=>{
  const key=makeKey()
  const {updaterDir,call}=setup({pubKey:JSON.stringify(key.jwk)})
  const bytes=Buffer.from('authentic-binary')
  const meta=validMetadata(bytes)
  writeFileSync(join(updaterDir,'manifest.json'),JSON.stringify(signEnvelope(key,meta)))
  writeFileSync(join(updaterDir,'files',meta.sha256+'.exe'),Buffer.from('corrupted-binary'))

  await expect(call('GET','/api/updater/files/:digest',{digest:'../bad'})).rejects.toMatchObject({status:400})
  await expect(call('GET','/api/updater/files/:digest',{digest:'0'.repeat(64)})).rejects.toMatchObject({status:404})
  await expect(call('GET','/api/updater/files/:digest',{digest:meta.sha256})).rejects.toMatchObject({status:503})
})

test('updater has no publishing endpoints and rejects symlinked manifest when supported',async()=>{
  const key=makeKey()
  const {dir,updaterDir,call}=setup({pubKey:JSON.stringify(key.jwk)})
  expect(()=>call('POST','/api/updater/manifest')).toThrow('Missing POST /api/updater/manifest')
  expect(()=>call('POST','/api/updater/publish')).toThrow('Missing POST /api/updater/publish')

  const realManifest=join(dir,'outside-manifest.json')
  const bytes=Buffer.from('symlink-test')
  const meta=validMetadata(bytes)
  writeFileSync(realManifest,JSON.stringify(signEnvelope(key,meta)))
  let linked=false
  try{
    symlinkSync(realManifest,join(updaterDir,'manifest.json'))
    linked=true
  }catch{
  }
  if(linked){
    expect(()=>call('GET','/api/updater/manifest')).toThrow(expect.objectContaining({status:503}))
  }
})
