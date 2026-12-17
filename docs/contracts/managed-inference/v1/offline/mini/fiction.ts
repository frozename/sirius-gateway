import { fake } from './events';
if (process.env.OFFLINE_FIXTURE !== 'yes' || process.env.SIRIUS_HOST !== '127.0.0.1')
  throw Error('test only');
const targets = ['https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/responses'];
globalThis.fetch = Object.assign(async (v: unknown, opts?: RequestInit) => {
  if (!targets.includes(String(v))) throw Error('offline');
  const body = JSON.parse(String(opts?.body));
  // Only the disposable agentic instance (agentic.ts) may send tool loops.
  if (body.tools?.length && process.env.OFFLINE_AGENTIC !== 'yes') throw Error('tools');
  return fake(body);
}, fetch);
