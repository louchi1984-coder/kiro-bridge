// CC owns discovery and execution. The fixed MCP entry avoids reloading Kiro's
// tool list while its ToolSearch call is still waiting for a client result.
export const customTools = (tools = []) => tools.filter(tool => !tool.type || tool.type === 'custom');
export const hasToolSearch = tools => customTools(tools).some(tool => tool.name === 'ToolSearch');
export function dispatchName(tools) {
  const names = new Set(customTools(tools).map(tool => tool.name));
  let name = 'kiro_bridge_call_deferred_tool';
  while (names.has(name)) name += '_';
  return name;
}
export function toolsForMcp(tools = []) {
  const search = hasToolSearch(tools);
  const exposed = customTools(tools).filter(tool => !search || (!tool.defer_loading && tool.name !== 'DeferredToolPlaceholder'))
    .map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: tool.input_schema ?? { type: 'object', properties: {} } }));
  if (search) exposed.push({
    name: dispatchName(tools),
    description: 'Call a deferred tool discovered by Claude Code ToolSearch. First use ToolSearch; its result supplies the exact tool_name and input_schema. Pass the tool input as arguments. Claude Code executes the tool and handles permissions.',
    inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, arguments: { type: 'object' } }, required: ['tool_name', 'arguments'], additionalProperties: false }
  });
  return exposed.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
export function discoveredToolNames(messages) {
  const names = new Set();
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const result of message.content) {
      if (result.type !== 'tool_result' || result.is_error || !Array.isArray(result.content)) continue;
      for (const item of result.content) if (item.type === 'tool_reference' && typeof item.tool_name === 'string') names.add(item.tool_name);
    }
  }
  return names;
}
export function expandToolReferences(content, tools) {
  if (!Array.isArray(content)) return content;
  return content.map(item => {
    if (item.type !== 'tool_reference') return item;
    const tool = customTools(tools).find(tool => tool.name === item.tool_name && tool.name !== 'DeferredToolPlaceholder');
    if (!tool) return { type: 'text', text: JSON.stringify({ type: 'unavailable_tool_reference', tool_name: item.tool_name }) };
    return { type: 'text', text: JSON.stringify({ type: 'tool_definition', name: tool.name, description: tool.description ?? '', input_schema: tool.input_schema ?? { type: 'object', properties: {} },
      ...(hasToolSearch(tools) && tool.defer_loading ? { call_via: dispatchName(tools), instruction: 'Pass this name as tool_name and the input matching input_schema as arguments.' } : {}) }) };
  });
}
export function resolveToolCall(params, tools, discovered) {
  if (hasToolSearch(tools) && params?.name === dispatchName(tools)) {
    const { tool_name, arguments: input } = params.arguments ?? {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Deferred tool arguments must be an object');
    const tool = customTools(tools).find(tool => tool.name === tool_name && tool.defer_loading && tool.name !== 'DeferredToolPlaceholder');
    if (!tool || !discovered.has(tool_name)) throw new Error('Tool is unavailable; discover it through Claude Code ToolSearch first');
    return { name: tool_name, arguments: input };
  }
  if (!toolsForMcp(tools).some(tool => tool.name === params?.name)) throw new Error('Unknown tool');
  return params;
}
