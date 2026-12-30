import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,Problem,Store,type Params,type Routes} from './core'
import {pack} from './pack'
import {
  applyPackwizDescriptor,
  curseforgeMurmur2,
  extractPackwizDescriptors,
  schedulePlatformEnrichment,
  type PackPlatformItem,
} from './pack-platform'

type Handler=(req:Request,params:Params)=>unknown
type DraftView={
  revision:number
  neoForgeVersion?:string
  items:PackPlatformItem[]
  optionalGroups:Array<{id:string,name:string,modIds:string[]}>
  previous?:{sha256:string,sha512:string,versionId:string|null,filename:string}
}

const sha=(bytes:Uint8Array|string,alg:'sha1'|'sha256'|'sha512')=>createHash(alg).update(bytes).digest('hex')
const ownerToken='platform-owner-token'
const memberToken='platform-member-token'
const originalFetch=globalThis.fetch
const originalCfKey=process.env.CURSEFORGE_API_KEY

const mockFetch=(fn:(input:RequestInfo|URL,init?:RequestInit)=>Promise<Response>)=>{
  globalThis.fetch=Object.assign(fn,{preconnect:originalFetch.preconnect}) as typeof fetch
}

const webReq=(path:string,method='GET',body?:unknown,token=ownerToken)=>new Request('http://localhost'+path,{
  method,
  headers:{
    cookie:'mc_session='+token,
    ...(body!==undefined&&!(body instanceof FormData)?{'content-type':'application/json'}:{}),
  },
  body:body===undefined?undefined:body instanceof FormData?body:JSON.stringify(body),
})

let directory:string
let store:Store
let handlers=new Map<string,Handler>()

async function call<T=unknown>(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params) as T
}

async function problem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected request to fail with '+status)}
  catch(error){
    expect(error).toBeInstanceOf(Problem)
    expect((error as Problem).status).toBe(status)
    return error as Problem
  }
}

async function addMod(path:string,content:Uint8Array|string){
  const bytes=typeof content==='string'?new TextEncoder().encode(content):content
  const copy=new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const form=new FormData()
  form.set('file',new File([copy],path.split('/').pop()!))
  form.set('path',path)
  return await call<DraftView>('POST','/api/pack/admin/item',webReq('/api/pack/admin/item','POST',form))
}

function readDraftState(){
  const file=join(store.config.dir,'pack-build','state.json')
  return JSON.parse(readFileSync(file,'utf8')) as DraftView
}

function writeDraftState(state:unknown){
  const file=join(store.config.dir,'pack-build','state.json')
  writeFileSync(file,JSON.stringify(state))
}

async function waitForIdle(){
  for(let i=0;i<100;i++){
    const status=await call<{running:boolean,queuedCount:number}>('GET','/api/pack/admin/platform/status',webReq('/api/pack/admin/platform/status'))
    if(!status.running&&status.queuedCount===0)return status
    await Bun.sleep(10)
  }
  throw new Error('Enrichment did not finish in time')
}

beforeEach(()=>{
  delete process.env.CURSEFORGE_API_KEY
  directory=mkdtempSync(join(tmpdir(),'mediachat-pack-platform-'))
  const mods=join(directory,'mods')
  mkdirSync(mods)
  writeFileSync(join(mods,'MediaChat.jar'),'base-mediachat')
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods,exe:join(directory,'unused.exe')})
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','owner','Owner','o@example.test','x')
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(ownerToken),'owner','web',Date.now()+60_000)
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
  store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)','member','Member','m@example.test','x')
  store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(memberToken),'member','web',Date.now()+60_000)
  handlers=new Map()
  pack(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})

afterEach(()=>{
  globalThis.fetch=originalFetch
  if(originalCfKey===undefined)delete process.env.CURSEFORGE_API_KEY
  else process.env.CURSEFORGE_API_KEY=originalCfKey
  store?.db.close()
  if(directory)rmSync(directory,{recursive:true,force:true,maxRetries:10,retryDelay:50})
})

describe('packwiz descriptor parsing and verification',()=>{
  it('parses valid .index/*.pw.toml descriptors with override precedence and rejects unsafe filenames',async()=>{
    const mrBytes=new TextEncoder().encode('sodium-jar-bytes')
    const mrSha512=sha(mrBytes,'sha512')
    const cfBytes=new TextEncoder().encode('create-jar-bytes')
    const cfSha1=sha(cfBytes,'sha1')

    const files=new Map<string,{size:number,text():Promise<string>}>()
    const putFile=(name:string,content:string)=>files.set(name,{size:content.length,text:async()=>content})

    putFile('mods/.index/sodium.pw.toml',[
      'name = "Sodium Old"',
      'filename = "sodium.jar"',
      '[download]',
      'url = "https://cdn.modrinth.com/data/oldId/versions/oldVer/sodium.jar"',
      'hash-format = "sha512"',
      'hash = "'+mrSha512+'"',
      '[update.modrinth]',
      'mod-id = "oldId"',
      'version = "oldVer"',
    ].join('\n'))
    putFile('client-overrides/mods/.index/sodium.pw.toml',[
      'name = "Sodium"',
      'filename = "sodium.jar"',
      '[download]',
      'url = "https://cdn.modrinth.com/data/AANobbMI/versions/v123/sodium.jar"',
      'hash-format = "sha512"',
      'hash = "'+mrSha512+'"',
      '[update.modrinth]',
      'mod-id = "AANobbMI"',
      'version = "v123"',
    ].join('\n'))
    putFile('overrides/mods/.index/create.pw.toml',[
      'name = "Create"',
      'filename = "create.jar"',
      '[download]',
      'hash-format = "sha1"',
      'hash = "'+cfSha1+'"',
      '[update.curseforge]',
      'project-id = 328085',
      'file-id = 999111',
    ].join('\n'))
    putFile('mods/.index/evil.pw.toml',[
      'name = "Evil"',
      'filename = "../evil.jar"',
      '[update.modrinth]',
      'mod-id = "evil"',
    ].join('\n'))

    const descriptors=await extractPackwizDescriptors(files)
    expect([...descriptors.keys()].sort()).toEqual(['mods/create.jar','mods/sodium.jar'])

    const mrItem:PackPlatformItem={
      id:'1',path:'mods/sodium.jar',name:'sodium.jar',filename:'sodium.jar',kind:'mod',
      source:'upload',sha256:sha(mrBytes,'sha256'),sha512:mrSha512,size:mrBytes.byteLength,
      updatedAt:'2026-01-01T00:00:00Z',url:'/api/pack/files/'+sha(mrBytes,'sha256'),
    }
    expect(applyPackwizDescriptor(mrItem,descriptors.get('mods/sodium.jar')!,mrBytes)).toBe(true)
    expect(mrItem.source).toBe('modrinth')
    expect(mrItem.projectId).toBe('AANobbMI')
    expect(mrItem.versionId).toBe('v123')
    expect(mrItem.platformMatch?.method).toBe('packwiz-index')
    expect(mrItem.platformMatch?.verified).toBe(true)

    // Spoofed/mismatched bytes must be rejected
    const wrongBytes=new TextEncoder().encode('tampered-bytes')
    const spoofItem:PackPlatformItem={...mrItem,source:'upload',projectId:undefined,versionId:undefined,platform:undefined,platformMatch:undefined}
    expect(applyPackwizDescriptor(spoofItem,descriptors.get('mods/sodium.jar')!,wrongBytes)).toBe(false)
    expect(spoofItem.projectId).toBeUndefined()
    expect(spoofItem.platformMatch).toBeUndefined()

    // CurseForge descriptor with matching sha1
    const cfItem:PackPlatformItem={
      id:'2',path:'mods/create.jar',name:'create.jar',filename:'create.jar',kind:'mod',
      source:'upload',sha256:sha(cfBytes,'sha256'),sha512:sha(cfBytes,'sha512'),size:cfBytes.byteLength,
      updatedAt:'2026-01-01T00:00:00Z',url:'/api/pack/files/'+sha(cfBytes,'sha256'),
    }
    expect(applyPackwizDescriptor(cfItem,descriptors.get('mods/create.jar')!,cfBytes)).toBe(true)
    expect(cfItem.platform).toBe('curseforge')
    expect(cfItem.curseforge?.projectId).toBe('328085')
    expect(cfItem.curseforge?.fileId).toBe('999111')
    expect(cfItem.source).toBe('upload')
  })

  it('rejects descriptors without a strong cryptographic hash (md5 or missing)',async()=>{
    const bytes=new TextEncoder().encode('sample-mod')
    const files=new Map<string,{size:number,text():Promise<string>}>()
    files.set('mods/.index/nohash.pw.toml',{
      size:200,
      text:async()=>'filename = "nohash.jar"\n[update.modrinth]\nmod-id = "abc123"\nversion = "v1"',
    })
    files.set('mods/.index/md5.pw.toml',{
      size:200,
      text:async()=>'filename = "md5.jar"\n[download]\nhash-format = "md5"\nhash = "'+createHash('md5').update(bytes).digest('hex')+'"\n[update.modrinth]\nmod-id = "abc123"',
    })
    const descriptors=await extractPackwizDescriptors(files)
    const item:PackPlatformItem={
      id:'1',path:'mods/nohash.jar',name:'nohash.jar',filename:'nohash.jar',kind:'mod',
      source:'upload',sha256:sha(bytes,'sha256'),sha512:sha(bytes,'sha512'),size:bytes.byteLength,
      updatedAt:'2026-01-01T00:00:00Z',url:'/api/pack/files/'+sha(bytes,'sha256'),
    }
    expect(applyPackwizDescriptor(item,descriptors.get('mods/nohash.jar')!,bytes)).toBe(false)
    expect(applyPackwizDescriptor(item,descriptors.get('mods/md5.jar')!,bytes)).toBe(false)
  })
})

describe('per-mod compatible version listing and explicit apply',()=>{
  it('lists compatible Modrinth versions read-only and applies a selected version with rollback safety',async()=>{
    const v1=new TextEncoder().encode('mod-v1-bytes')
    const v2=new TextEncoder().encode('mod-v2-bytes')
    const v1Sha256=sha(v1,'sha256')
    const v1Sha512=sha(v1,'sha512')
    const v2Sha512=sha(v2,'sha512')
    const v1Url='https://cdn.modrinth.com/data/projX/versions/ver1/mod-1.0.jar'
    const v2Url='https://cdn.modrinth.com/data/projX/versions/ver2/mod-2.0.jar'

    const added=await addMod('mods/ModX.jar',v1)
    const modId=added.items[0].id
    const group={id:crypto.randomUUID(),name:'Quality',modIds:[modId]}
    await call('POST','/api/pack/admin/optional-groups',webReq('/api/pack/admin/optional-groups','POST',{revision:added.revision,groups:[group]}))

    // Seed Modrinth identity
    const seeded=readDraftState()
    seeded.items[0].source='modrinth'
    seeded.items[0].projectId='projX'
    seeded.items[0].versionId='ver1'
    seeded.items[0].modrinthUrl=v1Url
    seeded.items[0].sourceUrl=v1Url
    seeded.items[0].updateAvailable={versionId:'ver2',version:'2.0.0',sha512:v2Sha512,downloadUrl:v2Url}
    const seededRev=seeded.revision
    writeDraftState(seeded)

    let badDownload=false
    mockFetch(async(input:RequestInfo|URL)=>{
      const url=String(input)
      if(url.startsWith('https://api.modrinth.com/v2/project/projX/version?')){
        return new Response(JSON.stringify([
          {
            id:'verFabric',
            version_number:'9.9.9',
            date_published:'2026-06-01T00:00:00Z',
            game_versions:['1.21.1'],
            loaders:['fabric'],
            version_type:'release',
            status:'listed',
            files:[{url:'https://cdn.modrinth.com/data/projX/versions/verFabric/mod.jar',filename:'mod.jar',primary:true,hashes:{sha512:sha('f','sha512')}}],
          },
          {
            id:'ver2',
            version_number:'2.0.0',
            date_published:'2026-05-01T00:00:00Z',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            version_type:'beta',
            status:'listed',
            files:[
              {url:'https://cdn.modrinth.com/data/projX/versions/ver2/mod-2.0-sources.jar',filename:'mod-2.0-sources.jar',primary:false,hashes:{sha512:sha('src','sha512')}},
              {url:v2Url,filename:'mod-2.0.jar',primary:true,size:v2.byteLength,hashes:{sha512:v2Sha512}},
            ],
          },
          {
            id:'ver1',
            version_number:'1.0.0',
            date_published:'2026-04-01T00:00:00Z',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            version_type:'release',
            status:'listed',
            files:[{url:v1Url,filename:'mod-1.0.jar',primary:true,size:v1.byteLength,hashes:{sha512:v1Sha512}}],
          },
        ]),{status:200})
      }
      if(url===v2Url){
        return new Response(badDownload?new TextEncoder().encode('corrupted-bytes'):v2,{status:200})
      }
      return new Response('unexpected '+url,{status:404})
    })

    // Non-owner blocked
    await problem(()=>call('GET','/api/pack/admin/item/:id/versions',webReq('/api/pack/admin/item/'+modId+'/versions','GET',undefined,memberToken),{id:modId}),403)

    // Read-only list
    const list=await call<{
      matched:boolean,provider:string,projectId:string,currentVersionId:string,
      versions:Array<{versionId:string,version:string,versionType:string,current:boolean,downloadable:boolean}>,
      providers:{modrinth:{configured:boolean},curseforge:{configured:boolean,reason?:string,message?:string}},
    }>('GET','/api/pack/admin/item/:id/versions',webReq('/api/pack/admin/item/'+modId+'/versions'),{id:modId})
    expect(list.matched).toBe(true)
    expect(list.provider).toBe('modrinth')
    expect(list.currentVersionId).toBe('ver1')
    expect(list.versions.map(v=>[v.versionId,v.versionType,v.current])).toEqual([
      ['ver2','beta',false],
      ['ver1','release',true],
    ])
    expect(list.providers.curseforge.configured).toBe(false)
    expect(list.providers.curseforge.reason).toBe('missing_api_key')
    expect(list.providers.curseforge.message).not.toMatch(/[ё—]/i)
    // State was NOT mutated by GET
    expect(readDraftState().revision).toBe(seededRev)

    // Integrity check failure (422) does NOT replace local JAR
    badDownload=true
    const badErr=await problem(()=>call('POST','/api/pack/admin/item/:id/version',webReq('/api/pack/admin/item/'+modId+'/version','POST',{
      provider:'modrinth',versionId:'ver2',expectedSha256:v1Sha256,
    }),{id:modId}),422)
    expect(badErr.message).not.toMatch(/[ё—]/i)
    expect(readDraftState().items[0].sha256).toBe(v1Sha256)

    // Wrong expectedSha256 returns 409
    await problem(()=>call('POST','/api/pack/admin/item/:id/version',webReq('/api/pack/admin/item/'+modId+'/version','POST',{
      provider:'modrinth',versionId:'ver2',expectedSha256:'0'.repeat(64),
    }),{id:modId}),409)

    // Successful explicit apply preserves item.id, optionalGroups, and old blob for rollback
    badDownload=false
    const applied=await call<DraftView>('POST','/api/pack/admin/item/:id/version',webReq('/api/pack/admin/item/'+modId+'/version','POST',{
      provider:'modrinth',versionId:'ver2',expectedSha256:v1Sha256,sha512:v2Sha512,
    }),{id:modId})
    const updated=applied.items.find(item=>item.id===modId)!
    expect(updated.versionId).toBe('ver2')
    expect(updated.sha512).toBe(v2Sha512)
    expect(updated.updateAvailable).toBeUndefined()
    expect(applied.optionalGroups).toEqual([group])
    expect(applied.previous).toEqual({sha256:v1Sha256,sha512:v1Sha512,versionId:'ver1',filename:'ModX.jar'})
    // Old blob still exists in content-addressed mirror for rollback
    expect(existsSync(join(store.config.dir,'pack-build','files',v1Sha256))).toBe(true)
    expect(existsSync(join(store.config.dir,'pack-build','files',updated.sha256))).toBe(true)
  })

  it('reports unmatched items cleanly and gates CurseForge on CURSEFORGE_API_KEY',async()=>{
    const added=await addMod('mods/Unknown.jar','unknown-jar-bytes')
    const id=added.items[0].id
    const unmatched=await call<{matched:boolean,versions:unknown[],providers:{curseforge:{configured:boolean}}}>(
      'GET','/api/pack/admin/item/:id/versions',webReq('/api/pack/admin/item/'+id+'/versions'),{id},
    )
    expect(unmatched.matched).toBe(false)
    expect(unmatched.versions).toEqual([])
    expect(unmatched.providers.curseforge.configured).toBe(false)

    // Seed CurseForge metadata from Packwiz without API key
    const seeded=readDraftState()
    seeded.items[0].platform='curseforge'
    seeded.items[0].curseforge={projectId:'12345',fileId:'111',matchedAt:'2026-01-01T00:00:00Z',method:'packwiz-index',verified:true}
    seeded.items[0].platformMatch={provider:'curseforge',projectId:'12345',versionId:'111',method:'packwiz-index',verified:true,matchedAt:'2026-01-01T00:00:00Z'}
    writeDraftState(seeded)

    const noKey=await call<{matched:boolean,provider:string,versions:unknown[],warning?:string}>(
      'GET','/api/pack/admin/item/:id/versions',webReq('/api/pack/admin/item/'+id+'/versions'),{id},
    )
    expect(noKey.matched).toBe(true)
    expect(noKey.provider).toBe('curseforge')
    expect(noKey.versions).toEqual([])
    expect(noKey.warning).toBeTruthy()
    expect(noKey.warning!).not.toMatch(/[ё—]/i)

    // With CURSEFORGE_API_KEY configured, respects third-party distribution disabled (downloadUrl === null)
    process.env.CURSEFORGE_API_KEY='test-cf-key'
    const cfV2=new TextEncoder().encode('cf-v2-bytes')
    const cfV2Sha1=sha(cfV2,'sha1')
    const cfV2Url='https://edge.forgecdn.net/files/1234/567/unknown-2.0.jar'
    mockFetch(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input)
      if(url.startsWith('https://api.curseforge.com/v1/mods/12345/files?')){
        expect(new Headers(init?.headers).get('x-api-key')).toBe('test-cf-key')
        return new Response(JSON.stringify({data:[
          {
            id:333,modId:12345,isAvailable:true,displayName:'3.0 blocked',fileName:'unknown-3.0.jar',
            releaseType:1,fileDate:'2026-06-01T00:00:00Z',fileLength:999,downloadUrl:null,
            gameVersions:['1.21.1','NeoForge'],hashes:[],
          },
          {
            id:222,modId:12345,isAvailable:true,displayName:'2.0 ok',fileName:'unknown-2.0.jar',
            releaseType:1,fileDate:'2026-05-01T00:00:00Z',fileLength:cfV2.byteLength,downloadUrl:cfV2Url,
            gameVersions:['1.21.1','NeoForge'],hashes:[{algo:1,value:cfV2Sha1}],
          },
        ]}),{status:200})
      }
      if(url===cfV2Url)return new Response(cfV2,{status:200})
      return new Response('unexpected '+url,{status:404})
    })

    const withKey=await call<{versions:Array<{versionId:string,downloadable:boolean,unavailableReason?:string}>}>(
      'GET','/api/pack/admin/item/:id/versions',webReq('/api/pack/admin/item/'+id+'/versions'),{id},
    )
    expect(withKey.versions.map(v=>[v.versionId,v.downloadable])).toEqual([['333',false],['222',true]])
    expect(withKey.versions[0].unavailableReason).not.toMatch(/[ё—]/i)

    // Blocked third-party file cannot be applied
    await problem(()=>call('POST','/api/pack/admin/item/:id/version',webReq('/api/pack/admin/item/'+id+'/version','POST',{
      provider:'curseforge',versionId:'333',
    }),{id}),422)

    // Downloadable CurseForge file applies with SHA-1 check
    const applied=await call<DraftView>('POST','/api/pack/admin/item/:id/version',webReq('/api/pack/admin/item/'+id+'/version','POST',{
      provider:'curseforge',versionId:'222',
    }),{id})
    expect(applied.items[0].curseforge?.fileId).toBe('222')
    expect(applied.items[0].sha512).toBe(sha(cfV2,'sha512'))
  })
})

describe('non-blocking background enrichment and concurrency safety',()=>{
  it('returns immediately, does not lose concurrent uploads, and preserves neoForgeVersion',async()=>{
    const modBytes=new TextEncoder().encode('enrich-mod-v1')
    const modSha512=sha(modBytes,'sha512')
    const modUrl='https://cdn.modrinth.com/data/projE/versions/verE1/enrich-1.0.jar'
    const added=await addMod('mods/Enrich.jar',modBytes)
    const modId=added.items[0].id
    await call('POST','/api/pack/admin/loader',webReq('/api/pack/admin/loader','POST',{revision:added.revision,neoForgeVersion:'21.1.200'}))

    let releaseFetch!:()=>void
    const gate=new Promise<void>(resolve=>{releaseFetch=resolve})
    let fetchStarted=false
    mockFetch(async(input:RequestInfo|URL)=>{
      const url=String(input)
      if(url==='https://api.modrinth.com/v2/version_files'){
        fetchStarted=true
        await gate
        return new Response(JSON.stringify({
          [modSha512]:{
            id:'verE1',project_id:'projE',version_number:'1.0.0',
            game_versions:['1.21.1'],loaders:['neoforge'],
            files:[{url:modUrl,filename:'enrich-1.0.jar',primary:true,hashes:{sha512:modSha512}}],
          },
        }),{status:200})
      }
      if(url==='https://api.modrinth.com/v2/version_files/update'){
        return new Response('{}',{status:200})
      }
      return new Response('[]',{status:200})
    })

    const scheduled=await call<{scheduled:boolean}>('POST','/api/pack/admin/platform/enrich',webReq('/api/pack/admin/platform/enrich','POST',{itemIds:[modId]}))
    expect(scheduled.scheduled).toBe(true)
    // Wait until fetch actually started
    for(let i=0;i<50&&!fetchStarted;i++)await Bun.sleep(5)
    expect(fetchStarted).toBe(true)

    // Add another mod concurrently while enrichment is in flight
    await addMod('mods/Concurrent.jar','concurrent-upload-bytes')
    // Also coalesce a second enrichment trigger
    schedulePlatformEnrichment(store,[modId])

    releaseFetch()
    const status=await waitForIdle()
    expect(status.running).toBe(false)

    const finalState=readDraftState()
    expect(finalState.neoForgeVersion).toBe('21.1.200')
    expect(finalState.items.map(i=>i.path).sort()).toEqual(['mods/Concurrent.jar','mods/Enrich.jar'])
    const enriched=finalState.items.find(i=>i.path==='mods/Enrich.jar')!
    expect(enriched.source).toBe('modrinth')
    expect(enriched.projectId).toBe('projE')
    expect(enriched.versionId).toBe('verE1')
    expect(enriched.platformMatch?.method).toBe('hash')
    expect(enriched.platformMatch?.version).toBe('1.0.0')
    // Local JAR bytes were NOT replaced
    expect(enriched.sha512).toBe(modSha512)
    // Unmatched mod was NOT guessed
    const concurrent=finalState.items.find(i=>i.path==='mods/Concurrent.jar')!
    expect(concurrent.source).toBe('upload')
    expect(concurrent.projectId).toBeUndefined()
  })

  it('matches uploaded JARs via CurseForge fingerprint when CURSEFORGE_API_KEY is set',async()=>{
    process.env.CURSEFORGE_API_KEY='cf-fp-key'
    const cfBytes=new TextEncoder().encode('cf-only-jar-with spaces\r\n')
    const expectedFp=curseforgeMurmur2(cfBytes)
    await addMod('mods/CfOnly.jar',cfBytes)

    mockFetch(async(input:RequestInfo|URL)=>{
      const url=String(input)
      if(url==='https://api.modrinth.com/v2/version_files'||url==='https://api.modrinth.com/v2/version_files/update'){
        return new Response('{}',{status:200})
      }
      if(url==='https://api.curseforge.com/v1/fingerprints'){
        return new Response(JSON.stringify({
          data:{
            exactMatches:[{
              id:777888,
              file:{
                id:444555,
                modId:777888,
                fileFingerprint:expectedFp,
                isAvailable:true,
                displayName:'CfOnly 1.0',
                fileName:'CfOnly-1.0.jar',
                downloadUrl:'https://edge.forgecdn.net/files/444/555/CfOnly-1.0.jar',
                gameVersions:['1.21.1','NeoForge'],
                hashes:[{algo:1,value:sha(cfBytes,'sha1')}],
              },
            }],
          },
        }),{status:200})
      }
      return new Response('unexpected '+url,{status:404})
    })

    const res=await call<{checked:number,matched:number,providers:{curseforge:{configured:boolean}}}>(
      'POST','/api/pack/admin/update/check',webReq('/api/pack/admin/update/check','POST'),
    )
    expect(res.checked).toBe(1)
    expect(res.matched).toBe(1)
    expect(res.providers.curseforge.configured).toBe(true)
    const item=readDraftState().items[0]
    expect(item.platform).toBe('curseforge')
    expect(item.curseforge?.projectId).toBe('777888')
    expect(item.curseforge?.fileId).toBe('444555')
    expect(item.platformMatch?.method).toBe('fingerprint')
  })

  it('fetches and persists Modrinth project title and iconUrl during enrichment and exposes them in admin draft',async()=>{
    const modBytes=new TextEncoder().encode('modrinth-meta-jar')
    const modSha512=sha(modBytes,'sha512')
    const modUrl='https://cdn.modrinth.com/data/projMeta1/versions/verMeta1/sodium-0.6.jar'
    const iconUrl='https://cdn.modrinth.com/data/projMeta1/icon.png'
    await addMod('mods/sodium.jar',modBytes)

    mockFetch(async(input:RequestInfo|URL)=>{
      const url=String(input)
      if(url==='https://api.modrinth.com/v2/version_files'){
        return new Response(JSON.stringify({
          [modSha512]:{
            id:'verMeta1',project_id:'projMeta1',version_number:'0.6.0',
            game_versions:['1.21.1'],loaders:['neoforge'],
            files:[{url:modUrl,filename:'sodium-0.6.jar',primary:true,hashes:{sha512:modSha512}}],
          },
        }),{status:200})
      }
      if(url==='https://api.modrinth.com/v2/version_files/update'){
        return new Response('{}',{status:200})
      }
      if(url.startsWith('https://api.modrinth.com/v2/projects?')){
        return new Response(JSON.stringify([
          {id:'projMeta1',title:'Sodium',icon_url:iconUrl},
        ]),{status:200})
      }
      return new Response('unexpected '+url,{status:404})
    })

    await call('POST','/api/pack/admin/update/check',webReq('/api/pack/admin/update/check','POST'))
    const draft=await call<DraftView>('GET','/api/pack/admin',webReq('/api/pack/admin'))
    const sodium=draft.items.find(i=>i.path==='mods/sodium.jar')!
    expect(sodium.title).toBe('Sodium')
    expect(sodium.version).toBe('0.6.0')
    expect(sodium.iconUrl).toBe(iconUrl)

    const persisted=readDraftState().items.find(i=>i.path==='mods/sodium.jar')!
    expect(persisted.title).toBe('Sodium')
    expect(persisted.iconUrl).toBe(iconUrl)
  })
})
