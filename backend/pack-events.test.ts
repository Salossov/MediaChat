import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash} from './core'
import {createService} from './service'

test('streams only the effective published release to active desktop sessions',async()=>{
  const reserve=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()})
  const port=reserve.port
  await reserve.stop(true)
  const origin=`http://127.0.0.1:${port}`
  const dir=mkdtempSync(join(tmpdir(),'mc-pack-events-'))
  const mods=join(dir,'mods')
  const {app,db}=createService({dir,origin,mods,serverKey:'test',exe:join(dir,'unused.exe')})
  const eventsUrl=origin+'/api/pack/events'
  const controllers:AbortController[]=[]

  function authorize(token:string){return {Authorization:'Bearer '+token}}
  async function connect(token:string){
    const abort=new AbortController()
    controllers.push(abort)
    const response=await fetch(eventsUrl,{headers:authorize(token),signal:abort.signal})
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    expect(response.headers.get('cache-control')).toContain('no-transform')
    const reader=response.body!.getReader()
    const decoder=new TextDecoder()
    let pending=''
    return async()=>{
      while(!pending.includes('\n\n')){
        const {done,value}=await reader.read()
        if(done)return null
        pending+=decoder.decode(value,{stream:true})
      }
      const end=pending.indexOf('\n\n')
      const frame=pending.slice(0,end)
      pending=pending.slice(end+2)
      expect(frame).toStartWith('event: pack\ndata: ')
      return JSON.parse(frame.slice('event: pack\ndata: '.length)) as {version:string|null,name:string|null}
    }
  }
  async function change(path:string,body?:object){
    const response=await fetch(origin+'/api/pack/admin/'+path,{
      method:body?'POST':'DELETE',
      headers:{Cookie:'mc_session=owner-token','Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined
    })
    const result=await response.json()
    expect(response.status).toBe(200)
    return result
  }

  app.listen({hostname:'127.0.0.1',port})
  try{
    writeFileSync(join(mods,'MediaChat.jar'),'fixture jar')
    for(const user of ['owner','stable','tester']){
      db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',user,user,user+'@example.test','test')
      db.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(user+'-token'),user,user==='owner'?'web':'desktop',Date.now()+60_000)
    }
    db.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
    db.run('INSERT INTO sessions VALUES(?,?,?,?)',hash('game-token'),'stable','game',Date.now()+60_000)
    for(const [headers,status] of [
      [{Cookie:'mc_session=owner-token'},401],
      [authorize('game-token'),403],
      [{...authorize('stable-token'),Origin:'https://other.example.test'},403]
    ] as const){
      const response=await fetch(eventsUrl,{headers})
      expect(response.status).toBe(status)
      await response.text()
    }

    const stable=await connect('stable-token')
    const tester=await connect('tester-token')
    expect(await stable()).toEqual({version:null,name:null})
    expect(await tester()).toEqual({version:null,name:null})

    await change('access',{userId:'tester',channel:'test'})
    await change('publish',{channel:'stable',version:'1.0',name:'Stable Pack'})
    expect(await stable()).toEqual({version:'1.0',name:'Stable Pack'})
    expect(await tester()).toEqual({version:'1.0',name:'Stable Pack'})

    await change('publish',{channel:'test',version:'1.0',name:'Test Pack'})
    expect(await tester()).toEqual({version:'1.0',name:'Test Pack'})
    await change('publish',{channel:'stable',version:'2.0',name:'Stable Pack'})
    expect(await stable()).toEqual({version:'2.0',name:'Stable Pack'})
    await change('publish',{channel:'test',version:'test-2',name:'Test Pack'})
    expect(await tester()).toEqual({version:'test-2',name:'Test Pack'})
    await change('rollback',{channel:'test',version:'1.0'})
    expect(await tester()).toEqual({version:'1.0',name:'Test Pack'})

    await change('access/tester')
    expect(await tester()).toEqual({version:'2.0',name:'Stable Pack'})
    await change('access',{userId:'tester',channel:'test'})
    expect(await tester()).toEqual({version:'1.0',name:'Test Pack'})
    await change('access',{userId:'tester',channel:'stable'})
    expect(await tester()).toEqual({version:'2.0',name:'Stable Pack'})

    db.run('DELETE FROM sessions WHERE hash=?',hash('tester-token'))
    await change('rollback',{channel:'stable',version:'1.0'})
    expect(await stable()).toEqual({version:'1.0',name:'Stable Pack'})
    expect(await tester()).toBeNull()
    const reconnected=await connect('stable-token')
    expect(await reconnected()).toEqual({version:'1.0',name:'Stable Pack'})

    expect(await (await connect('stable-token'))()).toEqual({version:'1.0',name:'Stable Pack'})
    expect(await (await connect('stable-token'))()).toEqual({version:'1.0',name:'Stable Pack'})
    const limit=await fetch(eventsUrl,{headers:authorize('stable-token')})
    expect(limit.status).toBe(429)
    await limit.text()
    controllers.at(-1)!.abort()
    let restored=429
    const abort=new AbortController()
    controllers.push(abort)
    for(let i=0;i<20&&restored===429;i++){
      const response=await fetch(eventsUrl,{headers:authorize('stable-token'),signal:abort.signal})
      restored=response.status
      if(restored===429){
        await response.text()
        await Bun.sleep(25)
      }
    }
    expect(restored).toBe(200)
  }finally{
    for(const controller of controllers)controller.abort()
    await app.stop(true)
    db.db.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50})
  }
},15_000)
