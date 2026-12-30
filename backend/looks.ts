import {check,json,permit,session,Store,type Routes} from './core'
import {canonical,license} from './identity'

export const MAX_LOOK_PROFILES=64
export const MAX_LOOK_REQUEST_BYTES=8192

export type LookEntry={
  userId:string
  profileId:string|null
  revision:number
  thin:boolean
  skin:string|null
  cape:string|null
  wings:string|null
}

type LookRow={
  id:string
  profileId:string|null
  revision:number
  thin:number|boolean
  skin:number|boolean
  cape:number|boolean
  wings:number|boolean
}

const partUrl=(userId:string,part:'skin'|'cape'|'wings',present:number|boolean,revision:number)=>
  present?'/api/looks/'+userId+'/'+part+'?v='+revision:null

function formatLook(row:LookRow,profileId:string|null):LookEntry{
  return {
    userId:row.id,
    profileId,
    revision:Number(row.revision),
    thin:!!row.thin,
    skin:partUrl(row.id,'skin',row.skin,Number(row.revision)),
    cape:partUrl(row.id,'cape',row.cape,Number(row.revision)),
    wings:partUrl(row.id,'wings',row.wings,Number(row.revision))
  }
}

function findLookByProfile(s:Store,profileId:string):LookEntry|null{
  const bound=s.one<LookRow>(
    `SELECT u.id,i.profileId,u.revision,u.thin,u.skin IS NOT NULL skin,u.cape IS NOT NULL cape,u.wings IS NOT NULL wings
     FROM identities i JOIN users u ON u.id=i.userId WHERE i.profileId=?`,
    profileId
  )
  if(bound)return formatLook(bound,profileId)
  const undashed=profileId.replaceAll('-','')
  const licensed=s.one<LookRow>(
    `SELECT u.id,i.profileId,u.revision,u.thin,u.skin IS NOT NULL skin,u.cape IS NOT NULL cape,u.wings IS NOT NULL wings
     FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.minecraft=?`,
    undashed
  )
  if(!licensed||(licensed.profileId&&licensed.profileId!==profileId))return null
  return formatLook(licensed,profileId)
}

function selfLook(s:Store,userId:string):LookEntry{
  const row=s.one<LookRow>(
    `SELECT u.id,i.profileId,u.revision,u.thin,u.skin IS NOT NULL skin,u.cape IS NOT NULL cape,u.wings IS NOT NULL wings
     FROM users u LEFT JOIN identities i ON i.userId=u.id WHERE u.id=?`,
    userId
  )
  check(row,'Игрок не найден.',404)
  return formatLook(row,row.profileId??license(s,userId))
}

function gameViewer(s:Store,req:Request){
  const game=session(s,req,'game')
  const viewer=s.gameUser(game.userId)
  permit(viewer,'game.join')
  return viewer
}

export function looks(s:Store,route:Routes){
  route('GET','/api/looks/:id/avatar',(req,{id})=>{
    const current=session(s,req)
    if(current.kind==='game')permit(s.gameUser(current.userId),'game.join')
    const row=s.one<{data:Uint8Array<ArrayBuffer>|null}>('SELECT avatar data FROM users WHERE id=?',id)
    check(row?.data,'Аватар не найден.',404)
    return new Response(row.data,{
      headers:{
        'Content-Type':'image/png',
        'Content-Length':String(row.data.byteLength),
        'Cache-Control':'private, no-store',
        'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; sandbox",
        'Referrer-Policy':'no-referrer',
        'X-Frame-Options':'DENY'
      }
    })
  })
  route('POST','/api/game/looks',async req=>{
    const viewer=gameViewer(s,req)
    const body=await json(req,MAX_LOOK_REQUEST_BYTES)
    const raw=body.profiles===undefined?[]:body.profiles
    check(Array.isArray(raw)&&raw.length<=MAX_LOOK_PROFILES,'Укажите не более 64 UUID профилей.')
    const unique=new Set<string>()
    for(const item of raw)unique.add(canonical(item))
    const result:Record<string,LookEntry>={}
    for(const profileId of unique){
      const entry=findLookByProfile(s,profileId)
      if(entry)result[profileId]=entry
    }
    return {self:selfLook(s,viewer.id),looks:result}
  })
  route('GET','/api/game/looks/:profileId',(req,{profileId})=>{
    gameViewer(s,req)
    const id=canonical(profileId)
    const entry=findLookByProfile(s,id)
    check(entry,'Внешний вид не найден.',404)
    return entry
  })
}
