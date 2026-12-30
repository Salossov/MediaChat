import {Problem,check} from './core'
import {readJarEntries} from './pack-zip'

export const MODS_TOML='META-INF/neoforge.mods.toml'
const JARJAR_JSON='META-INF/jarjar/metadata.json'
export const MAX_METADATA=256*1024
const MAX_NESTED_JAR=64*1024**2
const MAX_NESTED_BYTES=128*1024**2
const MAX_NESTED_JARS=64
const MAX_NESTING=4
const RUNTIME_MODS=new Set(['minecraft','neoforge'])
const utf8=new TextDecoder('utf-8',{fatal:true})

type PackMod={id:string,path:string,optionalGroup?:{id:string,name:string}}
type Requirement={owner:string,modId:string,location:string}
type ModMetadata={rootIds:Set<string>,provides:Set<string>,requires:Requirement[]}

const record=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value)
const modId=(value:unknown):value is string=>typeof value==='string'&&/^[a-z0-9_]{2,64}$/.test(value)
const nonempty=(value:unknown):value is string=>typeof value==='string'&&value.trim().length>0

function parseModMetadata(text:string,location:string){
  const parsed:unknown=Bun.TOML.parse(text)
  check(record(parsed)&&Array.isArray(parsed.mods)&&parsed.mods.length>0,MODS_TOML+': отсутствует список модов.',422)
  const provides=new Set<string>()
  for(const entry of parsed.mods){
    check(record(entry)&&modId(entry.modId)&&!provides.has(entry.modId),MODS_TOML+': некорректный или повторный modId.',422)
    provides.add(entry.modId)
  }
  const requires:Requirement[]=[]
  const dependencies=parsed.dependencies
  if(dependencies!==undefined){
    check(record(dependencies),MODS_TOML+': некорректный список зависимостей.',422)
    for(const [owner,entries] of Object.entries(dependencies)){
      check(provides.has(owner)&&Array.isArray(entries),MODS_TOML+': некорректный список зависимостей мода '+owner+'.',422)
      for(const entry of entries){
        check(record(entry)&&modId(entry.modId),MODS_TOML+': некорректная зависимость мода '+owner+'.',422)
        const type=entry.type===undefined?'required':typeof entry.type==='string'?entry.type.toLowerCase():''
        const side=entry.side===undefined?'BOTH':typeof entry.side==='string'?entry.side.toUpperCase():''
        check(['required','optional','incompatible','discouraged'].includes(type)&&['CLIENT','SERVER','BOTH'].includes(side),
          MODS_TOML+': некорректный тип или сторона зависимости '+owner+' → '+entry.modId+'.',422)
        if(type==='required'&&side!=='SERVER')requires.push({owner,modId:entry.modId,location})
      }
    }
  }
  return {provides,requires}
}

function parseJarJar(text:string){
  const metadata:unknown=JSON.parse(text)
  check(record(metadata)&&Array.isArray(metadata.jars),JARJAR_JSON+': некорректный список вложенных JAR.',422)
  const paths=new Set<string>()
  for(const entry of metadata.jars){
    check(record(entry)&&record(entry.identifier)&&nonempty(entry.identifier.group)&&nonempty(entry.identifier.artifact)
      &&record(entry.version)&&nonempty(entry.version.range)&&nonempty(entry.version.artifactVersion)
      &&(entry.isObfuscated===undefined||typeof entry.isObfuscated==='boolean'),
      JARJAR_JSON+': некорректное описание вложенного JAR.',422)
    const path=entry.path
    check(typeof path==='string'&&/\.jar$/i.test(path)&&!/[\\:\x00-\x1f\x7f]/.test(path)
      &&!path.split('/').some(part=>!part||part==='.'||part==='..')&&!paths.has(path),
      JARJAR_JSON+': некорректный или повторный путь вложенного JAR.',422)
    paths.add(path)
  }
  return paths
}

async function readMetadataAt<T>(location:string,read:()=>Promise<T>){
  try{return await read()}
  catch(error){
    const code=(error as {code?:string})?.code
    if(code&&['ENOENT','EACCES','EPERM','EIO'].includes(code))throw new Problem(503,'Не удалось прочитать файл сборки: '+location)
    const message=error instanceof Error?error.message:'Не удалось прочитать метаданные.'
    throw new Problem(422,'Не удалось проверить '+location+': '+message.slice(0,320))
  }
}

async function readModMetadata(source:Blob,path:string):Promise<ModMetadata>{
  const result:ModMetadata={rootIds:new Set(),provides:new Set(),requires:[]}
  let nestedCount=0,nestedBytes=0
  async function visit(jar:Blob|Uint8Array,location:string,depth:number):Promise<void>{
    const {entries,paths}=await readMetadataAt(location,async()=>{
      const entries=await readJarEntries(jar,name=>name===MODS_TOML||name===JARJAR_JSON||/\.jar$/i.test(name))
      const mods=entries.get(MODS_TOML)
      check(mods||depth>0,'В JAR отсутствует '+MODS_TOML+'.',422)
      if(mods){
        const {provides,requires}=parseModMetadata(utf8.decode(await mods.bytes(MAX_METADATA)),location)
        if(depth===0)result.rootIds=provides
        for(const id of provides)result.provides.add(id)
        for(const dependency of requires)result.requires.push(dependency)
      }
      const jarjar=entries.get(JARJAR_JSON)
      const paths=jarjar?parseJarJar(utf8.decode(await jarjar.bytes(MAX_METADATA))):[]
      return {entries,paths}
    })
    for(const nestedPath of paths){
      const nestedLocation=location+'!/'+nestedPath
      const contents=await readMetadataAt(nestedLocation,async()=>{
        const nested=entries.get(nestedPath)
        check(nested,'Не найден вложенный JAR.',422)
        nestedCount++;nestedBytes+=nested.size
        check(depth<MAX_NESTING&&nestedCount<=MAX_NESTED_JARS&&nestedBytes<=MAX_NESTED_BYTES,
          'Превышен лимит проверки вложенных JAR.',422)
        return nested.bytes(MAX_NESTED_JAR)
      })
      await visit(contents,nestedLocation,depth+1)
    }
  }
  await visit(source,path,0)
  return result
}

export async function validatePackDependencies<T extends PackMod>(mods:T[],blob:(item:T)=>Blob){
  const items=new Map<T,ModMetadata>()
  const providers=new Map<string,T[]>(),topLevel=new Map<string,T>()
  for(const item of mods){
    const metadata=await readModMetadata(blob(item),item.path)
    items.set(item,metadata)
    for(const id of metadata.rootIds){
      const previous=topLevel.get(id)
      check(!previous,'Мод '+id+' объявлен в нескольких JAR: '+previous?.path+', '+item.path+'.',422)
      topLevel.set(id,item)
    }
    for(const id of metadata.provides){
      const registered=providers.get(id)
      if(registered)registered.push(item)
      else providers.set(id,[item])
    }
  }
  const requirements=new Map<string,string[]>()
  for(const [item,metadata] of items){
    const needed=new Set<string>()
    for(const {owner,modId,location} of metadata.requires){
      if(RUNTIME_MODS.has(modId)||metadata.provides.has(modId))continue
      const candidates=providers.get(modId)
      if(candidates?.some(candidate=>!candidate.optionalGroup))continue
      const message=location+' (мод '+owner+') требует '+modId
      check(candidates?.length,message+', но такой мод отсутствует в сборке.',422)
      check(item.optionalGroup,message+', но эта зависимость доступна только в необязательных группах.',422)
      if(candidates.length!==1){
        throw new Problem(422,message+', но зависимость предоставляют несколько необязательных JAR: '+
          candidates.map(candidate=>candidate.path).join(', ')+'.')
      }
      needed.add(candidates[0].id)
    }
    if(needed.size)requirements.set(item.id,[...needed])
  }
  return requirements
}
