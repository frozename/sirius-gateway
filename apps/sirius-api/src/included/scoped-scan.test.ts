import { test, expect, spyOn } from 'bun:test';
import { resolve } from 'node:path';
import { agenticBody, credentialShaped, scopedBody, UnapprovedContext } from './scoped';

const fixtures = resolve(
  import.meta.dir,
  '../../../../docs/contracts/managed-inference/v1/offline/fixtures',
);
interface Block {
  type: string;
  text?: string;
  arguments?: string;
  [key: string]: unknown;
}
interface Fixture {
  input: (Block & { content?: Block[] })[];
  messages: { role: string; content: Block[] }[];
  [key: string]: unknown;
}
const turn = (route: string, n: number) =>
  Bun.file(resolve(fixtures, `agentic-${route}-turn${n}.json`)).json() as Promise<Fixture>;
const PLACEHOLDER = '[REDACTED:credential]';
const failure = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return e;
  }
  return undefined;
};
// A combining-mark pair in non-canonical order: NFKC reorders it, so the
// per-code-point scan form no longer maps back to the original offsets.
const reordered = 'ạ́';

for (const route of ['responses', 'messages'] as const) {
  const o = route === 'responses';
  const setBlocks = (body: Fixture, texts: string[]) => {
    const blocks = texts.map((text) => ({ type: o ? 'input_text' : 'text', text }));
    if (o) body.input[1]!.content = blocks;
    else body.messages[0]!.content = blocks;
  };
  const blocksOf = (wire: unknown) =>
    (o ? (wire as Fixture).input[1]!.content! : (wire as Fixture).messages[0]!.content).map(
      (b) => b.text,
    );
  const run = (body: Fixture) => agenticBody(route, body, ['approved-project']);

  test(route + ' agentic redaction replaces every slot of a chained cross-slot match', async () => {
    // Each slot alone is clean; joined, two matches share the middle slot.
    // Splitting the chain into one exact repartition per match would leave
    // "ijkl" (the tail of the first credential) on the wire, so the whole
    // chain is replaced wholesale.
    const three = structuredClone(await turn(route, 1));
    const texts = ['s' + 'k-abcdefgh', 'ijkl s' + 'k-mnop', 'qrstuvwxyz'];
    for (const text of texts) expect(credentialShaped(text)).toBe(false);
    setBlocks(three, texts);
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(blocksOf(run(three).wire)).toEqual([PLACEHOLDER, PLACEHOLDER, PLACEHOLDER]);
      expect(log.mock.calls.map((call) => call.join(' '))).toEqual(['agentic redacted 2 matches']);
    } finally {
      log.mockRestore();
    }
    // A third match reaching one slot further must extend the same chain, not
    // start a new one that rewrites the shared slot from its original text.
    const four = structuredClone(await turn(route, 1));
    setBlocks(four, [
      's' + 'k-abcdefgh',
      'ijkl s' + 'k-mnop',
      'qrstuvwx s' + 'k-yz',
      'ABCDEFGHIJKL',
    ]);
    const quiet = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(blocksOf(run(four).wire)).toEqual([
        PLACEHOLDER,
        PLACEHOLDER,
        PLACEHOLDER,
        PLACEHOLDER,
      ]);
    } finally {
      quiet.mockRestore();
    }
  });

  test(
    route + ' agentic scan refuses a match whose NFKC offsets cannot be mapped back',
    async () => {
      const body = structuredClone(await turn(route, 1));
      setBlocks(body, ['before Bearer ' + 'x'.repeat(20) + reordered + ' after']);
      expect(failure(() => run(body))).toBeInstanceOf(UnapprovedContext);
      // The same reordering with no match is forwarded untouched.
      const clean = structuredClone(await turn(route, 1));
      setBlocks(clean, ['before ' + reordered + ' after']);
      expect(blocksOf(run(clean).wire)).toEqual(['before ' + reordered + ' after']);
    },
  );
}

test('credentialShaped fails closed when the scan itself refuses', () => {
  // An armor BEGIN line with no END line cannot be redacted, so the scan
  // throws; the predicate must answer true, not false.
  expect(credentialShaped('-----BEGIN RSA PRIVATE KEY-----')).toBe(true);
  expect(credentialShaped('Bearer ' + 'x'.repeat(20) + reordered)).toBe(true);
  expect(credentialShaped(reordered)).toBe(false);
  expect(credentialShaped('plain text')).toBe(false);
});

test('scoped seats refuse an unterminated private-key armor line', () => {
  const body = {
    project: 'approved',
    model: 'fast',
    stream: true,
    max_tokens: 4096,
    system: [{ type: 'text', text: 'ambient' }],
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'task\n-----BEGIN RSA PRIVATE KEY-----' }],
      },
    ],
  };
  expect(failure(() => scopedBody('messages', body, ['approved']))).toBeInstanceOf(
    UnapprovedContext,
  );
});

test('responses agentic duplicate-key scan walks empty containers, scalars and escapes', async () => {
  const t2 = await turn('responses', 2);
  const run = (args: string) => {
    const body = structuredClone(t2);
    body.input.find((i) => i.type === 'function_call')!.arguments = args;
    return agenticBody('responses', body, ['approved-project']);
  };
  for (const args of [
    '{"a":[],"b":1}',
    '{"a":{},"b":[ ]}',
    '{"a":1,"b":true,"c":null,"d":-2.5e3}',
    '{"a":[1,[],{},"x"],"b":"y"}',
    '{"a\\"b":"c\\\\","d":1}',
  ])
    expect(failure(() => run(args))).toBeUndefined();
  for (const args of [
    '{"a":[],"a":1}',
    '{"a":{},"a":1}',
    '{"a":1,"a":2}',
    '{"a":true,"b":[null,{"k":1,"k":2}]}',
    '{"a\\"b":1,"a\\"b":2}',
  ]) {
    const error = failure(() => run(args));
    // Duplicate keys are a malformed replay shape (422), not a policy refusal.
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(UnapprovedContext);
  }
});
