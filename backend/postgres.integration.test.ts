import {afterAll,beforeAll,describe,expect,test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {PostgresStoreDb} from './postgres'

const testUrl=process.env.MEDIA_CHAT_TEST_DATABASE_URL

function extractExecDdl(file:string){
  const source=readFileSync(new URL(file,import.meta.url),'utf8')
  const matches=[...source.matchAll(/s\.db\.exec\(`([\s\S]*?)`\)/g)]
  const ddls=matches.map(m=>m[1]!).filter(body=>/^\s*(?:CREATE|INSERT)\b/i.test(body))
  if(!ddls.length)throw new Error(`Could not extract DDL from ${file}`)
  return ddls.join(';\n').replaceAll('${now()}',new Date().toISOString())
}

if(testUrl){
  describe('PostgreSQL live integration',()=>{
    const schemaName='mc_it_'+crypto.randomUUID().replaceAll('-','')
    let db:PostgresStoreDb
    const now=()=>new Date().toISOString()

    beforeAll(()=>{
      db=new PostgresStoreDb(testUrl,{timeoutMs:15_000})
      db.exec(`CREATE SCHEMA ${schemaName}`)
      db.exec(`SET search_path TO ${schemaName}`)
      const schemaSql=readFileSync(new URL('./schema.sql',import.meta.url),'utf8')
      db.exec(schemaSql)
      db.exec(schemaSql)
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_name_nocase ON users(lower(name)); CREATE UNIQUE INDEX IF NOT EXISTS users_email_nocase ON users(lower(email)); CREATE UNIQUE INDEX IF NOT EXISTS roles_name_nocase ON roles(lower(name));')
      for(const file of ['./broker.ts','./chat.ts','./chat-media.ts','./metrics.ts','./pack-admin.ts','./security.ts','./servers.ts']){
        const ddl=extractExecDdl(file)
        db.exec(ddl)
        db.exec(ddl)
      }
    })

    afterAll(()=>{
      try{
        db.exec(`SET search_path TO public`)
        db.exec(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`)
      }finally{
        db.close()
      }
    })

    test('supports PRAGMA table_info in the active schema',()=>{
      const cols=db.all<{name:string}>('PRAGMA table_info(files)').map(c=>c.name)
      expect(cols).toContain('ownerId')
      expect(cols).toContain('parentId')
      expect(cols).toContain('shareName')
      expect(cols).toContain('trashedAt')
    })

    test('stores independent upload limits and official look fields in the current schema',()=>{
      const uploadColumns=db.all<{name:string}>('PRAGMA table_info(upload_settings)').map(c=>c.name)
      expect(uploadColumns).toEqual(['id','chatMediaMaxBytes','diskFileMaxBytes'])
      db.run('INSERT INTO upload_settings(id,chatMediaMaxBytes,diskFileMaxBytes) VALUES(1,?,?) ON CONFLICT(id) DO NOTHING',[20*1024**2,null])
      db.run('UPDATE upload_settings SET diskFileMaxBytes=? WHERE id=1',[4*1024**3-1])
      expect(db.one('SELECT chatMediaMaxBytes,diskFileMaxBytes FROM upload_settings WHERE id=1'))
        .toEqual({chatMediaMaxBytes:20*1024**2,diskFileMaxBytes:4*1024**3-1})
      db.run('DELETE FROM upload_settings WHERE id=1')

      const userColumns=db.all<{name:string}>('PRAGMA table_info(users)').map(c=>c.name)
      expect(userColumns).toContain('officialSkin')
      expect(userColumns).toContain('officialCape')
      expect(userColumns).toContain('officialWings')
    })

    test('returns safe JS numbers for BIGINT, COUNT, SUM, and MAX while preserving TEXT strings and huge bigints',()=>{
      const r=db.one<{n:number,s:string,c:number,sm:number,big:bigint}>(
        "SELECT 1234567890123 AS n, '123' AS s, count(*) AS c, coalesce(sum(42),0) AS sm, 9223372036854775800::bigint AS big"
      )!
      expect(r.n).toBe(1234567890123)
      expect(typeof r.n).toBe('number')
      expect(r.s).toBe('123')
      expect(typeof r.s).toBe('string')
      expect(r.c).toBe(1)
      expect(typeof r.c).toBe('number')
      expect(r.sm).toBe(42)
      expect(typeof r.sm).toBe('number')
      expect(r.big).toBe(9223372036854775800n)
      expect(typeof r.big).toBe('bigint')
    })

    test('runs core, auth, roles, and identity queries with exact SQLite-compatible types',()=>{
      expect(db.run("INSERT OR IGNORE INTO roles VALUES(?,?,?,?,?,'[]',1)",['owner','Владелец','#ffbf6b',1000000,'[]']).changes).toBe(1)
      expect(db.run("INSERT OR IGNORE INTO roles VALUES(?,?,?,?,?,'[]',1)",['owner','Владелец','#ffbf6b',1000000,'[]']).changes).toBe(0)
      expect(db.run("INSERT OR IGNORE INTO roles VALUES(?,?,?,?,?,'[]',1)",['everyone','Все игроки','#b7abdb',0,'[]']).changes).toBe(1)

      const roles=db.all<{id:string,position:number,system:number}>('SELECT * FROM roles ORDER BY position DESC,name')
      expect(roles[0]?.id).toBe('owner')
      expect(roles[0]?.position).toBe(1000000)
      expect(roles[0]?.system).toBe(1)

      db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',['u1','Alice','alice@example.com','hash1',null])
      db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',['u2','Bob','bob@example.com','hash2',null])
      db.run("INSERT INTO membership VALUES(?,'everyone')",['u1'])
      db.run("INSERT INTO membership VALUES(?,'owner')",['u1'])
      db.run('INSERT INTO sessions VALUES(?,?,?,?)',['s1','u1','web',Date.now()+60_000])

      let uniqueErr:(Error&{errno?:string})|undefined
      try{
        db.run('INSERT INTO users(id,name,email,password,minecraft) VALUES(?,?,?,?,?)',['u3','aLiCe','other@example.com','h',null])
      }catch(e){uniqueErr=e as Error&{errno?:string}}
      expect(uniqueErr?.errno).toBe('23505')

      let fkErr:(Error&{errno?:string})|undefined
      try{
        db.run('INSERT INTO sessions VALUES(?,?,?,?)',['sbad','missing-user','web',Date.now()+60_000])
      }catch(e){fkErr=e as Error&{errno?:string}}
      expect(fkErr?.errno).toBe('23503')

      db.run('INSERT OR REPLACE INTO admissions VALUES(?,?,?)',['s1','p1',Date.now()+60_000])
      db.run('INSERT OR REPLACE INTO admissions VALUES(?,?,?)',['s1','p2',Date.now()+120_000])
      expect(db.one<{profileId:string}>('SELECT profileId FROM admissions WHERE session=?',['s1'])?.profileId).toBe('p2')

      const user=db.one<{quota:number,linked:boolean,revision:number,thin:number,used:number}>(
        `SELECT name,email,quota,minecraft IS NOT NULL linked,revision,thin,skin IS NOT NULL skin,cape IS NOT NULL cape,wings IS NOT NULL wings,
          (SELECT coalesce(sum(size),0) FROM files WHERE ownerId=users.id) used FROM users WHERE id=?`,
        ['u1']
      )!
      expect(user.quota).toBe(1073741824)
      expect(user.linked).toBe(false)
      expect(user.revision).toBe(0)
      expect(user.thin).toBe(0)
      expect(user.used).toBe(0)

      db.run(
        `INSERT INTO roles(id,name,color,position,allow,deny) VALUES(?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,position=excluded.position,
         allow=excluded.allow,deny=excluded.deny WHERE roles.system=0`,
        ['mod','Mod','#112233',10,'[]','[]']
      )
      expect(db.run(
        `INSERT INTO roles(id,name,color,position,allow,deny) VALUES(?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,position=excluded.position,
         allow=excluded.allow,deny=excluded.deny WHERE roles.system=0`,
        ['owner','Hacked','#000000',1,'[]','[]']
      ).changes).toBe(0)

      db.run('INSERT INTO reports VALUES(?,?,?,?)',['rep1','u1','hello; world?',now()])
      const reports=db.all<{id:string,ownerName:string,text:string}>(
        'SELECT reports.id,users.name ownerName,text,createdAt FROM reports JOIN users ON ownerId=users.id ORDER BY createdAt DESC LIMIT 100'
      )
      expect(reports[0]).toMatchObject({id:'rep1',ownerName:'Alice',text:'hello; world?'})

      db.run('INSERT INTO audit(actor,operation,target,createdAt) VALUES(?,?,?,?)',['u1','op1','t1',now()])
      db.run('INSERT INTO audit(actor,operation,target,createdAt) VALUES(?,?,?,?)',['u1','op2','t2',now()])
      const auditIds=db.all<{id:number}>('SELECT id FROM audit ORDER BY id').map(r=>r.id)
      expect(auditIds).toEqual([1,2])
    })

    test('runs files, drive recursive CTE, chat reactions/history, and large Buffer BYTEA roundtrip',()=>{
      const stamp=now()
      db.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)',['f1','u1','pic.png',100,'image/png',stamp,null])
      db.run('INSERT INTO files(id,ownerId,name,size,mime,createdAt,parentId) VALUES(?,?,?,?,?,?,?)',['f2','u1','big.png',5000000000,'image/png',stamp,null])

      const used=db.one<{used:number}>('SELECT coalesce(sum(size),0) used FROM files WHERE ownerId=?',['u1'])!.used
      expect(used).toBe(5000000100)
      expect(typeof used).toBe('number')

      db.run('UPDATE files SET shareName=CASE WHEN ? THEN CASE WHEN share IS NULL THEN name ELSE coalesce(shareName,name) END ELSE NULL END,share=? WHERE id=?',[1,'share-key','f1'])
      expect(db.one<{shareName:string,share:string}>('SELECT shareName,share FROM files WHERE id=?',['f1'])).toEqual({shareName:'pic.png',share:'share-key'})
      db.run('UPDATE files SET name=? WHERE id=?',['renamed.png','f1'])
      db.run('UPDATE files SET shareName=CASE WHEN ? THEN CASE WHEN share IS NULL THEN name ELSE coalesce(shareName,name) END ELSE NULL END,share=? WHERE id=?',[1,'share-key','f1'])
      expect(db.one<{shareName:string}>('SELECT shareName FROM files WHERE id=?',['f1'])?.shareName).toBe('pic.png')
      db.run('UPDATE files SET shareName=CASE WHEN ? THEN CASE WHEN share IS NULL THEN name ELSE coalesce(shareName,name) END ELSE NULL END,share=? WHERE id=?',[0,null,'f1'])
      expect(db.one<{shareName:string|null,share:string|null}>('SELECT shareName,share FROM files WHERE id=?',['f1'])).toEqual({shareName:null,share:null})

      const tex1=Buffer.alloc(1024*1024,0x41)
      const tex2=Buffer.alloc(1024*1024,0x42)
      const tex3=Buffer.alloc(1024*1024,0x43)
      db.run('UPDATE users SET skin=?,cape=?,wings=?,thin=?,revision=revision+1 WHERE id=?',[tex1,tex2,tex3,1,'u1'])
      const skin=db.one<{data:Uint8Array}>('SELECT skin data FROM users WHERE id=?',['u1'])!.data
      expect(skin.length).toBe(1024*1024)
      expect(skin[0]).toBe(0x41)
      expect(skin[skin.length-1]).toBe(0x41)

      db.run('INSERT INTO packs VALUES(?,?,?,?,?)',['p1','u1','Pack','sticker',0])
      db.run('INSERT INTO items VALUES(?,?,?,?)',['i1','p1','f1','one'])
      expect(db.all<{url:string}>("SELECT id,name,'/api/items/'||id url FROM items WHERE packId=?",['p1'])[0]?.url).toBe('/api/items/i1')

      db.run('INSERT INTO folders(id,ownerId,name,parentId,createdAt) VALUES(?,?,?,?,?)',['d1','u1','Root',null,stamp])
      db.run('INSERT INTO folders(id,ownerId,name,parentId,createdAt) VALUES(?,?,?,?,?)',['d2','u1','Child','d1',stamp])
      db.run('INSERT INTO folders(id,ownerId,name,parentId,createdAt) VALUES(?,?,?,?,?)',['d3','u1','Grandchild','d2',stamp])
      const tree=db.all<{id:string}>('WITH RECURSIVE tree(id) AS (SELECT id FROM folders WHERE parentId=? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parentId=t.id) SELECT id FROM tree ORDER BY id',['d1']).map(r=>r.id)
      expect(tree).toEqual(['d2','d3'])
      expect(db.one<{id:string}>('SELECT id FROM users WHERE name=? COLLATE NOCASE',['aLiCe'])?.id).toBe('u1')
      expect(db.one<{id:string}>("SELECT id FROM users WHERE name='aLiCe' COLLATE NOCASE")?.id).toBe('u1')
      db.run('INSERT INTO drive_grants(id,targetType,targetId,userId,role) VALUES(?,?,?,?,?) ON CONFLICT(targetId,targetType,userId) DO UPDATE SET role=excluded.role',['g1','file','f1','u2','viewer'])
      expect(db.all<{name:string}>('SELECT g.id,u.name,g.role FROM drive_grants g JOIN users u ON u.id=g.userId WHERE g.targetType=? AND g.targetId=? ORDER BY u.name COLLATE NOCASE',['file','f1'])[0]?.name).toBe('Bob')
      expect(db.run('INSERT OR IGNORE INTO drive_stars(targetType,targetId,userId) VALUES(?,?,?)',['file','f1','u1']).changes).toBe(1)
      expect(db.run('INSERT OR IGNORE INTO drive_stars(targetType,targetId,userId) VALUES(?,?,?)',['file','f1','u1']).changes).toBe(0)

      db.run('INSERT INTO chat_channels(id,kind,title,createdAt) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING',['global','global','Общий',stamp])
      db.run('INSERT INTO chat_messages(id,channelId,senderId,clientId,text,media,createdAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(senderId,clientId) DO NOTHING',['m1','global','u1','c1','first',null,'2026-01-01T00:00:01.000Z'])
      db.run('INSERT INTO chat_messages(id,channelId,senderId,clientId,text,media,createdAt) VALUES(?,?,?,?,?,?,?) ON CONFLICT(senderId,clientId) DO NOTHING',['m2','global','u2','c2','second',null,'2026-01-01T00:00:02.000Z'])
      db.run('INSERT INTO chat_reactions(messageId,userId,emoji,createdAt) VALUES(?,?,?,?)',['m2','u1',':like:',stamp])
      db.run('INSERT INTO chat_reactions(messageId,userId,emoji,createdAt) VALUES(?,?,?,?)',['m2','u2',':like:',stamp])
      const reactions=db.all<{emoji:string,count:number,me:number}>(
        'SELECT emoji,count(*) count, sum(CASE WHEN userId=? THEN 1 ELSE 0 END) me FROM chat_reactions WHERE messageId=? GROUP BY emoji',
        ['u1','m2']
      )
      expect(reactions).toEqual([{emoji:':like:',count:2,me:1}])
      const older=db.all<{id:string}>(
        `SELECT m.id,m.channelId,m.senderId,u.name senderName,m.clientId,m.text,m.media,m.createdAt
         FROM chat_messages m JOIN users u ON u.id=m.senderId
         WHERE m.channelId=? AND (m.createdAt,m.id)<(SELECT createdAt,id FROM chat_messages WHERE id=?)
         ORDER BY m.createdAt DESC,m.id DESC LIMIT 60`,
        ['global','m2']
      )
      expect(older.map(m=>m.id)).toEqual(['m1'])
    })

    test('runs security, broker, metrics, pack-admin, and servers queries',()=>{
      const stamp=now(),ts=Date.now()
      db.run('INSERT INTO security_sessions(hash,createdAt) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET createdAt=excluded.createdAt',['s1',ts])
      const secRows=db.all<{hash:string,createdAt:number}>(
        'SELECT sessions.hash,sessions.kind,sessions.expires,security_sessions.createdAt FROM sessions LEFT JOIN security_sessions ON security_sessions.hash=sessions.hash WHERE sessions.userId=? AND sessions.expires>? ORDER BY security_sessions.createdAt DESC',
        ['u1',ts-1000]
      )
      expect(secRows[0]?.createdAt).toBe(ts)
      expect(db.one<{total:number}>('SELECT count(*) AS total FROM security_recovery WHERE userId=?',['u1'])?.total).toBe(0)

      db.run('INSERT INTO broker_codes(hash,session,userId,server,nonce,expires) VALUES(?,?,?,?,?,?)',['bc1','s1','u1','srv:25565','a'.repeat(32),ts+30_000])
      const found=db.one<{session:string,userId:string}>('DELETE FROM broker_codes WHERE hash=? AND server=? AND nonce=? AND expires>? RETURNING session,userId',['bc1','srv:25565','a'.repeat(32),ts])
      expect(found).toEqual({session:'s1',userId:'u1'})

      expect(db.one<{m:number|null}>('SELECT max(seq) AS m FROM pack_releases')?.m).toBeNull()
      db.run('INSERT INTO pack_releases(id,channel,version,revision,manifest,note,seq,itemCount,totalSize,createdAt,createdBy) VALUES(?,?,?,?,?,?,?,?,?,?,?)',['rel1','stable','1.0',1,'[]','note',1,0,0,stamp,'u1'])
      expect(db.one<{m:number}>('SELECT max(seq) AS m FROM pack_releases')?.m).toBe(1)
      const players=db.all<{id:string,linked:boolean}>(
        'SELECT u.id,u.name,u.email,u.minecraft IS NOT NULL AS linked,a.channel FROM users u LEFT JOIN pack_channel_access a ON a.userId=u.id WHERE lower(u.name) LIKE ? OR lower(u.email) LIKE ? ORDER BY u.name LIMIT 20',
        ['%ali%','%ali%']
      )
      expect(players.length).toBe(1)
      expect(players[0]?.linked).toBe(false)

      db.run(
        `INSERT INTO game_servers(id,name,address,description,enabled,sortOrder,motd,maxPlayers,heartbeatIntervalSec,trackStats,trackAchievements,publicVisible,maintenance,createdAt,updatedAt)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name`,
        ['srv1','Main','play:25565','',1,0,'',20,15,1,1,1,0,stamp,stamp]
      )
      db.run(
        `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,messagesCount,blocksBroken,blocksPlaced,mobsKilled,deaths,distanceCm,itemsCrafted,lastJoinAt,lastSeenAt)
         VALUES(?,?,0,0,?,?,?,?,?,?,?,0,?)
         ON CONFLICT(serverId,userId) DO UPDATE SET
           messagesCount=player_activity.messagesCount+excluded.messagesCount,
           lastSeenAt=case when excluded.lastSeenAt>player_activity.lastSeenAt then excluded.lastSeenAt else player_activity.lastSeenAt end`,
        ['srv1','u1',3,0,0,0,0,0,0,ts]
      )
      db.run(
        `INSERT INTO player_activity(serverId,userId,playtimeSec,sessionsCount,messagesCount,blocksBroken,blocksPlaced,mobsKilled,deaths,distanceCm,itemsCrafted,lastJoinAt,lastSeenAt)
         VALUES(?,?,0,0,?,?,?,?,?,?,?,0,?)
         ON CONFLICT(serverId,userId) DO UPDATE SET
           messagesCount=player_activity.messagesCount+excluded.messagesCount,
           lastSeenAt=case when excluded.lastSeenAt>player_activity.lastSeenAt then excluded.lastSeenAt else player_activity.lastSeenAt end`,
        ['srv1','u1',2,0,0,0,0,0,0,ts-5000]
      )
      expect(db.one<{messagesCount:number,lastSeenAt:number}>('SELECT messagesCount,lastSeenAt FROM player_activity WHERE serverId=? AND userId=?',['srv1','u1']))
        .toEqual({messagesCount:5,lastSeenAt:ts})
    })

    test('handles nested savepoints, async callback rejection, and commit-time rollback cleanly',()=>{
      db.atomic(()=>{
        db.run('INSERT INTO reports VALUES(?,?,?,?)',['tx1','u1','outer',now()])
        expect(()=>db.atomic(()=>{
          db.run('INSERT INTO reports VALUES(?,?,?,?)',['tx2','u1','inner',now()])
          db.atomic(()=>{
            db.run('INSERT INTO reports VALUES(?,?,?,?)',['tx3','u1','innermost',now()])
            throw new Error('deep fail')
          })
        })).toThrow('deep fail')
      })
      const ids=db.all<{id:string}>("SELECT id FROM reports WHERE id LIKE 'tx%' ORDER BY id").map(r=>r.id)
      expect(ids).toEqual(['tx1'])

      expect(()=>db.atomic((()=>{
        db.run('INSERT INTO reports VALUES(?,?,?,?)',['tx-async','u1','nope',now()])
        return Promise.resolve('bad') as unknown as string
      }) as ()=>string)).toThrow('must be synchronous')
      expect(db.one('SELECT id FROM reports WHERE id=?',['tx-async'])).toBeNull()

      expect(()=>db.atomic(()=>{
        db.run('SELECT 1/0')
      })).toThrow()
      expect(db.one<{ok:number}>('SELECT 1 AS ok')?.ok).toBe(1)
    })

    test('fails cleanly instead of hanging when response exceeds bridge capacity',()=>{
      expect(()=>db.one("SELECT repeat('x', 9000000) AS huge")).toThrow('exceeds bridge capacity')
      expect(db.one<{ok:number}>('SELECT 1 AS ok')?.ok).toBe(1)
    })
  })
}
