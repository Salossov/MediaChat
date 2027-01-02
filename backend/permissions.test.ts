import {afterEach,expect,test} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {hash,Store,type Routes} from './core'
import {administration} from './roles'
import {minecraftPermissions,publishMinecraftPermissions} from './minecraft-permissions'

const stores:Store[]=[]
const dirs:string[]=[]
afterEach(async()=>{
  for(const store of stores.splice(0))store.db.close()
  Bun.gc(true)
  await Bun.sleep(50)
  for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:100})
})

function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'mc-permissions-'))
  dirs.push(dir)
  const store=new Store({dir,origin:'http://127.0.0.1:3210',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')})
  stores.push(store)
  const handlers=new Map<string,(req:Request,params:Record<string,string>)=>unknown>()
  const route:Routes=(method,path,fn)=>handlers.set(method+' '+path,fn)
  administration(store,route)
  const addUser=(id:string,roleIds:string[],token=id+'-token')=>{
    store.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,id,id+'@example.test','password-hash')
    for(const roleId of roleIds)store.run('INSERT INTO membership(userId,roleId) VALUES(?,?)',id,roleId)
    store.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(token),id,'web',Date.now()+60000)
    return token
  }
  const addRole=(id:string,position:number,allow:string[]=[],deny:string[])=>{
    store.run('INSERT INTO roles(id,name,color,position,allow,deny,system) VALUES(?,?,?,?,?,?,0)',id,id,'#abcdef',position,JSON.stringify(allow),JSON.stringify(deny))
  }
  const call=async(method:string,path:string,token:string,body:unknown,params:Record<string,string>={})=>{
    const handler=handlers.get(method+' '+path)
    if(!handler)throw new Error('Missing handler '+method+' '+path)
    const req=new Request('http://127.0.0.1'+path,{method,headers:{Cookie:'mc_session='+token,'Content-Type':'application/json'},body:method==='GET'?undefined:JSON.stringify(body)})
    return await handler(req,params)
  }
  return {store,addRole,addUser,call}
}

test('permission decisions follow Discord-style priority and same-level deny wins',()=>{
  const {store,addRole,addUser}=fixture()
  addRole('low',10,['chat.send'],['files.share'])
  addRole('peer-allow',20,['files.share'],[])
  addRole('peer-deny',20,[],['chat.send'])
  addRole('high',30,['files.share','chat.send'],[])
  addUser('player',['everyone','low','peer-allow','peer-deny'])
  const equalPriority=store.user('player')
  expect(equalPriority.permissions).not.toContain('chat.send')
  expect(equalPriority.permissions).toContain('files.share')
  addUser('higher-player',['everyone','low','peer-allow','peer-deny','high'])
  const higherPriority=store.user('higher-player')
  expect(higherPriority.permissions).toContain('chat.send')
  expect(higherPriority.permissions).toContain('files.share')
})

test('allows and denies registered Minecraft nodes by assigned roles without giving the owner game privileges',async()=>{
  const {store,addRole,addUser,call}=fixture()
  addRole('manager',50,['roles.view','roles.manage','roles.assign'],[])
  addRole('allow',10,[],[])
  addRole('deny',10,[],[])
  const manager=addUser('manager-user',['everyone','manager'])
  const owner=addUser('owner-user',[])
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner-user')
  addUser('player',['everyone','allow','deny'])
  const node='mediachat.command.check'
  publishMinecraftPermissions(store,[node])
  const set=(token:string,id:string,value:boolean|null,nodeName=node)=>
    call('POST','/api/admin/roles/:id/minecraft',token,{node:nodeName,allowed:value},{id})
  await expect(set(manager,'allow',true)).rejects.toMatchObject({status:403})
  await expect(set(owner,'allow',true,'unknown.command')).rejects.toMatchObject({status:404})
  await set(owner,'allow',true)
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[node]:true})
  await set(owner,'deny',false)
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[node]:false})
  expect(minecraftPermissions(store,store.gameUser('owner-user'))).toEqual({})
  await expect(call('POST','/api/admin/users/:id',manager,{roleIds:['allow']},{id:'player'})).rejects.toMatchObject({status:403})
  await set(owner,'deny',null)
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[node]:true})
})

test('a gamemode rule overrides its parent in the same role and respects higher-priority roles',async()=>{
  const {store,addRole,addUser,call}=fixture()
  addRole('modes',10,[],[])
  addRole('higher',20,[],[])
  const owner=addUser('owner-user',[])
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner-user')
  addUser('player',['everyone','modes'])
  const node='mediachat.command.vanilla.gamemode'
  const survival=node+'.survival'
  publishMinecraftPermissions(store,[node,survival])
  const set=(id:string,name:string,allowed:boolean)=>
    call('POST','/api/admin/roles/:id/minecraft',owner,{node:name,allowed},{id})
  await set('modes',node,false)
  await set('modes',survival,true)
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[node]:false,[survival]:true})
  await set('higher',node,false)
  store.run('INSERT INTO membership(userId,roleId) VALUES(?,?)','player','higher')
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[node]:false})
})

test('applies Minecraft permissions to selected or all nodes atomically with the same role guards',async()=>{
  const {store,addRole,addUser,call}=fixture()
  addRole('manager',50,['minecraft.permissions.manage'],[])
  addRole('target',10,[],[])
  const owner=addUser('owner-user',[])
  const manager=addUser('manager-user',['everyone','manager'])
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner-user')
  addUser('player',['everyone','target'])
  const first='mediachat.command.check'
  const second='mediachat.command.vanilla.help'
  publishMinecraftPermissions(store,[first,second])
  const update=(body:unknown,token=owner,id='target')=>
    call('POST','/api/admin/roles/:id/minecraft',token,body,{id})

  await expect(update({all:true,allowed:true},manager,'manager')).rejects.toMatchObject({status:403})
  await expect(update({nodes:[first,'unknown.command'],allowed:true})).rejects.toMatchObject({status:404})
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({})
  await update({nodes:[first,first],allowed:true})
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[first]:true})
  await update({all:true,allowed:false})
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[first]:false,[second]:false})
  await update({nodes:[first],allowed:null})
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({[second]:false})
  await update({all:true,allowed:null})
  expect(minecraftPermissions(store,store.gameUser('player'))).toEqual({})
})

test('role and quota changes reject self, equal, and higher targets',async()=>{
  const {addRole,addUser,call}=fixture()
  addRole('manager',50,['roles.view','roles.manage','roles.assign','quota.manage'],[])
  addRole('equal',50,[],[])
  addRole('senior',60,[],[])
  const manager=addUser('manager-user',['everyone','manager'])
  const equal=addUser('equal-user',['everyone','equal'])
  const senior=addUser('senior-user',['everyone','senior'])

  for(const id of ['manager-user','equal-user','senior-user']){
    await expect(call('POST','/api/admin/users/:id',manager,{roleIds:[]},{id})).rejects.toMatchObject({status:403})
    await expect(call('POST','/api/admin/users/:id',manager,{quota:0},{id})).rejects.toMatchObject({status:403})
    await expect(call('POST','/api/admin/users/:id',manager,{roleIds:[],quota:0},{id})).rejects.toMatchObject({status:403})
  }
  expect(equal).toBeTruthy()
  expect(senior).toBeTruthy()
})

test('assignment cannot grant system roles or permissions the actor does not hold',async()=>{
  const {addRole,addUser,call}=fixture()
  addRole('manager',50,['roles.view','roles.manage','roles.assign','quota.manage'],[])
  addRole('foreign-permission',10,['files.manage'],[])
  const manager=addUser('manager-user',['everyone','manager'])
  const target=addUser('target',['everyone'])
  await expect(call('POST','/api/admin/users/:id',manager,{roleIds:['owner']},{id:'target'})).rejects.toMatchObject({status:403})
  await expect(call('POST','/api/admin/users/:id',manager,{roleIds:['foreign-permission']},{id:'target'})).rejects.toMatchObject({status:403})
  expect(target).toBeTruthy()
})

test('the instance owner can raise their own quota',async()=>{
  const {store,addUser,call}=fixture()
  const owner=addUser('owner-user',['everyone'])
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner-user')
  const quota=store.user('owner-user').quota+1024**3
  await call('POST','/api/admin/users/:id',owner,{quota},{id:'owner-user'})
  expect(store.user('owner-user').quota).toBe(quota)
})

test('role member actions preserve other roles, match assignment guards, and record who changed them',async()=>{
  const {store,addRole,addUser,call}=fixture()
  addRole('manager',50,['roles.view','roles.assign'],[])
  addRole('selected',10,[],[])
  addRole('other',20,[],[])
  const owner=addUser('owner-user',[])
  const manager=addUser('manager-user',['everyone','manager'])
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner-user')
  addUser('player',['everyone','other'])
  const member=(userId:string,assigned:boolean,token=manager,id='selected')=>
    call('POST','/api/admin/roles/:id/members',token,{userId,assigned},{id})

  await expect(member('manager-user',true)).rejects.toMatchObject({status:403})
  await expect(member('owner-user',true)).rejects.toMatchObject({status:403})
  await expect(member('player',true,manager,'owner')).rejects.toMatchObject({status:403})
  await expect(member('player',false,owner,'everyone')).rejects.toMatchObject({status:403})
  await expect(member('player',true)).resolves.toMatchObject({roleIds:expect.arrayContaining(['everyone','other','selected'])})
  await member('player',true) // Retrying the same assignment does not duplicate its history entry.
  await expect(member('player',false)).resolves.toMatchObject({roleIds:expect.arrayContaining(['everyone','other'])})
  expect(new Set(store.user('player').roleIds)).toEqual(new Set(['everyone','other']))
  await call('POST','/api/admin/users/:id',manager,{roleIds:['other','selected']},{id:'player'})
  await call('POST','/api/admin/users/:id',manager,{roleIds:['other']},{id:'player'})
  const {events}=await call('GET','/api/admin/roles/:id/history',owner,{}, {id:'selected'}) as {events:Array<{operation:string,actorName:string,member:{id:string,name:string}}>}
  expect(events.map(({operation,actorName,member})=>({operation,actorName,member}))).toEqual([
    'role.member.remove','role.member.add','role.member.remove','role.member.add',
  ].map(operation=>({operation,actorName:'manager-user',member:{id:'player',name:'player'}})))
})

test('role history distinguishes settings, web permissions, and Minecraft permissions and retains older saves',async()=>{
  const {store,addRole,addUser,call}=fixture()
  addRole('target',10,[],[])
  const owner=addUser('owner-user',[])
  store.run('INSERT INTO instance_owners(userId) VALUES(?)','owner-user')
  store.audit('owner-user','role.save','target')
  const role={id:'target',name:'Edited role',color:'#abcdef',position:10,allow:[],deny:[]}
  await call('POST','/api/admin/roles',owner,role)
  await call('POST','/api/admin/roles',owner,{...role,allow:['chat.send']})
  const node='mediachat.command.check'
  publishMinecraftPermissions(store,[node])
  await call('POST','/api/admin/roles/:id/minecraft',owner,{node,allowed:true},{id:'target'})
  const {events}=await call('GET','/api/admin/roles/:id/history',owner,{}, {id:'target'}) as {events:Array<{operation:string,actorName:string}>}
  expect(events.map(event=>event.operation)).toEqual(['role.minecraft','role.permissions','role.settings','role.save'])
  expect(events.every(event=>event.actorName==='owner-user')).toBe(true)
})

test('a lower target can lose an assigned role, receive a quota update, and have its role deleted',async()=>{
  const {store,addRole,addUser,call}=fixture()
  addRole('manager',50,['roles.view','roles.manage','roles.assign','quota.manage','chat.send'],[])
  addRole('lower',10,['chat.send'],[])
  const manager=addUser('manager-user',['everyone','manager'])
  addUser('target',['everyone','lower'])

  await call('POST','/api/admin/roles',manager,{id:'lower',name:'Lower edited',color:'#123456',position:10,allow:['chat.send'],deny:[]})
  expect(store.roles().find(role=>role.id==='lower')?.name).toBe('Lower edited')
  await call('POST','/api/admin/users/:id',manager,{roleIds:[]},{id:'target'})
  expect(store.user('target').roleIds).not.toContain('lower')
  await call('POST','/api/admin/users/:id',manager,{quota:0},{id:'target'})
  expect(store.user('target').quota).toBe(0)
  await call('POST','/api/admin/roles/:id/delete',manager,{}, {id:'lower'})
  expect(store.roles().some(role=>role.id==='lower')).toBe(false)
})

test('role edits and deletion reject a role held by an equal or higher player',async()=>{
  const {addRole,addUser,call}=fixture()
  addRole('manager',50,['roles.view','roles.manage','roles.assign'],[])
  addRole('equal-held',40,['chat.send'],[])
  addRole('senior',60,[],[])
  const manager=addUser('manager-user',['everyone','manager'])
  addUser('equal-user',['everyone','equal-held','manager'])
  addUser('senior-user',['everyone','equal-held','senior'])

  const change={id:'equal-held',name:'Changed',color:'#abcdef',position:20,allow:['chat.send'],deny:[]}
  await expect(call('POST','/api/admin/roles',manager,change)).rejects.toMatchObject({status:403})
  await expect(call('POST','/api/admin/roles/:id/delete',manager,{}, {id:'equal-held'})).rejects.toMatchObject({status:403})
  expect(manager).toBeTruthy()
})

test('migrates existing SQLite system owners once without changing their normal roles',()=>{
  const dir=mkdtempSync(join(tmpdir(),'mc-ownership-'))
  dirs.push(dir)
  const config={dir,origin:'http://127.0.0.1:3210',serverKey:'test',mods:join(dir,'mods'),exe:join(dir,'test.exe')}
  const id='old-owner',coOwner='old-co-owner',player='player'
  const legacy=new Database(join(dir,'mediachat.sqlite'))
  try{
    legacy.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'))
    legacy.exec('DROP TABLE instance_owners; DROP TABLE instance_owner_bootstrap; ALTER TABLE audit DROP COLUMN detail')
    legacy.run("INSERT INTO roles VALUES('owner','Old owner','#abcdef',1000000,'[]','[]',1),('normal','Normal','#abcdef',10,'[]','[]',0)")
    for(const user of [id,coOwner,player])legacy.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',[user,user,user+'@example.test','hash'])
    legacy.run("INSERT INTO membership VALUES(?,'owner'),(?,'owner'),(?,'normal')",[id,coOwner,id])
    legacy.run("INSERT INTO audit(actor,operation,target) VALUES(?,'role.save','normal')",[id])
  }finally{legacy.close()}

  const store=new Store(config)
  try{
    expect(store.one("SELECT operation,detail FROM audit WHERE target='normal'")).toEqual({operation:'role.save',detail:null})
    expect(store.user(id)).toMatchObject({isOwner:true,roleIds:['normal']})
    expect(store.user(coOwner)).toMatchObject({isOwner:true,roleIds:[]})
    expect(store.user(player).isOwner).toBe(false)
    expect(store.user(id).permissions).toContain('roles.manage')
    expect(store.gameUser(id).permissions).toEqual([])
    expect(store.one('SELECT createdAt FROM instance_owners WHERE userId=?',id)).toMatchObject({createdAt:expect.any(String)})
    expect(store.one("SELECT id FROM roles WHERE id='owner'")).toBeNull()
    store.run('DELETE FROM instance_owners WHERE userId=?',id)
    store.run("INSERT INTO roles VALUES('owner','Old owner','#abcdef',1000000,'[]','[]',1)")
    store.run("INSERT INTO membership VALUES(?,'owner')",id)
  }finally{store.db.close()}

  const restarted=new Store(config)
  stores.push(restarted)
  expect(restarted.user(id)).toMatchObject({isOwner:false,roleIds:['normal']})
  expect(restarted.user(coOwner).isOwner).toBe(true)
  expect(restarted.roles().map(role=>role.id)).not.toContain('owner')
  restarted.run('INSERT INTO instance_owners(userId) VALUES(?)',player)
  expect(restarted.user(player).isOwner).toBe(true)
})
