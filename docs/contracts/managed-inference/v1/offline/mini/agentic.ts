// Agentic round trip against the packaged production bundle on a disposable
// instance: its own throwaway port, ledger, inventory and policy, synthetic
// credentials and the test provider preload (fiction.ts) in place of the
// provider. It talks to the private Sirius listener directly; relay
// conformance for tool loops is tracked separately in llamactl.
//
// rehearse.ts calls agenticRoundTrip() as its last phase. It also runs on its
// own from the package directory, without the resident gateway:
//   env -i HOME="$PWD" PATH=/usr/bin:/bin "$BUN" --no-install --no-env-file \
//     --preload ./loopback.ts agentic.ts
import { mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const REVIEW = { messages: 'anthropic-review', responses: 'openai-review' } as const;
const SECRET_SCAN =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;
const REDACTED_CREDENTIAL = '[REDACTED:credential]';

export async function agenticRoundTrip(pkg: string, parent: string) {
  const dir = mkdtempSync(parent + '/agentic-');
  const env = {
    HOME: dir,
    PATH: '/usr/bin:/bin',
    NODE_ENV: 'production',
    SIRIUS_LOG_LEVEL: 'silent',
    OFFLINE_FIXTURE: 'yes',
  };
  const wireLog = dir + '/upstream-wires.jsonl';
  const db = {
    LLAMACTL_PROVIDERS_FILE: dir + '/inventory',
    SIRIUS_INCLUDED_POLICY: dir + '/policy',
    SIRIUS_INCLUDED_DB: dir + '/db',
    SIRIUS_INCLUDED_O: crypto.randomUUID(),
    SIRIUS_INCLUDED_A: crypto.randomUUID(),
    OFFLINE_WIRE_LOG: wireLog,
  };
  async function admin(args: string[], input: unknown = null) {
    const child = Bun.spawn(
      [process.execPath, '--no-install', '--no-env-file', pkg + '/admin.js', ...args],
      {
        env: { ...env, ...db },
        cwd: dir,
        stdin: input ? new Blob([JSON.stringify(input)]) : 'ignore',
        stdout: 'pipe',
        stderr: 'inherit',
      },
    );
    const out = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) throw Error('agentic admin ' + args[0]);
    return JSON.parse(out);
  }
  await Bun.write(
    db.LLAMACTL_PROVIDERS_FILE,
    (await Bun.file(pkg + '/disabled.yaml').text()).replaceAll(
      'DISABLED',
      'CONSERVATIVE_INCLUDED_ONLY',
    ),
  );
  const tokens = { messages: crypto.randomUUID(), responses: crypto.randomUUID() };
  // The kit exposure: review tier, maxOutput 4096, opt-in and functions on.
  await Bun.write(
    db.SIRIUS_INCLUDED_POLICY,
    JSON.stringify({
      schemaVersion: 1,
      clients: (['messages', 'responses'] as const).map((route) => ({
        name: route === 'messages' ? 'agent-a' : 'agent-o',
        tokenHash: hash(tokens[route]),
        classification: 'project-source',
        aliases: [REVIEW[route]],
        projects: ['approved-project'],
        limitNanos: '40000000000',
        maxOutput: 4096,
        approvals: [],
        agentic: true,
        allowFunctions: true,
      })),
    }),
  );
  await admin(['init']);
  const manifestHash = await admin(['manifest']);
  const now = Date.now();
  for (const [kind, poolId] of [
    ['openai', 'review-a'],
    ['anthropic', 'review-b'],
  ]) {
    if (
      !(await admin(['import'], {
        poolId,
        kind,
        org: 'offline',
        lot: 'agentic',
        generation: 1,
        revision: 1,
        issuedAt: now - 10000,
        observedAt: now,
        expiresAt: now + 86400000,
        evidenceUntil: now + 3600000,
        grantNanos: '60000000000',
        remainingNanos: '60000000000',
        limitNanos: '50000000000',
        marginNanos: '6010000000',
        externalNanos: '0',
        proof: hash('synthetic agentic ' + poolId),
        manifestHash,
        isolated: true,
        noPaidLiability: true,
        autoRecharge: false,
        noPurchasedFunds: true,
        exclusive: true,
        pricesConfirmed: true,
      })) ||
      !(await admin(['authorize-conservative', poolId!], {
        revision: 1,
        manifestHash,
        proof: hash('synthetic agentic permit ' + poolId),
      }))
    )
      throw Error('agentic enrolment');
  }
  // The port is reserved by holding a listener on port 0 until just before the
  // instance is spawned; the instance cannot inherit the socket, so a port lost in that
  // window is detected (the instance exits or another server answers) and
  // the launch is retried on a fresh port.
  const launch = (port: number) =>
    Bun.spawn(
      [
        process.execPath,
        '--no-install',
        '--no-env-file',
        '--preload',
        pkg + '/fiction.ts',
        pkg + '/sirius.js',
      ],
      {
        cwd: dir,
        env: {
          ...env,
          ...db,
          SIRIUS_HOST: '127.0.0.1',
          SIRIUS_PROFILE: 'included-loopback',
          SIRIUS_PORT: String(port),
          SIRIUS_INCLUDED_ENABLE: '1',
          // Lets the test provider answer tool-bearing bodies; only this
          // disposable instance sets it.
          OFFLINE_AGENTIC: 'yes',
        },
        stdout: 'ignore',
        stderr: 'inherit',
      },
    );
  // Ours only if our process is alive and, for each of our tokens, the
  // listener answers a capacity body that lists exactly that token's review
  // alias. A foreign listener on the port cannot know the random tokens or
  // the per-client aliases, so it cannot pass.
  const listsOwnAlias = (body: unknown, alias: string) => {
    const resources = (body as { resources?: unknown } | null)?.resources;
    return (
      Array.isArray(resources) &&
      resources.length === 1 &&
      (resources[0] as { resource?: unknown })?.resource === alias
    );
  };
  const ours = async (child: Bun.Subprocess, base: string) => {
    const capacity = async (route: 'messages' | 'responses') => {
      const r = await fetch(base + '/included/v1/capacity', {
        headers: { authorization: 'Bearer ' + tokens[route] },
        signal: AbortSignal.timeout(500),
      }).catch(() => null);
      if (r?.status !== 200) {
        await r?.body?.cancel();
        return false;
      }
      return listsOwnAlias(await r.json().catch(() => null), REVIEW[route]);
    };
    for (let i = 0; i < 80 && child.exitCode === null; i++) {
      if ((await capacity('messages')) && (await capacity('responses')) && child.exitCode === null)
        return true;
      await Bun.sleep(50);
    }
    return false;
  };
  let sirius: Bun.Subprocess | undefined;
  let base = '';
  for (let attempt = 0; attempt < 5 && !base; attempt++) {
    const placeholder = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = placeholder.port!;
    await placeholder.stop(true);
    const child = launch(port);
    if (await ours(child, 'http://127.0.0.1:' + port)) {
      sirius = child;
      base = 'http://127.0.0.1:' + port;
    } else {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  }
  if (!sirius || !base) throw Error('agentic instance not ready');
  const lines: string[] = [];
  try {
    const fixture = async (route: 'messages' | 'responses', n: number) => {
      const body = await Bun.file(pkg + `/agentic-${route}-turn${n}.json`).json();
      body.model = REVIEW[route];
      return body;
    };
    const post = (route: string, token: string, body: unknown) =>
      fetch(base + '/included/v1/' + route, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const wires = async () => {
      try {
        const text = (await Bun.file(wireLog).text()).trim();
        return text ? text.split('\n') : [];
      } catch {
        return [];
      }
    };
    for (const [route, kind, pool, marker] of [
      ['messages', 'anthropic', 'review-b', 'tool_use'],
      ['responses', 'openai', 'review-a', 'function_call'],
    ] as const) {
      const token = tokens[route];
      for (const n of [1, 2, 3]) {
        const r = await post(route, token, await fixture(route, n));
        const text = await r.text();
        if (r.status !== 200 || !text.includes(n === 1 ? marker : 'APPROVED'))
          throw Error(`agentic ${route} turn ${n}: HTTP ${r.status}`);
        const report = await admin(['audit', pool]);
        if (report.openAttempts !== 0 || report.heldNanos !== '0')
          throw Error(`agentic ${route} turn ${n} left a hold`);
      }
      const resend = await post(route, token, await fixture(route, 1));
      await resend.body?.cancel();
      if (resend.status !== 409) throw Error('agentic ' + route + ' resend admitted');
      const leak = await fixture(route, 2);
      const secretShaped = ['sk', 'mini', 'synthetic', 'value'].join('-');
      for (const item of leak.messages ?? leak.input)
        if (item.type === 'function_call_output') item.output = secretShaped;
        else if (Array.isArray(item.content))
          for (const b of item.content) if (b.type === 'tool_result') b.content = secretShaped;
      const wireCount = (await wires()).length;
      const redacted = await post(route, token, leak);
      const text = await redacted.text();
      if (redacted.status !== 200 || !text.includes('APPROVED'))
        throw Error('agentic ' + route + ' redacted tool result failed');
      const upstream = await wires();
      if (upstream.length !== wireCount + 1)
        throw Error('agentic ' + route + ' redacted tool result did not reach upstream once');
      const wire = upstream.at(-1) ?? '';
      if (!wire.includes(REDACTED_CREDENTIAL) || SECRET_SCAN.test(wire))
        throw Error('agentic ' + route + ' upstream wire carries a secret-shaped string');
      const history = await admin(['history', pool]);
      const intents = history.filter((e: any) => e.action === 'intent').length;
      const settled = history.filter((e: any) => e.action === 'settled').length;
      const report = await admin(['audit', pool]);
      if (intents !== 4 || settled !== 4 || report.openAttempts !== 0)
        throw Error(`agentic ${route}: ${intents} intents, ${settled} settlements`);
      lines.push(
        `PASS agentic ${kind} round trip: 4 turns reserved and settled (spent ${report.spentNanos}), resend 409, secret tool result redacted, 0 open attempts`,
      );
    }
  } finally {
    if (sirius.exitCode === null) sirius.kill();
    await sirius.exited;
  }
  return lines;
}

if (import.meta.main) {
  process.umask(0o077);
  const pkg = import.meta.dir;
  for (const line of await agenticRoundTrip(pkg, mkdtempSync(pkg + '/test-'))) console.log(line);
}
