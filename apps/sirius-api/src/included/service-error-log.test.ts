import { test, expect, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Ledger } from '@sirius/policy/credits/ledger';
import { digest, loadIncluded } from './config';
import { IncludedService } from './service';

const inventory = `apiVersion: llamactl/v1
kind: SiriusProviderList
providers: []
managedProviders:
  - schemaVersion: 1
    name: included-openai
    kind: openai
    apiKeyRef: $SIRIUS_INCLUDED_O
    poolId: review-a
    generation: 1
    mode: STRICT_INCLUDED_ONLY
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [openai-fast]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
`;

async function scenario(status: number, upstreamBody: unknown, label: string) {
  const dir = mkdtempSync(tmpdir() + '/sirius-error-log-');
  const old = { ...process.env };
  const token = crypto.randomUUID();
  const body = {
    model: 'openai-fast',
    input: 'approved error log ' + label,
    max_output_tokens: 1024,
  };
  try {
    writeFileSync(dir + '/inventory.yaml', inventory);
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'review',
            classification: 'public',
            tokenHash: digest(token),
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 1024,
            approvals: [{ resource: body.model, digest: digest(JSON.stringify(body)) }],
          },
        ],
      }),
    );
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: crypto.randomUUID(),
    });
    const db = new Ledger(dir + '/ledger', true);
    const config = loadIncluded();
    const now = Date.now();
    expect(
      db.importGrant({
        credentialHash: digest(process.env.SIRIUS_INCLUDED_O!),
        poolId: 'review-a',
        kind: 'openai',
        org: 'org',
        lot: 'december',
        generation: 1,
        revision: 1,
        issuedAt: now - 1000,
        observedAt: now,
        expiresAt: now + 86400000,
        evidenceUntil: now + 3600000,
        grantNanos: '10000000000',
        remainingNanos: '10000000000',
        limitNanos: '9000000000',
        marginNanos: '1000000000',
        externalNanos: '0',
        proof: 'b'.repeat(64),
        manifestHash: config.manifestHash,
        isolated: true,
        noPaidLiability: true,
        autoRecharge: false,
        noPurchasedFunds: true,
        exclusive: true,
        pricesConfirmed: true,
      }),
    ).toBe(true);
    const service = new IncludedService();
    (service as unknown as { send: () => Promise<Response> }).send = async () =>
      Response.json(upstreamBody, { status });
    const response = await service.handle(
      'responses',
      token,
      body,
      undefined,
      new AbortController().signal,
    );
    db.close();
    return response;
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('upstream error logging carries status and type or code only', async () => {
  const spy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const cases = [
      {
        label: 'type',
        status: 500,
        upstream: { error: { type: 'server_error', message: 'sensitive upstream message' } },
        expectedStatus: 502,
        expectedDetail: 'server_error',
      },
      {
        label: 'code',
        status: 429,
        upstream: { error: { code: 'rate_limit_error', message: 'sensitive rate message' } },
        expectedStatus: 429,
        expectedDetail: 'rate_limit_error',
      },
      {
        label: 'truncated',
        status: 500,
        upstream: { error: { type: 'x'.repeat(100), message: 'sensitive truncation message' } },
        expectedStatus: 502,
        expectedDetail: 'other',
      },
      {
        label: 'credential-shaped',
        status: 500,
        upstream: {
          error: {
            code: 'sk-' + 'a'.repeat(20),
            message: 'sensitive credential-shaped message',
          },
        },
        expectedStatus: 502,
        expectedDetail: 'other',
      },
    ];
    for (const c of cases) {
      const before = spy.mock.calls.length;
      const response = await scenario(c.status, c.upstream, c.label);
      expect(response.status).toBe(c.expectedStatus);
      expect(spy.mock.calls).toHaveLength(before + 1);
      const call = spy.mock.calls.at(-1)!;
      expect(call).toHaveLength(1);
      expect(typeof call[0]).toBe('string');
      const line = String(call[0]);
      expect(line).toContain(String(c.status));
      expect(line).toContain(c.expectedDetail);
      expect(line).not.toContain('sensitive');
      expect(line).not.toContain('message');
      if (c.label === 'credential-shaped') expect(line).not.toContain('sk-');
      expect(line).not.toContain('\n');
      expect(/x{65}/.test(line)).toBe(false);
    }
  } finally {
    spy.mockRestore();
  }
});
