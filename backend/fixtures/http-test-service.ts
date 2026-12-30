import {type Config} from '../core'
import {createService} from '../service'

export function startHttpTestService(config:Omit<Config,'origin'>){
  const server=Bun.serve({
    hostname:'127.0.0.1',
    port:0,
    fetch:()=>new Response(null,{status:503}),
  })
  const origin=server.url.origin
  try{
    const service=createService({...config,origin})
    server.reload({fetch:service.app.fetch})
    return {...service,server,origin}
  }catch(error){
    void server.stop(true)
    throw error
  }
}
