import { afterEach, expect, test } from 'bun:test';
import { OpenAiCompatService } from '@sirius/compat-openai';
import type { AiProvider, ModelInfo } from '@sirius/core';
import { GatewayService } from '../gateway.service';
import { assertLocalServerAllowed, localServerEnabled, serveLocal } from '../local-server';
import { saveOnlyModelEnv, setOnlyModel } from '../../../../libs/provider-openai/src/__tests__/only-model-env';

const servers: { stop(force?: boolean): void }[] = [];
const restoreOnlyModelEnv = saveOnlyModelEnv();
const savedKeys = process.env.SIRIUS_API_KEYS;
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  restoreOnlyModelEnv();
  if (savedKeys === undefined) delete process.env.SIRIUS_API_KEYS; else process.env.SIRIUS_API_KEYS = savedKeys;
});

function start(listing: () => ModelInfo[], only?: string, ownedBy?: string, real = false) {
  process.env.SIRIUS_API_KEYS = 'gate';
  setOnlyModel({ model: only, ownedBy });
  const asked: string[] = [];
  const discovered: string[][] = [];
  let lists = 0;
  const record = {
    createResponse: async (req: { model: string }) => {
      asked.push(req.model);
      return { id: 'r', model: req.model, provider: 'hosted', content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, latencyMs: 1 };
    },
    streamResponse: (req: { model: string }) => {
      asked.push(req.model);
      return (async function* () {})();
    },
  };
  const provider = { name: 'openai', listModels: async () => { lists++; return listing(); } } as unknown as AiProvider;
  // real: the GatewayService owner filter runs over a stub provider listing.
  const gateway = real
    ? Object.assign(new GatewayService({
        get: (n: string) => (n === 'openai' ? provider : undefined),
        getAll: () => [provider],
      } as never, {} as never, {} as never, {} as never, {} as never, {} as never), record)
    : ({ listModels: async () => { lists++; return listing(); }, ...record } as unknown as GatewayService);
  const server = serveLocal(gateway, new OpenAiCompatService(), 0, 1 << 20, async (m) => { discovered.push(m.map((x) => x.id)); });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}`;
  const call = (path: string, init: RequestInit = {}) =>
    fetch(url + path, { ...init, headers: { Authorization: 'Bearer gate', 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
  const chat = (model: string, stream = false) => call('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'hi' }] }) });
  return { call, chat, asked, discovered, lists: () => lists };
}

const two: ModelInfo[] = [{ id: 'heavy', provider: 'hosted' }, { id: 'super-heavy', provider: 'hosted' }];

test('one server lists and serves every model its providers serve', async () => {
  const s = start(() => two);
  const list = await (await s.call('/v1/models')).json() as { data: { id: string }[] };
  expect(list.data.map((m) => m.id)).toEqual(['heavy', 'super-heavy']);
  expect(s.discovered).toEqual([['heavy', 'super-heavy']]);
  expect((await (await s.call('/v1/models/super-heavy')).json() as { id: string }).id).toBe('super-heavy');
  expect((await s.call('/v1/models/other')).status).toBe(404);
  for (const id of ['heavy', 'super-heavy']) expect((await s.chat(id)).status).toBe(200);
  expect(s.asked).toEqual(['heavy', 'super-heavy']);
});

test('a model that is not served is refused without reaching a provider', async () => {
  const s = start(() => two);
  expect((await s.chat('other')).status).toBe(404);
  expect((await s.call('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 7, messages: [] }) })).status).toBe(400);
  expect(s.asked).toEqual([]);
});

test('a model added upstream after the last listing is found on first use', async () => {
  let models = two.slice(0, 1);
  const s = start(() => models);
  await s.call('/v1/models');
  models = two;
  expect((await s.chat('super-heavy')).status).toBe(200);
  expect(s.lists()).toBe(2);
});

test('the only-model mode serves only its model', async () => {
  const s = start(() => two, 'heavy');
  expect((await s.chat('heavy')).status).toBe(200);
  expect((await s.chat('super-heavy')).status).toBe(404);
  expect(s.lists()).toBe(0);
  // A listing never widens the only model, whatever the providers return.
  await s.call('/v1/models');
  expect((await s.chat('super-heavy')).status).toBe(404);
});

test('requests need the gateway key and no browser origin', async () => {
  const s = start(() => two);
  expect((await s.call('/v1/models', { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
  expect((await s.call('/v1/models', { headers: { Origin: 'http://evil.test' } })).status).toBe(403);
});

test('a failed or empty listing never refuses a model that was already served', async () => {
  let models: ModelInfo[] = two;
  const s = start(() => models);
  await s.call('/v1/models');
  models = [];
  await s.call('/v1/models');
  expect((await s.chat('heavy')).status).toBe(200);
});

test('an unknown model re-lists the providers at most once every ten seconds', async () => {
  const s = start(() => two);
  await s.chat('other');
  await s.chat('other');
  await s.chat('other');
  expect(s.lists()).toBe(1);
});

test('the local server starts only for SIRIUS_ONLY_MODEL or SIRIUS_LOCAL_SERVER=1', () => {
  expect(localServerEnabled({})).toBe(false);
  expect(localServerEnabled({ SIRIUS_ONLY_MODEL: ' ', SIRIUS_LOCAL_SERVER: '0' })).toBe(false);
  expect(localServerEnabled({ SIRIUS_ONLY_MODEL: 'only-model' })).toBe(true);
  expect(localServerEnabled({ SIRIUS_LOCAL_SERVER: '1' })).toBe(true);
});

test('with an owner set, a listing reporting another owner keeps the only model refused', async () => {
  let owner = 'someone-else';
  const s = start(() => [{ id: 'only-model', provider: 'openai', ownedBy: owner }], 'only-model', 'example-owner', true);
  expect((await s.chat('only-model')).status).toBe(404);
  expect((await s.chat('only-model', true)).status).toBe(404);
  await s.call('/v1/models');
  expect((await s.chat('only-model')).status).toBe(404);
  expect(s.asked).toEqual([]);
  owner = 'example-owner';
  await s.call('/v1/models');
  expect((await s.chat('only-model')).status).toBe(200);
  expect((await s.chat('only-model', true)).status).toBe(200);
  expect(s.asked).toEqual(['only-model', 'only-model']);
});

test('with an owner set, a chat miss re-lists at most once every ten seconds', async () => {
  const s = start(() => [], 'only-model', 'example-owner');
  await s.chat('only-model');
  await s.chat('only-model');
  expect(s.lists()).toBe(1);
  // Other ids never trigger a listing in the only-model mode.
  await s.chat('other');
  expect(s.lists()).toBe(1);
  expect(s.asked).toEqual([]);
});

test('with an owner set, a chat miss finds the only model once the upstream reports it', async () => {
  let models: ModelInfo[] = [];
  const s = start(() => models, 'only-model', 'example-owner');
  models = [{ id: 'only-model', provider: 'openai', ownedBy: 'example-owner' }];
  expect((await s.chat('only-model')).status).toBe(200);
  expect(s.lists()).toBe(1);
});

test('the local server refuses to boot under the private profile', () => {
  expect(() => assertLocalServerAllowed(true, { SIRIUS_LOCAL_SERVER: '1' })).toThrow('The local server cannot run with the private profile');
  expect(() => assertLocalServerAllowed(true, { SIRIUS_ONLY_MODEL: 'only-model' })).toThrow('The local server cannot run with the private profile');
  expect(() => assertLocalServerAllowed(true, {})).not.toThrow();
  expect(() => assertLocalServerAllowed(false, { SIRIUS_LOCAL_SERVER: '1' })).not.toThrow();
});
