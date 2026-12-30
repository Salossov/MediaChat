import {check, type Store, type User} from './core'

const gamemode='mediachat.command.vanilla.gamemode'

export function minecraftPermissionNode(value:unknown):value is string{
  return typeof value==='string'&&value.length<=180&&/^[a-zA-Z0-9_:-]+(?:\.[a-zA-Z0-9_:-]+)+$/.test(value)
}

export function publishMinecraftPermissions(s:Store,value:unknown){
  check(Array.isArray(value)&&value.length<=4096&&value.every(minecraftPermissionNode),'Некорректный список прав NeoForge.')
  s.atomic(()=>{
    for(const node of [...new Set<string>(value)].sort()){
      s.run('INSERT INTO minecraft_permission_nodes(node) VALUES(?) ON CONFLICT(node) DO NOTHING',node)
    }
  })
}

export function minecraftRoleProtected(s:Store,roleId:string){
  return !!s.one('SELECT 1 FROM minecraft_role_permissions WHERE roleId=? LIMIT 1',roleId)
}

export function minecraftPermissions(s:Store,user:User){
  if(!user.permissions.includes('game.join'))return {}
  const rows=s.all<{node:string,allowed:number,position:number}>(`SELECT p.node,p.allowed,r.position
    FROM minecraft_role_permissions p JOIN roles r ON r.id=p.roleId
    JOIN membership m ON m.roleId=r.id WHERE m.userId=? AND r.id<>'owner'
    ORDER BY r.position DESC,p.allowed ASC`,user.id)
  const decisions=new Map<string,(typeof rows)[number]>()
  for(const row of rows){
    if(!decisions.has(row.node))decisions.set(row.node,row)
  }
  const result:Record<string,boolean>={}
  const gamemodePosition=decisions.get(gamemode)?.position
  for(const {node,allowed,position} of decisions.values()){
    if(node.startsWith(gamemode+'.')&&gamemodePosition!==undefined&&gamemodePosition>position)continue
    result[node]=!!allowed
  }
  return result
}
