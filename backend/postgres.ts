import type {Changes,SQLQueryBindings} from 'bun:sqlite'

const capacity=8*1024*1024
const defaultTimeoutMs=60_000
const encoder=new TextEncoder(),decoder=new TextDecoder()
type Reply={ok:true,value:unknown}|{ok:false,name:string,message:string,code?:string,errno?:string,detail?:string}
type Token={type:'code'|'single'|'double'|'comment'|'dollar',value:string}

const keywords=new Set((
  'ABORT ABS ACTION ADD ALL ALTER ALWAYS ANALYZE AND ANY ARRAY AS ASC AUTOINCREMENT AVG '+
  'BEGIN BETWEEN BIGINT BIGSERIAL BINARY BLOB BOOL BOOLEAN BY BYTEA '+
  'CASCADE CASE CAST CEIL CEILING CHAR CHECK COALESCE COLLATE COLUMN COMMIT COMMITTED CONFLICT CONSTRAINT COUNT CREATE CROSS CURRENT CURRENT_DATE CURRENT_SCHEMA CURRENT_TIME CURRENT_TIMESTAMP '+
  'DATE DECIMAL DEFAULT DEFERRABLE DEFERRED DELETE DESC DISTINCT DO DOUBLE DROP '+
  'ELSE END ESCAPE EXCEPT EXCLUDED EXCLUDING EXISTS EXPLAIN EXTRACT '+
  'FAIL FALSE FETCH FILTER FIRST FLOAT FOLLOWING FOR FOREIGN FROM FULL '+
  'GENERATED GLOB GRANT GREATEST GROUP GROUP_CONCAT GROUPS '+
  'HAVING '+
  'IDENTITY IF IFNULL IGNORE IIF ILIKE IMMEDIATE IN INCLUDING INDEX INDEXED INITIALLY INNER INSERT INSTR INTEGER INTERSECT INTERVAL INTO IS ISOLATION '+
  'JOIN JSON JSONB '+
  'KEY '+
  'LAST LATERAL LEAST LEFT LEVEL LIKE LIMIT LOWER '+
  'MATCH MATERIALIZED MAX MIN '+
  'NATURAL NEXT NO NOT NOTHING NOW NULL NULLIF NULLS NUMERIC '+
  'OFFSET ON ONLY OR ORDER ORDINALITY OUT OUTER OVER '+
  'PARTITION PLAN POSITION PRECEDING PRECISION PRIMARY '+
  'QUERY '+
  'RANGE READ REAL RECURSIVE REFERENCES REGEXP REINDEX RELEASE RENAME REPEATABLE REPLACE RESTRICT RETURNING REVOKE RIGHT ROLLBACK ROW ROWID ROWS ROUND '+
  'SAVEPOINT SCHEMA SELECT SERIAL SERIALIZABLE SET SHARE SIMILAR SMALLINT SOME START STORED STRICT STRING_AGG SUBSTR SUBSTRING SUM '+
  'TABLE TEMP TEMPORARY TEXT THEN TIME TIMESTAMP TO TOTAL TRANSACTION TRIGGER TRUE TRUNCATE TYPE TYPEOF '+
  'UNBOUNDED UNCOMMITTED UNION UNIQUE UNNEST UPDATE UPPER USING '+
  'VACUUM VALUES VARIADIC VERBOSE VIEW VIRTUAL '+
  'WHEN WHERE WINDOW WITH WITHOUT WORK WRITE'
).split(' '))

function readDollarTag(sql:string,pos:number){
  if(sql[pos]!=='$')return null
  const match=sql.slice(pos).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)
  return match?match[0]:null
}

function tokenizeSql(sql:string):Token[]{
  const tokens:Token[]=[]
  let i=0,start=0
  const flush=(end:number)=>{if(end>start)tokens.push({type:'code',value:sql.slice(start,end)})}
  while(i<sql.length){
    const ch=sql[i],next=sql[i+1]
    if(ch==="'"||ch==='"'){
      flush(i)
      const q=ch,from=i++
      while(i<sql.length){if(sql[i]===q){if(sql[i+1]===q){i+=2;continue}i++;break}i++}
      tokens.push({type:q==="'"?'single':'double',value:sql.slice(from,i)})
      start=i
    }else if(ch==='-'&&next==='-'){
      flush(i)
      const from=i
      i+=2
      while(i<sql.length&&sql[i]!=='\n')i++
      tokens.push({type:'comment',value:sql.slice(from,i)})
      start=i
    }else if(ch==='/'&&next==='*'){
      flush(i)
      const from=i
      let depth=1
      i+=2
      while(i<sql.length&&depth>0){
        if(sql[i]==='/'&&sql[i+1]==='*'){depth++;i+=2}
        else if(sql[i]==='*'&&sql[i+1]==='/'){depth--;i+=2}
        else i++
      }
      tokens.push({type:'comment',value:sql.slice(from,i)})
      start=i
    }else{
      const tag=readDollarTag(sql,i)
      if(tag){
        flush(i)
        const from=i
        const close=sql.indexOf(tag,i+tag.length)
        i=close===-1?sql.length:close+tag.length
        tokens.push({type:'dollar',value:sql.slice(from,i)})
        start=i
      }else i++
    }
  }
  flush(sql.length)
  return tokens
}

export function splitSqlStatements(script:string):string[]{
  const tokens=tokenizeSql(script)
  const statements:string[]=[]
  let current=''
  let hasCode=false
  for(const token of tokens){
    if(token.type!=='code'){
      current+=token.value
      if(token.type!=='comment')hasCode=true
      continue
    }
    const parts=token.value.split(';')
    for(let i=0;i<parts.length;i++){
      const part=parts[i]!
      if(part.trim())hasCode=true
      current+=part
      if(i<parts.length-1){
        if(hasCode){const trimmed=current.trim();if(trimmed)statements.push(trimmed)}
        current=''
        hasCode=false
      }
    }
  }
  if(hasCode){const trimmed=current.trim();if(trimmed)statements.push(trimmed)}
  return statements
}

function findTopLevelKeyword(tokens:Token[],keyword:string):{index:number,offset:number}|null{
  let depth=0
  const re=new RegExp(`\\b${keyword}\\b`,'gi')
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i]!
    if(token.type!=='code')continue
    const text=token.value
    re.lastIndex=0
    let match:RegExpExecArray|null
    let localDepth=depth
    let lastPos=0
    while((match=re.exec(text))!==null){
      for(let j=lastPos;j<match.index;j++){
        if(text[j]==='(')localDepth++
        else if(text[j]===')'&&localDepth>0)localDepth--
      }
      lastPos=match.index
      if(localDepth===0)return {index:i,offset:match.index}
    }
    for(let j=lastPos;j<text.length;j++){
      if(text[j]==='(')localDepth++
      else if(text[j]===')'&&localDepth>0)localDepth--
    }
    depth=localDepth
  }
  return null
}

function insertBeforeReturning(tokens:Token[],clause:string):Token[]{
  const found=findTopLevelKeyword(tokens,'RETURNING')
  if(!found)return [...tokens,{type:'code',value:clause}]
  const out=tokens.slice(0,found.index)
  const target=tokens[found.index]!
  out.push({type:'code',value:target.value.slice(0,found.offset).trimEnd()+clause+' '+target.value.slice(found.offset)})
  return out.concat(tokens.slice(found.index+1))
}

function findFirstCodeWord(tokens:Token[]):{index:number,text:string}|null{
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i]!
    if(token.type==='code'&&token.value.trim())return {index:i,text:token.value}
  }
  return null
}

function castIntegerSums(sql:string):string{
  const tokens=tokenizeSql(sql)
  const out=tokens.map(t=>({...t}))
  const findClose=(tokIdx:number,charIdx:number):{tokIdx:number,charIdx:number}|null=>{
    let depth=0
    for(let i=tokIdx;i<out.length;i++){
      const tok=out[i]!
      if(tok.type!=='code')continue
      const start=i===tokIdx?charIdx:0
      for(let j=start;j<tok.value.length;j++){
        if(tok.value[j]==='(')depth++
        else if(tok.value[j]===')'){
          depth--
          if(depth===0)return {tokIdx:i,charIdx:j}
        }
      }
    }
    return null
  }
  for(let i=0;i<out.length;i++){
    const tok=out[i]!
    if(tok.type!=='code')continue
    const re=/\bsum\s*\(/gi
    let match:RegExpExecArray|null
    let searchFrom=0
    while(true){
      re.lastIndex=searchFrom
      match=re.exec(out[i]!.value)
      if(!match)break
      const prev=match.index>0?out[i]!.value[match.index-1]:''
      if(prev==='.'){searchFrom=match.index+match[0].length;continue}
      const openIdx=match.index+match[0].length-1
      const close=findClose(i,openIdx)
      if(!close){searchFrom=match.index+match[0].length;continue}
      const afterText=out[close.tokIdx]!.value.slice(close.charIdx+1)
      let rest=afterText
      if(!rest.trim()&&close.tokIdx+1<out.length&&out[close.tokIdx+1]!.type==='code')rest=out[close.tokIdx+1]!.value
      if(/^\s*(?:::|FILTER\b|OVER\b)/i.test(rest)){searchFrom=match.index+match[0].length;continue}
      const target=out[close.tokIdx]!
      target.value=target.value.slice(0,close.charIdx+1)+'::bigint'+target.value.slice(close.charIdx+1)
      searchFrom=match.index+match[0].length
    }
  }
  return out.map(t=>t.value).join('')
}

function rewriteOrderByCollate(tokens:Token[]):Token[]{
  const out=tokens.map(t=>({...t}))
  const orderRe=/\bORDER\s+BY\b/gi
  for(let i=0;i<out.length;i++){
    if(out[i]!.type!=='code')continue
    out[i]!.value=out[i]!.value.replace(/\bORDER\s+BY\b([^;]*)/gi,(full,clause:string)=>{
      const stop=clause.match(/\b(?:LIMIT|OFFSET|FETCH|UNION|INTERSECT|EXCEPT|FOR|RETURNING)\b|\)/i)
      const head=stop?clause.slice(0,stop.index):clause
      const tail=stop?clause.slice(stop.index):''
      if(!/\bCOLLATE\s+NOCASE\b/i.test(head))return full
      const rewritten=head.replace(/(\b[\w.]+)\s+COLLATE\s+NOCASE\b/gi,'lower($1)')
      return full.slice(0,full.length-clause.length)+rewritten+tail
    })
    void orderRe
  }
  return out
}

export function postgresSql(source:string):string{
  const statements=splitSqlStatements(source)
  if(!statements.length)return ''
  if(statements.length>1)return statements.map(postgresSql).filter(Boolean).join('; ')
  const raw=statements[0]!.trim()
  if(/^PRAGMA\s+table_info\s*\(/i.test(raw)){
    const table=raw.match(/^PRAGMA\s+table_info\s*\(\s*([\w]+)\s*\)$/i)?.[1]
    if(!table)throw new Error('Unsupported PostgreSQL PRAGMA: '+source)
    return `SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='${table.toLowerCase()}' ORDER BY ordinal_position`
  }
  if(/^PRAGMA\b/i.test(raw))return ''

  let tokens=tokenizeSql(raw)

  const first=findFirstCodeWord(tokens)
  if(first&&/^\s*INSERT\s+OR\s+REPLACE\s+INTO\s+admissions\b/i.test(first.text)){
    tokens[first.index]={type:'code',value:first.text.replace(/INSERT\s+OR\s+REPLACE\s+INTO\s+admissions\b/i,'INSERT INTO admissions')}
    if(!findTopLevelKeyword(tokens,'CONFLICT'))
      tokens=insertBeforeReturning(tokens,' ON CONFLICT("session") DO UPDATE SET "profileId"=EXCLUDED."profileId","expires"=EXCLUDED."expires"')
  }else if(first&&/^\s*INSERT\s+OR\s+REPLACE\b/i.test(first.text)){
    throw new Error('Unsupported PostgreSQL INSERT OR REPLACE statement: '+source)
  }else if(first&&/^\s*INSERT\s+OR\s+IGNORE\b/i.test(first.text)){
    tokens[first.index]={type:'code',value:first.text.replace(/INSERT\s+OR\s+IGNORE\b/i,'INSERT')}
    if(!findTopLevelKeyword(tokens,'CONFLICT'))
      tokens=insertBeforeReturning(tokens,' ON CONFLICT DO NOTHING')
  }

  for(let i=0;i+2<tokens.length;i++){
    const a=tokens[i]!,b=tokens[i+1]!,c=tokens[i+2]!
    if(a.type==='code'&&b.type==='single'&&c.type==='code'){
      const leftMatch=a.value.match(/(\b[\w.]+)\s*=\s*$/)
      const rightMatch=c.value.match(/^\s+COLLATE\s+NOCASE\b/i)
      if(leftMatch&&rightMatch){
        a.value=a.value.slice(0,leftMatch.index)+`lower(${leftMatch[1]})=lower(`
        c.value=')'+c.value.slice(rightMatch[0].length)
      }
    }
  }

  for(const token of tokens){
    if(token.type!=='code')continue
    let text=token.value
    text=text.replace(/\b([\w.]+)\s*=\s*(\?|[\w.]+)\s+COLLATE\s+NOCASE\b/gi,'lower($1)=lower($2)')
    text=text.replace(/\b([\w.]+)\s+COLLATE\s+NOCASE\s*=\s*(\?|[\w.]+)/gi,'lower($1)=lower($2)')
    token.value=text
  }
  tokens=rewriteOrderByCollate(tokens)
  for(const token of tokens){
    if(token.type!=='code')continue
    let text=token.value
    text=text.replace(/\s+COLLATE\s+NOCASE\b/gi,'')
    text=text.replace(/\bBLOB\b/gi,'BYTEA')
    text=text.replace(/\bINTEGER\s+PRIMARY\s+KEY(?:\s+AUTOINCREMENT)?\b/gi,'BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY')
    text=text.replace(/\bINTEGER\b/gi,'BIGINT')
    text=text.replace(/\bCASE\s+WHEN\s+\?\s+THEN\b/gi,"CASE WHEN CAST(? AS TEXT) IN ('1','t','true') THEN")
    token.value=text
  }

  tokens=tokenizeSql(castIntegerSums(tokens.map(t=>t.value).join('')))

  for(const token of tokens){
    if(token.type!=='code')continue
    token.value=token.value.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g,word=>{
      if(keywords.has(word.toUpperCase()))return word
      return /[A-Z]/.test(word)?`"${word}"`:word
    })
  }

  let index=0
  for(const token of tokens){
    if(token.type!=='code')continue
    token.value=token.value.replace(/\?/g,()=>`$${++index}`)
  }

  return tokens.map(t=>t.value).join('').trim()
}

function encodeBridgeValue(_key:string,value:unknown){
  if(value instanceof Uint8Array)return {$bytes:Buffer.from(value).toString('base64')}
  if(value&&typeof value==='object'&&'type' in value&&(value as {type?:unknown}).type==='Buffer'&&'data' in value&&Array.isArray((value as {data?:unknown}).data))
    return {$bytes:Buffer.from((value as {data:number[]}).data).toString('base64')}
  if(typeof value==='bigint')return {$bigint:value.toString()}
  return value
}

function decodeBridgeValue(_key:string,value:unknown){
  if(value&&typeof value==='object'&&'$bytes' in value)return Uint8Array.from(Buffer.from(String((value as {$bytes:unknown}).$bytes),'base64'))
  if(value&&typeof value==='object'&&'$bigint' in value)return BigInt(String((value as {$bigint:unknown}).$bigint))
  return value
}

export class PostgresStoreDb{
  private worker:Worker
  private shared=new SharedArrayBuffer(16+capacity)
  private control=new Int32Array(this.shared,0,4)
  private bytes=new Uint8Array(this.shared,16)
  private depth=0
  private closed=false
  private timeoutMs:number
  constructor(url:string,options?:{timeoutMs?:number}){
    let parsed:URL
    try{parsed=new URL(url)}catch{throw new Error('MEDIA_CHAT_DATABASE_URL must be a PostgreSQL URL.')}
    if(!['postgres:','postgresql:'].includes(parsed.protocol))throw new Error('MEDIA_CHAT_DATABASE_URL must use postgres:// or postgresql://.')
    this.timeoutMs=Math.max(100,Math.trunc(options?.timeoutMs??defaultTimeoutMs))
    this.worker=new Worker(new URL('./postgres-worker.ts',import.meta.url))
    this.worker.postMessage({shared:this.shared,url})
    try{
      this.call('ready',[])
    }catch(error){
      this.closed=true
      this.worker.terminate()
      throw error
    }
  }
  private call(op:string,args:unknown[]):unknown{
    if(this.closed&&op!=='close')throw new Error('PostgreSQL Store is closed.')
    const payload=encoder.encode(JSON.stringify({op,args},encodeBridgeValue))
    if(payload.length>capacity)throw new Error('PostgreSQL request exceeds bridge capacity.')
    this.bytes.set(payload)
    Atomics.store(this.control,1,payload.length)
    Atomics.store(this.control,0,1)
    Atomics.notify(this.control,0)
    const deadline=Date.now()+this.timeoutMs
    while(Atomics.load(this.control,0)===1){
      const remaining=deadline-Date.now()
      if(remaining<=0){
        this.closed=true
        this.worker.terminate()
        throw new Error(`PostgreSQL operation "${op}" timed out after ${this.timeoutMs}ms.`)
      }
      const status=Atomics.wait(this.control,0,1,remaining)
      if(status==='timed-out'&&Atomics.load(this.control,0)===1){
        this.closed=true
        this.worker.terminate()
        throw new Error(`PostgreSQL operation "${op}" timed out after ${this.timeoutMs}ms.`)
      }
    }
    const state=Atomics.load(this.control,0)
    if(state!==2){
      this.closed=true
      this.worker.terminate()
      throw new Error(`PostgreSQL bridge entered an invalid state (${state}).`)
    }
    const length=Atomics.load(this.control,1)
    if(length<0||length>capacity){
      this.closed=true
      this.worker.terminate()
      throw new Error('PostgreSQL worker returned an invalid response length.')
    }
    const reply=JSON.parse(decoder.decode(this.bytes.subarray(0,length)),decodeBridgeValue) as Reply
    Atomics.store(this.control,0,0)
    Atomics.notify(this.control,0)
    if(reply.ok===false){
      const error=Object.assign(new Error(reply.message),{name:reply.name,code:reply.code,errno:reply.errno,detail:reply.detail})
      throw error
    }
    return reply.value
  }
  exec(script:string){
    for(const stmt of splitSqlStatements(script)){
      const translated=postgresSql(stmt)
      if(translated)this.call('query',[translated,[]])
    }
  }
  run(sql:string,params:SQLQueryBindings[]=[]):Changes{
    const result=this.call('query',[postgresSql(sql),params]) as {rows:unknown[],count:number}
    return {changes:Number(result.count??0),lastInsertRowid:0n}
  }
  one<T>(sql:string,params:SQLQueryBindings[]=[]):T|null{
    const result=this.call('query',[postgresSql(sql),params]) as {rows:T[]}
    return result.rows[0]??null
  }
  all<T>(sql:string,params:SQLQueryBindings[]=[]):T[]{
    return (this.call('query',[postgresSql(sql),params]) as {rows:T[]}).rows
  }
  atomic<T>(fn:()=>T):T{
    const level=this.depth
    this.call('query',[level===0?'BEGIN':`SAVEPOINT store_${level}`,[]])
    this.depth=level+1
    let fnDone=false
    try{
      const result=fn()
      if(result&&typeof (result as {then?:unknown}).then==='function')throw new Error('Store.atomic callback must be synchronous.')
      fnDone=true
      this.depth--
      try{
        this.call('query',[level===0?'COMMIT':`RELEASE SAVEPOINT store_${level}`,[]])
      }catch(commitError){
        try{
          this.call('query',[level===0?'ROLLBACK':`ROLLBACK TO SAVEPOINT store_${level}`,[]])
          if(level>0)this.call('query',[`RELEASE SAVEPOINT store_${level}`,[]])
        }catch{}
        throw commitError
      }
      return result
    }catch(error){
      if(!fnDone){
        this.depth--
        try{
          this.call('query',[level===0?'ROLLBACK':`ROLLBACK TO SAVEPOINT store_${level}`,[]])
          if(level>0)this.call('query',[`RELEASE SAVEPOINT store_${level}`,[]])
        }catch{}
      }
      throw error
    }
  }
  close(){
    if(this.closed)return
    try{
      this.call('close',[])
    }catch{
    }finally{
      this.closed=true
      this.worker.terminate()
    }
  }
}
