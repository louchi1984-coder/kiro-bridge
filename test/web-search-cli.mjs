// Official CLI + CC Switch converter; fake ACP by default, one native search in live mode.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
const live=process.env.KB_LIVE==='1';
const dir=await mkdtemp(resolve('work/web-search-20261010/cli-'));
await mkdir(join(dir,'config'),{mode:0o700});
const key=randomUUID(), requests=[];let nativePrompts=0;
const api=createApi({catalog:modelCatalog({models:[{model_id:'claude-sonnet-5.5',model_name:'Sonnet 5.5'}]}),config:{dataDir:join(dir,'data'),apiKey:key,maxProcesses:4,promptTimeout:120000},clientFactory:options=>{
 const client=new AcpClient({...options,command:process.execPath,args:[resolve('test/fixtures/fake-cc-web-search-acp.mjs'),options.args[2]]});return client;
}});
const acquire=api.manager.acquire.bind(api.manager);
api.manager.acquire=async(body,headers)=>{
 const hosted=body.tools?.find(t=>/^web_search_/.test(t.type??''));
 requests.push({stream:body.stream,tools:body.tools?.map(t=>({name:t.name,type:t.type})),hosted,tool_choice:body.tool_choice});
 const factory=api.manager.clientFactory;
 if(live && hosted) { if(nativePrompts) throw new Error('Live acceptance allows only one native search request'); api.manager.clientFactory=options=>{nativePrompts++;return new AcpClient(options);}; }
 try{return await acquire(body,headers);}finally{api.manager.clientFactory=factory;}
};
await new Promise(r=>api.server.listen(0,'127.0.0.1',r));
try{
 const env={...process.env,CLAUDE_CONFIG_DIR:join(dir,'config'),ANTHROPIC_BASE_URL:`http://127.0.0.1:${api.server.address().port}/claude-desktop`,ANTHROPIC_API_KEY:key,ANTHROPIC_AUTH_TOKEN:key,ANTHROPIC_MODEL:'claude-sonnet-5.5',ANTHROPIC_DEFAULT_HAIKU_MODEL:'claude-sonnet-5.5',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost'};
 const {stdout}=await promisify(execFile)(resolve('work/claude-cli/node_modules/.bin/claude'),['--setting-sources','','--disable-slash-commands','--no-session-persistence','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--model','claude-sonnet-5.5','--tools','WebSearch','--allowedTools','WebSearch','--max-turns','3','--output-format','json','-p','Use WebSearch to find Kiro CLI official documentation and return the official URL.'],{cwd:dir,env,timeout:150000,maxBuffer:4*1024*1024});
 const result=JSON.parse(stdout);
 await writeFile(join(dir,'result.json'),JSON.stringify({live,nativePrompts,requests,result},null,2));
 assert.equal(result.is_error,false);assert.ok(requests.some(r=>r.hosted),'CLI must send a hosted search request');assert.ok(result.result.includes('https://kiro.dev/docs/cli/'));
 assert.ok(!result.result.includes('isError\":true'));if(live)assert.equal(nativePrompts,1);
 console.log(JSON.stringify({ok:true,live,nativePrompts,evidence:dir,result:result.result}));
}catch(error){await writeFile(join(dir,'failure.json'),JSON.stringify({requests,error:error.message},null,2));throw error;}
finally{await api.close();}
