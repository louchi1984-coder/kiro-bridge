// Desktop sends resized tool images with a separate user-role dimensions note.
// Keep that note with its image result without changing the client's history.
const dimensions = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+(?:\.\d+)? to map to original image\.\]$/;
export const isImageCompanion = block => block.type === 'text' && dimensions.test(block.text);
const blocksOf = message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;

export function attachImageCompanions(messages) {
  const changes = new Map();
  const edit = index => {
    if (!changes.has(index)) changes.set(index, { append: new Map(), remove: new Set() });
    return changes.get(index);
  };
  let target;
  for (const [i, message] of messages.entries()) {
    if (message.role !== 'user') { target = undefined; continue; }
    const blocks = blocksOf(message), results = blocks.filter(block => block.type === 'tool_result').length;
    if (blocks.some(block => block.type === 'image')) { target = undefined; continue; }
    for (const [j, block] of blocks.entries()) {
      if (target && isImageCompanion(block)) {
        const append = edit(target.message).append;
        if (!append.has(target.block)) append.set(target.block, []);
        append.get(target.block).push(block);
        edit(i).remove.add(j);
      } else {
        target = results === 1 && block.type === 'tool_result' && Array.isArray(block.content) && block.content.some(item => item.type === 'image')
          ? { message: i, block: j } : undefined;
      }
    }
  }
  return messages.flatMap((message, i) => {
    const change = changes.get(i);
    if (!change) return [message];
    const content = blocksOf(message).flatMap((block, j) => {
      if (change.remove.has(j)) return [];
      const notes = change.append.get(j);
      return [notes ? { ...block, content: [...block.content, ...notes] } : block];
    });
    return content.length ? [{ ...message, content }] : [];
  });
}
