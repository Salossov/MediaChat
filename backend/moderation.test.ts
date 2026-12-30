import {test,expect} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createService} from './service'
import {hash,secret,uuid} from './core'

test('network moderation, complaint decisions, expiry and live connection revocation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mc-moderation-'))
  const origin='http://localhost:3210',serverKey=secret()
  const {db,app}=createService({dir,origin,serverKey,exe:join(dir,'test.exe'),mods:join(dir,'mods')})
  const players=['Owner','Reporter','Subject'].map(name=>{
    const id=uuid(),web=secret(),game=secret()
    db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,name+'@example.test',secret())
    db.run("INSERT INTO membership VALUES(?,'everyone')",id)
    if(name==='Owner')db.run('INSERT INTO instance_owners(userId) VALUES(?)',id)
    for(const [kind,key] of [['web',web],['game',game]])db.run('INSERT INTO sessions VALUES(?,?,?,?)',hash(key),id,kind,Date.now()+60_000)
    return {name,id,web,game}
  })
  const [owner,reporter,user]=players
  const api=async(path:string,key:string,data?:object,status=200)=>{
    const headers=new Headers({host:'localhost:3210',origin,'content-type':'application/json'})
    if(players.some(p=>p.web===key))headers.set('cookie','mc_session='+key)
    else headers.set('authorization','Bearer '+key)
    const res=await app.handle(new Request(origin+'/api/'+path,{method:data?'POST':'GET',headers,body:JSON.stringify(data)}))
    const result=await res.json() as any
    expect(res.status,path+': '+JSON.stringify(result)).toBe(status)
    return result
  }
  try{
    const reason='Спам в общем канале',name=user.name
    const complaint=await api('complaints',reporter.web,{name,reason})
    await api('complaints',reporter.web,{name,reason},409)
    await api('admin/moderation',reporter.web,undefined,403)
    await api('admin/moderation',owner.web,{name:owner.name,kind:'ban',reason},403)
    const nonce=secret(),profileId=uuid()
    const {ticket}=await api('game/ticket',user.game,{nonce})
    const {connectionId}=await api('game/verify',serverKey,{ticket,profileId,nonce,onlineMode:true})
    const refresh=async()=> (await api('game/refresh',serverKey,{id:user.id,connectionId})).permissions
    expect(await refresh()).toContain('game.join')
    const mute=await api('admin/moderation',owner.web,{name,kind:'mute',minutes:15,reason})
    expect(await refresh()).not.toContain('chat.send')
    const message={channelId:'global',clientId:uuid(),text:'Привет'}
    await api('chat/send',user.game,message,403)
    db.run('UPDATE sanctions SET untilAt=? WHERE id=?',new Date(0).toISOString(),mute.id)
    await api('chat/send',user.game,message)
    const ban=await api('admin/moderation',owner.web,{name,kind:'ban',reason})
    expect(await refresh()).not.toContain('game.join')
    await api('game/ticket',user.game,{nonce},403)
    await api('admin/moderation/'+ban.id+'/revoke',owner.web,{})
    expect(await refresh()).toContain('game.join')
    await api('admin/complaints/'+complaint.id+'/resolve',owner.web,{resolution:'Проверено'})
    expect((await api('notifications',reporter.web)).notifications[0].kind).toBe('moderation.result')
    expect((await api('admin/moderation?name=subject',owner.web)).sanctions.length).toBe(2)
    await api('logout',user.game,{})
    expect(await refresh()).toEqual([])
  }finally{
    db.db.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
