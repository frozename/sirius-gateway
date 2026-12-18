import { fake } from './events';
import { appendFileSync } from 'node:fs';
if (process.env.OFFLINE_FIXTURE !== 'yes' || process.env.SIRIUS_HOST !== '127.0.0.1')
  throw Error('test only');
const SECRET_SCAN =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;
const targets = ['https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/responses'];
globalThis.fetch = Object.assign(async (v: unknown, opts?: RequestInit) => {
  if (!targets.includes(String(v))) throw Error('offline');
  const body = JSON.parse(String(opts?.body));
  const serialized = JSON.stringify(body);
  if (SECRET_SCAN.test(serialized)) throw Error('credential reached upstream');
  if (process.env.OFFLINE_WIRE_LOG) appendFileSync(process.env.OFFLINE_WIRE_LOG, serialized + '\n');
  // Only the disposable agentic instance (agentic.ts) may send tool loops.
  if (body.tools?.length && process.env.OFFLINE_AGENTIC !== 'yes') throw Error('tools');
  return fake(body);
}, fetch);
