import {expect,spyOn,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash} from './core'
import {createService} from './service'

test('links a Microsoft device code only to its originating web session after Java entitlement verification',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mc-microsoft-device-'))
  const origin='http://localhost:3210'
  const {app,db}=createService({origin,dir,mods:join(dir,'mods'),exe:join(dir,'unused.exe'),serverKey:'unused'})
  const clientId=process.env.MICROSOFT_CLIENT_ID,clientSecret=process.env.MICROSOFT_CLIENT_SECRET
  process.env.MICROSOFT_CLIENT_ID='aabbccdd-1234-4321-8123-aabbccddeeff'
  process.env.MICROSOFT_CLIENT_SECRET='fixture-secret'
  const minecraftId='ff00ff003333444488888800ff00ff00'
  const requests:string[]=[]
  let tokenRequests=0
  const mock=Object.assign(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(input))
    requests.push(url.pathname)
    if(url.pathname.endsWith('/devicecode')){
      expect(init?.body).toBeInstanceOf(URLSearchParams)
      return Response.json({device_code:'provider-device-secret',user_code:'TESTCODE',verification_uri:'https://www.microsoft.com/link',expires_in:900,interval:1})
    }
    if(url.pathname.endsWith('/token')){
      expect(String(init?.body)).toContain('device_code=provider-device-secret')
      expect(String(init?.body)).not.toContain('client_secret')
      return ++tokenRequests===1?Response.json({error:'authorization_pending'},{status:400}):Response.json({access_token:'test-microsoft-token'})
    }
    switch(url.pathname){
      case '/user/authenticate':return Response.json({Token:'test-xbox'})
      case '/xsts/authorize':return Response.json({Token:'test-xsts',DisplayClaims:{xui:[{uhs:'123'}]}})
      case '/authentication/login_with_xbox':return Response.json({access_token:'test-minecraft'})
      case '/entitlements/mcstore':return Response.json({items:[{name:'game_minecraft'}]})
      case '/minecraft/profile':return Response.json({id:minecraftId,name:'LicensedPlayer'})
      default:if(url.hostname==='sessionserver.mojang.com')return new Response(null,{status:204})
    }
    throw new Error('Unexpected mocked provider request')
  },{preconnect:fetch.preconnect})
  using _=spyOn(globalThis,'fetch').mockImplementation(mock)
  const request=(suffix:string,webSession?:string)=>app.fetch(new Request(origin+'/api/microsoft/device/'+suffix,{
    method:'POST',headers:{Host:new URL(origin).host,...(webSession?{Cookie:'mc_session='+webSession}:{})},
  }))
  try{
    for(const id of ['one','two']){
      db.run('INSERT INTO users(id,name,email,password) VALUES(?,?,?,?)',id,id,id+'@example.invalid','unused')
      db.run('INSERT INTO sessions(hash,userId,kind,expires) VALUES(?,?,?,?)',hash(id),id,'web',Date.now()+60_000)
    }
    expect((await request('start')).status).toBe(401)
    const start=await request('start','one')
    expect(start.status).toBe(200)
    const challenge=await start.json()
    expect(challenge).toMatchObject({userCode:'TESTCODE',verificationUrl:'https://www.microsoft.com/link',intervalSeconds:1})
    expect(challenge).not.toHaveProperty('deviceCode')
    expect((await request('poll','two')).status).toBe(410)
    expect(await (await request('poll','one')).json()).toMatchObject({pending:true})
    expect(tokenRequests).toBe(0)
    await Bun.sleep(1020)
    expect(await (await request('poll','one')).json()).toMatchObject({pending:true})
    expect(tokenRequests).toBe(1)
    await Bun.sleep(1020)
    const complete=await request('poll','one')
    expect(complete.status).toBe(200)
    expect(await complete.json()).toMatchObject({pending:false,user:{id:'one',linked:true,minecraftName:'LicensedPlayer'}})
    expect(requests).toContain('/entitlements/mcstore')
    expect(db.one('SELECT minecraft FROM users WHERE id=?','one')).toMatchObject({minecraft:minecraftId})
    expect(db.one('SELECT minecraft FROM users WHERE id=?','two')).toMatchObject({minecraft:null})
    expect((await request('poll','one')).status).toBe(410)
  }finally{
    if(clientId===undefined)delete process.env.MICROSOFT_CLIENT_ID
    else process.env.MICROSOFT_CLIENT_ID=clientId
    if(clientSecret===undefined)delete process.env.MICROSOFT_CLIENT_SECRET
    else process.env.MICROSOFT_CLIENT_SECRET=clientSecret
    db.db.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
