export const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max'];
export function validateEffort(value) {
  if (value !== undefined && !effortLevels.includes(value)) throw Object.assign(new Error('output_config.effort must be low, medium, high, xhigh or max'), { status: 400 });
  return value;
}

// V2 emits reasoning metadata separately, sometimes after the command response.
export async function effortCommand(client, sessionId, level, timeout = 5000) {
  let listener, timer;
  try {
    return await new Promise((resolve, reject) => {
      let result, reasoning;
      const finish = () => { if (result && reasoning) resolve({ result, reasoning }); };
      listener = message => {
        if (message.method !== '_kiro.dev/metadata' || message.params.sessionId !== sessionId || !message.params.reasoning) return;
        const value = message.params.reasoning;
        if (level !== undefined && value.effort !== level) return;
        reasoning = value; finish();
      };
      client.on('notification', listener);
      timer = setTimeout(() => reject(new Error('Kiro did not confirm reasoning effort')), timeout);
      client.call('_kiro.dev/commands/execute', { sessionId, command: { command: 'effort', args: level === undefined ? {} : { level } } }, timeout).then(value => {
        if (level !== undefined && value.success !== true) { reject(Object.assign(new Error('Kiro rejected the requested reasoning effort'), { status: 400 })); return; }
        result = value; finish();
      }, reject);
    });
  } finally { clearTimeout(timer); client.off('notification', listener); }
}
