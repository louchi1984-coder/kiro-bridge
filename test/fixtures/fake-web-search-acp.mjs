import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
const update = update => send({method:'session/update',params:{sessionId:'search',update}});
let prompt;
for await(const line of readline.createInterface({input:process.stdin})) {
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1}});
 else if(m.method==='session/new')send({id:m.id,result:{sessionId:'search'}});
 else if(m.method==='session/prompt'){
 prompt=m.id;
 update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Searching. '}});
 update({sessionUpdate:'tool_call',toolCallId:'search1',rawInput:{query:'official Kiro CLI docs'},_meta:{kiro:{toolName:'web_search'}}});
 send({id:'permission',method:'session/request_permission',params:{toolCall:{toolCallId:'search1'},options:[{kind:'reject_once',optionId:'no'},{kind:'allow_once',optionId:'yes'}]}});
 }else if(m.id==='permission'){
 const allowed=m.result.outcome.optionId==='yes';
 update({sessionUpdate:'tool_call_update',toolCallId:'search1',status:allowed?'completed':'failed',rawOutput:allowed?{items:[{Json:{results:[{title:'Kiro CLI docs',url:'https://kiro.dev/docs/cli/',snippet:'Official CLI docs.'}],error:null}}]}:undefined});
 update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Official docs: https://kiro.dev/docs/cli/'}});
 send({id:prompt,result:{stopReason:'end_turn'}});
 }
}
