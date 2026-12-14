import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AcpClient } from '../src/kiro/acp-client.js';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1');
const root = resolve('work/system-prompt-live', randomUUID());
await mkdir(root, { recursive: true });
const results = [];
for (const [label,prompt] of [['empty',''],['custom','For this validation, reply exactly AGENT_PROMPT_713 to every user message.']]) {
 const cwd=join(root,label), name='system-probe-'+label;
 await mkdir(join(cwd,'.kiro/agents'),{recursive:true});
 await writeFile(join(cwd,'.kiro/agents',name+'.json'),JSON.stringify({name,prompt,tools:[],allowedTools:[],mcpServers:{}}));
 const client=new AcpClient({args:['acp','--agent',name,'--model','claude-opus-5.5'],cwd,timeout:120000});
 let text=''; const metadata=[];
 client.on('notification',m=>{if(m.method==='session/update'&&m.params.update.sessionUpdate==='agent_message_chunk')text+=m.params.update.content.text??'';if(m.method==='_kiro.dev/metadata')metadata.push(m.params);});
 try {
  await client.initialize();const session=await client.call('session/new',{cwd,mcpServers:[]});
  let contextBefore,contextAfter;
  try {contextBefore=await client.call('_kiro/session/context',{sessionId:session.sessionId,subcommand:'show'});}catch(e){contextBefore={error:e.message};}
  await client.call('session/prompt',{sessionId:session.sessionId,prompt:[{type:'text',text:'Reply exactly USER_MESSAGE_941.'}]});
  try {contextAfter=await client.call('_kiro/session/context',{sessionId:session.sessionId,subcommand:'show'});}catch(e){contextAfter={error:e.message};}
  results.push({label,prompt,text,contextBefore,contextAfter,metadata});
  await writeFile(join(root,'results.json'),JSON.stringify(results,null,2));
  console.log(JSON.stringify(results.at(-1)));
 } finally {await client.close();}
}
console.log('Evidence:',root);
