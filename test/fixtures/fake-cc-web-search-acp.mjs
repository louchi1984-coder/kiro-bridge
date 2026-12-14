import readline from 'node:readline';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const agent=JSON.parse(await readFile(join(process.cwd(),'.kiro/agents',`${process.argv[2]}.json`)));
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');
const update=u=>send({method:'session/update',params:{sessionId:'search',update:u}});
let prompt;
async function run(id) {
 const mcp=agent.mcpServers.cc;
 if(!mcp){update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OK'}});send({id,result:{stopReason:'end_turn'}});return;}
 const response=await fetch(mcp.url,{method:'POST',headers:{authorization:`Bearer ${process.env.KB_MCP_TOKEN}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'WebSearch',arguments:{query:'Kiro CLI official documentation'}}})});
 const result=(await response.json()).result;
 update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(result)}});
 send({id,result:{stopReason:'end_turn'}});
}
for await(const line of readline.createInterface({input:process.stdin})){
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1}});
 else if(m.method==='session/new')send({id:m.id,result:{sessionId:'search'}});
 else if(m.method==='_kiro.dev/commands/execute'){
 send({method:'_kiro.dev/metadata',params:{sessionId:'search',reasoning:{support:'supported',effort:m.params.command.args.level??'medium',effortLevels:['low','medium','high','max']}}});
 send({id:m.id,result:{success:true}});
 }
 else if(m.method==='session/prompt'){
 prompt=m.id;
 if(agent.tools.includes('web_search')){
 update({sessionUpdate:'tool_call',toolCallId:'native-search',rawInput:{query:'Kiro CLI official documentation'},_meta:{kiro:{toolName:'web_search'}}});
 send({id:'permission',method:'session/request_permission',params:{toolCall:{toolCallId:'native-search'},options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
 }else void run(m.id).catch(e=>send({id:m.id,error:{code:-32000,message:e.message}}));
 }else if(m.id==='permission'){
 const ok=m.result.outcome.optionId==='yes';
 update({sessionUpdate:'tool_call_update',toolCallId:'native-search',status:ok?'completed':'failed',rawOutput:{items:[{Json:{error:null,results:[{title:'Kiro CLI docs',url:'https://kiro.dev/docs/cli/',snippet:'Official CLI documentation.'}]}}]}});
 update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Kiro CLI official documentation: https://kiro.dev/docs/cli/'}});
 send({id:prompt,result:{stopReason:'end_turn'}});
 }
}
