import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { hostedSearch, WebSearch } from '../src/kiro/web-search.js';
const search = { type: 'web_search_20250305', name: 'web_search', max_uses: 1 };
const start = id => ({ sessionUpdate: 'tool_call', toolCallId: id, _meta: { kiro: { toolName: 'web_search' } }, rawInput: { query: 'official Kiro CLI docs' } });
test('native search is opt-in; client tools and other permissions remain isolated', async t => {
 const dir = await mkdtemp(join(tmpdir(),'kb-search-agent-')); t.after(()=>rm(dir,{recursive:true,force:true}));
 const plain = await createAgent(dir,'plain','http://localhost/mcp');
 const enabled = await createAgent(dir,'search','http://localhost/mcp',{webSearch:true});
 assert.deepEqual(JSON.parse(await readFile(plain.path)).tools,['@cc']);
 const config=JSON.parse(await readFile(enabled.path));
 assert.deepEqual(config.tools,['@cc','web_search']); assert.deepEqual(config.allowedTools,['@cc']);
 const state = new WebSearch(search); state.update(start('a'), {serverBlock(){}});
 assert.equal(state.authorize({toolCall:{toolCallId:'unknown'}}),false);
 assert.equal(state.authorize({toolCall:{toolCallId:'a'}}),true);
 state.update(start('b'),{serverBlock(){}}); assert.equal(state.authorize({toolCall:{toolCallId:'b'}}),false);
});
test('hosted search declarations validate unsupported constraints instead of silently dropping them', () => {
 assert.equal(hostedSearch({tools:[{name:'web_search'}]}),undefined);
 assert.equal(hostedSearch({tools:[search]}).name,'web_search');
 assert.throws(()=>hostedSearch({tools:[{...search,blocked_domains:['example.com']}]}),/blocked_domains/);
 assert.throws(()=>hostedSearch({tools:[{...search,max_uses:0}]}),/max_uses/);
 assert.throws(()=>hostedSearch({tools:[{...search,type:'web_search_99999999'}]}),/version/);
});
for (const stream of [false,true]) test(`hosted search returns paired results, sources and search usage (stream=${stream})`,async t=>{
 const dataDir=await mkdtemp(join(tmpdir(),'kb-search-http-')); let prompts=0;
 const api=createApi({config:{dataDir,apiKey:'test',maxProcesses:2,promptTimeout:10000},catalog:{data:[{id:'claude-test',kiroId:'test'}],defaultModel:'test'},clientFactory:options=>{
 const c=new AcpClient({...options,command:process.execPath,args:[resolve('test/fixtures/fake-web-search-acp.mjs')]});
 const call=c.call.bind(c);c.call=(method,...args)=>{if(method==='session/prompt')prompts++;return call(method,...args);};return c;
 }});
 await new Promise(r=>api.server.listen(0,'127.0.0.1',r));t.after(async()=>{await api.close();await rm(dataDir,{recursive:true,force:true});});
 const body={model:'claude-test',stream,tools:[search],tool_choice:{type:'tool',name:'web_search'},messages:[{role:'user',content:'Search official docs'}]};
 const response=await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`,{method:'POST',headers:{'x-api-key':'test'},body:JSON.stringify(body)});
 assert.equal(response.status,200);const raw=await response.text();
 let content,usage;
 if(stream){
 const events=raw.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
 const starts=events.filter(e=>e.type==='content_block_start');content=starts.map(e=>e.content_block);
 assert.deepEqual(starts.map(e=>e.index),starts.map((_,i)=>i));
 const open=new Set();for(const e of events){if(e.type==='content_block_start'){assert.equal(open.size,0);open.add(e.index);}if(e.type==='content_block_stop'){assert.ok(open.delete(e.index));}}
 assert.equal(open.size,0);assert.equal(events.filter(e=>e.type==='message_stop').length,1);
 usage=events.find(e=>e.type==='message_delta').usage;
 }else{const msg=JSON.parse(raw);content=msg.content;usage=msg.usage;assert.equal(msg.stop_reason,'end_turn');}
 const use=content.find(b=>b.type==='server_tool_use');const result=content.find(b=>b.type==='web_search_tool_result');
 assert.equal(use.name,'web_search');assert.equal(result.tool_use_id,use.id);assert.equal(result.content[0].url,'https://kiro.dev/docs/cli/');
 assert.equal(result.content[0].encrypted_content,'');assert.equal(usage.server_tool_use.web_search_requests,1);assert.equal(prompts,1);assert.ok(raw.includes('https://kiro.dev/docs/cli/'));
});

test('failed and capped searches return errors rather than empty successful results',()=>{
 const blocks=[],writer={serverBlock:b=>blocks.push(b)};
 const state=new WebSearch(search);
 state.update(start('one'),writer);assert.ok(state.authorize({toolCall:{toolCallId:'one'}}));
 state.update({sessionUpdate:'tool_call_update',toolCallId:'one',status:'failed'},writer);
 assert.equal(blocks[1].content.error_code,'unavailable');
 state.update(start('two'),writer);assert.equal(state.authorize({toolCall:{toolCallId:'two'}}),false);
 state.update({sessionUpdate:'tool_call_update',toolCallId:'two',status:'failed'},writer);
 assert.equal(blocks[3].content.error_code,'max_uses_exceeded');assert.equal(writer.searchCount,1);
});
test('completed search sources survive history replay and search configuration changes invalidate matches',async()=>{
 const {replayPrompt,toolConfiguration,hash}=await import('../src/conv/replay.js');
 const blocks=[{type:'server_tool_use',id:'srvtoolu_test',name:'web_search',input:{query:'Kiro docs'}},{type:'web_search_tool_result',tool_use_id:'srvtoolu_test',content:[{type:'web_search_result',url:'https://kiro.dev/docs/cli/',title:'Kiro docs',encrypted_content:''}]}];
 const replay=replayPrompt({tools:[search],messages:[{role:'assistant',content:blocks},{role:'user',content:'Use the source above'}]});
 assert.ok(JSON.stringify(replay).includes('https://kiro.dev/docs/cli/'));
 assert.notEqual(hash(toolConfiguration([search])),hash(toolConfiguration([{...search,max_uses:2}])));
 assert.deepEqual(toolConfiguration([{name:'Read'}]),[{name:'Read',description:'',inputSchema:{type:'object',properties:{}}}]);
});
