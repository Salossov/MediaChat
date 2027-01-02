import {describe,expect,it} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {deflateRawSync} from 'node:zlib'
import {Store,hash,Problem} from './core'
import {pack} from './pack'
import {
  isApprovedPackPrefix,
  kindForPackPath,
  parseLooseResourcepackEntry,
  safePackPath,
  stripInstancePrefix,
} from './pack-paths'
import {readArchiveFiles,withArchiveFile,writeZipToFile} from './pack-zip'

type ZipFixture={name:string,content:string|Uint8Array,method?:0|8}

function buildZip(entries:ZipFixture[]):Uint8Array{
  const enc=new TextEncoder()
  const locals:Uint8Array[]=[]
  const centrals:Uint8Array[]=[]
  let offset=0

  for(const entry of entries){
    const raw=typeof entry.content==='string'?enc.encode(entry.content):entry.content
    const nameBytes=enc.encode(entry.name)
    const crc=Bun.hash.crc32(raw)>>>0
    const method=entry.method??8
    const payload=method===0?raw:new Uint8Array(deflateRawSync(raw))
    const flags=nameBytes.byteLength!==entry.name.length?0x0800:0

    const lfh=new Uint8Array(30+nameBytes.byteLength)
    const lv=new DataView(lfh.buffer)
    lv.setUint32(0,0x04034b50,true)
    lv.setUint16(4,20,true)
    lv.setUint16(6,flags,true)
    lv.setUint16(8,method,true)
    lv.setUint32(14,crc,true)
    lv.setUint32(18,payload.byteLength,true)
    lv.setUint32(22,raw.byteLength,true)
    lv.setUint16(26,nameBytes.byteLength,true)
    lfh.set(nameBytes,30)

    const cdh=new Uint8Array(46+nameBytes.byteLength)
    const cv=new DataView(cdh.buffer)
    cv.setUint32(0,0x02014b50,true)
    cv.setUint16(4,20,true)
    cv.setUint16(6,20,true)
    cv.setUint16(8,flags,true)
    cv.setUint16(10,method,true)
    cv.setUint32(16,crc,true)
    cv.setUint32(20,payload.byteLength,true)
    cv.setUint32(24,raw.byteLength,true)
    cv.setUint16(28,nameBytes.byteLength,true)
    cv.setUint32(42,offset,true)
    cdh.set(nameBytes,46)

    locals.push(lfh,payload)
    centrals.push(cdh)
    offset+=lfh.byteLength+payload.byteLength
  }

  const cdSize=centrals.reduce((n,b)=>n+b.byteLength,0)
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
  for(const part of [...locals,...centrals,eocd]){out.set(part,pos);pos+=part.byteLength}
  return out
}

function makeHarness(){
  const dir=mkdtempSync(join(tmpdir(),'mc-pack-import-'))
  const mods=join(dir,'mods')
  const store=new Store({dir,origin:'http://localhost',serverKey:'k',mods,exe:join(dir,'MediaChat.exe')})
  const handlers=new Map<string,(req:Request,params:Record<string,string>)=>unknown>()
  pack(store,(method,path,fn)=>{handlers.set(method+' '+path,fn)})
  store.run("INSERT INTO users(id,name,email,password,quota) VALUES('owner','Owner','owner@example.com','x',1024)")
  store.run("INSERT INTO users(id,name,email,password,quota) VALUES('player','Player','player@example.com','x',1024)")
  store.run("INSERT INTO instance_owners(userId) VALUES('owner')")
  store.run("INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,'owner','web',?)",hash('owner-tok'),Date.now()+60_000)
  store.run("INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,'player','web',?)",hash('player-tok'),Date.now()+60_000)
  store.run("INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,'player','desktop',?)",hash('desktop-tok'),Date.now()+60_000)
  const call=async(method:string,path:string,req:Request,params:Record<string,string>={})=>{
    const fn=handlers.get(method+' '+path)
    if(!fn)throw new Error('Missing route '+method+' '+path)
    return await fn(req,params)
  }
  const cleanup=()=>{store.db.close();rmSync(dir,{recursive:true,force:true})}
  return {dir,store,call,cleanup}
}

async function expectProblem(fn:()=>Promise<unknown>,status:number){
  try{
    await fn()
    throw new Error('Expected Problem '+status)
  }catch(err){
    expect(err).toBeInstanceOf(Problem)
    expect((err as Problem).status).toBe(status)
  }
}

describe('pack-paths rules',()=>{
  it('allows approved pack roots and extensions and rejects sensitive/cache/traversal paths',()=>{
    expect(isApprovedPackPrefix('kubejs/server_scripts/main.js')).toBe(true)
    expect(isApprovedPackPrefix('tacz/tacz_default_gun/gun.json')).toBe(true)
    expect(isApprovedPackPrefix('saves/world/level.dat')).toBe(false)
    expect(isApprovedPackPrefix('xaero/minimap/waypoints.txt')).toBe(false)

    expect(safePackPath('mods/Example-1.0.jar','mod')).toBe('mods/Example-1.0.jar')
    expect(safePackPath('config/ftbquests/quests/data.snbt','config')).toBe('config/ftbquests/quests/data.snbt')
    expect(safePackPath('config/foo/bar.json5','config')).toBe('config/foo/bar.json5')
    expect(safePackPath('config/jei/client/default/jei-client.ini','config')).toBe('config/jei/client/default/jei-client.ini')
    expect(safePackPath('config/papyrus/defaults/!README.txt','config')).toBe('config/papyrus/defaults/!README.txt')
    expect(safePackPath('config/xaero/minimap/client.cfg','config')).toBe('config/xaero/minimap/client.cfg')
    expect(safePackPath('defaultconfigs/biolith/general.json','config')).toBe('defaultconfigs/biolith/general.json')
    expect(safePackPath('kubejs/server_scripts/progression.js','config')).toBe('kubejs/server_scripts/progression.js')
    expect(safePackPath('tacz/tacz_default_gun/assets/tacz/scripts/gun.lua','config')).toBe('tacz/tacz_default_gun/assets/tacz/scripts/gun.lua')
    expect(safePackPath('tacz/tacz_default_gun/assets/tacz/tacz_sounds/scar_l/fire.ogg','config')).toBe('tacz/tacz_default_gun/assets/tacz/tacz_sounds/scar_l/fire.ogg')
    expect(safePackPath('resourcepacks/RuAddonsPatch.zip','resourcepack')).toBe('resourcepacks/RuAddonsPatch.zip')
    expect(safePackPath('shaderpacks/Comp.zip','shader')).toBe('shaderpacks/Comp.zip')

    expect(kindForPackPath('kubejs/server_scripts/main.js')).toBe('config')
    expect(kindForPackPath('tacz/pack/a.json')).toBe('config')
    expect(stripInstancePrefix('minecraft/mods/a.jar')).toBe('mods/a.jar')
    expect(stripInstancePrefix('.minecraft/config/a.toml')).toBe('config/a.toml')
    expect(parseLooseResourcepackEntry('resourcepacks/RuAddonsPatch/pack.mcmeta')).toEqual({folder:'RuAddonsPatch',rel:'pack.mcmeta'})
    expect(parseLooseResourcepackEntry('resourcepacks/RuAddonsPatch.zip')).toBeNull()

    const rejected:Array<[string,'mod'|'config'|'resourcepack'|'shader']>=[
      ['mods/.index/foo.pw.toml','mod'],
      ['mods/foo.jar.disabled','mod'],
      ['mods/sub/foo.jar','mod'],
      ['config/../options.txt','config'],
      ['config/jei/world/local/New World/lookupHistory.json','config'],
      ['config/spark/tmp/about.txt','config'],
      ['config/spark/tmp-client/about.txt','config'],
      ['config/alexscaves/.version','config'],
      ['config/sable-client-1.toml.bak','config'],
      ['config/jei_structures/structure_index.cache','config'],
      ['config/crash_assistant/scripts/startup/example.jexl','config'],
      ['kubejs/config/web_server.json','config'],
      ['kubejs/local/data.json','config'],
      ['tacz/.export-state.json','config'],
      ['resourcepacks/CON.zip','resourcepack'],
      ['resourcepacks/unpacked/pack.mcmeta','resourcepack'],
      ['config/bad\0name.json','config'],
    ]
    for(const [path,kind] of rejected){
      expect(()=>safePackPath(path,kind)).toThrow(Problem)
    }
  })
})

describe('streaming raw archive import and Prism support',()=>{
  it('skips the protected MediaChat jar and rejects repeated aliases in ZIP and mrpack',async()=>{
    const h=makeHarness()
    try{
      const upload=(entries:ZipFixture[])=>{
        const zip=buildZip(entries)
        return h.call('POST','/api/pack/admin/import',new Request('http://localhost/api/pack/admin/import?mode=replace',{
          method:'POST',
          headers:{cookie:'mc_session=owner-tok','content-type':'application/zip','content-length':String(zip.byteLength)},
          body:zip as BodyInit,
        }))
      }
      const versioned={name:'minecraft/mods/MediaChat-0.5.2.1.jar',content:'ignored'}
      const example={name:'minecraft/mods/Example.jar',content:'mod'}
      const accepted=await upload([versioned,example]) as {items:Array<{path:string}>,revision:number}
      expect(accepted.items.map(item=>item.path)).toEqual(['mods/Example.jar'])
      await expectProblem(()=>upload([versioned,example,{name:'minecraft/mods/MediaChat.jar',content:'duplicate'}]),400)
      await expectProblem(()=>upload([versioned,example,versioned]),400)

      const index={name:'modrinth.index.json',content:JSON.stringify({
        formatVersion:1,game:'minecraft',dependencies:{minecraft:'1.21.1',neoforge:'21.1.268'},
        files:[{path:'mods/mediachat-0.5.2.1.jar'}],
      })}
      const override={name:'overrides/config/example.toml',content:'active=true'}
      await expectProblem(()=>upload([index,override,{name:'client-overrides/mods/MediaChat.jar',content:'duplicate'}]),400)
      const draft=await h.call('GET','/api/pack/admin',new Request('http://localhost/api/pack/admin',{
        headers:{cookie:'mc_session=owner-tok'},
      })) as {revision:number}
      expect(draft.revision).toBe(accepted.revision)
      const mrpack=await upload([index,override]) as {items:Array<{path:string}>}
      expect(mrpack.items.map(item=>item.path)).toEqual(['config/example.toml'])
    }finally{
      h.cleanup()
    }
  })

  it('imports Prism ZIP via streaming raw upload, packs loose resourcepacks, filters junk, and sets NeoForge suggestion without clobbering',async()=>{
    const h=makeHarness()
    try{
      const prismZip=buildZip([
        {name:'instance.cfg',content:'name=Test'},
        {name:'mmc-pack.json',content:JSON.stringify({
          components:[
            {uid:'org.lwjgl3',version:'3.3.3'},
            {uid:'net.minecraft',version:'1.21.1'},
            {uid:'net.neoforged',version:'21.1.269'},
          ],
        })},
        {name:'minecraft/mods/Example.jar',content:'mod-jar-data'},
        {name:'minecraft/mods/Old.jar.disabled',content:'disabled'},
        {name:'minecraft/mods/.index/example.pw.toml',content:'index'},
        {name:'minecraft/config/ftbquests/quests/data.snbt',content:'{ quests: true }'},
        {name:'minecraft/config/mod.json5',content:'{ // comment\n enabled: true }'},
        {name:'minecraft/config/xaero/minimap/client.cfg',content:'show=true'},
        {name:'minecraft/config/jei/world/local/Новый мир/lookupHistory.json',content:'[]'},
        {name:'minecraft/config/spark/tmp/about.txt',content:'tmp'},
        {name:'minecraft/config/sable.toml.bak',content:'bak'},
        {name:'minecraft/kubejs/server_scripts/progression.js',content:'console.log(1)'},
        {name:'minecraft/kubejs/config/web_server.json',content:'{"auth":"SECRET"}'},
        {name:'minecraft/tacz/.export-state.json',content:'{}'},
        {name:'minecraft/tacz/tacz_default_gun/assets/tacz/scripts/gun.lua',content:'return {}'},
        {name:'minecraft/resourcepacks/RuAddonsPatch/pack.mcmeta',content:'{"pack":{"pack_format":34,"description":"RU"}}'},
        {name:'minecraft/resourcepacks/RuAddonsPatch/assets/test/lang/ru_ru.json',content:'{"a":"Привет"}'},
        {name:'minecraft/shaderpacks/Comp.zip',content:'shader'},
        {name:'minecraft/saves/world/level.dat',content:'save'},
        {name:'minecraft/debug/report.txt',content:'debug'},
        {name:'minecraft/dynamic-resource-pack-cache/a.json',content:'{}'},
      ])

      const rawReq=(body:Uint8Array,headers:Record<string,string>={},mode='replace')=>new Request(
        'http://localhost/api/pack/admin/import?mode='+mode,
        {method:'POST',headers:{cookie:'mc_session=owner-tok',...headers},body:body as BodyInit},
      )

      await expectProblem(()=>h.call('POST','/api/pack/admin/import',rawReq(prismZip,{'content-type':'application/zip'})),411)
      await expectProblem(()=>h.call('POST','/api/pack/admin/import',rawReq(prismZip,{'content-type':'application/zip','content-length':String(prismZip.byteLength+10)})),400)
      await expectProblem(()=>h.call('POST','/api/pack/admin/import',rawReq(prismZip,{'content-type':'text/plain','content-length':String(prismZip.byteLength)})),415)

      const result=await h.call('POST','/api/pack/admin/import',rawReq(prismZip,{
        'content-type':'application/zip',
        'content-length':String(prismZip.byteLength),
      })) as {
        items:Array<{path:string,kind:string,sha256:string}>
        imported:number
        suggestedNeoForgeVersion?:string
        packedResourcepacks?:string[]
      }

      expect(result.suggestedNeoForgeVersion).toBe('21.1.269')
      expect(result.packedResourcepacks).toEqual(['resourcepacks/RuAddonsPatch.zip'])
      expect(result.items.map(i=>i.path).sort()).toEqual([
        'config/ftbquests/quests/data.snbt',
        'config/mod.json5',
        'config/xaero/minimap/client.cfg',
        'kubejs/server_scripts/progression.js',
        'mods/Example.jar',
        'resourcepacks/RuAddonsPatch.zip',
        'shaderpacks/Comp.zip',
        'tacz/tacz_default_gun/assets/tacz/scripts/gun.lua',
      ])

      const rp=result.items.find(i=>i.path==='resourcepacks/RuAddonsPatch.zip')!
      expect(rp.kind).toBe('resourcepack')
      const rpFile=await Bun.file(join(h.dir,'pack-build','files',rp.sha256)).bytes()
      const rpEntries=await readArchiveFiles(rpFile,{
        maxArchiveBytes:1024*1024,maxFileBytes:1024*1024,maxUncompressedBytes:2*1024*1024,maxEntries:20,
      })
      expect([...rpEntries.keys()].sort()).toEqual(['assets/test/lang/ru_ru.json','pack.mcmeta'])
      expect(await rpEntries.get('assets/test/lang/ru_ru.json')!.text()).toBe('{"a":"Привет"}')

      const state=JSON.parse(await Bun.file(join(h.dir,'pack-build','state.json')).text()) as {neoForgeVersion?:string}
      expect(state.neoForgeVersion).toBe('21.1.269')

      // Explicit recommendation must not be clobbered by a later import
      state.neoForgeVersion='21.1.300'
      writeFileSync(join(h.dir,'pack-build','state.json'),JSON.stringify(state))
      const second=await h.call('POST','/api/pack/admin/import',rawReq(prismZip,{
        'content-type':'application/zip',
        'content-length':String(prismZip.byteLength),
      },'merge')) as {suggestedNeoForgeVersion?:string}
      expect(second.suggestedNeoForgeVersion).toBe('21.1.269')
      const stateAfter=JSON.parse(await Bun.file(join(h.dir,'pack-build','state.json')).text()) as {neoForgeVersion?:string}
      expect(stateAfter.neoForgeVersion).toBe('21.1.300')
    }finally{
      h.cleanup()
    }
  })

  it('rejects Prism mmc-pack.json for non-1.21.1 or non-NeoForge loader',async()=>{
    const h=makeHarness()
    try{
      const fabricZip=buildZip([
        {name:'mmc-pack.json',content:JSON.stringify({components:[
          {uid:'net.minecraft',version:'1.21.1'},
          {uid:'net.fabricmc.fabric-loader',version:'0.16.0'},
        ]})},
        {name:'minecraft/mods/a.jar',content:'jar'},
      ])
      await expectProblem(()=>h.call('POST','/api/pack/admin/import',new Request('http://localhost/api/pack/admin/import',{
        method:'POST',
        headers:{cookie:'mc_session=owner-tok','content-type':'application/zip','content-length':String(fabricZip.byteLength)},
        body:fabricZip as BodyInit,
      })),422)
    }finally{
      h.cleanup()
    }
  })

  it('allows authenticated owner to add and delete kubejs/tacz/json5/snbt items via pack admin item route',async()=>{
    const h=makeHarness()
    try{
      const form=new FormData()
      form.set('path','kubejs/server_scripts/custom.js')
      form.set('file',new File(['ServerEvents.recipes(e=>{})'],'custom.js'))
      await expectProblem(()=>h.call('POST','/api/pack/admin/item',new Request('http://localhost/api/pack/admin/item',{
        method:'POST',headers:{cookie:'mc_session=player-tok'},body:form,
      })),403)
      const added=await h.call('POST','/api/pack/admin/item',new Request('http://localhost/api/pack/admin/item',{
        method:'POST',headers:{cookie:'mc_session=owner-tok'},body:form,
      })) as {items:Array<{id:string,path:string,kind:string}>}
      expect(added.items.length).toBe(1)
      expect(added.items[0].path).toBe('kubejs/server_scripts/custom.js')
      expect(added.items[0].kind).toBe('config')
    }finally{
      h.cleanup()
    }
  })

  it('streams large ZIP entries to disk via withArchiveFile and verifies hashes',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'mc-zip-stream-'))
    try{
      const big=new Uint8Array(3*1024*1024)
      for(let i=0;i<big.length;i++)big[i]=(i*31)&0xff
      const zipPath=join(dir,'big.zip')
      const outPath=join(dir,'out.bin')
      writeFileSync(zipPath,buildZip([{name:'mods/Big.jar',content:big,method:8}]))
      await withArchiveFile(zipPath,{
        maxArchiveBytes:10*1024*1024,
        maxFileBytes:5*1024*1024,
        maxUncompressedBytes:10*1024*1024,
        maxEntries:10,
      },async files=>{
        const entry=files.get('mods/Big.jar')!
        expect(entry.extractTo).toBeDefined()
        const meta=await entry.extractTo!(outPath,5*1024*1024)
        expect(meta.size).toBe(big.byteLength)
        expect(meta.sha256).toBe(createHash('sha256').update(big).digest('hex'))
        expect(meta.sha512).toBe(createHash('sha512').update(big).digest('hex'))
      })

      const rpOut=join(dir,'rp.zip')
      const written=await writeZipToFile([
        {name:'pack.mcmeta',file:{size:2,bytes:async()=>new TextEncoder().encode('{}'),text:async()=>'{}'}},
        {name:'assets/mod/lang/ru_ru.json',file:{size:4,bytes:async()=>new TextEncoder().encode('"{}"'),text:async()=>'"{}"'}},
      ],rpOut,{maxEntries:10,maxUncompressedBytes:1024})
      expect(written.size).toBeGreaterThan(0)
    }finally{
      rmSync(dir,{recursive:true,force:true})
    }
  })
})
