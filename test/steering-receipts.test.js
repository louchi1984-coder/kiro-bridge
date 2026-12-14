import test from 'node:test';
import assert from 'node:assert/strict';
import { SteeringReceipts } from '../src/kiro/steering-receipts.js';
const id = 'steer-47577bfcc34645dca5434e086f822d4c';
const receipts = [
  `[STEERING ${id}: 只是文件变化提醒，没有回退。]`,
  `[STEERING: ${id} 说明已进入计划模式、只能读不能写。]`,
  '[STEERING: 无新的转向消息,本条不适用]',
  '[STEERING: 这条消息只要求久未回复时同步进展，没有改变方案。]',
  '[STEERING steer-d5b4b0cc]',
  '[STEERING steer-d5b4b0cc: 只是工作目录更新，没有改变任务。]',
];
function filter(chunks) {
  const f = new SteeringReceipts();
  return chunks.map(chunk => f.push(chunk)).join('') + f.flush();
}
test('internal receipts are hidden at every split without changing surrounding text', () => {
  for (const receipt of receipts) for (const ending of ['', '\n', '\r\n']) {
    const input = `正文\n${receipt}${ending}`;
    for (let split = 0; split <= input.length; split++) assert.equal(filter([input.slice(0, split), input.slice(split)]), '正文\n');
    assert.equal(filter([...input]), '正文\n');
  }
  assert.equal(filter([`before\n${receipts.join('\n')}\nafter`]), 'before\nafter');
});
test('quoted, inline, malformed, incomplete and fenced receipt examples are preserved', () => {
  for (const receipt of receipts) for (const input of [
    `示例：${receipt}`, `> ${receipt}`, `    ${receipt}`, receipt.slice(0, -1),
    `${receipt} 后面还有正文`, `\`\`\`text\n${receipt}\n\`\`\``, `~~~\n${receipt}\n~~~`,
    `\`\`\`\`md\n\`\`\`\n${receipt}\n\`\`\`\``,
  ]) for (let split = 0; split <= input.length; split++) assert.equal(filter([input.slice(0, split), input.slice(split)]), input);
  for (const input of [receipts[0].replace(id, 'steer-not-an-id'), '[STEERING explain this format]', '[STEERING] 后面还有正文']) assert.equal(filter([...input]), input);
  for (const input of ['[STEERING steer-d5b4b0c]', '[STEERING steer-d5b4b0cc0]', '[STEERING steer-d5b4b0cg]', '[STEERING steer-d5b4b0cc 后面还有正文]']) assert.equal(filter([...input]), input);
});
test('ordinary text streams immediately and fence closing resumes receipt hiding', () => {
  const f = new SteeringReceipts();
  assert.equal(f.push('普通正文'), '普通正文');
  assert.equal(f.push('继续\n[STEER'), '继续\n');
  assert.equal(f.push(receipts[0].slice('[STEER'.length)), '');
  assert.equal(f.flush(), '');
  assert.equal(filter([`\`\`\`\n${receipts[0]}\n\`\`\`\n${receipts[1]}\nend`]), `\`\`\`\n${receipts[0]}\n\`\`\`\nend`);
});
test('an incomplete receipt flushes unchanged at a tool or thinking boundary', () => {
  const f = new SteeringReceipts();
  assert.equal(f.push('[STEER'), '');
  assert.equal(f.flush(), '[STEER');
  assert.equal(f.push('ING is literal now'), 'ING is literal now');
});
