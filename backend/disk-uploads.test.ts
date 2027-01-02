import {expect,test} from 'bun:test'
import {closeSync,mkdtempSync,openSync,readSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {secret,uuid} from './core'
import {startHttpTestService} from './fixtures/http-test-service'

test('resumes a disk upload after a restart and commits it once',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mediachat-resume-'))
  const config={dir,serverKey:secret(),exe:join(dir,'unused.exe'),mods:dir}
  const base='/api/disk/uploads'
  let service=startHttpTestService(config)
  let cookie=''
  async function send(path:string,body?:object|Uint8Array,headers:Record<string,string>={},status=200){
    const binary=body instanceof Uint8Array
    const response=await fetch(service.origin+path,{
      method:body===undefined?'GET':'POST',
      headers:{Cookie:cookie,...(body===undefined?{}:{'Content-Type':binary?'application/octet-stream':'application/json'}),...headers},
      body:body===undefined?undefined:binary?Buffer.from(body):JSON.stringify(body),
    })
    if(response.status!==status)throw new Error(`${path}: ${response.status} ${await response.text()}`)
    return response
  }
  async function register(name:string){
    cookie=''
    const response=await send('/api/register',{name,email:name+'@example.test',password:secret()})
    cookie=response.headers.get('set-cookie')!.split(';')[0]
  }
  try{
    await register('UploadOwner')
    const owner=cookie
    await register('AnotherPlayer')
    const stranger=cookie
    cookie=owner
    const id=uuid(),size=process.env.MEDIA_CHAT_LARGE_UPLOAD_TEST==='1'?405*1024**2:13
    const metadata={id,name:'архив.zip',size,parentId:null,shared:true}
    const first=await (await send(base,metadata)).json()
    const chunk=async(offset:number,data:Uint8Array)=>(await send(base+'/'+id+'/chunk',data,{'X-Upload-Offset':String(offset)})).json()
    const prefix=new Uint8Array([0x50,0x4b,0x03,0x04,0x05])
    expect(await chunk(0,prefix)).toMatchObject({received:prefix.length})
    expect(await chunk(0,prefix)).toMatchObject({received:prefix.length})
    await send(base+'/'+id+'/finish',{}, {},409)
    cookie=stranger
    await send(base+'/'+id,undefined,{},404)
    await send(base+'/'+id+'/cancel',{}, {},404)
    cookie=owner

    await service.server.stop(true)
    service.db.db.close()
    service=startHttpTestService(config)
    expect(await (await send(base,metadata)).json()).toMatchObject({received:prefix.length})
    const buffer=new Uint8Array(first.chunkBytes).fill(42)
    for(let offset=prefix.length;offset<size;){
      const end=Math.min(size-offset,buffer.byteLength)
      const result=await chunk(offset,buffer.subarray(0,end))
      expect(result.received).toBe(offset+end)
      offset=result.received
    }
    const finalized=await (await send(base+'/'+id+'/finish',{})).json()
    expect(finalized.file).toMatchObject({id,name:metadata.name,size})
    expect(await (await send(base+'/'+id+'/finish',{})).json()).toEqual(finalized)
    expect(await (await send('/api/shared-drive')).json()).toMatchObject({used:size,files:[{id}]})
    const emptyId=uuid()
    const empty={id:emptyId,name:'empty.txt',size:0,parentId:null,shared:false}
    expect(await (await send(base,empty)).json()).toMatchObject({received:0})
    const emptyFinished=await (await send(base+'/'+emptyId+'/finish',{})).json()
    expect(emptyFinished.file).toMatchObject({id:emptyId,size:0})
    expect(await (await send(base+'/'+emptyId+'/finish',{})).json()).toEqual(emptyFinished)
    expect(await (await send('/api/content/'+emptyId)).text()).toBe('')
    const finished=openSync(join(dir,'blobs',id),'r')
    try{
      const actual=new Uint8Array(6)
      expect(readSync(finished,actual,0,actual.length,0)).toBe(actual.length)
      expect(actual).toEqual(new Uint8Array([...prefix,42]))
      expect(readSync(finished,actual,0,1,size-1)).toBe(1)
      expect(actual[0]).toBe(42)
    }finally{closeSync(finished)}
  }finally{
    await service.server.stop(true)
    service.db.db.close()
    Bun.gc(true)
    await Bun.sleep(50)
    rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
  }
},120_000)
