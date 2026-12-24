import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "@sirius/policy/credits/ledger";
import { admin } from "./admin";
import { digest } from "./config";

// Pins the admin dispatch of the ledger commands no other test reaches in
// process: the conservative-pool gate in front of authorize-lot,
// refresh-conservative and authorize-conservative, lot-status and revoke-lot,
// window, authorize-review and reinstate. Everything runs on a temporary ledger
// with synthetic pools and credentials. review-a is CONSERVATIVE_INCLUDED_ONLY,
// review-b is STRICT_INCLUDED_ONLY.
const root = join(import.meta.dir, "../../../..");
const template = readFileSync(
  join(root, "docs/contracts/managed-inference/v1/disabled.yaml"),
  "utf8",
);
const inventory = template
  .replace("DISABLED", "CONSERVATIVE_INCLUDED_ONLY")
  .replace("DISABLED", "STRICT_INCLUDED_ONLY");
const scopedEnv = [
  "LLAMACTL_PROVIDERS_FILE",
  "SIRIUS_INCLUDED_DB",
  "SIRIUS_INCLUDED_POLICY",
  "SIRIUS_INCLUDED_O",
  "SIRIUS_INCLUDED_A",
];
const guard = 3600000;
let dir: string;
let saved: Array<readonly [string, string | undefined]>;

beforeEach(() => {
  saved = scopedEnv.map((k) => [k, process.env[k]] as const);
  dir = mkdtempSync(join(tmpdir(), "sirius-admin-ledger-"));
  chmodSync(dir, 0o700);
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: join(dir, "inventory"),
    SIRIUS_INCLUDED_DB: join(dir, "ledger"),
    SIRIUS_INCLUDED_POLICY: join(dir, "policy"),
    SIRIUS_INCLUDED_O: "synthetic-" + crypto.randomUUID(),
    SIRIUS_INCLUDED_A: "synthetic-" + crypto.randomUUID(),
  });
  writeFileSync(join(dir, "inventory"), inventory);
  writeFileSync(
    join(dir, "policy"),
    JSON.stringify({
      schemaVersion: 1,
      clients: [
        {
          name: "public",
          tokenHash: digest("synthetic"),
          classification: "public",
          aliases: ["openai-fast"],
          limitNanos: "500000000",
          maxOutput: 1024,
          approvals: [
            {
              resource: "openai-fast",
              digest: admin(["body"], {
                model: "openai-fast",
                input: "synthetic",
              }),
            },
          ],
        },
      ],
    }),
  );
  expect(admin(["init"])).toBe(true);
});
afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

const now = Date.now();
function statement(overrides: Record<string, unknown> = {}) {
  return {
    poolId: "review-a",
    kind: "openai",
    org: "synthetic-org",
    lot: "synthetic-lot",
    generation: 1,
    revision: 1,
    issuedAt: now - 70000,
    observedAt: now - 60000,
    expiresAt: now + 86400000,
    evidenceUntil: now + guard,
    grantNanos: "80000000000",
    remainingNanos: "80000000000",
    limitNanos: "72000000000",
    marginNanos: "8010000000",
    externalNanos: "0",
    proof: digest("synthetic statement 1"),
    isolated: true,
    noPaidLiability: true,
    autoRecharge: false,
    noPurchasedFunds: true,
    exclusive: true,
    pricesConfirmed: true,
    manifestHash: admin(["manifest"]),
    ...overrides,
  };
}
const permit = (pool: string, label: string, revision = 1) => {
  const g = statement({ poolId: pool });
  return { revision, manifestHash: g.manifestHash, proof: digest(label) };
};
const lotPermit = (g: ReturnType<typeof statement>) => ({
  org: g.org,
  lot: g.lot,
  generation: g.generation,
  revision: g.revision,
  manifestHash: g.manifestHash,
  statementProof: g.proof,
  expiresAt: g.expiresAt,
  remainingNanos: g.remainingNanos,
  excludedPrepaidNanos: "0",
  extraSpendNanos: "0",
  monthlyNanos: "100000000000",
});
const refresh = (label: string) => {
  const g = statement();
  return {
    revision: 1,
    lot: g.lot,
    org: g.org,
    observedAt: Date.now() - 1000,
    remainingNanos: g.remainingNanos,
    manifestHash: g.manifestHash,
    proof: digest(label),
    autoRecharge: false,
    exclusive: true,
    pricesConfirmed: true,
  };
};
function actions(pool: string) {
  const db = new Database(join(dir, "ledger"), { readonly: true });
  try {
    return (
      db
        .query("SELECT action FROM history WHERE pool=? ORDER BY seq")
        .all(pool) as Array<{
        action: string;
      }>
    ).map((r) => r.action);
  } finally {
    db.close();
  }
}

test("the conservative commands refuse a pool the inventory does not run conservatively", () => {
  // review-b is a valid, imported, strict pool: the ledger alone would accept
  // this permit. Killing mutation: dropping the CONSERVATIVE_INCLUDED_ONLY check.
  const b = statement({ poolId: "review-b", kind: "anthropic" });
  expect(admin(["import"], b)).toBe(true);
  expect(
    admin(
      ["authorize-conservative", "review-b"],
      permit("review-b", "permit b"),
    ),
  ).toBe(false);
  expect(admin(["authorize-lot", "review-b"], lotPermit(b))).toBe(false);
  expect(
    admin(["refresh-conservative", "review-b"], refresh("refresh b")),
  ).toBe(false);
  expect(
    admin(
      ["authorize-conservative", "review-c"],
      permit("review-c", "permit c"),
    ),
  ).toBe(false);
  expect(actions("review-b")).toEqual(["statement"]);
  const db = new Ledger(join(dir, "ledger"));
  try {
    expect(
      db.authorizeConservative("review-b", permit("review-b", "permit b")),
    ).toBe(true);
  } finally {
    db.close();
  }
});

test("the conservative commands refuse once the inventory changed after the import", () => {
  // The grant and the permit both carry the import-time manifest hash, so the
  // ledger would accept. Killing mutation: dropping the manifestHash comparison.
  const g = statement();
  expect(admin(["import"], g)).toBe(true);
  // Retire one model of the other pool; review-a itself is unchanged.
  const retired = inventory.slice(
    0,
    inventory.lastIndexOf("      - upstreamModelId"),
  );
  writeFileSync(join(dir, "inventory"), retired);
  expect(admin(["manifest"])).not.toBe(g.manifestHash);
  const stale = { manifestHash: g.manifestHash };
  expect(
    admin(["authorize-conservative", "review-a"], {
      ...permit("review-a", "permit 1"),
      ...stale,
    }),
  ).toBe(false);
  expect(admin(["authorize-lot", "review-a"], lotPermit(g))).toBe(false);
  expect(
    admin(["refresh-conservative", "review-a"], {
      ...refresh("refresh 1"),
      ...stale,
    }),
  ).toBe(false);
  expect(actions("review-a")).toEqual(["statement"]);
});

test("the conservative commands throw on a statement without a manifest hash", () => {
  expect(admin(["import"], statement())).toBe(true);
  for (const cmd of [
    "authorize-conservative",
    "authorize-lot",
    "refresh-conservative",
  ])
    expect(() => admin([cmd, "review-a"], { revision: 1 })).toThrow();
  expect(actions("review-a")).toEqual(["statement"]);
});

test("lot-status reports the observation basis until a lot is authorized and after it is revoked", () => {
  const g = statement();
  expect(admin(["lot-status", "review-a"])).toBeNull();
  expect(admin(["import"], g)).toBe(true);
  const observation = {
    revision: 1,
    observedAt: g.observedAt,
    observationUntil: g.evidenceUntil,
    basis: "observation",
    monthlyNanos: null,
    cutoff: Math.min(g.expiresAt - guard, g.evidenceUntil - 120000),
  };
  expect(admin(["lot-status", "review-a"])).toEqual(observation);
  // No lot approved yet: nothing to revoke.
  expect(admin(["revoke-lot", "review-a"], { revision: 1 })).toBe(false);

  expect(
    admin(
      ["authorize-conservative", "review-a"],
      permit("review-a", "permit 1"),
    ),
  ).toBe(true);
  expect(admin(["authorize-lot", "review-a"], lotPermit(g))).toBe(true);
  expect(admin(["lot-status", "review-a"])).toEqual({
    ...observation,
    basis: "current-grant",
    monthlyNanos: "100000000000",
    cutoff: g.expiresAt - guard,
  });

  expect(admin(["revoke-lot", "review-a"], { revision: 2 })).toBe(false);
  expect(admin(["revoke-lot", "review-a"], { revision: 1 })).toBe(true);
  expect(admin(["lot-status", "review-a"])).toEqual(observation);
  expect(admin(["revoke-lot", "review-a"], { revision: 1 })).toBe(false);
  expect(actions("review-a")).toEqual([
    "statement",
    "conservative",
    "lot-authorized",
    "lot-revoked",
  ]);
});

test("revoke-lot accepts only a strict positive revision and a valid pool id", () => {
  // Killing mutation: z.strictObject -> z.object, or dropping .positive().
  const g = statement();
  expect(admin(["import"], g)).toBe(true);
  expect(
    admin(
      ["authorize-conservative", "review-a"],
      permit("review-a", "permit 1"),
    ),
  ).toBe(true);
  expect(admin(["authorize-lot", "review-a"], lotPermit(g))).toBe(true);
  for (const input of [
    { revision: 1, extra: true },
    { revision: 0 },
    { revision: "1" },
    undefined,
  ])
    expect(() => admin(["revoke-lot", "review-a"], input)).toThrow();
  expect(() => admin(["revoke-lot", "../review-a"], { revision: 1 })).toThrow();
  expect(() => admin(["lot-status", "../review-a"])).toThrow();
  expect(actions("review-a")).toEqual([
    "statement",
    "conservative",
    "lot-authorized",
  ]);
});

test("refresh-conservative reaches the ledger refresh, not the plain authorization", () => {
  // Killing mutation: swapping the refresh-conservative / authorize-conservative branches.
  expect(admin(["import"], statement())).toBe(true);
  expect(
    admin(
      ["authorize-conservative", "review-a"],
      permit("review-a", "permit 1"),
    ),
  ).toBe(true);
  expect(
    admin(["refresh-conservative", "review-a"], refresh("refresh 1")),
  ).toBe(true);
  expect(
    (admin(["lot-status", "review-a"]) as { revision: number }).revision,
  ).toBe(2);
  expect(actions("review-a")).toEqual([
    "statement",
    "conservative",
    "statement",
    "conservative",
  ]);
});

test("window records a background window only after a matching reconciliation", () => {
  const g = statement({ poolId: "review-b", kind: "anthropic" });
  expect(admin(["import"], g)).toBe(true);
  const db = new Ledger(join(dir, "ledger"));
  let usable: bigint;
  try {
    usable = BigInt(db.status("review-b").usableNanos);
  } finally {
    db.close();
  }
  expect(usable > 0n).toBe(true);
  const createdAt = Date.now() - 100;
  const w = {
    poolId: "review-b",
    generation: 1,
    statementRevision: 1,
    createdAt,
    validUntil: createdAt + 200000,
    openingNanos: String(usable),
    floorNanos: "0",
  };
  expect(admin(["window"], { ...w, extra: true })).toBe(false);
  expect(admin(["window"], w)).toBe(false);
  expect(
    admin(["reconcile", "review-b"], {
      org: g.org,
      lot: g.lot,
      revision: 1,
      remainingNanos: g.remainingNanos,
      externalNanos: "0",
      paidDeltaNanos: "0",
      observedAt: createdAt - 50,
      proof: digest("synthetic report"),
    }),
  ).toBe(true);
  expect(admin(["window"], w)).toBe(true);
  expect(admin(["window"], w)).toBe(false);
  expect(actions("review-b")).toEqual(["statement", "reconciled", "window"]);
});

test("authorize-review needs an operator stop and refuses a reused proof", () => {
  const g = statement({ poolId: "review-b", kind: "anthropic" });
  expect(admin(["import"], g)).toBe(true);
  const review = {
    revision: 1,
    manifestHash: g.manifestHash,
    consumer: "public",
    model: "anthropic-review",
    key: digest("synthetic review key"),
    proof: digest("synthetic review"),
    ceiling: "500000000",
    until: Date.now() + 600000,
  };
  expect(admin(["authorize-review", "review-b"], review)).toBe(false);
  expect(admin(["suspend", "review-b"])).toBe(true);
  expect(
    admin(["authorize-review", "review-b"], { ...review, ceiling: "0" }),
  ).toBe(false);
  expect(admin(["authorize-review", "review-b"], review)).toBe(true);
  expect(admin(["authorize-review", "review-b"], review)).toBe(false);
  expect(() => admin(["authorize-review", "../review-b"], review)).toThrow();
  expect(actions("review-b")).toEqual(["statement", "stop", "review"]);
});

test("reinstate returns the ledger refusal for an unknown, running or malformed request", () => {
  const input = {
    reason: "synthetic reason",
    proof: digest("synthetic reinstate"),
  };
  expect(admin(["reinstate", "review-a"], input)).toEqual({
    reinstated: false,
    refused: "unknown pool",
  });
  expect(admin(["import"], statement())).toBe(true);
  expect(admin(["reinstate", "review-a"], input)).toEqual({
    reinstated: false,
    refused: "pool is not stopped",
  });
  expect(
    admin(["reinstate", "review-a"], { reason: " ", proof: input.proof }),
  ).toEqual({
    reinstated: false,
    refused: 'stdin must be {"reason": non-empty string, "proof": sha256 hex}',
  });
  expect(() => admin(["reinstate", "../review-a"], input)).toThrow();
  expect(actions("review-a")).toEqual(["statement"]);
});

test("an unknown command is refused after the ledger checks and writes nothing", () => {
  expect(() => admin(["status"])).toThrow("invalid command");
  expect(() => admin(["delete", "review-a"])).toThrow("invalid command");
  expect(actions("review-a")).toEqual([]);
});
