import {afterAll,afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Database} from 'bun:sqlite'
import sharp from 'sharp'
import {hash,Problem,Store,type Params,type Routes} from './core'
import {media} from './files'

type Handler=(req:Request,params:Params)=>unknown
let directory:string
let store:Store
const directories:string[]=[]
let handlers=new Map<string,Handler>()
const tokens={owner:'owner-web-token',editor:'editor-web-token',viewer:'viewer-web-token'}
function request(user:keyof typeof tokens='owner',body?:unknown,headers:Record<string,string>={}){
  return new Request('http://localhost/api/drive',{method:body===undefined?'GET':'POST',headers:{cookie:'mc_session='+tokens[user],...(body===undefined?{}:{'content-type':'application/json'}),...headers},body:body===undefined?undefined:JSON.stringify(body)})
}
async function call(method:string,path:string,req=request(),params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}
async function problem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected request to fail')}
  catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(status)}
}
function postPreview(id:string,user:keyof typeof tokens|null,body:BodyInit,mime='image/png',headers:Record<string,string>={}){
  return call('POST','/api/files/:id/preview',new Request('http://localhost/api/files/'+id+'/preview',{
    method:'POST',headers:{...(user?{cookie:'mc_session='+tokens[user]}:{}),'content-type':mime,...headers},body
  }),{id})
}
function getPreview(id:string,user:keyof typeof tokens,shared=false,method='GET'){
  const route=shared?'/api/shared-drive/files/':'/api/content/'
  return call(method,route+':id',new Request('http://localhost'+route+id+'?preview=1',{
    method,headers:{cookie:'mc_session='+tokens[user]}
  }),{id}) as Promise<Response>
}
async function uploadMedia(name:string,bytes:Buffer,shared=false){
  const path=shared?'/api/shared-drive/files':'/api/files'
  return await call('POST',path,new Request('http://localhost'+path,{method:'POST',
    headers:{cookie:'mc_session='+tokens.owner,'content-length':String(bytes.length),'x-file-name':name},
    body:new Uint8Array(bytes)
  })) as {id:string}
}
beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-drive-test-'))
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
  for(const [id,name,key] of [['owner','Owner',tokens.owner],['editor','Editor',tokens.editor],['viewer','Viewer',tokens.viewer]]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),id,'web',Date.now()+60_000)
  }
  store.run("INSERT INTO membership(userId,roleId) VALUES('owner','everyone')")
  handlers=new Map()
  media(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})
afterEach(()=>{handlers.clear();try{store?.db.close()}catch{}if(directory)directories.push(directory)})
afterAll(()=>{for(const path of directories)try{rmSync(path,{recursive:true,force:true})}catch{}})

describe('drive routes',()=>{
  it('creates an upload tree in order and rejects invalid structures without partial folders',async()=>{
    const parent=await call('POST','/api/drive/folders',request('owner',{name:'Import',parentId:null})) as {id:string}
    await call('POST','/api/drive/access',request('owner',{id:parent.id,name:'Editor',role:'editor'}))
    await call('POST','/api/drive/access',request('owner',{id:parent.id,name:'Viewer',role:'viewer'}))
    store.run("INSERT INTO membership(userId,roleId) VALUES('editor','everyone'),('viewer','everyone')")
    const folders=[{name:'Photos',parent:null},{name:'January',parent:0},{name:'February',parent:0}]
    await problem(()=>call('POST','/api/drive/folder-tree',request('viewer',{parentId:parent.id,folders})),403)
    const {folderIds}=await call('POST','/api/drive/folder-tree',request('editor',{parentId:parent.id,folders})) as {folderIds:string[]}
    expect(store.one('SELECT name,parentId,ownerId FROM folders WHERE id=?',folderIds[0])).toEqual({name:'Photos',parentId:parent.id,ownerId:'editor'})
    expect(store.one('SELECT name,parentId FROM folders WHERE id=?',folderIds[1])).toEqual({name:'January',parentId:folderIds[0]})
    expect(store.one('SELECT name,parentId FROM folders WHERE id=?',folderIds[2])).toEqual({name:'February',parentId:folderIds[0]})
    await problem(()=>call('POST','/api/drive/folder-tree',request('editor',{parentId:parent.id,
      folders:[{name:'Do not create',parent:null},{name:'Bad',parent:1}]})),400)
    expect(store.one('SELECT 1 FROM folders WHERE name=?','Do not create')).toBeNull()
  })

  it('creates empty or UTF-8 text files with drive permissions and quota checks',async()=>{
    const parent=await call('POST','/api/drive/folders',request('owner',{name:'Notes',parentId:null})) as {id:string}
    await call('POST','/api/drive/access',request('owner',{id:parent.id,name:'Viewer',role:'viewer'}))
    store.run("INSERT INTO membership(userId,roleId) VALUES('viewer','everyone')")
    const write=(user:keyof typeof tokens,content:string,shared=false)=>call('POST','/api/drive/text-files',
      request(user,{name:'Заметки.txt',content,shared,parentId:shared?null:parent.id})) as Promise<{id:string}>
    await problem(()=>write('viewer','Forbidden'),403)
    const blank=await write('owner','')
    expect(blank).toMatchObject({name:'Заметки.txt',mime:'text/plain',size:0,parentId:parent.id})
    const read=(id:string)=>call('GET','/api/content/:id',request('viewer'),{id}) as Promise<Response>
    expect(await (await read(blank.id)).text()).toBe('')
    const invalidRange=await call('GET','/api/content/:id',request('viewer',undefined,{range:'bytes=0-'}),{id:blank.id}) as Response
    expect(invalidRange.status).toBe(416)
    expect(invalidRange.headers.get('content-range')).toBe('bytes */0')
    const note=await write('owner','Привет\n\nUTF-8')
    expect(await (await read(note.id)).text()).toBe('Привет\n\nUTF-8')
    expect(store.user('owner').used).toBe(Buffer.byteLength('Привет\n\nUTF-8'))
    store.run("UPDATE users SET quota=? WHERE id='owner'",store.user('owner').used)
    await problem(()=>write('owner','One more byte'),413)
    const shared=await write('owner','Общий',true)
    const sharedContent=await call('GET','/api/shared-drive/files/:id',request('viewer'),{id:shared.id}) as Response
    expect(await sharedContent.text()).toBe('Общий')
  })

  it('creates a scaled image preview and checks authorization before serving cached previews',async()=>{
    const png=await sharp({create:{width:640,height:400,channels:4,background:'#009966'}}).png().toBuffer()
    const upload=new Request('http://localhost/api/files',{method:'POST',
      headers:{cookie:'mc_session='+tokens.owner,'content-length':String(png.length),'x-file-name':'preview.png'},
      body:png})
    const {id}=await call('POST','/api/files',upload) as {id:string}
    const preview=(user:keyof typeof tokens)=>call('GET','/api/content/:id',new Request('http://localhost/api/content/'+id+'?preview=1',{
      headers:{cookie:'mc_session='+tokens[user]}
    }),{id}) as Promise<Response>
    const response=await preview('owner')
    expect(response.headers.get('content-type')).toBe('image/webp')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({width:320,height:200})
    await problem(()=>preview('viewer'),403)
    await call('POST','/api/drive/access',request('owner',{id,name:'Viewer',role:'viewer'}))
    expect((await preview('viewer')).status).toBe(200)
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[id]}))
    await problem(()=>preview('owner'),404)
  })

  it('stores browser previews across restarts, serves replacements to authorized readers and purges them with the source',async()=>{
    const surface={width:12,height:8,channels:3,background:'red'} as const
    const original=await sharp({create:surface}).png().toBuffer()
    const {id}=await uploadMedia('image.png',original)
    const fallback=await getPreview(id,'owner')
    const png=await sharp({create:{...surface,background:'blue'}}).png().toBuffer()
    await problem(()=>postPreview(id,null,png),401)
    store.run("DELETE FROM membership WHERE userId='owner' AND roleId='everyone'")
    await problem(()=>postPreview(id,'owner',png),403)
    store.run("INSERT INTO membership(userId,roleId) VALUES('owner','everyone'),('viewer','everyone')")
    await call('POST','/api/drive/access',request('owner',{id,name:'Viewer',role:'editor'}))
    await problem(()=>postPreview(id,'viewer',png),403)
    expect(await postPreview(id,'owner',png)).toEqual({ok:true})
    const first=await getPreview(id,'viewer')
    expect(first.headers.get('content-type')).toBe('image/webp')
    expect(first.headers.get('cache-control')).toBe('private, no-store')
    expect(first.headers.get('x-content-type-options')).toBe('nosniff')
    const firstBytes=Buffer.from(await first.arrayBuffer())
    expect(firstBytes).not.toEqual(Buffer.from(await fallback.arrayBuffer()))

    store.db.close()
    store=new Store(store.config)
    handlers.clear()
    media(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
    expect(Buffer.from(await (await getPreview(id,'owner')).arrayBuffer())).toEqual(firstBytes)
    await problem(()=>getPreview(id,'editor'),403)
    store.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('preview-manager','Preview manager','#000000',10,?,'[]',0)",'["files.manage"]')
    store.run("INSERT INTO membership(userId,roleId) VALUES('editor','preview-manager')")
    expect(store.user('editor').permissions).toEqual(['files.manage'])
    const replacement=await sharp({create:{...surface,width:16,background:'green'}}).jpeg({progressive:true}).toBuffer()
    expect(await postPreview(id,'editor',replacement,'image/jpeg')).toEqual({ok:true})
    const fresh=await getPreview(id,'viewer')
    const freshBytes=Buffer.from(await fresh.arrayBuffer())
    expect(await sharp(freshBytes).metadata()).toMatchObject({width:16,height:8,format:'webp'})
    expect(freshBytes).not.toEqual(firstBytes)
    const head=await getPreview(id,'viewer',false,'HEAD')
    expect(head.headers.get('content-length')).toBe(String(freshBytes.byteLength))
    expect(await head.text()).toBe('')

    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[id]}))
    await problem(()=>postPreview(id,'editor',png),404)
    await problem(()=>getPreview(id,'owner'),404)
    await call('POST','/api/drive/action',request('owner',{action:'purge',ids:[id]}))
    expect(store.one('SELECT 1 FROM drive_previews WHERE fileId=?',id)).toBeNull()
  })

  it('serves browser previews for common Drive videos and deletes the preview with the video',async()=>{
    const {id}=await uploadMedia('video.mp4',Buffer.from('000000106674797069736f6d00000000','hex'),true)
    expect((await getPreview(id,'viewer',true)).status).toBe(404)
    const webp=await sharp({create:{width:8,height:8,channels:4,background:'#ff001080'}}).webp().toBuffer()
    await problem(()=>postPreview(id,'viewer',webp,'image/webp'),403)
    expect(await postPreview(id,'owner',webp,'image/webp')).toEqual({ok:true})
    const preview=await getPreview(id,'viewer',true)
    expect(preview.status).toBe(200)
    expect(await sharp(Buffer.from(await preview.arrayBuffer())).metadata()).toMatchObject({width:8,height:8,format:'webp',hasAlpha:true})
    await problem(()=>call('GET','/api/shared-drive/files/:id',new Request('http://localhost/api/shared-drive/files/'+id+'?preview=1'),{id}),401)
    await call('POST','/api/shared-drive/files/:id/delete',request('owner'),{id})
    expect(store.one('SELECT 1 FROM shared_drive_previews WHERE fileId=?',id)).toBeNull()
    await problem(()=>postPreview(id,'owner',webp,'image/webp'),404)
  })

  it('rejects invalid, oversized and animated uploads without replacing the saved preview',async()=>{
    const png=await sharp({create:{width:8,height:8,channels:3,background:'red'}}).png().toBuffer()
    const {id}=await uploadMedia('image.png',png)
    const {id:textId}=await uploadMedia('document.txt',Buffer.from('text'))
    await problem(()=>postPreview(textId,'owner',png),415)
    expect(await postPreview(id,'owner',png)).toEqual({ok:true})
    const before=Buffer.from(await (await getPreview(id,'owner')).arrayBuffer())
    const wide=await sharp({create:{width:321,height:8,channels:3,background:'red'}}).png().toBuffer()
    const animated=await sharp(Buffer.from([255,0,0,0,0,255]),{raw:{width:1,height:2,channels:3,pageHeight:1}})
      .webp({delay:[100,100]}).toBuffer()
    expect((await sharp(animated).metadata()).pages).toBe(2)
    const animatedPng=Buffer.concat([png.subarray(0,33),Buffer.from('000000086163544c0000000200000000f38d9370','hex'),png.subarray(33)])
    const largeBody=new ReadableStream<Uint8Array>({
      start(controller){
        controller.enqueue(new Uint8Array(512*1024))
        controller.enqueue(new Uint8Array(1))
        controller.close()
      }
    })
    await problem(()=>postPreview(id,'owner',largeBody),413)
    await problem(()=>postPreview(id,'owner',png,'image/png',{'content-length':String(512*1024+1)}),413)
    await problem(()=>postPreview(id,'owner',png,'image/gif'),415)
    await problem(()=>postPreview(id,'owner',png,'image/jpeg'),400)
    await problem(()=>postPreview(id,'owner',png.subarray(0,-8)),400)
    await problem(()=>postPreview(id,'owner',wide),400)
    await problem(()=>postPreview(id,'owner',animated,'image/webp'),400)
    await problem(()=>postPreview(id,'owner',animatedPng),400)
    expect(Buffer.from(await (await getPreview(id,'owner')).arrayBuffer())).toEqual(before)
  })

  it('keeps the common disk separate and creates public links only on request',async()=>{
    store.run("INSERT INTO instance_owners(userId) VALUES('owner')")
    store.run("INSERT INTO membership(userId,roleId) VALUES('editor','everyone')")
    store.run("INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES('private','owner','private.txt',8,'text/plain',CURRENT_TIMESTAMP)")
    const upload=()=>new Request('http://localhost/api/shared-drive/files',{method:'POST',
      headers:{cookie:'mc_session='+tokens.editor,'content-length':'5','x-file-name':'shared.txt'},body:'hello'})
    await call('POST','/api/shared-drive/quota',request('owner',{quota:7}))
    const file=await call('POST','/api/shared-drive/files',upload()) as {id:string,shareUrl:string|null}
    expect(file.shareUrl).toBeNull()
    const guest=new Request('http://localhost/api/shared-drive')
    await problem(()=>call('GET','/api/shared-drive',guest),401)
    await problem(()=>call('GET','/api/shared-drive/files/:id',guest,{id:file.id}),401)
    const disk=await call('GET','/api/shared-drive',request('viewer')) as {used:number,quota:number,files:{id:string}[]}
    expect(disk.files.map(row=>row.id)).toEqual([file.id])
    expect(disk.used).toBe(5)
    expect(disk.quota).toBe(7)
    const response=await call('GET','/api/shared-drive/files/:id',request('viewer'),{id:file.id}) as Response
    expect(await response.text()).toBe('hello')
    expect(store.user('editor').used).toBe(0)
    await problem(()=>call('POST','/api/shared-drive/files',upload()),413)
    await problem(()=>call('POST','/api/shared-drive/quota',request('owner',{quota:4})),409)
    await problem(()=>call('POST','/api/shared-drive/files/:id/share',request('viewer',{enabled:true}),{id:file.id}),403)
    const share=await call('POST','/api/shared-drive/files/:id/share',request('editor',{enabled:true}),{id:file.id}) as {shareUrl:string}
    const [,key,name]=new URL(share.shareUrl).pathname.split('/').slice(2)
    const shared=await call('GET','/shared-drive/f/:key/:name',guest,{key,name}) as Response
    expect(await shared.text()).toBe('hello')
    await problem(()=>call('POST','/api/shared-drive/files/:id/delete',request('viewer',{}),{id:file.id}),403)
    await call('POST','/api/shared-drive/files/:id/share',request('owner',{enabled:false}),{id:file.id})
    await problem(()=>call('GET','/shared-drive/f/:key/:name',guest,{key,name}),404)
    await call('POST','/api/shared-drive/files/:id/delete',request('editor',{}),{id:file.id})
    expect(store.one('SELECT id FROM files WHERE id=?','private')).not.toBeNull()
    expect(await call('GET','/api/shared-drive',request('viewer'))).toEqual({quota:7,used:0,files:[]})
  })

  it('creates a folder, shares inherited editor access, and enforces viewer read-only access',async()=>{
    const folder=await call('POST','/api/drive/folders',request('owner',{name:'Shared',parentId:null})) as {id:string}
    const response=await call('POST','/api/drive/access',request('owner',{id:folder.id,name:'Editor',role:'editor'}))
    expect(response).toEqual({ok:true})
    const fileId='shared-file'
    const filePath=join(store.config.dir,'blobs',fileId)
    writeFileSync(filePath,'hello')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)',fileId,'owner','hello.txt',5,'text/plain',new Date().toISOString(),folder.id)
    await call('POST','/api/drive/access',request('owner',{id:folder.id,name:'Viewer',role:'viewer'}))
    const editorList=await call('GET','/api/drive',request('editor')) as {files:Array<{id:string,access:string}>}
    expect(editorList.files.some(file=>file.id===fileId&&file.access==='editor')).toBe(true)
    const viewerContent=await call('HEAD','/api/content/:id',request('viewer'),{id:fileId}) as Response
    expect(viewerContent.status).toBe(200)
    await viewerContent.body?.cancel()
    await problem(()=>call('POST','/api/drive/folders',request('viewer',{name:'Blocked',parentId:folder.id})),403)
    await call('POST','/api/drive/action',request('viewer',{action:'star',ids:[fileId],starred:true}))
    const viewerDrive=await call('GET','/api/drive',request('viewer')) as {files:Array<Record<string,unknown>>}
    expect(viewerDrive.files.find(file=>file.id===fileId)?.starred).toBe(true)
    const ownerDrive=await call('GET','/api/drive',request('owner')) as {files:Array<Record<string,unknown>>}
    expect(ownerDrive.files.find(file=>file.id===fileId)?.starred).toBe(false)
    await problem(()=>call('POST','/api/drive/action',request('viewer',{action:'rename',ids:['unrelated-file'],name:'Changed'})),404)
    await problem(()=>call('POST','/api/drive/access',request('editor',{id:folder.id,name:'Viewer',role:null})),403)
  })

  it('rejects unauthorized rename and keeps foreign data when a shared parent is trashed or purged',async()=>{
    const parent=await call('POST','/api/drive/folders',request('owner',{name:'Parent',parentId:null})) as {id:string}
    await call('POST','/api/drive/access',request('owner',{id:parent.id,name:'Editor',role:'editor'}))
    store.run("INSERT INTO membership(userId,roleId) VALUES('editor','everyone')")
    const child=await call('POST','/api/drive/folders',request('editor',{name:'Editors folder',parentId:parent.id})) as {id:string}
    const filePath=join(store.config.dir,'blobs','editors-file')
    writeFileSync(filePath,'hello')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)','editors-file','editor','nested.txt',5,'text/plain',new Date().toISOString(),child.id)
    store.run('INSERT INTO packs(id,ownerId,name,kind,official) VALUES(?,?,?,?,0)','pack-keep','editor','Keep','avatar')
    store.run('INSERT INTO items(id,packId,fileId,name) VALUES(?,?,?,?)','item-keep','pack-keep','editors-file','file')
    await problem(()=>call('POST','/api/drive/action',request('viewer',{action:'rename',ids:[parent.id],name:'No'})),403)
    await call('POST','/api/drive/action',request('owner',{action:'rename',ids:['editors-file'],name:'Edited by parent owner'}))
    expect(store.one<{name:string}>('SELECT name FROM files WHERE id=?','editors-file')?.name).toBe('Edited by parent owner')
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[parent.id]}))
    expect(store.one<{parentId:string|null}>('SELECT parentId FROM folders WHERE id=?',child.id)?.parentId).toBeNull()
    expect(store.one('SELECT id FROM items WHERE fileId=?','editors-file')).not.toBeNull()
    const restoredContent=await call('HEAD','/api/content/:id',request('editor'),{id:'editors-file'}) as Response
    expect(restoredContent.status).toBe(200)
    await restoredContent.body?.cancel()
    await call('POST','/api/drive/action',request('owner',{action:'purge',ids:[parent.id]}))
    expect(store.one('SELECT id FROM folders WHERE id=?',parent.id)).toBeNull()
    expect(store.one('SELECT id FROM files WHERE id=?','editors-file')).not.toBeNull()
    expect(store.one('SELECT id FROM items WHERE fileId=?','editors-file')).not.toBeNull()
  })

  it('hides raw share keys and direct share URLs from another player and blocks trashed operations',async()=>{
    const folder=await call('POST','/api/drive/folders',request('owner',{name:'Shared',parentId:null})) as {id:string}
    await call('POST','/api/drive/access',request('owner',{id:folder.id,name:'Editor',role:'editor'}))
    const path=join(store.config.dir,'blobs','shared-link-file');writeFileSync(path,'hello')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,share,parentId) VALUES(?,?,?,?,?,?,?,?)','shared-link-file','owner','link.txt',5,'text/plain',new Date().toISOString(),'secret-key',folder.id)
    const visible=await call('GET','/api/drive',request('editor')) as {files:Array<Record<string,unknown>>}
    expect(visible.files[0]).not.toHaveProperty('share')
    expect(visible.files[0]).not.toHaveProperty('shareUrl')
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[folder.id]}))
    await problem(()=>call('GET','/f/:key/:name',request('viewer'),{key:'secret-key',name:'link.txt'}),404)
    await problem(()=>call('POST','/api/drive/action',request('owner',{action:'move',ids:['shared-link-file'],parentId:null})),409)
    await problem(()=>call('POST','/api/drive/access',request('owner',{id:'shared-link-file',name:'Viewer',role:'viewer'})),409)
  })

  it('serves explicitly shared media with CORS, seek ranges and conditional resume',async()=>{
    const data=Buffer.from('0123456789abcdef')
    const path=join(store.config.dir,'blobs','watermedia-share')
    writeFileSync(path,data)
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,share) VALUES(?,?,?,?,?,?,?)',
      'watermedia-share','owner','clip.mp4',data.length,'video/mp4',new Date().toISOString(),'watermedia-share-key')
    const publicPath='/f/watermedia-share-key/clip.mp4'
    const options=await call('OPTIONS','/f/:key/:name',new Request('http://localhost'+publicPath,{
      method:'OPTIONS',headers:{origin:'https://player.example', 'access-control-request-method':'GET',
        'access-control-request-headers':'range'}
    }),{key:'watermedia-share-key',name:'clip.mp4'}) as Response
    expect(options.status).toBe(204)
    expect(options.headers.get('access-control-allow-origin')).toBe('*')
    expect(options.headers.get('access-control-allow-methods')).toContain('GET')
    const partial=await call('GET','/f/:key/:name',new Request('http://localhost'+publicPath,{
      headers:{origin:'https://player.example',range:'bytes=4-7'}
    }),{key:'watermedia-share-key',name:'clip.mp4'}) as Response
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe('bytes 4-7/16')
    expect(partial.headers.get('access-control-allow-origin')).toBe('*')
    expect(partial.headers.get('access-control-expose-headers')).toContain('Content-Range')
    const etag=partial.headers.get('etag')
    await partial.body?.cancel()
    const resumed=await call('GET','/f/:key/:name',new Request('http://localhost'+publicPath,{
      headers:{range:'bytes=8-', 'if-range':'"stale"'}
    }),{key:'watermedia-share-key',name:'clip.mp4'}) as Response
    expect(resumed.status).toBe(200)
    expect(await resumed.text()).toBe(data.toString())
    const head=await call('HEAD','/f/:key/:name',new Request('http://localhost'+publicPath,{
      method:'HEAD',headers:{range:'bytes=2-5', 'if-range':etag!}
    }),{key:'watermedia-share-key',name:'clip.mp4'}) as Response
    expect(head.status).toBe(206)
    expect(head.headers.get('content-length')).toBe('4')
    expect(head.headers.get('content-range')).toBe('bytes 2-5/16')
    await head.body?.cancel()
    const wholeRange=await call('GET','/f/:key/:name',new Request('http://localhost'+publicPath,{
      headers:{range:'bytes=0-15'}
    }),{key:'watermedia-share-key',name:'clip.mp4'}) as Response
    expect(wholeRange.status).toBe(206)
    expect(wholeRange.headers.get('content-range')).toBe('bytes 0-15/16')
    await wholeRange.body?.cancel()
    const multiple=await call('GET','/f/:key/:name',new Request('http://localhost'+publicPath,{
      headers:{range:'bytes=0-1,4-5'}
    }),{key:'watermedia-share-key',name:'clip.mp4'}) as Response
    expect(multiple.status).toBe(200)
    expect(await multiple.text()).toBe(data.toString())
    await store.run('UPDATE files SET share=NULL WHERE id=?','watermedia-share')
    await problem(()=>call('OPTIONS','/f/:key/:name',new Request('http://localhost'+publicPath,{method:'OPTIONS'}),
      {key:'watermedia-share-key',name:'clip.mp4'}),404)
  })

  it('mints player-scoped WaterMedia tokens and stores WM uploads under that player',async()=>{
    const gameToken='current-game-session'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(gameToken),'owner','game',Date.now()+60_000)
    const minted=await call('POST','/api/game/watermedia/token',new Request('http://localhost/api/game/watermedia/token',{
      method:'POST',headers:{authorization:'Bearer '+gameToken}
    })) as {token:string,expiresIn:number}
    expect(minted.token.length).toBeGreaterThan(32)
    expect(minted.expiresIn).toBeGreaterThan(0)
    expect(minted.expiresIn).toBeLessThanOrEqual(600)
    const bytes=Buffer.from('0000ftypisom-water')
    const saved=await call('POST','/watermedia/upload',new Request('http://localhost/watermedia/upload',{
      method:'POST',headers:{'x-watermedia-token':minted.token,'x-watermedia-filename':'clip.mp4',
        'content-length':String(bytes.length),'content-type':'video/mp4'},body:bytes
    })) as Response
    const waterId=(await saved.text()).trim()
    expect(waterId).toMatch(/^[a-z0-9]{8}$/)
    const file=store.one<{id:string,ownerId:string,share:string|null}>('SELECT id,ownerId,share FROM files WHERE name=?','clip.mp4')
    expect(file).toMatchObject({ownerId:'owner',share:null})
    const played=await call('GET','/watermedia/:id',new Request('http://localhost/watermedia/'+waterId,{
      headers:{range:'bytes=4-7'}
    }),{id:waterId}) as Response
    expect(played.status).toBe(206)
    expect(played.headers.get('content-range')).toBe('bytes 4-7/'+bytes.length)
    expect(await played.text()).toBe('ftyp')
    const tooLarge=Buffer.alloc(8*1024*1024+1)
    await problem(()=>call('POST','/watermedia/upload',new Request('http://localhost/watermedia/upload',{
      method:'POST',headers:{'x-watermedia-token':minted.token,'x-watermedia-filename':'large.mp4',
        'content-length':String(tooLarge.length)},body:tooLarge
    })),413)
    await problem(()=>call('POST','/watermedia/upload',new Request('http://localhost/watermedia/upload',{
      method:'POST',headers:{'x-watermedia-token':minted.token+'x','x-watermedia-filename':'bad.mp4',
        'content-length':'4'},body:'data'
    })),401)
    const listed=await call('GET','/api/drive',request('owner')) as {files:Array<{id:string,waterUri:string|null}>}
    expect(listed.files.find(f=>f.id===file?.id)?.waterUri).toBe('water://remote/'+waterId)
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[file!.id]}))
    await problem(()=>call('GET','/watermedia/:id',request('owner'),{id:waterId}),404)
  })

  it('publishes an existing file by a strong WaterMedia link id and revokes both link types',async()=>{
    const filePath=join(store.config.dir,'blobs','publish-watermedia-file')
    writeFileSync(filePath,'media bytes')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,share) VALUES(?,?,?,?,?,?,?)',
      'publish-watermedia-file','owner','clip.mp4',11,'video/mp4',new Date().toISOString(),'long-public-share-key')
    const result=await call('POST','/api/files/:id/watermedia',request('owner'),{id:'publish-watermedia-file'}) as {
      ok:boolean,waterUri:string,waterUrl:string
    }
    const id=result.waterUri.slice('water://remote/'.length)
    expect(id).toMatch(/^[a-f0-9]{64}$/)
    expect(result.waterUrl).toEndWith('/watermedia/'+id)
    expect((await call('GET','/watermedia/:id',request('owner'),{id}) as Response).status).toBe(200)
    const driveResult=await call('GET','/api/drive',request('owner')) as {files:Array<{waterUri:string|null}>}
    expect(driveResult.files.find(f=>f.waterUri===result.waterUri)?.waterUri).toBe(result.waterUri)
    await call('DELETE','/api/files/:id/watermedia',request('owner'),{id:'publish-watermedia-file'})
    await problem(()=>call('GET','/watermedia/:id',request('owner'),{id}),404)
    await call('GET','/f/:key/:name',request('viewer'),{key:'long-public-share-key',name:'clip.mp4'})
    await call('POST','/api/files/:id/share',request('owner',{enabled:false}),{id:'publish-watermedia-file'})
    await problem(()=>call('GET','/f/:key/:name',request('viewer'),{key:'long-public-share-key',name:'clip.mp4'}),404)
  })

  it('lets an owner revoke a WaterMedia link after losing files.share',async()=>{
    const filePath=join(store.config.dir,'blobs','revoke-after-loss')
    writeFileSync(filePath,'media bytes')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES(?,?,?,?,?,?)',
      'revoke-after-loss','owner','clip.mp4',11,'video/mp4',new Date().toISOString())
    const published=await call('POST','/api/files/:id/watermedia',request('owner'),{id:'revoke-after-loss'}) as {waterUri:string}
    const id=published.waterUri.slice('water://remote/'.length)
    store.run("DELETE FROM membership WHERE userId='owner' AND roleId='everyone'")
    await problem(()=>call('POST','/api/files/:id/watermedia',request('owner'),{id:'revoke-after-loss'}),403)
    await problem(()=>call('DELETE','/api/files/:id/watermedia',request('viewer'),{id:'revoke-after-loss'}),403)
    expect(await call('DELETE','/api/files/:id/watermedia',request('owner'),{id:'revoke-after-loss'})).toEqual({ok:true})
    await problem(()=>call('GET','/watermedia/:id',request('owner'),{id}),404)
  })

  it('restores a file to the root when its trashed parent is unavailable',async()=>{
    const folder=await call('POST','/api/drive/folders',request('owner',{name:'Temporary',parentId:null})) as {id:string}
    const path=join(store.config.dir,'blobs','restore-root-file');writeFileSync(path,'hello')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)','restore-root-file','owner','restore.txt',5,'text/plain',new Date().toISOString(),folder.id)
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[folder.id]}))
    await call('POST','/api/drive/action',request('owner',{action:'restore',ids:['restore-root-file']}))
    expect(store.one<{parentId:string|null,trashedAt:string|null}>('SELECT parentId,trashedAt FROM files WHERE id=?','restore-root-file')).toEqual({parentId:null,trashedAt:null})
  })

  it('does not overflow while listing deeply nested folders',async()=>{
    let parentId:string|null=null
    for(let i=0;i<320;i++){
      const id='deep-'+i
      store.run('INSERT INTO folders(id,ownerId,name,parentId,createdAt) VALUES(?,?,?,?,?)',id,'owner','folder-'+i,parentId,new Date().toISOString())
      parentId=id
    }
    const listed=await call('GET','/api/drive',request('owner')) as {folders:Array<{id:string}>}
    expect(listed.folders).toHaveLength(320)
  })

  it('enforces files.upload and files.share permissions',async()=>{
    const parent=await call('POST','/api/drive/folders',request('owner',{name:'Common'})) as {id:string}
    await call('POST','/api/drive/access',request('owner',{id:parent.id,name:'Editor',role:'editor'}))
    const inFolder=new Request('http://localhost/api/files',{method:'POST',headers:{cookie:'mc_session='+tokens.editor,'x-file-name':'blocked.txt','x-folder-id':parent.id,'content-length':'4'},body:'data'})
    await problem(()=>call('POST','/api/files',inFolder),403)
    await problem(()=>call('POST','/api/drive/folders',request('editor',{name:'blocked',parentId:parent.id})),403)
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[parent.id]}))
    await problem(()=>call('POST','/api/drive/folders',request('owner',{name:'lost',parentId:parent.id})),409)
    const uploadRequest=new Request('http://localhost/api/files',{method:'POST',headers:{cookie:'mc_session='+tokens.editor,'x-file-name':'blocked.txt','content-length':'4'},body:'data'})
    await problem(()=>call('POST','/api/files',uploadRequest),403)
    const path=join(store.config.dir,'blobs','viewer-owned-file');writeFileSync(path,'hello')
    store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt) VALUES(?,?,?,?,?,?)','viewer-owned-file','viewer','private.txt',5,'text/plain',new Date().toISOString())
    await problem(()=>call('POST','/api/files/:id/share',request('viewer',{enabled:true}),{id:'viewer-owned-file'}),403)
    await problem(()=>call('POST','/api/drive/access',request('viewer',{id:'viewer-owned-file',name:'Editor',role:'viewer'})),403)
    await problem(()=>call('POST','/api/files/:id/share',request('editor',{enabled:false}),{id:'viewer-owned-file'}),403)
  })

  it('rejects duplicate ids and moving a folder under its descendant',async()=>{
    const parent=await call('POST','/api/drive/folders',request('owner',{name:'Parent',parentId:null})) as {id:string}
    const child=await call('POST','/api/drive/folders',request('owner',{name:'Child',parentId:parent.id})) as {id:string}
    await problem(()=>call('POST','/api/drive/action',request('owner',{action:'star',ids:[parent.id,parent.id],starred:true})),400)
    await problem(()=>call('POST','/api/drive/action',request('owner',{action:'move',ids:[parent.id],parentId:child.id})),409)
  })

  it('uploads into a folder, keeps trash in quota usage, and revokes links on trash',async()=>{
    const folder=await call('POST','/api/drive/folders',request('owner',{name:'Uploads',parentId:null})) as {id:string}
    const uploadRequest=new Request('http://localhost/api/files',{method:'POST',headers:{cookie:'mc_session='+tokens.owner,'x-file-name':'note.txt','x-folder-id':folder.id,'content-length':'4'},body:'data'})
    const uploaded=await call('POST','/api/files',uploadRequest) as {id:string}
    store.run('UPDATE files SET share=? WHERE id=?','share-token',uploaded.id)
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[uploaded.id]}))
    const listed=await call('GET','/api/drive',request('owner')) as {files:Array<{id:string,trashedAt:string|null}>,used:number}
    expect(listed.files.find(file=>file.id===uploaded.id)?.trashedAt).not.toBeNull()
    expect(listed.files.find(file=>file.id===uploaded.id)).not.toHaveProperty('share')
    expect(listed.used).toBe(4)
    const legacy=await call('GET','/api/files',request('owner')) as {files:Array<{id:string}>}
    expect(legacy.files.some(file=>file.id===uploaded.id)).toBe(false)
    await call('POST','/api/drive/action',request('owner',{action:'restore',ids:[uploaded.id]}))
    const restored=await call('GET','/api/drive',request('owner')) as {files:Array<{id:string,trashedAt:string|null}>}
    expect(restored.files.find(file=>file.id===uploaded.id)).toMatchObject({trashedAt:null})
    await problem(()=>call('POST','/api/drive/action',request('owner',{action:'purge',ids:[uploaded.id]})),409)
    await call('POST','/api/drive/action',request('owner',{action:'trash',ids:[uploaded.id]}))
    await call('POST','/api/drive/action',request('owner',{action:'purge',ids:[uploaded.id]}))
    expect(store.one('SELECT id FROM files WHERE id=?',uploaded.id)).toBeNull()
  })

  it('exposes boolean linkActive on admin player drive without leaking share capabilities and keeps privacy and audits',async()=>{
    store.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('files-admin','Files Admin','#82dfbf',50,'[\"files.manage\"]','[]',0)")
    store.run("INSERT INTO membership(userId,roleId) VALUES('editor','files-admin')")
    const now=new Date().toISOString()
    for(const [id,name,share,trashedAt] of [
      ['plain-file','plain.txt',null,null],
      ['public-file','public.txt','secret-public-key',null],
      ['water-file','water.mp4',null,null],
      ['both-file','both.mp4','secret-both-key',null],
      ['trashed-file','trashed.txt','secret-trashed-key',now]
    ] as const){
      writeFileSync(join(store.config.dir,'blobs',id),'hello')
      store.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,share,trashedAt) VALUES(?,?,?,?,?,?,?,?)',
        id,'owner',name,5,'text/plain',now,share,trashedAt)
    }
    store.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?)','secret-water-only','water-file','owner',now)
    store.run('INSERT INTO watermedia_links(id,fileId,ownerId,createdAt) VALUES(?,?,?,?)','secret-water-both','both-file','owner',now)

    await problem(()=>call('GET','/api/admin/users/:id/drive',request('viewer'),{id:'owner'}),403)
    const adminView=await call('GET','/api/admin/users/:id/drive',request('editor'),{id:'owner'}) as {
      user:{id:string,name:string},files:Array<Record<string,unknown>>
    }
    expect(adminView.user).toEqual({id:'owner',name:'Owner'})
    expect(adminView.files.map(file=>({id:file.id,linkActive:file.linkActive}))).toEqual([
      {id:'both-file',linkActive:true},
      {id:'plain-file',linkActive:false},
      {id:'public-file',linkActive:true},
      {id:'water-file',linkActive:true}
    ])
    for(const file of adminView.files){
      expect(file).not.toHaveProperty('share')
      expect(file).not.toHaveProperty('shareName')
      expect(file).not.toHaveProperty('shareUrl')
      expect(file).not.toHaveProperty('waterUri')
    }
    const serialized=JSON.stringify(adminView)
    expect(serialized).not.toContain('secret-public-key')
    expect(serialized).not.toContain('secret-both-key')
    expect(serialized).not.toContain('secret-water-only')
    expect(serialized).not.toContain('secret-water-both')

    await call('POST','/api/files/:id/share',request('editor',{enabled:false}),{id:'water-file'})
    await call('POST','/api/files/:id/share',request('editor',{enabled:false}),{id:'both-file'})
    const afterRevoke=await call('GET','/api/admin/users/:id/drive',request('editor'),{id:'owner'}) as {
      files:Array<{id:string,linkActive:boolean}>
    }
    expect(afterRevoke.files.find(file=>file.id==='water-file')?.linkActive).toBe(false)
    expect(afterRevoke.files.find(file=>file.id==='both-file')?.linkActive).toBe(false)
    expect(afterRevoke.files.find(file=>file.id==='public-file')?.linkActive).toBe(true)

    const audits=store.all<{actor:string,operation:string,target:string}>('SELECT actor,operation,target FROM audit ORDER BY id')
    expect(audits).toContainEqual({actor:'editor',operation:'drive.read',target:'owner'})
    expect(audits).toContainEqual({actor:'editor',operation:'file.revoke',target:'water-file'})
    expect(audits).toContainEqual({actor:'editor',operation:'file.revoke',target:'both-file'})

    await call('POST','/api/drive/access',request('owner',{id:'public-file',name:'Viewer',role:'viewer'}))
    const viewerDrive=await call('GET','/api/drive',request('viewer')) as {files:Array<Record<string,unknown>>}
    const sharedWithViewer=viewerDrive.files.find(file=>file.id==='public-file')
    expect(sharedWithViewer).not.toHaveProperty('share')
    expect(sharedWithViewer).not.toHaveProperty('shareUrl')
    expect(sharedWithViewer).not.toHaveProperty('linkActive')
  })

  it('migrates an existing files table and preserves its records',()=>{
    store.db.close()
    const path=join(directory,'old','mediachat.sqlite')
    mkdirSync(join(directory,'old'),{recursive:true})
    const old=new Database(path,{create:true})
    old.exec("CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT,email TEXT,password TEXT); CREATE TABLE files(id TEXT PRIMARY KEY,ownerId TEXT NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,mime TEXT NOT NULL,createdAt TEXT NOT NULL,share TEXT UNIQUE); INSERT INTO users VALUES('old-user','Old','old@example.test','pw'); INSERT INTO files VALUES('old-file','old-user','old.txt',4,'text/plain','2020-01-01',NULL);")
    old.close()
    const migrated=new Store({dir:join(directory,'old'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
    try{
      expect(migrated.one<{name:string,parentId:string|null,starred:number,trashedAt:string|null}>('SELECT name,parentId,starred,trashedAt FROM files WHERE id=?','old-file')).toEqual({name:'old.txt',parentId:null,starred:0,trashedAt:null})
      expect(migrated.one('SELECT id FROM drive_grants')).toBeNull()
    }finally{migrated.db.close()}
  })
})
