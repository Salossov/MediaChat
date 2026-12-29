import {SQL} from 'bun'

const capacity=8*1024*1024
const encoder=new TextEncoder(),decoder=new TextDecoder()
const minSafe=BigInt(Number.MIN_SAFE_INTEGER),maxSafe=BigInt(Number.MAX_SAFE_INTEGER)

function encodeBridgeValue(_key:string,value:unknown){
  if(value instanceof Uint8Array)return {$bytes:Buffer.from(value).toString('base64')}
  if(value&&typeof value==='object'&&'type' in value&&(value as {type?:unknown}).type==='Buffer'&&'data' in value&&Array.isArray((value as {data?:unknown}).data))
    return {$bytes:Buffer.from((value as {data:number[]}).data).toString('base64')}
  if(typeof value==='bigint'){
    if(value>=minSafe&&value<=maxSafe)return Number(value)
    return {$bigint:value.toString()}
  }
  return value
}

function decodeBridgeValue(_key:string,value:unknown){
  if(value&&typeof value==='object'&&'$bytes' in value)return Uint8Array.from(Buffer.from(String((value as {$bytes:unknown}).$bytes),'base64'))
  if(value&&typeof value==='object'&&'type' in value&&(value as {type?:unknown}).type==='Buffer'&&'data' in value&&Array.isArray((value as {data?:unknown}).data))
    return Uint8Array.from((value as {data:number[]}).data)
  if(value&&typeof value==='object'&&'$bigint' in value)return BigInt(String((value as {$bigint:unknown}).$bigint))
  return value
}

function formatError(error:unknown){
  const e=error as Error&{code?:string,errno?:string,detail?:string}
  return {ok:false,name:e?.name||'Error',message:e?.message||String(error),code:e?.code,errno:e?.errno,detail:e?.detail}
}

function reply(control:Int32Array,bytes:Uint8Array,value:unknown){
  let payload:Uint8Array
  try{
    payload=encoder.encode(JSON.stringify(value,encodeBridgeValue))
    if(payload.length>capacity){
      payload=encoder.encode(JSON.stringify({ok:false,name:'RangeError',message:'PostgreSQL response exceeds bridge capacity.'}))
    }
  }catch(error){
    payload=encoder.encode(JSON.stringify(formatError(error)))
  }
  bytes.set(payload)
  Atomics.store(control,1,payload.length)
  Atomics.store(control,0,2)
  Atomics.notify(control,0)
}

function waitForRequest(control:Int32Array){
  while(true){
    const state=Atomics.load(control,0)
    if(state===1)return
    Atomics.wait(control,0,state)
  }
}

self.onmessage=event=>{
  const {shared,url}=event.data as {shared:SharedArrayBuffer,url:string}
  const control=new Int32Array(shared,0,4)
  const bytes=new Uint8Array(shared,16)
  let connection:SQL
  try{
    connection=new SQL(url,{max:1,bigint:true})
  }catch(error){
    waitForRequest(control)
    reply(control,bytes,formatError(error))
    return
  }
  void serve(connection,control,bytes)
}

async function serve(connection:SQL,control:Int32Array,bytes:Uint8Array){
  while(true){
    waitForRequest(control)
    const length=Atomics.load(control,1)
    let response:unknown
    let quit=false
    try{
      if(length<0||length>capacity)throw new Error('PostgreSQL request has an invalid length.')
      const request=JSON.parse(decoder.decode(bytes.subarray(0,length)),decodeBridgeValue) as {op:string,args:unknown[]}
      if(request.op==='ready'){
        await connection.unsafe('SELECT 1')
        response={ok:true,value:true}
      }else if(request.op==='query'){
        const [query,params]=request.args as [string,unknown[]]
        const result=Array.isArray(params)&&params.length>0?await connection.unsafe(query,params):await connection.unsafe(query)
        response={ok:true,value:{rows:Array.from(result),count:Number(result.count??0)}}
      }else if(request.op==='close'){
        quit=true
        await connection.close()
        response={ok:true,value:true}
      }else{
        throw new Error('Unknown PostgreSQL bridge operation.')
      }
    }catch(error){
      response=formatError(error)
    }
    reply(control,bytes,response)
    if(quit)return
  }
}
