import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const port=19463, base=`http://127.0.0.1:${port}`;
const child=spawn(process.execPath,['server.js','--http'],{cwd:import.meta.dirname,env:{...process.env,AMI_PORT:String(port)},stdio:['ignore','ignore','pipe']});
const ready=new Promise((resolve,reject)=>{child.stderr.on('data',data=>{if(data.toString().includes('HTTP server listening'))resolve();});child.once('exit',code=>reject(new Error(`Server exited ${code}`)));});
const timer=setTimeout(()=>child.kill(),15000);
const clients=[];
try {
 await ready;
 const health=await (await fetch(base+'/health')).json();assert.equal(health.service,'ami-devtools');assert.equal(health.mcp,'/mcp');
 assert.equal((await fetch(base+'/health',{headers:{Origin:'https://untrusted.example'}})).status,403);
 assert.equal((await fetch(base+'/mcp')).status,405);
 assert.equal((await fetch(base+'/events',{method:'POST',body:'{'})).status,400);
 await fetch(base+'/meta',{method:'POST',body:JSON.stringify({tabId:123,url:'https://example.test',title:'Integration fixture'})});
 await fetch(base+'/events',{method:'POST',body:JSON.stringify({tabId:123,events:[{category:'console',type:'log',data:{message:'AMI integration fixture'}}]})});
 for(let i=0;i<2;i++){
  const client=new Client({name:'ami-integration-test',version:'1.0.0'});clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp')));
  const {tools}=await client.listTools();assert.ok(tools.some(t=>t.name==='get_session_logs'));
  const sessions=await client.callTool({name:'get_active_sessions',arguments:{}});assert.match(sessions.content[0].text,/example.test/);
  const logs=await client.callTool({name:'get_session_logs',arguments:{tabId:'123'}});assert.match(logs.content[0].text,/AMI integration fixture/);
 }
 await fetch(base+'/session/123',{method:'DELETE'});
 assert.equal((await (await fetch(base+'/sessions')).json()).length,0);
 console.log('PASS: HTTP MCP initialization, discovery, tools, numeric tab ID, shared multi-client data, deletion, origin rejection, malformed payload.');
} finally {for(const client of clients)await client.close();clearTimeout(timer);child.kill();}
