import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,openSync,ftruncateSync,closeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {deflateRawSync} from 'node:zlib'
import sharp from 'sharp'
import {hash,Problem,Store,type Params,type Routes} from './core'
import {pack} from './pack'
import {readArchiveFiles} from './pack-zip'

type ZipFixtureEntry={name:string,content:string|Uint8Array,method?:0|8,fakeUncompressedSize?:number,dataDescriptor?:boolean}

function buildZip(entries:ZipFixtureEntry[]):Uint8Array<ArrayBuffer>{
  const enc=new TextEncoder()
  const localParts:Uint8Array[]=[]
  const centralParts:Uint8Array[]=[]
  let offset=0
  for(const entry of entries){
    const nameBytes=enc.encode(entry.name)
    const raw=typeof entry.content==='string'?enc.encode(entry.content):entry.content
    const method=entry.method??8
    const compressed=method===8?new Uint8Array(deflateRawSync(raw)):raw
    const crc=Bun.hash.crc32(raw)>>>0
    const flags=0x0800|(entry.dataDescriptor?0x0008:0)
    const declaredSize=entry.fakeUncompressedSize??raw.byteLength

    const lfh=new Uint8Array(30)
    const lv=new DataView(lfh.buffer)
    lv.setUint32(0,0x04034b50,true)
    lv.setUint16(4,20,true)
    lv.setUint16(6,flags,true)
    lv.setUint16(8,method,true)
    lv.setUint32(14,entry.dataDescriptor?0:crc,true)
    lv.setUint32(18,entry.dataDescriptor?0:compressed.byteLength,true)
    lv.setUint32(22,entry.dataDescriptor?0:declaredSize,true)
    lv.setUint16(26,nameBytes.byteLength,true)
    localParts.push(lfh,nameBytes,compressed)

    let descriptorLen=0
    if(entry.dataDescriptor){
      const dd=new Uint8Array(16)
      const dv=new DataView(dd.buffer)
      dv.setUint32(0,0x08074b50,true)
      dv.setUint32(4,crc,true)
      dv.setUint32(8,compressed.byteLength,true)
      dv.setUint32(12,declaredSize,true)
      localParts.push(dd)
      descriptorLen=16
    }

    const cd=new Uint8Array(46)
    const cv=new DataView(cd.buffer)
    cv.setUint32(0,0x02014b50,true)
    cv.setUint16(4,20,true)
    cv.setUint16(6,20,true)
    cv.setUint16(8,flags,true)
    cv.setUint16(10,method,true)
    cv.setUint32(16,crc,true)
    cv.setUint32(20,compressed.byteLength,true)
    cv.setUint32(24,declaredSize,true)
    cv.setUint16(28,nameBytes.byteLength,true)
    cv.setUint32(42,offset,true)
    centralParts.push(cd,nameBytes)

    offset+=30+nameBytes.byteLength+compressed.byteLength+descriptorLen
  }

  const cdSize=centralParts.reduce((sum,part)=>sum+part.byteLength,0)
  const eocd=new Uint8Array(22)
  const ev=new DataView(eocd.buffer)
  ev.setUint32(0,0x06054b50,true)
  ev.setUint16(8,entries.length,true)
  ev.setUint16(10,entries.length,true)
  ev.setUint32(12,cdSize,true)
  ev.setUint32(16,offset,true)

  const total=offset+cdSize+22
  const out=new Uint8Array(total)
  let pos=0
  for(const part of [...localParts,...centralParts,eocd]){
    out.set(part,pos)
    pos+=part.byteLength
  }
  return out
}

const sha=(bytes:Uint8Array|string,alg:'sha1'|'sha256'|'sha512')=>createHash(alg).update(bytes).digest('hex')
const ownerPost=(path:string,body:BodyInit,headers:Record<string,string>={})=>
  new Request('http://localhost'+path,{method:'POST',headers:{cookie:'mc_session='+web,...headers},body})
const originalFetch=globalThis.fetch
const mockFetch=(fn:(input:RequestInfo|URL,init?:RequestInit)=>Promise<Response>)=>{
  globalThis.fetch=Object.assign(fn,{preconnect:originalFetch.preconnect}) as typeof fetch
}

type Handler=(req:Request,params:Params)=>unknown
let directory:string
let store:Store
let handlers=new Map<string,Handler>()
const desktop='desktop-secret'
const web='web-secret'
const webRequest=()=>new Request('http://localhost/api/pack/admin',{headers:{cookie:'mc_session='+web}})

function request(token=desktop){
  return new Request('http://localhost/api/pack',{headers:{authorization:'Bearer '+token}})
}

async function call(method:string,path:string,req=request(),params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}

async function problem(run:()=>unknown,status:number,message?:string){
  try{await run();throw new Error('Expected request to fail')}
  catch(error){
    expect(error).toBeInstanceOf(Problem)
    expect((error as Problem).status).toBe(status)
    if(message)expect((error as Problem).message).toContain(message)
  }
}

const groupsPath='/api/pack/admin/optional-groups'
type OptionalGroup={id:string,name:string,modIds:string[]}
type OptionalDraft={revision:number,items:Array<{id:string,path:string,sha256:string}>,optionalGroups:OptionalGroup[]}
type ManifestMod={id:string,name:string,sha256:string,requires?:string[],optionalGroup?:{id:string,name:string},title?:string,version?:string,iconUrl?:string,modrinthProjectId?:string}
type OptionalManifest={version:string,mods:ManifestMod[],files:Array<{path:string}>,optionalGroups:Array<{id:string,name:string,mods:ManifestMod[]}>}
const adminJson=(path:string,body:unknown)=>call('POST',path,ownerPost(path,JSON.stringify(body),{'content-type':'application/json'}))
const setGroups=(revision:number,groups:OptionalGroup[])=>adminJson(groupsPath,{revision,groups}) as Promise<OptionalDraft>
const release=(version:string)=>adminJson('/api/pack/admin/publish',{version})
const optionalManifest=()=>call('GET','/api/pack',new Request('http://localhost/api/pack?optional=1',{
  headers:{authorization:'Bearer '+desktop},
})) as Promise<OptionalManifest>

async function addItem(path:string,content:string|Uint8Array<ArrayBuffer>){
  const form=new FormData()
  form.set('file',new File([content],path.split('/').pop()!))
  form.set('path',path)
  return await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',form)) as OptionalDraft
}

function neoJar(id:string,dependencies:Array<{id:string,type?:string,side?:string}>=[],extra:ZipFixtureEntry[]=[],metadata=''){
  const required=dependencies.map(dep=>[
    '[[dependencies.'+id+']]',
    'modId = "'+dep.id+'"',
    dep.type?'type = "'+dep.type+'"':'',
    dep.side?'side = "'+dep.side+'"':'',
  ].join('\n')).join('\n')
  const content='modLoader = "javafml"\nloaderVersion = "[1,)"\nlicense = "MIT"\n[[mods]]\nmodId = "'+id+'"\n'+metadata+'\n'+required
  return buildZip([{name:'META-INF/neoforge.mods.toml',content,dataDescriptor:true},...extra])
}

function jarJar(path:string,jar?:Uint8Array):ZipFixtureEntry[]{
  const content=JSON.stringify({jars:[{
    identifier:{group:'example.test',artifact:'library'},
    version:{range:'[1,)',artifactVersion:'1'},
    path,isObfuscated:false,
  }]})
  const metadata={name:'META-INF/jarjar/metadata.json',content}
  return jar?[metadata,{name:path,content:jar,method:0}]:[metadata]
}

beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-pack-test-'))
  const mods=join(directory,'mods')
  mkdirSync(mods)
  writeFileSync(join(mods,'MediaChat.jar'),'fixture jar')
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods,exe:join(directory,'unused.exe')})
  for(const [id,name,token,kind] of [
    ['desktop-user','Desktop User',desktop,'desktop'],
    ['web-user','Web User',web,'web']
  ]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(token),id,kind,Date.now()+60_000)
  }
  handlers=new Map()
  pack(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})

afterEach(()=>{
  globalThis.fetch=originalFetch
  store?.db.close()
  if(directory)rmSync(directory,{recursive:true,force:true})
})

describe('pack routes',()=>{
  it('lets a desktop session list and download a mod, and rejects other sessions',async()=>{
    const manifest=await call('GET','/api/pack') as {mods:{name:string,sha256:string}[]}
    const mod=manifest.mods.find(item=>item.name==='MediaChat.jar')!
    const response=await call('GET','/api/pack/files/:digest',request(),{digest:mod.sha256}) as Response
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fixture jar')
    expect(response.headers.get('content-type')).toBe('application/java-archive')
    const otherSession=new Request('http://localhost/api/pack',{headers:{cookie:'mc_session='+web}})
    await problem(()=>call('GET','/api/pack',otherSession),403)
    await problem(()=>call('GET','/api/pack/files/:digest',otherSession,{digest:mod.sha256}),403)
  })

  it('does not resolve arbitrary paths as file downloads',async()=>{
    await problem(()=>call('GET','/api/pack/files/:digest',request(),{digest:'../../backend/pack.ts'}),404)
    await problem(()=>call('GET','/api/pack/files/:digest',request(),{digest:'MediaChat.jar'}),404)
  })

  it('serves and publishes the versioned server jar under the legacy name',async()=>{
    rmSync(join(store.config.mods,'MediaChat.jar'))
    const bytes=neoJar('mediachat',[],[],'version="0.5.2.1"')
    writeFileSync(join(store.config.mods,'mediachat-0.5.2.1.jar'),bytes)
    const expected={name:'MediaChat.jar',sha256:sha(bytes,'sha256')}
    const legacy=await call('GET','/api/pack') as OptionalManifest
    expect(legacy.mods.map(({name,sha256})=>({name,sha256}))).toEqual([expected])
    const standalone=await call('GET','/api/pack/mediachat') as OptionalManifest
    expect(standalone.version).toBe('0.5.2.1')
    expect(standalone.mods.map(({name,sha256})=>({name,sha256}))).toEqual([expected])
    const download=()=>call('GET','/api/pack/files/:digest',request(),{digest:expected.sha256}) as Promise<Response>
    expect(new Uint8Array(await (await download()).arrayBuffer())).toEqual(bytes)

    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    await release('0.5.2.1')
    const published=await optionalManifest()
    expect(published.mods.map(({name,sha256})=>({name,sha256}))).toEqual([expected])
    const saved=store.one<{manifest:string}>('SELECT manifest FROM pack_releases WHERE version=?','0.5.2.1')!
    expect(JSON.parse(saved.manifest)[0].path).toBe('mods/MediaChat.jar')
    expect(new Uint8Array(await (await download()).arrayBuffer())).toEqual(bytes)
  })

  it('rejects duplicate MediaChat server jars and protects versioned draft paths',async()=>{
    writeFileSync(join(store.config.mods,'mediachat-0.5.2.1.jar'),'duplicate')
    await problem(()=>call('GET','/api/pack'),503)
    await problem(()=>call('GET','/api/pack/mediachat'),503)

    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    await problem(()=>release('0.5.2.1'),503)
    await problem(()=>addItem('mods/mediachat-0.5.2.1.jar','replacement'),403)
    await problem(()=>adminJson('/api/pack/admin/item',{
      url:'https://cdn.modrinth.com/data/project/versions/version/MediaChat-0.5.2.1.jar',
    }),403)
  })

  it('keeps the protected jar when older published packs contain a versioned duplicate',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    await addItem('mods/Old.jar','other jar')
    await release('old')
    const saved=store.one<{manifest:string}>('SELECT manifest FROM pack_releases WHERE version=?','old')!
    const [media,other]=JSON.parse(saved.manifest)
    const alias={...other,path:'mods/mediachat-0.5.2.1.jar',name:'mediachat-0.5.2.1.jar',filename:'mediachat-0.5.2.1.jar'}
    store.run('UPDATE pack_releases SET manifest=? WHERE version=?',JSON.stringify([media,alias]),'old')

    expect((await optionalManifest()).mods.map(({name,sha256})=>({name,sha256}))).toEqual([
      {name:'MediaChat.jar',sha256:sha('fixture jar','sha256')},
    ])
    await problem(()=>call('GET','/api/pack/files/:digest',request(),{digest:alias.sha256}),404)
  })

  it('updates the separate MediaChat mod while the published build keeps its original files',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    await release('1.0')
    const snapshot=await optionalManifest()
    const latest=neoJar('mediachat',[],[],'version="2.0"')
    writeFileSync(join(store.config.mods,'MediaChat.jar'),latest)
    writeFileSync(join(store.config.mods,'Unpublished.jar'),'other mod')
    const path='/api/pack/mediachat'
    const manifest=await call('GET',path) as OptionalManifest
    expect(manifest.version).toBe('2.0')
    expect(manifest.mods.map(({name,sha256,version})=>({name,sha256,version}))).toEqual([
      {name:'MediaChat.jar',sha256:sha(latest,'sha256'),version:'2.0'},
    ])
    expect(await optionalManifest()).toEqual(snapshot)
    const download='/api/pack/files/:digest'
    const response=await call('GET',download,request(),{digest:manifest.mods[0].sha256}) as Response
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(latest)
    await problem(()=>call('GET',path,webRequest()),403)
    await problem(()=>call('GET',download,request(),{digest:sha('other mod','sha256')}),404)
  })

  it('changes the manifest version when a mod is added, updated, or removed',async()=>{
    const version=async()=>((await call('GET','/api/pack')) as {version:string}).version
    const initial=await version()
    const testMod=join(store.config.mods,'Versioned.jar')
    writeFileSync(testMod,'first')
    const added=await version()
    expect(added).not.toBe(initial)
    writeFileSync(testMod,'second content')
    const updated=await version()
    expect(updated).not.toBe(added)
    rmSync(testMod)
    expect(await version()).not.toBe(updated)
  })

  it('does not include non-JAR files in the manifest',async()=>{
    writeFileSync(join(store.config.mods,'notes.txt'),'not a mod')
    const manifest=await call('GET','/api/pack') as {mods:{name:string}[]}
    expect(manifest.mods.map(item=>item.name)).toEqual(['MediaChat.jar'])
  })

  it('rejects unsupported names and empty or oversized JAR files',async()=>{
    const unsupported=join(store.config.mods,'bad=name.jar')
    writeFileSync(unsupported,'bad')
    await problem(()=>call('GET','/api/pack'),503)
    rmSync(unsupported)

    const longName='a'.repeat(197)+'.jar'
    const tooLong=join(store.config.mods,longName)
    writeFileSync(tooLong,'bad')
    await problem(()=>call('GET','/api/pack'),503)
    rmSync(tooLong)

    const empty=join(store.config.mods,'empty.jar')
    writeFileSync(empty,'')
    await problem(()=>call('GET','/api/pack'),503)
    rmSync(empty)

    const oversized=join(store.config.mods,'oversized.jar')
    const fd=openSync(oversized,'w')
    try{ftruncateSync(fd,512*1024*1024+1)}finally{closeSync(fd)}
    await problem(()=>call('GET','/api/pack'),503)
  })

  it('lets only the server owner manage and publish a build snapshot',async()=>{
    await problem(()=>call('GET','/api/pack/admin',webRequest()),403)
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const form=new FormData()
    form.set('file',new File(['new mod'],'Extra.jar'))
    form.set('path','mods/Extra.jar')
    const draft=await call('POST','/api/pack/admin/item',new Request('http://localhost/api/pack/admin/item',{method:'POST',headers:{cookie:'mc_session='+web},body:form})) as {items:{path:string}[]}
    expect(draft.items.map(item=>item.path)).toContain('mods/Extra.jar')
    await call('POST','/api/pack/admin/publish',new Request('http://localhost/api/pack/admin/publish',{method:'POST',headers:{cookie:'mc_session='+web,'content-type':'application/json'},body:JSON.stringify({version:'1.0.0'})}))
    const manifest=await call('GET','/api/pack') as {version:string,mods:{name:string}[],files:unknown[]}
    expect(manifest.version).toBe('1.0.0')
    expect(manifest.mods.map(item=>item.name)).toContain('MediaChat.jar')
    expect(manifest.mods.map(item=>item.name)).toContain('Extra.jar')
    expect(manifest.files).toEqual([])
  })

  it('imports only approved files from a ZIP and keeps config separate from mods',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const archive=new Bun.Archive({
      'mods/Imported.jar':new TextEncoder().encode('jar bytes'),
      'config/example.toml':new TextEncoder().encode('safe=true'),
      'saves/world/level.dat':new TextEncoder().encode('private world'),
      'options.txt':new TextEncoder().encode('private settings')
    })
    const form=new FormData()
    form.set('file',new File([await archive.bytes()],'client.zip'))
    form.set('mode','replace')
    const result=await call('POST','/api/pack/admin/import',new Request('http://localhost/api/pack/admin/import',{method:'POST',headers:{cookie:'mc_session='+web},body:form})) as {items:{path:string,kind:string}[]}
    expect(result.items.map(item=>item.path).sort()).toEqual(['config/example.toml','mods/Imported.jar'])
    expect(result.items.find(item=>item.path.startsWith('config/'))?.kind).toBe('config')
  })

  it('imports a real deflated PKZIP with single top-level wrapper folder and data descriptors',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const zip=buildZip([
      {name:'__MACOSX/._mods',content:'junk'},
      {name:'MyPack-1.0/mods/Sodium.jar',content:'sodium jar bytes',method:8,dataDescriptor:true},
      {name:'MyPack-1.0/config/sodium.toml',content:'fps=true',method:0},
      {name:'MyPack-1.0/resourcepacks/Pack.zip',content:'rp bytes',method:8},
      {name:'MyPack-1.0/shaderpacks/Shader.zip',content:'sh bytes',method:8},
      {name:'MyPack-1.0/options.txt',content:'secret',method:8},
      {name:'MyPack-1.0/saves/world/level.dat',content:'world',method:8},
    ])
    const form=new FormData()
    form.set('file',new File([zip],'MyPack-1.0.zip'))
    form.set('mode','replace')
    const result=await call('POST','/api/pack/admin/import',ownerPost('/api/pack/admin/import',form)) as {items:{path:string,kind:string}[]}
    expect(result.items.map(item=>item.path).sort()).toEqual([
      'config/sodium.toml',
      'mods/Sodium.jar',
      'resourcepacks/Pack.zip',
      'shaderpacks/Shader.zip',
    ])
  })

  it('does not strip mods/ when it is the only folder in a real ZIP',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const zip=buildZip([
      {name:'mods/OnlyA.jar',content:'jar-a',method:8},
      {name:'mods/OnlyB.jar',content:'jar-b',method:0},
    ])
    const form=new FormData()
    form.set('file',new File([zip],'mods-only.zip'))
    form.set('mode','replace')
    const result=await call('POST','/api/pack/admin/import',ownerPost('/api/pack/admin/import',form)) as {items:{path:string}[]}
    expect(result.items.map(item=>item.path).sort()).toEqual(['mods/OnlyA.jar','mods/OnlyB.jar'])
  })

  it('enforces archive limits before decompression',async()=>{
    const bombHeader=buildZip([
      {name:'mods/big.jar',content:'tiny',method:8,fakeUncompressedSize:2*1024*1024},
    ])
    await problem(()=>readArchiveFiles(bombHeader,{
      maxArchiveBytes:1024*1024,
      maxFileBytes:512*1024,
      maxUncompressedBytes:1024*1024,
      maxEntries:10,
    }),413)

    const tooMany=buildZip([
      {name:'mods/a.jar',content:'a'},
      {name:'mods/b.jar',content:'b'},
      {name:'mods/c.jar',content:'c'},
    ])
    await problem(()=>readArchiveFiles(tooMany,{
      maxArchiveBytes:1024*1024,
      maxFileBytes:1024*1024,
      maxUncompressedBytes:1024*1024,
      maxEntries:2,
    }),413)
  })

  it('imports mrpack skipping server-only, enforcing hashes, and preferring client-overrides over overrides',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const clientBytes=new TextEncoder().encode('client-mod-jar')
    const clientUrl='https://cdn.modrinth.com/data/projC/versions/verC/client.jar'
    mockFetch(async(input:RequestInfo|URL)=>{
      const url=String(input)
      if(url===clientUrl)return new Response(clientBytes,{status:200,headers:{'content-length':String(clientBytes.byteLength)}})
      return new Response('not found',{status:404})
    })

    const mrpack=buildZip([
      {name:'PackRoot/modrinth.index.json',content:JSON.stringify({
        formatVersion:1,
        game:'minecraft',
        dependencies:{minecraft:'1.21.1',neoforge:'21.1.100'},
        files:[
          {
            path:'mods/ServerOnly.jar',
            env:{client:'unsupported',server:'required'},
            downloads:['https://cdn.modrinth.com/data/srv/versions/v1/server.jar'],
            hashes:{sha1:'0'.repeat(40),sha512:'0'.repeat(128)},
            fileSize:999,
          },
          {
            path:'mods/ClientMod.jar',
            env:{client:'required',server:'required'},
            downloads:['https://evil.example/client.jar',clientUrl],
            hashes:{sha1:sha(clientBytes,'sha1'),sha512:sha(clientBytes,'sha512')},
            fileSize:clientBytes.byteLength,
          },
        ],
      })},
      {name:'PackRoot/client-overrides/config/shared.toml',content:'from=client-overrides'},
      {name:'PackRoot/overrides/config/shared.toml',content:'from=overrides'},
      {name:'PackRoot/overrides/config/only-base.toml',content:'from=base'},
    ])
    const form=new FormData()
    form.set('file',new File([mrpack],'pack.mrpack'))
    form.set('mode','replace')
    const result=await call('POST','/api/pack/admin/import',ownerPost('/api/pack/admin/import',form)) as {
      items:{path:string,source:string,sourceUrl?:string,sha256:string,url:string}[]
    }
    expect(result.items.map(item=>item.path).sort()).toEqual([
      'config/only-base.toml',
      'config/shared.toml',
      'mods/ClientMod.jar',
    ])
    const mod=result.items.find(item=>item.path==='mods/ClientMod.jar')!
    expect(mod.source).toBe('modrinth')
    expect(mod.sourceUrl).toBe(clientUrl)

    await call('POST','/api/pack/admin/publish',ownerPost('/api/pack/admin/publish',JSON.stringify({version:'2.0.0'}),{'content-type':'application/json'}))
    const shared=result.items.find(item=>item.path==='config/shared.toml')!
    const sharedResp=await call('GET','/api/pack/files/:digest',request(),{digest:shared.sha256}) as Response
    expect(sharedResp.status).toBe(200)
    expect(await sharedResp.text()).toBe('from=client-overrides')
  })

  it('rejects mrpack entries missing mandatory hashes',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const noSha512=buildZip([{
      name:'modrinth.index.json',
      content:JSON.stringify({
        formatVersion:1,
        game:'minecraft',
        dependencies:{minecraft:'1.21.1',neoforge:'21.1.100'},
        files:[{
          path:'mods/Bad.jar',
          downloads:['https://cdn.modrinth.com/data/a/versions/b/Bad.jar'],
          hashes:{sha1:'a'.repeat(40)},
          fileSize:10,
        }],
      }),
    }])
    const f1=new FormData()
    f1.set('file',new File([noSha512],'bad1.mrpack'))
    await problem(()=>call('POST','/api/pack/admin/import',ownerPost('/api/pack/admin/import',f1)),422)

    const noSha1=buildZip([{
      name:'modrinth.index.json',
      content:JSON.stringify({
        formatVersion:1,
        game:'minecraft',
        dependencies:{minecraft:'1.21.1',neoforge:'21.1.100'},
        files:[{
          path:'mods/Bad.jar',
          downloads:['https://cdn.modrinth.com/data/a/versions/b/Bad.jar'],
          hashes:{sha512:'a'.repeat(128)},
          fileSize:10,
        }],
      }),
    }])
    const f2=new FormData()
    f2.set('file',new File([noSha1],'bad2.mrpack'))
    await problem(()=>call('POST','/api/pack/admin/import',ownerPost('/api/pack/admin/import',f2)),422)
  })

  it('checks all draft mods by SHA512, binds exact Modrinth matches, picks primary jar, clears stale updates, and preserves parallel edits',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')

    const localMatchedBytes=new TextEncoder().encode('local-matched-v1')
    const localMatchedSha512=sha(localMatchedBytes,'sha512')
    const localMatchedUrl='https://cdn.modrinth.com/data/projA/versions/verA1/alpha-1.0.jar'
    const alphaV2Sha512=sha('alpha-v2-bytes','sha512')
    const alphaV2Url='https://cdn.modrinth.com/data/projA/versions/verA2/alpha-2.0.jar'

    const mrpackBytes=new TextEncoder().encode('mrpack-current-v2')
    const mrpackSha512=sha(mrpackBytes,'sha512')
    const mrpackUrl='https://cdn.modrinth.com/data/projB/versions/verB2/beta-2.0.jar'

    const mirrorOnlyBytes=new TextEncoder().encode('custom-mirror-mod')
    const mirrorOnlySha512=sha(mirrorOnlyBytes,'sha512')

    const upload=async(path:string,bytes:Uint8Array<ArrayBuffer>)=>{
      const form=new FormData()
      form.set('file',new File([bytes],path.split('/').pop()!))
      form.set('path',path)
      return await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',form)) as {items:Array<{id:string,path:string}>}
    }

    await upload('mods/Alpha.jar',localMatchedBytes)
    await upload('mods/Beta.jar',mrpackBytes)
    await upload('mods/Custom.jar',mirrorOnlyBytes)
    await upload('mods/MediaChat.jar',new TextEncoder().encode('should-fail')).catch(()=>{})

    const stateFile=join(store.config.dir,'pack-build','state.json')
    const seeded=JSON.parse(await Bun.file(stateFile).text()) as {revision:number,items:Array<Record<string,unknown>>}
    const betaSeed=seeded.items.find(item=>item.path==='mods/Beta.jar')!
    betaSeed.source='modrinth'
    betaSeed.sourceUrl='https://cdn.modrinth.com/data/projB/versions/verB2/beta-2.0.jar'
    betaSeed.updateAvailable={versionId:'verB1',version:'1.0',sha512:'b'.repeat(128),downloadUrl:'https://cdn.modrinth.com/data/projB/versions/verB1/beta-1.0.jar'}
    const customSeed=seeded.items.find(item=>item.path==='mods/Custom.jar')!
    customSeed.updateAvailable={versionId:'stale',version:'0.9',sha512:'c'.repeat(128),downloadUrl:'https://cdn.modrinth.com/data/x/versions/y/z.jar'}
    writeFileSync(stateFile,JSON.stringify(seeded))

    const seenHashes:string[]=[]
    let parallelAdded=false
    mockFetch(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input)
      if(url==='https://api.modrinth.com/v2/version_files'){
        const body=JSON.parse(String(init?.body)) as {hashes:string[],algorithm:string}
        expect(body.algorithm).toBe('sha512')
        seenHashes.push(...body.hashes)
        return new Response(JSON.stringify({
          [localMatchedSha512]:{
            id:'verA1',
            project_id:'projA',
            version_number:'1.0.0',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            files:[{url:localMatchedUrl,filename:'alpha-1.0.jar',primary:true,hashes:{sha512:localMatchedSha512}}],
          },
          [mrpackSha512]:{
            id:'verB2',
            project_id:'projB',
            version_number:'2.0.0',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            files:[{url:mrpackUrl,filename:'beta-2.0.jar',primary:true,hashes:{sha512:mrpackSha512}}],
          },
          [mirrorOnlySha512]:{
            id:'verEvil',
            project_id:'projEvil',
            version_number:'9.9.9',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            files:[{url:'https://evil.example/fake.jar',filename:'fake.jar',primary:true,hashes:{sha512:'f'.repeat(128)}}],
          },
        }),{status:200,headers:{'content-type':'application/json'}})
      }
      if(url==='https://api.modrinth.com/v2/version_files/update'){
        if(!parallelAdded){
          parallelAdded=true
          await upload('mods/Parallel.jar',new TextEncoder().encode('added-concurrently'))
        }
        return new Response(JSON.stringify({
          [localMatchedSha512]:{
            id:'verA2',
            project_id:'projA',
            version_number:'2.0.0',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            status:'listed',
            files:[
              {url:'https://cdn.modrinth.com/data/projA/versions/verA2/alpha-2.0-sources.jar',filename:'alpha-2.0-sources.jar',primary:false,hashes:{sha512:'1'.repeat(128)}},
              {url:alphaV2Url,filename:'alpha-2.0.jar',primary:true,hashes:{sha512:alphaV2Sha512}},
            ],
          },
          [mrpackSha512]:{
            id:'verB2',
            project_id:'projB',
            version_number:'2.0.0',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            status:'listed',
            files:[{url:mrpackUrl,filename:'beta-2.0.jar',primary:true,hashes:{sha512:mrpackSha512}}],
          },
        }),{status:200,headers:{'content-type':'application/json'}})
      }
      return new Response('unexpected '+url,{status:404})
    })

    const nonOwnerId='member-user'
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',nonOwnerId,'Member','m@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash('member-token'),nonOwnerId,'web',Date.now()+60_000)
    await problem(()=>call('POST','/api/pack/admin/update/check',new Request('http://localhost/api/pack/admin/update/check',{method:'POST',headers:{cookie:'mc_session=member-token'}})),403)

    const result=await call('POST','/api/pack/admin/update/check',ownerPost('/api/pack/admin/update/check','')) as {
      revision:number
      checked:number
      updates:Array<{path:string,updateAvailable?:{versionId:string,version:string,downloadUrl:string,sha512:string}}>
    }
    expect(seenHashes.sort()).toEqual([localMatchedSha512,mirrorOnlySha512,mrpackSha512].sort())
    expect(result.checked).toBe(3)
    expect(result.updates.map(item=>item.path)).toEqual(['mods/Alpha.jar'])
    expect(result.updates[0].updateAvailable).toEqual({
      versionId:'verA2',
      version:'2.0.0',
      sha512:alphaV2Sha512,
      downloadUrl:alphaV2Url,
    })

    const draft=await call('GET','/api/pack/admin',webRequest()) as {
      items:Array<{path:string,source:string,sourceUrl?:string,modrinthUrl?:string,projectId?:string,versionId?:string,url:string,sha256:string,updateAvailable?:unknown}>
    }
    expect(draft.items.map(item=>item.path)).toContain('mods/Parallel.jar')

    const alpha=draft.items.find(item=>item.path==='mods/Alpha.jar')!
    expect(alpha.source).toBe('modrinth')
    expect(alpha.projectId).toBe('projA')
    expect(alpha.versionId).toBe('verA1')
    expect(alpha.sourceUrl).toBe(localMatchedUrl)
    expect(alpha.modrinthUrl).toBe(localMatchedUrl)
    expect(alpha.url).toBe('/api/pack/files/'+alpha.sha256)

    const beta=draft.items.find(item=>item.path==='mods/Beta.jar')!
    expect(beta.projectId).toBe('projB')
    expect(beta.versionId).toBe('verB2')
    expect(beta.updateAvailable).toBeUndefined()

    const custom=draft.items.find(item=>item.path==='mods/Custom.jar')!
    expect(custom.source).toBe('upload')
    expect(custom.projectId).toBeUndefined()
    expect(custom.url).toBe('/api/pack/files/'+custom.sha256)
    expect(custom.updateAvailable).toBeUndefined()
  })

  it('returns 409 when updating an item that changed during download',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const v1=new TextEncoder().encode('v1-mod')
    const v2=new TextEncoder().encode('v2-mod')
    const form=new FormData()
    form.set('file',new File([v1],'Mod.jar'))
    form.set('path','mods/Mod.jar')
    const draft=await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',form)) as {items:Array<{id:string}>}
    const id=draft.items[0].id
    const stateFile=join(store.config.dir,'pack-build','state.json')
    const seeded=JSON.parse(await Bun.file(stateFile).text()) as {items:Array<Record<string,unknown>>}
    seeded.items[0].updateAvailable={
      versionId:'v2',
      version:'2.0',
      sha512:sha(v2,'sha512'),
      downloadUrl:'https://cdn.modrinth.com/data/p/versions/v2/Mod.jar',
    }
    writeFileSync(stateFile,JSON.stringify(seeded))

    mockFetch(async input=>{
      if(String(input)!=='https://cdn.modrinth.com/data/p/versions/v2/Mod.jar')return new Response('{}')
      const repl=new FormData()
      repl.set('file',new File(['replaced-mod'],'Mod.jar'))
      repl.set('path','mods/Mod.jar')
      await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',repl))
      return new Response(v2,{status:200})
    })

    await problem(()=>call('POST','/api/pack/admin/item/:id/update',ownerPost('/api/pack/admin/item/'+id+'/update',''),{id}),409)
  })

  it('updates an item cleanly when unchanged during download and clears updateAvailable',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const v1=new TextEncoder().encode('v1-mod-clean')
    const v2=new TextEncoder().encode('v2-mod-clean')
    const v2Url='https://cdn.modrinth.com/data/p/versions/v2/Mod.jar'
    const form=new FormData()
    form.set('file',new File([v1],'Mod.jar'))
    form.set('path','mods/Mod.jar')
    const draft=await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',form)) as OptionalDraft
    const id=draft.items[0].id
    const group={id:crypto.randomUUID(),name:'Extras',modIds:[id]}
    await setGroups(draft.revision,[group])
    const stateFile=join(store.config.dir,'pack-build','state.json')
    const seeded=JSON.parse(await Bun.file(stateFile).text()) as {items:Array<Record<string,unknown>>}
    seeded.items[0].projectId='p'
    seeded.items[0].updateAvailable={versionId:'v2',version:'2.0',sha512:sha(v2,'sha512'),downloadUrl:v2Url}
    writeFileSync(stateFile,JSON.stringify(seeded))

    mockFetch(async()=>new Response(v2,{status:200,headers:{'content-length':String(v2.byteLength)}}))
    const updated=await call('POST','/api/pack/admin/item/:id/update',ownerPost('/api/pack/admin/item/'+id+'/update',''),{id}) as {
      items:Array<{id:string,sha512:string,versionId?:string,sourceUrl?:string,updateAvailable?:unknown}>
      optionalGroups:OptionalGroup[]
    }
    const item=updated.items.find(entry=>entry.id===id)!
    expect(item.sha512).toBe(sha(v2,'sha512'))
    expect(item.versionId).toBe('v2')
    expect(item.sourceUrl).toBe(v2Url)
    expect(item.updateAvailable).toBeUndefined()
    expect(updated.optionalGroups).toEqual([group])
  })

  it('serves all published file kinds from the mirror with proper content types and Range support',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const fixtures=[
      {path:'mods/Extra.jar',content:'extra-jar-data',mime:'application/java-archive'},
      {path:'config/sub/settings.toml',content:'enabled=true',mime:'application/octet-stream'},
      {path:'resourcepacks/MyPack.zip',content:'resource-zip',mime:'application/zip'},
      {path:'shaderpacks/MyShader.zip',content:'shader-zip',mime:'application/zip'},
    ]
    for(const fix of fixtures){
      const form=new FormData()
      form.set('file',new File([fix.content],fix.path.split('/').pop()!))
      form.set('path',fix.path)
      await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',form))
    }
    await call('POST','/api/pack/admin/publish',ownerPost('/api/pack/admin/publish',JSON.stringify({version:'3.0.0'}),{'content-type':'application/json'}))

    const unpubForm=new FormData()
    unpubForm.set('file',new File(['draft-only'],'Draft.toml'))
    unpubForm.set('path','config/Draft.toml')
    const afterDraft=await call('POST','/api/pack/admin/item',ownerPost('/api/pack/admin/item',unpubForm)) as {items:Array<{path:string,sha256:string}>}
    const draftSha=afterDraft.items.find(item=>item.path==='config/Draft.toml')!.sha256
    await problem(()=>call('GET','/api/pack/files/:digest',request(),{digest:draftSha}),404)

    const manifest=await call('GET','/api/pack') as {
      version:string
      mods:Array<{name:string,sha256:string,url:string}>
      files:Array<{path:string,name:string,kind:string,sha256:string,url:string}>
    }
    expect(manifest.version).toBe('3.0.0')
    expect(manifest.mods.some(mod=>mod.name==='MediaChat.jar')).toBe(true)

    for(const fix of fixtures){
      const entry=fix.path.startsWith('mods/')
        ?manifest.mods.find(item=>item.name==='Extra.jar')!
        :manifest.files.find(item=>item.path===fix.path)!
      expect(entry.url).toBe('/api/pack/files/'+entry.sha256)
      const response=await call('GET','/api/pack/files/:digest',request(),{digest:entry.sha256}) as Response
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe(fix.mime)
      expect(await response.text()).toBe(fix.content)

      const rangeReq=new Request('http://localhost/api/pack/files/'+entry.sha256,{
        headers:{authorization:'Bearer '+desktop,range:'bytes=0-3'},
      })
      const partial=await call('GET','/api/pack/files/:digest',rangeReq,{digest:entry.sha256}) as Response
      expect(partial.status).toBe(206)
      expect(await partial.text()).toBe(fix.content.slice(0,4))
    }
  })

  it('filters Modrinth search results to compatible 1.21.1 neoforge primary jars',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const validSha=sha('primary-jar','sha512')
    const validUrl='https://cdn.modrinth.com/data/p1/versions/vNew/mod-2.0.jar'
    mockFetch(async(input:RequestInfo|URL)=>{
      const url=String(input)
      if(url.startsWith('https://api.modrinth.com/v2/search?')){
        return new Response(JSON.stringify({hits:[{project_id:'p1',title:'Test Mod',description:'desc',icon_url:null,downloads:10}]}),{status:200})
      }
      if(url.startsWith('https://api.modrinth.com/v2/project/p1/version?')){
        return new Response(JSON.stringify([
          {
            id:'vFabric',
            version_number:'9.0',
            date_published:'2026-01-01T00:00:00Z',
            game_versions:['1.21.1'],
            loaders:['fabric'],
            status:'listed',
            files:[{url:'https://cdn.modrinth.com/data/p1/versions/vFabric/mod.jar',filename:'mod.jar',primary:true,hashes:{sha512:sha('f','sha512')}}],
          },
          {
            id:'vArchived',
            version_number:'8.0',
            date_published:'2025-12-01T00:00:00Z',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            status:'archived',
            files:[{url:'https://cdn.modrinth.com/data/p1/versions/vArchived/mod.jar',filename:'mod.jar',primary:true,hashes:{sha512:sha('a','sha512')}}],
          },
          {
            id:'vNew',
            version_number:'2.0',
            date_published:'2025-11-01T00:00:00Z',
            game_versions:['1.21.1'],
            loaders:['neoforge'],
            status:'listed',
            files:[
              {url:'https://cdn.modrinth.com/data/p1/versions/vNew/mod-2.0-sources.jar',filename:'mod-2.0-sources.jar',primary:false,hashes:{sha512:sha('src','sha512')}},
              {url:validUrl,filename:'mod-2.0.jar',primary:true,hashes:{sha512:validSha}},
            ],
          },
        ]),{status:200})
      }
      return new Response('unexpected',{status:404})
    })

    const search=await call('GET','/api/pack/admin/search',new Request('http://localhost/api/pack/admin/search?q=test',{headers:{cookie:'mc_session='+web}})) as {
      hits:Array<{projectId:string,versions:Array<{versionId:string,version:string,sha512:string,downloadUrl:string}>}>
    }
    expect(search.hits[0].versions).toEqual([{versionId:'vNew',version:'2.0',sha512:validSha,downloadUrl:validUrl}])
  })

  it('serves Modrinth search icons as same-origin PNGs through the server',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const iconUrl='https://cdn.modrinth.com/data/p1/icon.webp'
    const image=await sharp({create:{width:128,height:64,channels:3,background:'#369eca'}}).webp().toBuffer()
    const headers={cookie:'mc_session='+web}
    const endpoint='/api/pack/admin/modrinth-icon'
    const iconRequest=(url:string)=>new Request('http://localhost'+endpoint+'?'+new URLSearchParams({url}),{headers})
    mockFetch(async input=>{
      expect(String(input)).toBe(iconUrl)
      return new Response(new Uint8Array(image),{headers:{'Content-Type':'image/webp'}})
    })

    await problem(()=>call('GET',endpoint,iconRequest('https://example.com/data/p1/icon.webp')),404)
    const response=await call('GET',endpoint,iconRequest(iconUrl)) as Response
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({width:64,height:32,format:'png'})
  })
})

describe('optional pack mods',()=>{
  it('validates group edits and keeps membership live through draft changes',async()=>{
    const group={id:crypto.randomUUID(),name:'Performance',modIds:[] as string[]}
    await problem(()=>setGroups(0,[group]),403)
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    const initial=await call('GET','/api/pack/admin',webRequest()) as OptionalDraft
    expect(initial.optionalGroups).toEqual([])
    expect(await optionalManifest()).toMatchObject({files:[],optionalGroups:[]})
    const upload=await addItem('mods/Visual.jar','jar')
    const draft=await addItem('config/Visual.toml','enabled=true')
    group.modIds=[upload.items[0].id]

    await problem(()=>setGroups(draft.revision,[{...group,id:'bad'}]),400)
    await problem(()=>setGroups(draft.revision,[group,{...group,id:group.id.toUpperCase(),name:'Other',modIds:[]}]),400)
    await problem(()=>setGroups(draft.revision,[group,{id:crypto.randomUUID(),name:' performance ',modIds:[]}]),400)
    await problem(()=>setGroups(draft.revision,[group,{...group,id:crypto.randomUUID(),name:'Other'}]),400)
    await problem(()=>setGroups(draft.revision,[{...group,modIds:[draft.items[1].id]}]),400)
    await problem(()=>setGroups(draft.revision,[{...group,modIds:[crypto.randomUUID()]}]),400)
    const saved=await setGroups(draft.revision,[group])
    expect(saved.optionalGroups).toEqual([group])
    expect(saved.revision).toBe(draft.revision+1)
    await problem(()=>setGroups(draft.revision,[]),409)

    const changed=await addItem('mods/visual.jar','replacement')
    const replacedId=changed.items.find(item=>item.path==='mods/visual.jar')!.id
    expect(replacedId).toBe(group.modIds[0])
    expect(changed.optionalGroups[0].modIds).toEqual([replacedId])
    const deletePath='/api/pack/admin/item/'+replacedId
    const deleted=await call('DELETE','/api/pack/admin/item/:id',new Request('http://localhost'+deletePath,{
      method:'DELETE',headers:{cookie:'mc_session='+web},
    }),{id:replacedId}) as OptionalDraft
    expect(deleted.optionalGroups).toEqual([{...group,modIds:[]}])
    const again=await addItem('mods/visual.jar','draft jar')
    const againId=again.items.find(item=>item.path==='mods/visual.jar')!.id
    await setGroups(again.revision,[{...group,modIds:[againId]}])
    const form=new FormData()
    form.set('file',new File([buildZip([{name:'mods/visual.jar',content:'imported'}])],'pack.zip'))
    form.set('mode','replace')
    const imported=await call('POST','/api/pack/admin/import',ownerPost('/api/pack/admin/import',form)) as OptionalDraft
    expect(imported.optionalGroups).toEqual([{...group,modIds:[]}])
    await release('no-assigned-groups')
    expect((await optionalManifest()).mods.map(item=>item.name)).toEqual(['MediaChat.jar','visual.jar'])
  })

  it('publishes direct dependencies across and within groups, and rolls back frozen metadata',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    await addItem('mods/Old.jar','legacy arbitrary content')
    await release('legacy')
    expect((await optionalManifest()).optionalGroups).toEqual([])
    const oldDraft=await call('GET','/api/pack/admin',webRequest()) as OptionalDraft
    const oldId=oldDraft.items[0].id
    await call('DELETE','/api/pack/admin/item/:id',new Request('http://localhost/api/pack/admin/item/'+oldId,{
      method:'DELETE',headers:{cookie:'mc_session='+web},
    }),{id:oldId})

    writeFileSync(join(store.config.mods,'MediaChat.jar'),neoJar('mediachat',[{id:'minecraft'}]))
    const largeDirectory=Array.from({length:2200},(_,i)=>({name:'data/library/resource-'+i+'.txt',content:'data',method:0 as const}))
    await addItem('mods/Base.jar',neoJar('base_mod',[{id:'neoforge'},{id:'mediachat'}],largeDirectory))
    const logo=await sharp({create:{width:96,height:32,channels:4,background:'#369eca'}}).png().toBuffer()
    const feature=neoJar('feature_mod',[
      {id:'base_mod',side:'BOTH'},{id:'server_mod',side:'SERVER'},{id:'maybe_mod',type:'optional'},
      {id:'nested_mod',side:'CLIENT'},{id:'visual_dep',side:'CLIENT'},
    ],[
      {name:'META-INF/MANIFEST.MF',content:'Manifest-Version: 1.0\r\nImplementation-Version: 4.2.1\r\n\r\n'},
      {name:'assets/feature/logo.png',content:logo},
    ],'displayName="Fancy Visuals"\nversion="${file.jarVersion}"\nlogoFile="assets/feature/logo.png"')
    mockFetch(async()=>new Response(feature as Uint8Array<ArrayBuffer>))
    await adminJson('/api/pack/admin/item',{
      path:'mods/Feature.jar',url:'https://cdn.modrinth.com/data/FancyV1/versions/V421/Feature.jar',sha512:sha(feature,'sha512'),
      iconUrl:'https://cdn.modrinth.com/data/FancyV1/invalid.png',
    })
    await addItem('mods/Support.jar',neoJar('support_mod',[],jarJar('META-INF/jarjar/dep.jar',
      neoJar('nested_mod',[{id:'feature_mod'}]),
    ),'displayName="Support Library"\nversion="1.7"\nlogoFile="../logo.png"'))
    await addItem('mods/Visual.jar',neoJar('visual_dep',[{id:'feature_mod'}]))
    const draft=await addItem('config/Example.toml','enabled=true')
    const id=(path:string)=>draft.items.find(item=>item.path===path)!.id
    const featureId=id('mods/Feature.jar'),supportId=id('mods/Support.jar'),visualId=id('mods/Visual.jar')
    const featureGroup={id:crypto.randomUUID(),name:'Visuals',modIds:[featureId,visualId]}
    const supportGroup={id:crypto.randomUUID(),name:'Support',modIds:[supportId]}
    const emptyGroup={id:crypto.randomUUID(),name:'Empty',modIds:[]}
    await setGroups(draft.revision,[featureGroup,supportGroup,emptyGroup])
    await release('optional-first')
    const first=await optionalManifest()
    expect(first.mods.map(item=>item.name)).toEqual(['MediaChat.jar','Base.jar'])
    expect(first.files.map(item=>item.path)).toEqual(['config/Example.toml'])
    expect(first.optionalGroups.map(group=>[group.id,group.name])).toEqual([[featureGroup.id,'Visuals'],[supportGroup.id,'Support']])
    expect(first.optionalGroups.flatMap(group=>group.mods.map(item=>[item.id,item.requires]))).toEqual([
      [featureId,[supportId,visualId]],[visualId,[featureId]],[supportId,[featureId]],
    ])
    const legacy=await call('GET','/api/pack') as Omit<OptionalManifest,'optionalGroups'>
    expect(Object.keys(legacy).sort()).toEqual(['files','mods','version'])
    expect(legacy.mods.map(item=>item.name)).toEqual(['MediaChat.jar','Base.jar','Feature.jar','Support.jar','Visual.jar'])
    expect(legacy.mods.every(item=>!('optionalGroup' in item)&&!('requires' in item))).toBe(true)
    const optionalItem=first.optionalGroups[0].mods[0]
    expect(optionalItem).toMatchObject({name:'Feature.jar',title:'Fancy Visuals',version:'4.2.1',
      iconUrl:'/api/pack/icons/'+optionalItem.sha256,modrinthProjectId:'FancyV1'})
    expect(legacy.mods.find(item=>item.id===featureId)?.title).toBeUndefined()
    const optionalIcon=await call('GET','/api/pack/icons/:digest',request(),{digest:optionalItem.sha256}) as Response
    expect(optionalIcon.headers.get('content-type')).toBe('image/png')
    const adminIcon=await call('GET','/api/pack/admin/icons/:digest',webRequest(),{digest:optionalItem.sha256}) as Response
    expect(adminIcon.headers.get('content-type')).toBe('image/png')
    const iconMeta=await sharp(Buffer.from(await optionalIcon.arrayBuffer())).metadata()
    expect(iconMeta.width).toBe(64)
    await problem(()=>call('GET','/api/pack/icons/:digest',webRequest(),{digest:optionalItem.sha256}),403)
    const support=first.optionalGroups[1].mods[0]
    expect(support).toMatchObject({title:'Support Library',version:'1.7'})
    expect(support.iconUrl).toBeUndefined()
    await problem(()=>call('GET','/api/pack/icons/:digest',request(),{digest:support.sha256}),404)
    const response=await call('GET','/api/pack/files/:digest',request(),{digest:optionalItem.sha256}) as Response
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(feature)
    const stored=JSON.parse(store.one<{manifest:string}>('SELECT manifest FROM pack_releases WHERE version=?','optional-first')!.manifest) as ManifestMod[]
    expect(Array.isArray(stored)).toBe(true)
    expect(stored.find((item:ManifestMod)=>item.id===featureId)).toMatchObject({
      optionalGroup:{id:featureGroup.id,name:'Visuals'},requires:[supportId,visualId],
    })

    const current=await call('GET','/api/pack/admin',webRequest()) as OptionalDraft
    await setGroups(current.revision,[{...featureGroup,name:'Renamed'},supportGroup])
    await release('optional-renamed')
    expect((await optionalManifest()).optionalGroups[0].name).toBe('Renamed')
    const rollback=await adminJson('/api/pack/admin/rollback',{version:'optional-first'}) as OptionalDraft
    expect(rollback.optionalGroups[0].name).toBe('Renamed')
    expect(await optionalManifest()).toEqual(first)
    await adminJson('/api/pack/admin/rollback',{version:'legacy'})
    const restored=await optionalManifest()
    expect(restored.optionalGroups).toEqual([])
    expect(restored.mods.map(item=>item.name)).toEqual(['MediaChat.jar','Old.jar'])
    await problem(()=>call('GET','/api/pack/files/:digest',request(),{digest:optionalItem.sha256}),404)
    await problem(()=>call('GET','/api/pack/icons/:digest',request(),{digest:optionalItem.sha256}),404)
    stored.find(item=>item.id===featureId)!.requires=[crypto.randomUUID()]
    store.run('UPDATE pack_releases SET manifest=? WHERE version=?',JSON.stringify(stored),'optional-first')
    await problem(()=>adminJson('/api/pack/admin/rollback',{version:'optional-first'}),503)
    expect((await optionalManifest()).version).toBe('legacy')
  })

  it('blocks required-to-optional links, missing client dependencies, and unreadable metadata',async()=>{
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','web-user')
    writeFileSync(join(store.config.mods,'MediaChat.jar'),neoJar('mediachat'))
    await addItem('mods/Base.jar',neoJar('base_mod',[{id:'opt_mod',side:'CLIENT'}]))
    let draft=await addItem('mods/Opt.jar',neoJar('opt_mod',[{id:'missing_lib'}]))
    const id=crypto.randomUUID()
    await setGroups(draft.revision,[{id,name:'Extras',modIds:[draft.items[1].id]}])
    await problem(()=>release('invalid'),422,'mods/Base.jar (мод base_mod) требует opt_mod')
    await addItem('mods/Base.jar',neoJar('base_mod'))
    await problem(()=>release('invalid'),422,'mods/Opt.jar (мод opt_mod) требует missing_lib')
    await addItem('mods/Opt.jar',neoJar('opt_mod',[],jarJar('META-INF/jarjar/missing.jar')))
    await problem(()=>release('invalid'),422,'META-INF/jarjar/missing.jar')
    await addItem('mods/Opt.jar',buildZip([{name:'META-INF/neoforge.mods.toml',content:'[[mods]]\nmodId=',method:0}]))
    await problem(()=>release('invalid'),422,'mods/Opt.jar')
    const inflated='[[mods]]\nmodId="opt_mod"\n#'+'.'.repeat(1024**2)
    await addItem('mods/Opt.jar',buildZip([{name:'META-INF/neoforge.mods.toml',content:inflated,fakeUncompressedSize:256}]))
    await problem(()=>release('invalid'),422,'mods/Opt.jar')
    draft=await addItem('mods/Opt.jar',neoJar('opt_mod'))
    await addItem('mods/BrokenBase.jar','bad zip')
    await problem(()=>release('invalid'),422,'mods/BrokenBase.jar')
    expect(draft.optionalGroups[0].modIds).toEqual([draft.items.find(item=>item.path==='mods/Opt.jar')!.id])
    expect(store.one<{total:number}>('SELECT count(*) AS total FROM pack_releases')!.total).toBe(0)
  })
})
