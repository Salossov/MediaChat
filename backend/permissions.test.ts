import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {hash,Store,type Routes} from './core'
import {administration} from './roles'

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
    const req=new Request('http://127.0.0.1'+path,{method,headers:{Cookie:'mc_session='+token,'Content-Type':'application/json'},body:JSON.stringify(body)})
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
