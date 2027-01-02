import {afterEach,beforeEach,describe,expect,it} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,now,Problem,secret,Store,type Params,type RoleColorStop,type Routes} from './core'
import {chat} from './chat'
import {community} from './community'
import {closeEvents,events} from './events'
import {administration} from './roles'
import {servers} from './servers'

type Handler=(req:Request,params:Params)=>unknown
let directory:string
let store:Store
let handlers:Map<string,Handler>
const tokens={owner:'owner-game-token',guest:'guest-game-token',outsider:'outsider-game-token'}
function request(user:keyof typeof tokens='owner',body?:unknown){
  return new Request('http://localhost/api/chat',{
    method:body===undefined?'GET':'POST',
    headers:{authorization:'Bearer '+tokens[user],...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body)
  })
}
async function call(method:string,path:string,req:Request,params:Params={}){
  const handler=handlers.get(method+' '+path)
  if(!handler)throw new Error('Missing handler '+method+' '+path)
  return await handler(req,params)
}
async function problem(run:()=>unknown,status:number){
  try{await run();throw new Error('Expected request to fail')}
  catch(error){expect(error).toBeInstanceOf(Problem);expect((error as Problem).status).toBe(status)}
}
beforeEach(()=>{
  directory=mkdtempSync(join(tmpdir(),'mediachat-chat-test-'))
  store=new Store({dir:join(directory,'db'),origin:'http://localhost',serverKey:'test',mods:directory,exe:join(directory,'unused.exe')})
  for(const [id,name,key] of [['owner','Owner',tokens.owner],['guest','Guest',tokens.guest],['outsider','Outsider',tokens.outsider]]){
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,name,id+'@example.test','test')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),id,'game',Date.now()+60_000)
    store.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",id)
  }
  handlers=new Map()
  chat(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
})
afterEach(()=>{
  handlers.clear()
  store.db.close()
  Bun.gc(true)
  rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:75})
})

describe('chat routes',()=>{
  it('preserves a stored two-color role when opening a legacy SQLite database',()=>{
    const dir=join(directory,'legacy-gradients')
    mkdirSync(dir)
    const legacy=new Database(join(dir,'mediachat.sqlite'))
    try{
      legacy.exec(`CREATE TABLE roles(id TEXT PRIMARY KEY,name TEXT NOT NULL,color TEXT NOT NULL,position INTEGER NOT NULL,
        allow TEXT NOT NULL,deny TEXT NOT NULL,system INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE role_gradients(roleId TEXT PRIMARY KEY REFERENCES roles(id) ON DELETE CASCADE,gradientEnd TEXT NOT NULL);
        INSERT INTO roles VALUES('legacy','Legacy','#123456',1,'[]','[]',0);
        INSERT INTO role_gradients VALUES('legacy','#abcdef');`)
    }finally{legacy.close()}
    const migrated=new Store({...store.config,dir})
    try{
      expect(migrated.roles().find(role=>role.id==='legacy')?.gradientStops).toEqual([
        {color:'#123456',position:0},{color:'#abcdef',position:100},
      ])
      expect(migrated.one('SELECT gradientStops FROM role_gradients WHERE roleId=?','legacy')).toEqual({gradientStops:null})
    }finally{migrated.db.close()}
  })

  it('uses the highest assigned role palette in chat history and player identities',async()=>{
    administration(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
    const adminToken='owner-web-role-palette'
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(adminToken),'owner','web',Date.now()+60_000)
    const admin=(method:string,path:string,body?:unknown,params:Params={})=>call(method,path,new Request('http://localhost'+path,{
      method,headers:{cookie:'mc_session='+adminToken,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    }),params)
    const rolePath='/api/admin/roles'
    const savedRole={name:'Ribbon',color:'#1a8b7c',position:20,allow:[],deny:[]}
    function palette(positions:number[]):RoleColorStop[]{
      const colors=['#1a8b7c','#208c96','#46a9bd','#82b0f3','#a097ed','#ae8fe3','#b98ae0']
      return positions.map((position,index)=>({color:colors[index]!,position}))
    }
    const fiveStops=palette([0,5,45,90,100])
    const sixStops=palette([0,5,22,45,90,100])
    const sevenStops=palette([0,5,22,45,76,90,100])
    const {id}=await admin('POST',rolePath,{...savedRole,gradientStops:fiveStops}) as {id:string}
    const lower=await admin('POST',rolePath,{...savedRole,name:'Basic',position:10,color:'#87cab0'}) as {id:string}
    await admin('POST','/api/admin/users/:id',{roleIds:[lower.id,id]},{id:'guest'})
    const getRole=async()=>{
      const {roles}=await admin('GET','/api/admin') as {roles:Array<{id:string,color:string,gradientStops:RoleColorStop[]|null}>}
      return roles.find(role=>role.id===id)
    }
    expect(await getRole()).toMatchObject({gradientStops:fiveStops})
    for(const stops of [sixStops,sevenStops]){
      await admin('POST',rolePath,{...savedRole,id,gradientStops:stops})
      expect(await getRole()).toMatchObject({gradientStops:stops})
    }
    for(const gradientStops of [
      palette([0,22,22,45,100]),palette([0,45,22,100]),palette([1,100]),palette([0,99]),
      palette([0,22.5,100]),palette([0,101]),palette([0]),[...sevenStops,{color:'#ffffff',position:100}],
      [{color:'url(about:blank)',position:0},{color:'#b98ae0',position:100}],
    ])await problem(()=>admin('POST',rolePath,{...savedRole,id,gradientStops}),400)
    await admin('POST',rolePath,{...savedRole,id,color:'#ffffff'})
    expect(await getRole()).toMatchObject({color:'#1a8b7c',gradientStops:sevenStops})

    const send=(sender:'guest'|'outsider')=>call('POST','/api/chat/send',request(sender,{channelId:'global',clientId:'palette-test',text:'Hi'}))
    expect(await send('guest')).toMatchObject({message:{senderNameColors:sevenStops}})
    expect(await send('outsider')).toMatchObject({message:{senderNameColors:[]}})
    const roster=await call('POST','/api/chat/players',request('owner',{roster:true})) as {players:unknown[]}
    expect(roster.players).toContainEqual(expect.objectContaining({id:'guest',nameColors:sevenStops}))
    const playerRequest=new Request('http://localhost/api/chat/player?userId=guest',{headers:{authorization:'Bearer '+tokens.owner}})
    expect(await call('GET','/api/chat/player',playerRequest)).toMatchObject({nameColors:sevenStops})

    await admin('POST',rolePath,{...savedRole,id,gradientStops:null})
    const history=()=>call('POST','/api/chat/history',request('owner',{channelId:'global'})) as Promise<{messages:Array<{senderId:string,senderNameColors:RoleColorStop[]}>}>
    expect((await history()).messages.find(message=>message.senderId==='guest')?.senderNameColors).toEqual([{color:'#1a8b7c',position:0}])
    await admin('POST','/api/admin/roles/:id/delete',undefined,{id})
    expect((await history()).messages.find(message=>message.senderId==='guest')?.senderNameColors).toEqual([{color:'#87cab0',position:0}])
    expect(store.one('SELECT 1 FROM role_gradients WHERE roleId=?',id)).toBeNull()
  })

  it('shares a monotonic read position between web and game and opens the unread anchor',async()=>{
    const webToken='guest-web-read-position'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(webToken),'guest','web',Date.now()+60_000)
    const send=async(clientId:string,channelId='global')=>{
      const result=await call('POST','/api/chat/send',request('owner',{channelId,clientId,text:clientId})) as {message:{id:string}}
      return result.message.id
    }
    const first=await send('first')
    const second=await send('second')
    const foreign=await send('other','server')
    store.run('UPDATE chat_messages SET createdAt=? WHERE id=?','2026-01-01T10:00:00.000Z',first)
    store.run('UPDATE chat_messages SET createdAt=? WHERE id=?','2026-01-01T10:01:00.000Z',second)
    const snapshot=async(req:Request)=>{
      const result=await call('GET','/api/chat',req) as {channels:Array<{channel:{id:string,firstUnreadId:string|null,lastReadId:string|null,unreadCount:number}}>}
      return result.channels.find(entry=>entry.channel.id==='global')!.channel
    }
    expect(await snapshot(request('guest'))).toMatchObject({firstUnreadId:first,lastReadId:null,unreadCount:2})
    const history=await call('POST','/api/chat/history',request('guest',{channelId:'global',around:first})) as {messages:Array<{id:string}>}
    expect(history.messages.map(message=>message.id)).toEqual([first,second])
    expect(await call('POST','/api/chat/read',request('guest',{channelId:'global',messageId:second}))).toEqual({firstUnreadId:null,lastReadId:second,unreadCount:0})
    const webRequest=new Request('http://localhost/api/chat',{headers:{cookie:'mc_session='+webToken}})
    expect(await snapshot(webRequest)).toMatchObject({lastReadId:second,unreadCount:0})
    expect(await call('POST','/api/chat/read',request('guest',{channelId:'global',messageId:first}))).toMatchObject({lastReadId:second})
    await problem(()=>call('POST','/api/chat/read',request('guest',{channelId:'global',messageId:foreign})),404)
  })

  it('keeps reply references within the visible channel and targets private notices',async()=>{
    community(store,((method,path,handler)=>handlers.set(method+' '+path,handler)) as Routes)
    const dm=await call('POST','/api/chat/dm',request('guest',{userId:'owner'})) as {channel:{id:string}}
    const id=dm.channel.id
    const sent=await call('POST','/api/chat/send',request('guest',{channelId:id,clientId:'original',text:'Hi'})) as {message:{id:string}}
    const replied=await call('POST','/api/chat/send',request('owner',{channelId:id,clientId:'reply',text:'Hello',replyToId:sent.message.id})) as {message:{id:string,replyToId:string}}
    expect(replied.message).toMatchObject({replyToId:sent.message.id,reply:{id:sent.message.id,senderName:'Guest',text:'Hi'}})
    await problem(()=>call('POST','/api/chat/send',request('owner',{channelId:'global',clientId:'cross-channel',text:'No',replyToId:sent.message.id})),404)
    await problem(()=>call('POST','/api/chat/history',request('outsider',{channelId:id,around:sent.message.id})),403)
    const webToken='guest-notice-web'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(webToken),'guest','web',Date.now()+60_000)
    const notices=await call('GET','/api/notifications',new Request('http://localhost/api/notifications',{headers:{cookie:'mc_session='+webToken}})) as {notifications:unknown[]}
    expect(notices.notifications).toContainEqual(expect.objectContaining({kind:'chat.dm',channelId:id,messageId:replied.message.id}))
  })

  it('continues a deep anchored history without missing or repeating messages',async()=>{
    const ids=Array.from({length:101},(_,index)=>'page-'+String(index).padStart(3,'0'))
    store.atomic(()=>{
      for(const [index,id] of ids.entries()){
        store.run('INSERT INTO chat_messages(id,channelId,senderId,clientId,text,createdAt) VALUES(?,?,?,?,?,?)',
          id,'global','owner',id,id,new Date(Date.UTC(2026,0,1,0,0,index)).toISOString())
      }
    })
    const history=async(cursor:{around?:string;after?:string})=>await call('POST','/api/chat/history',
      request('guest',{channelId:'global',...cursor})) as {messages:Array<{id:string}>,hasNewer:boolean}
    const anchor=await history({around:ids[0]})
    expect(anchor.hasNewer).toBe(true)
    const next=await history({after:anchor.messages.at(-1)!.id})
    expect(next.hasNewer).toBe(true)
    const last=await history({after:next.messages.at(-1)!.id})
    expect(last.hasNewer).toBe(false)
    expect([...anchor.messages,...next.messages,...last.messages].map(({id})=>id)).toEqual(ids)
  })

  it('keeps GET player list avatar shape and game POST shape for web and game sessions',async()=>{
    store.run('UPDATE users SET skin=?,revision=? WHERE id=?',Buffer.from('skin-bytes'),9,'guest')
    const key='owner-web-token'
    const desktopKey='owner-desktop-token'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),'owner','web',Date.now()+60_000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(desktopKey),'owner','desktop',Date.now()+60_000)
    const webRequest=new Request('http://localhost/api/chat/players',{headers:{cookie:'mc_session='+key}})
    const webPostRequest=new Request('http://localhost/api/chat/players',{
      method:'POST',
      headers:{cookie:'mc_session='+key,'content-type':'application/json'},
      body:JSON.stringify({})
    })
    const desktopRequest=new Request('http://localhost/api/chat/players',{headers:{authorization:'Bearer '+desktopKey}})
    const web=await call('GET','/api/chat/players',webRequest) as {players:Array<{id:string,name:string,chatNameStyle:string,nameColors:RoleColorStop[],avatarUrl:string|null}>}
    expect(web.players).toContainEqual({id:'guest',name:'Guest',chatNameStyle:'minecraft',nameColors:[],avatarUrl:'/api/looks/guest/skin?v=9'})
    expect(web.players).toContainEqual({id:'outsider',name:'Outsider',chatNameStyle:'minecraft',nameColors:[],avatarUrl:null})
    const gameGet=await call('GET','/api/chat/players',request()) as typeof web
    expect(gameGet.players).toEqual(web.players)
    const game=await call('POST','/api/chat/players',request('owner',{})) as {players:Array<Record<string,unknown>>}
    expect(game.players).toContainEqual({id:'guest',name:'Guest',chatNameStyle:'minecraft',nameColors:[]})
    expect(game.players.find(player=>player.id==='guest')).not.toHaveProperty('avatarUrl')
    const webPost=await call('POST','/api/chat/players',webPostRequest) as typeof game
    expect(webPost.players).toEqual(game.players)
    store.run('UPDATE users SET minecraftName=?,avatar=?,avatarRevision=? WHERE id=?','GuestMC',Buffer.from('avatar'),3,'guest')
    const roster=await call('POST','/api/chat/players',request('owner',{roster:true})) as typeof game
    expect(roster.players).toContainEqual({
      id:'guest',name:'Guest',minecraftName:'GuestMC',handle:'guest',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:'/api/looks/guest/avatar?v=3',skinUrl:'/api/looks/guest/skin?v=9',profileId:null,
    })
    await problem(()=>call('GET','/api/chat/players',desktopRequest),403)
    await problem(()=>call('POST','/api/chat/players',new Request('http://localhost/api/chat/players',{
      method:'POST',headers:{authorization:'Bearer '+desktopKey,'content-type':'application/json'},body:'{}'
    })),403)
  })

  it('creates server and global channels and stores retry-safe messages',async()=>{
    const snapshot=await call('GET','/api/chat',request()) as {channels:Array<{channel:{id:string}}>,user:{id:string}}
    expect(snapshot.user.id).toBe('owner')
    expect(snapshot.channels.map(row=>row.channel.id).sort()).toEqual(['global','server'])
    const body={channelId:'global',clientId:'retry-1',text:'Hello'}
    const first=await call('POST','/api/chat/send',request('owner',body)) as {message:{id:string}}
    const retry=await call('POST','/api/chat/send',request('owner',body)) as {message:{id:string}}
    expect(retry.message.id).toBe(first.message.id)
    expect(store.one<{count:number}>('SELECT count(*) count FROM chat_messages')?.count).toBe(1)
  })

  it('rejects commands and prevents duplicate retry keys from crossing channels',async()=>{
    await problem(()=>call('POST','/api/chat/send',request('owner',{channelId:'server',clientId:'command',text:'/give @p dirt'})),400)
    await call('POST','/api/chat/send',request('owner',{channelId:'server',clientId:'same-key',text:'first'}))
    await problem(()=>call('POST','/api/chat/send',request('owner',{channelId:'global',clientId:'same-key',text:'second'})),409)
  })

  it('creates groups, requires membership, supports joins and reactions',async()=>{
    const created=await call('POST','/api/chat/group',request('owner',{
      title:'Builders',access:'open',fullHistory:true,members:[]
    })) as {channel:{id:string}}
    await problem(()=>call('POST','/api/chat/send',request('guest',{channelId:created.channel.id,clientId:'blocked',text:'No'})),403)
    const joined=await call('POST','/api/chat/join',request('guest',{channelId:created.channel.id})) as {ok:boolean}
    expect(joined.ok).toBe(true)
    const sent=await call('POST','/api/chat/send',request('guest',{channelId:created.channel.id,clientId:'group-1',text:'Build here'})) as {message:{id:string}}
    store.run('UPDATE users SET avatar=?,avatarRevision=2 WHERE id=?',Buffer.from('avatar-bytes'),'guest')
    const history=await call('POST','/api/chat/history',request('owner',{channelId:created.channel.id})) as {messages:unknown[]}
    expect(history.messages).toEqual([expect.objectContaining({id:sent.message.id,senderName:'Guest',
      senderAvatarUrl:'/api/looks/guest/avatar?v=2',reactions:[]})])
    const reaction=await call('POST','/api/chat/react',request('owner',{messageId:sent.message.id,emoji:':heart:'})) as {reactions:Array<{emoji:string,count:number,me:number}>}
    expect(reaction.reactions).toEqual([{emoji:':heart:',count:1,me:1}])
    const other=await call('POST','/api/chat/react',request('guest',{messageId:sent.message.id,emoji:':laugh:'})) as typeof reaction
    expect(other.reactions).toContainEqual({emoji:':laugh:',count:1,me:1})
    const removed=await call('POST','/api/chat/react',request('owner',{messageId:sent.message.id,emoji:':heart:'})) as typeof reaction
    expect(removed.reactions).toEqual([{emoji:':laugh:',count:1,me:0}])
  })

  it('requires a web cookie or game bearer session with game scope permissions',async()=>{
    const webToken='web-token'
    const desktopToken='desktop-token'
    const ownerWeb='owner-scoped-web'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(webToken),'outsider','web',Date.now()+60_000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(desktopToken),'owner','desktop',Date.now()+60_000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(ownerWeb),'owner','web',Date.now()+60_000)
    await problem(()=>call('GET','/api/chat',new Request('http://localhost/api/chat',{headers:{authorization:'Bearer '+webToken}})),401)
    await problem(()=>call('GET','/api/chat',new Request('http://localhost/api/chat',{headers:{cookie:'mc_session='+tokens.owner}})),401)
    await problem(()=>call('GET','/api/chat',new Request('http://localhost/api/chat',{headers:{authorization:'Bearer '+desktopToken}})),403)
    store.run("DELETE FROM membership WHERE userId='outsider' AND roleId='everyone'")
    store.run("INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES('game-only','Game only','#abcdef',1,'[\"game.join\"]','[]',0)")
    store.run("INSERT INTO membership(userId,roleId) VALUES('outsider','game-only')")
    await problem(()=>call('POST','/api/chat/send',request('outsider',{channelId:'server',clientId:'denied',text:'No'})),403)
    await problem(()=>call('POST','/api/chat/send',new Request('http://localhost/api/chat/send',{
      method:'POST',headers:{cookie:'mc_session='+webToken,'content-type':'application/json'},
      body:JSON.stringify({channelId:'server',clientId:'denied-web',text:'No'})
    })),403)
    // Owner without groups.create role is still denied under s.gameUser scope on web cookie
    store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner')
    store.run("DELETE FROM membership WHERE userId='owner' AND roleId='everyone'")
    store.run("INSERT INTO membership(userId,roleId) VALUES('owner','game-only')")
    await problem(()=>call('POST','/api/chat/group',new Request('http://localhost/api/chat/group',{
      method:'POST',headers:{cookie:'mc_session='+ownerWeb,'content-type':'application/json'},
      body:JSON.stringify({title:'Bypass',access:'open',fullHistory:true,members:[]})
    })),403)
  })

  it('includes minecraftName and permanent handle on snapshot user and messages without changing senderName',async()=>{
    store.run('UPDATE users SET name=?,minecraftName=? WHERE id=?','OwnerDisplay','OwnerMc','owner')
    store.run('INSERT INTO account_handles(userId,handle) VALUES(?,?) ON CONFLICT(userId) DO UPDATE SET handle=excluded.handle','owner','owner_perm')
    store.run('UPDATE users SET avatar=?,avatarRevision=3,skin=?,revision=5 WHERE id=?',Buffer.from('av'),Buffer.from('sk'),'owner')

    const sent=await call('POST','/api/chat/send',request('owner',{channelId:'global',clientId:'id-1',text:'Hi'})) as {message:Record<string,unknown>}
    const retried=await call('POST','/api/chat/send',request('owner',{channelId:'global',clientId:'id-1',text:'Hi'})) as {message:Record<string,unknown>}
    for(const msg of [sent.message,retried.message]){
      expect(msg).toMatchObject({
        senderId:'owner',
        senderName:'OwnerDisplay',
        senderMinecraftName:'OwnerMc',
        senderHandle:'owner_perm',
        senderAvatarUrl:'/api/looks/owner/avatar?v=3',
        senderSkinUrl:'/api/looks/owner/skin?v=5',
        senderProfileId:null,
      })
    }

    const fallbackSent=await call('POST','/api/chat/send',request('guest',{channelId:'global',clientId:'id-2',text:'Fallback'})) as {message:Record<string,unknown>}
    expect(fallbackSent.message).toMatchObject({
      senderId:'guest',
      senderName:'Guest',
      senderMinecraftName:'Guest',
      senderHandle:'guest',
    })

    const getSnap=await call('GET','/api/chat',request('owner')) as {user:Record<string,unknown>,channels:Array<{channel:{id:string},messages:Array<Record<string,unknown>>}>}
    const postSnap=await call('POST','/api/chat/snapshot',request('owner',{})) as typeof getSnap
    for(const snap of [getSnap,postSnap]){
      expect(snap.user).toMatchObject({
        id:'owner',
        name:'OwnerDisplay',
        minecraftName:'OwnerMc',
        handle:'owner_perm',
        avatarUrl:'/api/looks/owner/avatar?v=3',
      })
      const globalMessages=snap.channels.find(c=>c.channel.id==='global')!.messages
      expect(globalMessages.find(m=>m.id===sent.message.id)).toMatchObject({
        senderName:'OwnerDisplay',
        senderMinecraftName:'OwnerMc',
        senderHandle:'owner_perm',
      })
      expect(globalMessages.find(m=>m.id===fallbackSent.message.id)).toMatchObject({
        senderName:'Guest',
        senderMinecraftName:'Guest',
        senderHandle:'guest',
      })
    }

    const history=await call('POST','/api/chat/history',request('owner',{channelId:'global'})) as {messages:Array<Record<string,unknown>>}
    expect(history.messages.find(m=>m.id===sent.message.id)).toMatchObject({
      senderName:'OwnerDisplay',
      senderMinecraftName:'OwnerMc',
      senderHandle:'owner_perm',
    })
  })

  it('supports opt-in exact permanent handle lookup on /api/chat/players and keeps stable DM IDs',async()=>{
    store.run('INSERT INTO account_handles(userId,handle) VALUES(?,?) ON CONFLICT(userId) DO UPDATE SET handle=excluded.handle','owner','owner_handle')
    store.run('INSERT INTO account_handles(userId,handle) VALUES(?,?) ON CONFLICT(userId) DO UPDATE SET handle=excluded.handle','guest','orig_guest')
    store.run('UPDATE users SET name=?,minecraftName=?,skin=?,revision=? WHERE id=?','DisplayGuest','McGuest',Buffer.from('skin-bytes'),7,'guest')

    const key='owner-web-lookup'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(key),'owner','web',Date.now()+60_000)
    const webGet=(query='')=>new Request('http://localhost/api/chat/players'+query,{headers:{cookie:'mc_session='+key}})
    const gamePost=(body?:unknown,query='')=>new Request('http://localhost/api/chat/players'+query,{
      method:'POST',
      headers:{authorization:'Bearer '+tokens.owner,...(body===undefined?{}:{'content-type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body),
    })

    // Default shapes include chatNameStyle (no minecraftName/handle added, no avatarUrl on POST)
    const defaultWeb=await call('GET','/api/chat/players',webGet()) as {players:Array<Record<string,unknown>>}
    const defaultWebGuest=defaultWeb.players.find(p=>p.id==='guest')!
    expect(defaultWebGuest).toEqual({id:'guest',name:'DisplayGuest',chatNameStyle:'minecraft',nameColors:[],avatarUrl:'/api/looks/guest/skin?v=7'})
    const defaultGame=await call('POST','/api/chat/players',gamePost({})) as {players:Array<Record<string,unknown>>}
    const defaultGameGuest=defaultGame.players.find(p=>p.id==='guest')!
    expect(defaultGameGuest).toEqual({id:'guest',name:'DisplayGuest',chatNameStyle:'minecraft',nameColors:[]})
    const emptyBodyGame=await call('POST','/api/chat/players',gamePost()) as {players:Array<Record<string,unknown>>}
    expect(emptyBodyGame.players.find(p=>p.id==='guest')).toEqual({id:'guest',name:'DisplayGuest',chatNameStyle:'minecraft',nameColors:[]})

    // Exact permanent handle search (case-insensitive, optional leading @)
    const foundWeb=await call('GET','/api/chat/players',webGet('?handle=%40ORIG_GUEST')) as {players:Array<Record<string,unknown>>}
    expect(foundWeb.players).toEqual([{
      id:'guest',name:'DisplayGuest',minecraftName:'McGuest',chatNameStyle:'minecraft',nameColors:[],handle:'orig_guest',avatarUrl:'/api/looks/guest/skin?v=7'
    }])
    const foundGame=await call('POST','/api/chat/players',gamePost({handle:'@orig_guest'})) as {players:Array<Record<string,unknown>>}
    expect(foundGame.players).toEqual([{id:'guest',name:'DisplayGuest',minecraftName:'McGuest',chatNameStyle:'minecraft',nameColors:[],handle:'orig_guest'}])
    expect(foundGame.players[0]).not.toHaveProperty('avatarUrl')
    const foundQueryPost=await call('POST','/api/chat/players',gamePost({},'?handle=orig_guest')) as {players:Array<Record<string,unknown>>}
    expect(foundQueryPost.players).toEqual([{id:'guest',name:'DisplayGuest',minecraftName:'McGuest',chatNameStyle:'minecraft',nameColors:[],handle:'orig_guest'}])

    // Does not match display name, minecraftName, prefix, or self
    for(const miss of ['DisplayGuest','McGuest','orig_','owner_handle']){
      const res=await call('POST','/api/chat/players',gamePost({handle:miss})) as {players:unknown[]}
      expect(res.players).toEqual([])
    }
    for(const bad of ['','@','   ','a b']){
      await problem(()=>call('GET','/api/chat/players',webGet('?handle='+encodeURIComponent(bad))),400)
      await problem(()=>call('POST','/api/chat/players',gamePost({handle:bad})),400)
    }

    // Round-trip: open DM by found userId, rename user, verify DM id and handle stay immutable
    const peerId=foundGame.players[0].id as string
    const dm1=await call('POST','/api/chat/dm',request('owner',{userId:peerId})) as {channel:{id:string,title:string}}
    expect(dm1.channel.id).toBe('dm:guest:owner')
    await call('POST','/api/chat/send',request('guest',{channelId:dm1.channel.id,clientId:'dm-1',text:'Hey'}))
    store.run('UPDATE users SET name=?,minecraftName=? WHERE id=?','RenamedGuest','RenamedMc','guest')
    const dm2=await call('POST','/api/chat/dm',request('owner',{userId:peerId})) as {channel:{id:string,title:string},messages:Array<Record<string,unknown>>}
    expect(dm2.channel.id).toBe('dm:guest:owner')
    expect(dm2.channel.title).toBe('RenamedGuest')
    expect(dm2.messages[0]).toMatchObject({
      senderId:'guest',
      senderName:'RenamedGuest',
      senderMinecraftName:'RenamedMc',
      senderHandle:'orig_guest',
    })
  })

  it('supports handle prefix autocomplete even when server presence tables are absent',async()=>{
    store.run('INSERT INTO account_handles(userId,handle) VALUES(?,?) ON CONFLICT(userId) DO UPDATE SET handle=excluded.handle','guest','orig_guest')
    store.run('UPDATE users SET name=?,minecraftName=? WHERE id=?','DisplayGuest','McGuest','guest')
    const res=await call('POST','/api/chat/players',request('owner',{query:'@orig_'})) as {players:Array<Record<string,unknown>>}
    expect(res.players).toEqual([{
      id:'guest',
      name:'DisplayGuest',
      handle:'orig_guest',
      minecraftName:'McGuest',
      chatNameStyle:'minecraft',
      nameColors:[],
      avatarUrl:null,
      skinUrl:null,
      profileId:null,
      online:false,
    }])
    expect(res.players[0]).not.toHaveProperty('serverName')
  })
})

describe('player autocomplete presence and offline DM delivery',()=>{
  let dir:string
  let s:Store
  let h:Map<string,Handler>
  let serverKey:string
  const admin={id:'adm-1',name:'Admin',web:'adm-web-token'}
  const alice={id:'u-alice',name:'Alice',game:'alice-tok',profile:'11111111-1111-4111-8111-111111111111'}
  const bob={id:'u-bob',name:'Bob',handle:'bob_offline',profile:'22222222-2222-4222-8222-222222222222'}
  const carol={id:'u-carol',name:'Carol',handle:'alex_pub',profile:'33333333-3333-4333-8333-333333333333'}
  const dave={id:'u-dave',name:'Dave',handle:'alex_priv',profile:'44444444-4444-4444-8444-444444444444'}
  const eve={id:'u-eve',name:'Eve',handle:'alex_ambig',profile:'55555555-5555-4555-8555-555555555555'}
  const frank={id:'u-frank',name:'Frank',handle:'alex_stale',profile:'66666666-6666-4666-8666-666666666666'}
  const grace={id:'u-grace',name:'Grace',handle:'alex',profile:'77777777-7777-4777-8777-777777777777'}
  const heidi={id:'u-heidi',name:'Heidi',handle:'alexxblocked',profile:'88888888-8888-4888-8888-888888888888'}
  const ivan={id:'u-ivan',name:'Ivan',handle:'alex_banned',profile:'99999999-9999-4999-8999-999999999999'}

  const invoke=async(method:string,path:string,req:Request,params:Params={})=>{
    const fn=h.get(method+' '+path)
    if(!fn)throw new Error('Missing handler '+method+' '+path)
    return await fn(req,params)
  }
  const bearer=(token:string,method='GET',path='/api/chat',body?:unknown)=>new Request('http://localhost'+path,{
    method,
    headers:{authorization:'Bearer '+token,...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body),
  })
  const adminPost=(path:string,body:unknown)=>new Request('http://localhost'+path,{
    method:'POST',
    headers:{cookie:'mc_session='+admin.web,'content-type':'application/json'},
    body:JSON.stringify(body),
  })
  const addPlayer=(u:{id:string,name:string,handle?:string,profile?:string},opts?:{gameToken?:string,webToken?:string,mcName?:string})=>{
    s.run('INSERT INTO users(id,name,email,password,minecraftName) VALUES(?,?,?,?,?)',u.id,u.name,u.id+'@example.test','pw',opts?.mcName??null)
    s.run("INSERT INTO membership(userId,roleId) VALUES(?,'everyone')",u.id)
    s.run('INSERT INTO account_handles(userId,handle) VALUES(?,?)',u.id,(u.handle??u.name).toLowerCase())
    if(u.profile)s.run('INSERT INTO identities(userId,profileId,kind,createdAt) VALUES(?,?,?,?)',u.id,u.profile,'licensed',now())
    if(opts?.gameToken)s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(opts.gameToken),u.id,'game',Date.now()+60_000)
    if(opts?.webToken)s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(opts.webToken),u.id,'web',Date.now()+60_000)
  }

  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),'mediachat-chat-search-test-'))
    serverKey=secret()
    s=new Store({dir:join(dir,'db'),origin:'http://localhost',serverKey,mods:dir,exe:join(dir,'unused.exe')})
    h=new Map()
    const route:Routes=(method,path,fn)=>h.set(method+' '+path,fn)
    community(s,route)
    servers(s,route)
    chat(s,route)
    events(s,route)

    s.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',admin.id,admin.name,'admin@example.test','pw')
    s.run('INSERT INTO instance_owners(userId) VALUES(?)',admin.id)
    s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(admin.web),admin.id,'web',Date.now()+60_000)

    addPlayer(alice,{gameToken:alice.game})
    addPlayer(bob,{webToken:'bob-web-only',mcName:'BobMcName'})
    addPlayer(carol,{mcName:'CarolMc'})
    addPlayer(dave,{mcName:'DaveMc'})
    addPlayer(eve,{mcName:'EveMc'})
    addPlayer(frank,{mcName:'FrankMc'})
    addPlayer(grace,{mcName:'GraceMc'})
    addPlayer(heidi,{mcName:'HeidiMc'})
    addPlayer(ivan,{mcName:'IvanMc'})
  })

  afterEach(()=>{
    closeEvents(s)
    h.clear()
    s.db.close()
    Bun.gc(true)
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:75})
  })

  it('filters by permanent handle prefix, enforces privacy, and reports real Minecraft presence',async()=>{
    s.run('UPDATE users SET avatar=?,avatarRevision=4,skin=?,revision=8 WHERE id=?',Buffer.from('av'),Buffer.from('sk'),carol.id)
    s.run('INSERT INTO community_blocks(fromId,toId,createdAt) VALUES(?,?,?)',heidi.id,alice.id,now())
    s.run('INSERT INTO sanctions(id,subject,issuedBy,kind,reason,createdAt,untilAt,revoked,revokedBy) VALUES(?,?,?,?,?,?,NULL,NULL,NULL)',
      'ban-ivan',ivan.id,admin.id,'ban','test',now())

    // Register public, private, and disabled servers
    await invoke('POST','/api/admin/servers',adminPost('/api/admin/servers',{
      id:'alpha',name:'Alpha Survival',address:'alpha.example.test:25565',enabled:true,heartbeatIntervalSec:15,settings:{publicVisible:true}
    }))
    await invoke('POST','/api/admin/servers',adminPost('/api/admin/servers',{
      id:'beta',name:'Beta Creative',address:'beta.example.test:25565',enabled:true,heartbeatIntervalSec:15,settings:{publicVisible:true}
    }))
    await invoke('POST','/api/admin/servers',adminPost('/api/admin/servers',{
      id:'staging',name:'Secret Staging',address:'staging.example.test:25565',enabled:true,heartbeatIntervalSec:15,settings:{publicVisible:false}
    }))
    await invoke('POST','/api/admin/servers',adminPost('/api/admin/servers',{
      id:'old',name:'Old Server',address:'old.example.test:25565',enabled:false,heartbeatIntervalSec:15,settings:{publicVisible:true}
    }))

    // Live heartbeats: carol on public alpha, dave on private staging, eve on both alpha & beta (ambiguous)
    await invoke('POST','/api/game/servers/heartbeat',bearer(serverKey,'POST','/api/game/servers/heartbeat',{
      serverId:'alpha',sentAt:Date.now(),profileIds:[carol.profile,eve.profile],onlineCount:2
    }))
    await invoke('POST','/api/game/servers/heartbeat',bearer(serverKey,'POST','/api/game/servers/heartbeat',{
      serverId:'beta',sentAt:Date.now(),profileIds:[eve.profile],onlineCount:1
    }))
    await invoke('POST','/api/game/servers/heartbeat',bearer(serverKey,'POST','/api/game/servers/heartbeat',{
      serverId:'staging',sentAt:Date.now(),profileIds:[dave.profile],onlineCount:1
    }))
    // Stale player presence for frank on alpha
    s.run('INSERT INTO server_presence(serverId,userId,sessionId,joinedAt,lastSeen,online) VALUES(?,?,?,?,?,1)',
      'alpha',frank.id,'stale-sess',Date.now()-120_000,Date.now()-120_000)

    const res=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'  @ALEX  '})) as {players:Array<Record<string,unknown>>}
    expect(res.players.map(p=>p.id)).toEqual([grace.id,eve.id,dave.id,carol.id,frank.id])
    expect(res.players[0]).toEqual({
      id:grace.id,name:'Grace',handle:'alex',minecraftName:'GraceMc',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:null,skinUrl:null,profileId:grace.profile,online:false,
    })
    expect(res.players[1]).toEqual({
      id:eve.id,name:'Eve',handle:'alex_ambig',minecraftName:'EveMc',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:null,skinUrl:null,profileId:eve.profile,online:true,
    })
    expect(res.players[1]).not.toHaveProperty('serverName')
    expect(res.players[2]).toEqual({
      id:dave.id,name:'Dave',handle:'alex_priv',minecraftName:'DaveMc',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:null,skinUrl:null,profileId:dave.profile,online:true,
    })
    expect(res.players[2]).not.toHaveProperty('serverName')
    expect(res.players[3]).toEqual({
      id:carol.id,name:'Carol',handle:'alex_pub',minecraftName:'CarolMc',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:'/api/looks/u-carol/avatar?v=4',skinUrl:'/api/looks/u-carol/skin?v=8',
      profileId:carol.profile,online:true,serverName:'Alpha Survival',
    })
    expect(res.players[4]).toEqual({
      id:frank.id,name:'Frank',handle:'alex_stale',minecraftName:'FrankMc',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:null,skinUrl:null,profileId:frank.profile,online:false,
    })
    expect(res.players[4]).not.toHaveProperty('serverName')

    // No private account fields leaked
    for(const p of res.players){
      expect(p).not.toHaveProperty('email')
      expect(p).not.toHaveProperty('password')
      expect(p).not.toHaveProperty('quota')
      expect(p).not.toHaveProperty('roleIds')
      expect(p).not.toHaveProperty('permissions')
    }

    // Underscore is treated literally (does not match alexxblocked even without block, test with alex_ vs alexx)
    s.run('DELETE FROM community_blocks WHERE fromId=? AND toId=?',heidi.id,alice.id)
    const under=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'alex_'})) as {players:Array<{handle:string}>}
    expect(under.players.map(p=>p.handle)).toEqual(['alex_ambig','alex_priv','alex_pub','alex_stale'])

    // Percent is treated literally
    const pct=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'%'})) as {players:unknown[]}
    expect(pct.players).toEqual([])

    // Mutable display name / minecraftName do not match handle prefix search
    s.run('UPDATE users SET name=?,minecraftName=? WHERE id=?','RenamedBob','SuperAlex',bob.id)
    const byDisplay=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@super'})) as {players:unknown[]}
    expect(byDisplay.players).toEqual([])
    const byRenamed=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@renamed'})) as {players:unknown[]}
    expect(byRenamed.players).toEqual([])

    // Web-only session does NOT make Bob look online in Minecraft
    const bobFound=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@bob_'})) as {players:Array<Record<string,unknown>>}
    expect(bobFound.players).toEqual([{
      id:bob.id,name:'RenamedBob',handle:'bob_offline',minecraftName:'SuperAlex',chatNameStyle:'minecraft',nameColors:[],
      avatarUrl:null,skinUrl:null,profileId:bob.profile,online:false,
    }])

    // Server heartbeat going stale flips online back to false
    s.run('UPDATE game_servers SET lastHeartbeat=? WHERE id=?',Date.now()-120_000,'alpha')
    const afterStale=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@alex_pub'})) as {players:Array<Record<string,unknown>>}
    expect(afterStale.players[0].online).toBe(false)
    expect(afterStale.players[0]).not.toHaveProperty('serverName')

    // Invalid queries rejected; web cookie matches game bearer identically on POST {query}
    for(const bad of ['a b','@ a','bad\nquery',123]){
      await problem(()=>invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:bad})),400)
    }
    const aliceWeb='alice-web-token'
    const aliceDesktop='alice-desktop-token'
    s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(aliceWeb),alice.id,'web',Date.now()+60_000)
    s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(aliceDesktop),alice.id,'desktop',Date.now()+60_000)
    const webQuery=await invoke('POST','/api/chat/players',new Request('http://localhost/api/chat/players',{
      method:'POST',
      headers:{cookie:'mc_session='+aliceWeb,'content-type':'application/json'},
      body:JSON.stringify({query:'@alex_pub'}),
    })) as {players:Array<Record<string,unknown>>}
    const gameQuery=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@alex_pub'})) as {players:Array<Record<string,unknown>>}
    expect(webQuery.players).toEqual(gameQuery.players)
    await problem(()=>invoke('POST','/api/chat/players',bearer(aliceDesktop,'POST','/api/chat/players',{query:'@alex'})),403)
  })

  it('caps empty query autocomplete results at 20 and sorts online before offline',async()=>{
    for(let i=0;i<25;i++){
      const pad=String(i).padStart(2,'0')
      addPlayer({id:'bulk-'+pad,name:'Bulk'+pad,handle:'bulk_'+pad,profile:`aaaaaaaa-0000-4000-8000-0000000000${pad}`})
    }
    await invoke('POST','/api/admin/servers',adminPost('/api/admin/servers',{
      id:'main',name:'Main',address:'main.example.test:25565',enabled:true,heartbeatIntervalSec:15,settings:{publicVisible:true}
    }))
    await invoke('POST','/api/game/servers/heartbeat',bearer(serverKey,'POST','/api/game/servers/heartbeat',{
      serverId:'main',sentAt:Date.now(),profileIds:['aaaaaaaa-0000-4000-8000-000000000024'],onlineCount:1
    }))

    const originalUser=s.user.bind(s)
    const checkedIds:string[]=[]
    s.user=((id,roles,scope)=>{
      if(id!==alice.id)checkedIds.push(id)
      return originalUser(id,roles,scope)
    }) as typeof s.user
    try{
      for(const q of ['','   ','@']){
        checkedIds.length=0
        const res=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:q})) as {players:Array<{id:string,online:boolean,serverName?:string}>}
        expect(res.players.length).toBe(20)
        expect(res.players[0]).toMatchObject({id:'bulk-24',online:true,serverName:'Main'})
        // Stops as soon as 20 eligible players are found (admin lacks game.join and is skipped)
        expect(checkedIds).toContain(admin.id)
        expect(checkedIds.length).toBe(21)
      }
    }finally{
      s.user=originalUser
    }
  })

  it('treats an empty server registry as legacy mode with online false and no serverName',async()=>{
    expect(s.one<{cnt:number}>('SELECT count(*) cnt FROM game_servers')?.cnt).toBe(0)
    const snap=await invoke('GET','/api/chat',bearer(alice.game)) as {serverStatus:string}
    expect(snap.serverStatus).toBe('legacy')
    const res=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@alex'})) as {players:Array<Record<string,unknown>>}
    expect(res.players.length).toBeGreaterThan(0)
    expect(res.players[0]).toMatchObject({id:grace.id,handle:'alex',online:false})
    for(const p of res.players){
      expect(p.online).toBe(false)
      expect(p).not.toHaveProperty('serverName')
    }
  })

  it('delivers DMs reliably to an offline recipient without duplicates on retry',async()=>{
    // Ensure recipient has NO game session and NO server presence
    expect(s.one('SELECT 1 FROM sessions WHERE userId=? AND kind=?',bob.id,'game')).toBeNull()
    expect(s.one('SELECT 1 FROM server_presence WHERE userId=? AND online=1',bob.id)).toBeNull()

    // Sender finds offline recipient via autocomplete
    const found=await invoke('POST','/api/chat/players',bearer(alice.game,'POST','/api/chat/players',{query:'@bob_'})) as {players:Array<{id:string,online:boolean}>}
    expect(found.players).toHaveLength(1)
    expect(found.players[0].id).toBe(bob.id)
    expect(found.players[0].online).toBe(false)

    // Sender opens DM and sends message + retries with same clientId
    const dm=await invoke('POST','/api/chat/dm',bearer(alice.game,'POST','/api/chat/dm',{userId:bob.id})) as {channel:{id:string}}
    const dmRetry=await invoke('POST','/api/chat/dm',bearer(alice.game,'POST','/api/chat/dm',{userId:bob.id})) as {channel:{id:string}}
    expect(dmRetry.channel.id).toBe(dm.channel.id)

    const payload={channelId:dm.channel.id,clientId:'offline-dm-1',text:'Привет офлайн'}
    const sent=await invoke('POST','/api/chat/send',bearer(alice.game,'POST','/api/chat/send',payload)) as {message:{id:string,text:string}}
    const retried=await invoke('POST','/api/chat/send',bearer(alice.game,'POST','/api/chat/send',payload)) as {message:{id:string,text:string}}
    expect(retried.message.id).toBe(sent.message.id)

    // Recipient logs in separately later
    const bobGameToken='bob-later-game-token'
    s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(bobGameToken),bob.id,'game',Date.now()+60_000)

    const snap=await invoke('GET','/api/chat',bearer(bobGameToken,'GET','/api/chat')) as {
      channels:Array<{channel:{id:string,kind:string},messages:Array<{id:string,text:string,senderId:string}>}>
    }
    const dmSnap=snap.channels.find(c=>c.channel.id===dm.channel.id)
    expect(dmSnap).toBeDefined()
    expect(dmSnap!.messages).toHaveLength(1)
    expect(dmSnap!.messages[0]).toMatchObject({id:sent.message.id,senderId:alice.id,text:'Привет офлайн'})

    const history=await invoke('POST','/api/chat/history',bearer(bobGameToken,'POST','/api/chat/history',{channelId:dm.channel.id})) as {
      messages:Array<{id:string,text:string,senderId:string}>
    }
    expect(history.messages).toHaveLength(1)
    expect(history.messages[0]).toMatchObject({id:sent.message.id,senderId:alice.id,text:'Привет офлайн'})

    // Notification persisted once without duplication
    const notices=await invoke('GET','/api/notifications',new Request('http://localhost/api/notifications',{
      headers:{cookie:'mc_session=bob-web-only'}
    })) as {notifications:Array<{kind:string,text:string}>}
    expect(notices.notifications.filter(n=>n.kind==='chat.dm')).toHaveLength(1)
  })

  it('deduplicates concurrent and repeated sends across web cookie and game bearer and delivers offline DM via web',async()=>{
    const aliceWeb='alice-web-dedup'
    s.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(aliceWeb),alice.id,'web',Date.now()+60_000)
    const webPost=(path:string,body:unknown)=>new Request('http://localhost'+path,{
      method:'POST',
      headers:{cookie:'mc_session='+aliceWeb,'content-type':'application/json'},
      body:JSON.stringify(body),
    })

    // Offline recipient has no game session and no server presence
    expect(s.one('SELECT 1 FROM sessions WHERE userId=? AND kind=?',bob.id,'game')).toBeNull()
    expect(s.one('SELECT 1 FROM server_presence WHERE userId=? AND online=1',bob.id)).toBeNull()

    const dm=await invoke('POST','/api/chat/dm',webPost('/api/chat/dm',{userId:bob.id})) as {channel:{id:string}}
    const payload={channelId:dm.channel.id,clientId:'shared-web-game-1',text:'Привет @bob_offline'}
    const [fromWeb,fromGame]=await Promise.all([
      invoke('POST','/api/chat/send',webPost('/api/chat/send',payload)) as Promise<{message:{id:string}}>,
      invoke('POST','/api/chat/send',bearer(alice.game,'POST','/api/chat/send',payload)) as Promise<{message:{id:string}}>,
    ])
    const retryWeb=await invoke('POST','/api/chat/send',webPost('/api/chat/send',payload)) as {message:{id:string}}
    expect(fromWeb.message.id).toBe(fromGame.message.id)
    expect(retryWeb.message.id).toBe(fromGame.message.id)
    expect(s.one<{cnt:number}>('SELECT count(*) cnt FROM chat_messages WHERE channelId=?',dm.channel.id)?.cnt).toBe(1)

    const notices=await invoke('GET','/api/notifications',new Request('http://localhost/api/notifications',{
      headers:{cookie:'mc_session=bob-web-only'}
    })) as {notifications:Array<{kind:string}>}
    expect(notices.notifications.filter(n=>n.kind==='chat.dm')).toHaveLength(1)
    expect(notices.notifications.filter(n=>n.kind==='chat.mention')).toHaveLength(0)

    const bobSnap=await invoke('GET','/api/chat',new Request('http://localhost/api/chat',{
      headers:{cookie:'mc_session=bob-web-only'}
    })) as {channels:Array<{channel:{id:string},messages:Array<{id:string,text:string}>}>}
    expect(bobSnap.channels.find(c=>c.channel.id===dm.channel.id)?.messages).toEqual([
      expect.objectContaining({id:fromWeb.message.id,text:'Привет @bob_offline'})
    ])
  })

  it('shares vanilla chat with server history and sends directly to the active server',async()=>{
    const path='/api/game/messages'
    const archive=(body:unknown,token=serverKey)=>invoke('POST',path,bearer(token,'POST',path,body))
    for (const id of ['one','two']){
      const path='/api/admin/servers'
      await invoke('POST',path,adminPost(path,{id,name:id,address:id+'.example.test'}))
    }
    const native={id:alice.id,serverId:'one',messageId:'native-1',text:'From vanilla'}
    await expect(archive(native,alice.game)).rejects.toMatchObject({status:403})
    await expect(archive({...native,serverId:'unknown'})).rejects.toMatchObject({status:403})
    await expect(archive({...native,text:'/list'})).rejects.toMatchObject({status:400})
    await archive(native)
    await archive(native)
    const historyPath='/api/chat/history'
    const history=(channelId:string)=>invoke('POST',historyPath,
      bearer(alice.game,'POST',historyPath,{channelId})) as Promise<{messages:Array<{text:string,source:string}>}>
    const sendPath='/api/chat/send'
    const sendBody={channelId:'current-server',clientId:'direct-1',text:'Direct from Minecraft'}
    const send=()=>invoke('POST',sendPath,bearer(alice.game,'POST',sendPath,sendBody))
    await expect(send()).rejects.toMatchObject({status:409})
    const heartbeat='/api/game/servers/heartbeat'
    await invoke('POST',heartbeat,bearer(serverKey,'POST',heartbeat,{
      serverId:'one',sentAt:Date.now(),profileIds:[alice.profile],onlineCount:1,
    }))
    await send()
    await send()
    expect((await history('server:one')).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({text:native.text,source:'minecraft'}),
      expect.objectContaining({text:sendBody.text,source:'mediachat'}),
    ]))
    expect((await history('server:one')).messages).toHaveLength(2)
    await expect(history('server:two')).rejects.toMatchObject({status:404})
    expect(s.all('SELECT * FROM messages')).toHaveLength(1)
  })

  it('projects server history into general and separates each server without copying messages',async()=>{
    const serversPath='/api/admin/servers'
    const mergePath='/api/admin/servers/:id/chat-merge'
    const historyPath='/api/chat/history'
    const sendPath='/api/chat/send'
    const nativePath='/api/game/messages'
    const bobRequest=(path:string,body?:unknown)=>new Request('http://localhost'+path,{
      method:body===undefined?'GET':'POST',headers:{cookie:'mc_session=bob-web-only','content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),
    })
    const merge=(id:string,enabled:boolean)=>invoke('POST',mergePath,adminPost(mergePath,{enabled}),{id})
    for (const id of ['one','two']){
      await invoke('POST',serversPath,adminPost(serversPath,{id,name:id+' world',address:id+'.example.test'}))
      await invoke('POST',nativePath,bearer(serverKey,'POST',nativePath,{
        id:alice.id,serverId:id,messageId:id+'-before',text:'Before '+id,
      }))
    }
    s.run("UPDATE chat_messages SET createdAt='2020-01-01T00:00:00.000Z'")
    await expect(invoke('POST',mergePath,bobRequest(mergePath,{enabled:true}),{id:'one'})).rejects.toMatchObject({status:403})
    const snapshot=()=>invoke('GET','/api/chat',bobRequest('/api/chat')) as Promise<{
      mergedServerChannelIds:string[],channels:Array<{channel:{id:string},messages:Array<{id:string,text:string}>}>
    }>
    const general=async()=>((await snapshot()).channels.find(row=>row.channel.id==='global')?.messages??[])
    expect(await general()).toEqual([])
    await merge('one',true)
    await merge('two',true)
    await merge('one',true)
    expect((await snapshot()).mergedServerChannelIds).toEqual(['server:one','server:two'])
    const messages=await general()
    expect(messages).toHaveLength(2)
    const imported=messages.find(message=>message.text==='Before one')!
    expect(imported).toMatchObject({channelId:'global',originServerName:'one world',originServerChannelId:'server:one',importedFromServer:true})
    const heartbeat='/api/game/servers/heartbeat'
    await invoke('POST',heartbeat,bearer(serverKey,'POST',heartbeat,{serverId:'one',sentAt:Date.now(),profileIds:[alice.profile],onlineCount:1}))
    const aliceSnapshot=await invoke('GET','/api/chat',bearer(alice.game))
    expect(aliceSnapshot).toMatchObject({activeServerChannelId:'server:one',activeServerChatMerged:true})
    const localSend={channelId:'current-server',clientId:'live-local',text:'From the merged server'}
    await invoke('POST',sendPath,bearer(alice.game,'POST',sendPath,localSend))
    s.run("UPDATE chat_messages SET createdAt='2099-01-01T00:00:00.000Z' WHERE clientId='live-local'")
    expect(await general()).toContainEqual(expect.objectContaining({text:localSend.text,channelId:'global',importedFromServer:false}))
    const reactionPath='/api/chat/react'
    await invoke('POST',reactionPath,bobRequest(reactionPath,{messageId:imported.id,emoji:':heart:'}))
    const readPath='/api/chat/read'
    await invoke('POST',readPath,bobRequest(readPath,{channelId:'global',messageId:imported.id}))
    await invoke('POST',sendPath,bobRequest(sendPath,{channelId:'global',clientId:'global-reply',text:'From general',replyToId:imported.id}))
    await merge('one',false)
    expect((await snapshot()).mergedServerChannelIds).toEqual(['server:two'])
    expect((await general()).map(message=>message.text).sort()).toEqual(['Before two','From general'])
    await expect(invoke('POST',reactionPath,bobRequest(reactionPath,{messageId:imported.id,emoji:':heart:'}))).rejects.toMatchObject({status:403})
    const local=await invoke('POST',historyPath,bearer(alice.game,'POST',historyPath,{channelId:'server:one'}))
    expect(local).toMatchObject({messages:[{id:imported.id,channelId:'server:one',reactions:[{emoji:':heart:',count:1}]},{text:localSend.text}]})
  })

  it('routes server-originated DMs into durable DM channels with permission checks and idempotency',async()=>{
    await expect(invoke('POST','/api/game/dm',bearer('wrong-key','POST','/api/game/dm',{
      senderId:alice.id,recipientId:bob.id,clientId:'srv-dm-unauth',text:'hi'
    }))).rejects.toMatchObject({status:403})

    const payload={senderId:alice.id,recipientId:bob.id,clientId:'srv-dm-1',text:'/help привет с сервера'}
    const first=await invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',payload)) as {
      ok:boolean,channelId:string,duplicate:boolean,message:{id:string,text:string,senderId:string}
    }
    const retry=await invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',payload)) as {
      ok:boolean,channelId:string,duplicate:boolean,message:{id:string,text:string,senderId:string}
    }
    expect(first.ok).toBe(true)
    expect(first.duplicate).toBe(false)
    expect(retry.duplicate).toBe(true)
    expect(retry.channelId).toBe(first.channelId)
    expect(retry.message.id).toBe(first.message.id)
    expect(first.message.text).toBe('/help привет с сервера')
    expect(s.one<{cnt:number}>('SELECT count(*) cnt FROM chat_messages WHERE channelId=?',first.channelId)?.cnt).toBe(1)

    // Matches the exact same DM channel returned by /api/chat/dm
    const dm=await invoke('POST','/api/chat/dm',bearer(alice.game,'POST','/api/chat/dm',{userId:bob.id})) as {channel:{id:string}}
    expect(dm.channel.id).toBe(first.channelId)

    // Notification emitted exactly once
    const notices=await invoke('GET','/api/notifications',new Request('http://localhost/api/notifications',{
      headers:{cookie:'mc_session=bob-web-only'}
    })) as {notifications:Array<{kind:string}>}
    expect(notices.notifications.filter(n=>n.kind==='chat.dm')).toHaveLength(1)

    // Rejects self-DM
    await expect(invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',{
      senderId:alice.id,recipientId:alice.id,clientId:'srv-dm-self',text:'self'
    }))).rejects.toMatchObject({status:400})

    // Rejects recipient lacking game.join (admin has no game.join role)
    await expect(invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',{
      senderId:alice.id,recipientId:admin.id,clientId:'srv-dm-nojoin',text:'hi'
    }))).rejects.toMatchObject({status:403})

    // Rejects blank / control-char text
    await expect(invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',{
      senderId:alice.id,recipientId:bob.id,clientId:'srv-dm-blank',text:'   '
    }))).rejects.toMatchObject({status:400})
    await expect(invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',{
      senderId:alice.id,recipientId:bob.id,clientId:'srv-dm-ctrl',text:'hi\u0007'
    }))).rejects.toMatchObject({status:400})

    // Rejects when sender and recipient are blocked
    s.run('INSERT INTO community_blocks(fromId,toId,createdAt) VALUES(?,?,?)',bob.id,alice.id,now())
    await expect(invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',{
      senderId:alice.id,recipientId:bob.id,clientId:'srv-dm-blocked',text:'blocked'
    }))).rejects.toMatchObject({status:403})

    // Rejects sender missing chat.send
    s.run('DELETE FROM community_blocks WHERE fromId=? AND toId=?',bob.id,alice.id)
    const everyone=s.one<{allow:string}>("SELECT allow FROM roles WHERE id='everyone'")!
    const allowed=(JSON.parse(everyone.allow) as string[]).filter(p=>p!=='chat.send')
    s.run("UPDATE roles SET allow=? WHERE id='everyone'",JSON.stringify(allowed))
    await expect(invoke('POST','/api/game/dm',bearer(serverKey,'POST','/api/game/dm',{
      senderId:alice.id,recipientId:bob.id,clientId:'srv-dm-nosend',text:'no perm'
    }))).rejects.toMatchObject({status:403})
  })

  it('persists chat nameStyle across web, game, and desktop bearer and propagates dynamically to messages and roster',async()=>{
    const webToken='owner-pref-web'
    const desktopToken='owner-pref-desktop'
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(webToken),'owner','web',Date.now()+60_000)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(desktopToken),'owner','desktop',Date.now()+60_000)
    store.run('UPDATE users SET name=?,minecraftName=? WHERE id=?','OwnerDisplay','OwnerMc','owner')

    // Send an old message before preference changes
    const oldMsg=await call('POST','/api/chat/send',request('owner',{channelId:'global',clientId:'old-pref',text:'before'})) as {message:Record<string,unknown>}
    expect(oldMsg.message.senderChatNameStyle).toBe('minecraft')
    const replyMsg=await call('POST','/api/chat/send',request('guest',{channelId:'global',clientId:'reply-pref',text:'reply',replyToId:oldMsg.message.id})) as {message:Record<string,unknown>}
    expect(replyMsg.message.reply).toMatchObject({id:oldMsg.message.id,senderName:'OwnerDisplay',senderMinecraftName:'OwnerMc',senderChatNameStyle:'minecraft'})

    const prefReq=(auth:{cookie?:string,bearer?:string},body?:unknown)=>new Request('http://localhost/api/chat/name-preference',{
      method:body===undefined?'GET':'POST',
      headers:{
        ...(auth.cookie?{cookie:'mc_session='+auth.cookie}:{}),
        ...(auth.bearer?{authorization:'Bearer '+auth.bearer}:{}),
        ...(body===undefined?{}:{'content-type':'application/json'}),
      },
      body:body===undefined?undefined:JSON.stringify(body)
    })

    // Defaults to minecraft across web, game, and desktop
    expect(await call('GET','/api/chat/name-preference',prefReq({cookie:webToken}))).toEqual({nameStyle:'minecraft'})
    expect(await call('GET','/api/chat/name-preference',prefReq({bearer:tokens.owner}))).toEqual({nameStyle:'minecraft'})
    expect(await call('GET','/api/chat/name-preference',prefReq({bearer:desktopToken}))).toEqual({nameStyle:'minecraft'})

    // Auth rules: wrong transport, missing session, and missing game.join rejected
    await problem(()=>call('GET','/api/chat/name-preference',prefReq({})),401)
    await problem(()=>call('GET','/api/chat/name-preference',prefReq({bearer:webToken})),401)
    await problem(()=>call('GET','/api/chat/name-preference',prefReq({cookie:desktopToken})),401)
    store.run("DELETE FROM membership WHERE userId='outsider' AND roleId='everyone'")
    await problem(()=>call('GET','/api/chat/name-preference',prefReq({bearer:tokens.outsider})),403)
    await problem(()=>call('POST','/api/chat/name-preference',prefReq({bearer:tokens.outsider},{nameStyle:'display'})),403)

    // Invalid payloads rejected with 400
    for(const bad of [{},{nameStyle:''},{nameStyle:'Display'},{nameStyle:null},{nameStyle:123},{nameStyle:'handle'}]){
      await problem(()=>call('POST','/api/chat/name-preference',prefReq({bearer:desktopToken},bad)),400)
    }

    // Desktop bearer updates preference, while other chat APIs still reject desktop bearer
    expect(await call('POST','/api/chat/name-preference',prefReq({bearer:desktopToken},{nameStyle:'display'}))).toEqual({nameStyle:'display'})
    expect(await call('GET','/api/chat/name-preference',prefReq({cookie:webToken}))).toEqual({nameStyle:'display'})
    expect(await call('GET','/api/chat/name-preference',prefReq({bearer:tokens.owner}))).toEqual({nameStyle:'display'})
    await problem(()=>call('GET','/api/chat',new Request('http://localhost/api/chat',{headers:{authorization:'Bearer '+desktopToken}})),403)

    // Snapshot reflects updated preference on self and dynamically on old messages/replies
    const snap=await call('GET','/api/chat',request('guest')) as {user:Record<string,unknown>,channels:Array<{channel:{id:string},messages:Array<Record<string,unknown>>}>}
    expect(snap.user.chatNameStyle).toBe('minecraft')
    const ownerSnap=await call('GET','/api/chat',request('owner')) as typeof snap
    expect(ownerSnap.user.chatNameStyle).toBe('display')
    const globalMessages=snap.channels.find(c=>c.channel.id==='global')!.messages
    expect(globalMessages.find(m=>m.id===oldMsg.message.id)).toMatchObject({
      senderName:'OwnerDisplay',senderMinecraftName:'OwnerMc',senderChatNameStyle:'display'
    })
    expect(globalMessages.find(m=>m.id===replyMsg.message.id)?.reply).toMatchObject({
      id:oldMsg.message.id,senderName:'OwnerDisplay',senderMinecraftName:'OwnerMc',senderChatNameStyle:'display'
    })

    // Roster endpoints reflect preference dynamically
    const playerInfo=await call('GET','/api/chat/player',new Request('http://localhost/api/chat/player?userId=owner',{headers:{authorization:'Bearer '+tokens.guest}})) as Record<string,unknown>
    expect(playerInfo).toMatchObject({id:'owner',name:'OwnerDisplay',minecraftName:'OwnerMc',chatNameStyle:'display'})
    const listPlayers=await call('GET','/api/chat/players',request('guest')) as {players:Array<Record<string,unknown>>}
    expect(listPlayers.players.find(p=>p.id==='owner')?.chatNameStyle).toBe('display')
    const queryPlayers=await call('POST','/api/chat/players',request('guest',{query:'owner'})) as {players:Array<Record<string,unknown>>}
    expect(queryPlayers.players.find(p=>p.id==='owner')?.chatNameStyle).toBe('display')

    // Game session switches it back to minecraft
    expect(await call('POST','/api/chat/name-preference',prefReq({bearer:tokens.owner},{nameStyle:'minecraft'}))).toEqual({nameStyle:'minecraft'})
    expect(store.user('owner').chatNameStyle).toBe('minecraft')
  })
})
