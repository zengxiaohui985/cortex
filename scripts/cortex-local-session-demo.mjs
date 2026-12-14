// Standalone loopback demo. Custom HTTP protocol, no external model or credentials.
import {createServer} from 'node:http'
import {randomBytes,randomUUID} from 'node:crypto'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
if(process.argv[2]==='child'){
 const token=randomBytes(32).toString('hex'), sessions=new Map()
 const server=createServer(async(req,res)=>{
  const end=(status,value='')=>{res.writeHead(status);res.end(value)}
  if(req.headers.authorization!=='Bearer '+token)return end(401)
  if(req.method!=='POST')return end(405)
  if(req.url==='/new'){const id=randomUUID();sessions.set('/turn/'+id,'');return end(201,id)}
  if(!sessions.has(req.url))return end(404)
  let text=''
  for await(const data of req){text+=data;if(text.length>256)return end(413)}
  if(text.startsWith('save '))sessions.set(req.url,text.slice(5))
  const answer=sessions.get(req.url)||'empty'
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  for(const x of ['mock:',answer,'[DONE]']){
    res.write('data: '+x+'\n\n')
    await new Promise(r=>setTimeout(r,15))
  }
  res.end()
 })
 server.listen(0,'127.0.0.1',()=>process.send({port:server.address().port,token}))
 process.on('disconnect',()=>{server.close();server.closeAllConnections()})
}else{
 const child=fork(fileURLToPath(import.meta.url),['child'],{env:{}})
 try{
  const [{port,token}]=await once(child,'message',{signal:AbortSignal.timeout(5000)})
  const post=(path,key,body='')=>fetch('http://127.0.0.1:'+port+path,{method:'POST',headers:key?{authorization:'Bearer '+key}:{},body,signal:AbortSignal.timeout(3000)})
  for(const k of [null,'invalid'])assert.equal((await post('/new',k)).status,401)
  console.log('PASS missing and invalid credentials rejected')
  const create=async()=>{const r=await post('/new',token);assert.equal(r.status,201);return r.text()}
  const [a,b]=await Promise.all([create(),create()]);assert.notEqual(a,b)
  async function turn(id,body,expected){
   const r=await post('/turn/'+id,token,body);assert.equal(r.status,200)
   let buf='',events=[]
   for await(const chunk of r.body.pipeThrough(new TextDecoderStream())){
    const parts=(buf+chunk).split('\n\n');buf=parts.pop()
    for(const item of parts)events.push(item.slice(6))
   }
   assert.deepEqual(events,['mock:',expected,'[DONE]']);assert.equal(buf,'')
  }
  await turn(a,'save blue','blue');await turn(b,'read','empty')
  await Promise.all([turn(a,'read','blue'),turn(b,'save green','green')])
  await Promise.all([turn(a,'read','blue'),turn(b,'read','green')])
  assert.equal((await post('/turn/unknown',token)).status,404)
  console.log('PASS two sessions, six SSE turns, concurrent isolation, unknown session rejected')
 }finally{child.kill()}
}
