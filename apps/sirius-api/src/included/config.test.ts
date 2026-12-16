import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadIncluded } from "./config";

// Obtained from main: `git show main:apps/sirius-api/src/included/config.ts` was
// placed next to this file as a temporary module and run through the same
// loadIncluded() against the STRICT_INCLUDED_ONLY disabled.yaml inventory and
// the same non-agentic policy document below (agentic: false, allowFunctions:
// false). The digest is what main produced for unchanged schemaVersion-1
// policies; existing grants on deployed ledgers were seeded with it.
const PINNED_MAIN_HASH =
  "e2b3b7b55f777b823efc93e5109c289e666b73cf3a8b51fd308686822887a9a8";
// The agentic opt-in and its minimal control, pinned as absolute digests so
// the hashed material of both documents is fixed exactly. The config schema
// binds allowFunctions to agentic, so no loadable document differs in
// `agentic` alone; both loads below share one inventory, so the inventory
// mode cannot explain the difference between them.
const PINNED_AGENTIC_HASH =
  "e18db9fa472e557b53eee1a4c31871992419da161b225dac2d46b486aced2ab6";
const PINNED_CONTROL_HASH =
  "f589a58e01b80bd789eb6120c6159d4d51871228a933726ce174fd6f46806932";

// loadIncluded() reads exactly these two variables; snapshot and restore them
// so a failed or passing run never leaks test state into the process.
const ENV_KEYS = ["LLAMACTL_PROVIDERS_FILE", "SIRIUS_INCLUDED_POLICY"] as const;
const savedEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
afterAll(() => {
  for (const [key, value] of savedEnv)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const client = (extra: Record<string, unknown> = {}) => ({
  name: "trial",
  classification: "public",
  tokenHash: "a".repeat(64),
  aliases: ["openai-fast"],
  limitNanos: "1000000000",
  maxOutput: 1024,
  approvals: [{ resource: "openai-fast", digest: "b".repeat(64) }],
  allowFunctions: false,
  ...extra,
});

function load(clients: unknown[], mode = "STRICT_INCLUDED_ONLY") {
  const dir = mkdtempSync(tmpdir() + "/sirius-hash-");
  try {
    writeFileSync(
      dir + "/inventory.yaml",
      readFileSync(
        resolve(
          import.meta.dir,
          "../../../../docs/contracts/managed-inference/v1/disabled.yaml",
        ),
        "utf8",
      ).replaceAll("DISABLED", mode),
    );
    writeFileSync(
      dir + "/policy",
      JSON.stringify({ schemaVersion: 1, clients }),
    );
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: dir + "/inventory.yaml",
      SIRIUS_INCLUDED_POLICY: dir + "/policy",
    });
    return loadIncluded();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("manifest hash stays byte-identical to main for non-agentic policies", () => {
  // A policy that never heard of `agentic` must not change the digest: the
  // defaulted field has to stay out of the hashed material when false/absent.
  expect(load([client()]).manifestHash).toBe(PINNED_MAIN_HASH);
  expect(load([client({ agentic: false })]).manifestHash).toBe(
    PINNED_MAIN_HASH,
  );
});

test("the agentic opt-in pins an exact manifest and stays isolated from other fields", () => {
  const agent = {
    name: "agent",
    classification: "project-source",
    projects: ["approved-project"],
    tokenHash: "c".repeat(64),
    aliases: ["openai-fast"],
    limitNanos: "1000000000",
    maxOutput: 1024,
    approvals: [],
    allowFunctions: true,
    agentic: true,
  };
  const control = { ...agent, agentic: undefined, allowFunctions: false };
  expect(load([agent], "CONSERVATIVE_INCLUDED_ONLY").manifestHash).toBe(
    PINNED_AGENTIC_HASH,
  );
  expect(load([control], "CONSERVATIVE_INCLUDED_ONLY").manifestHash).toBe(
    PINNED_CONTROL_HASH,
  );
});

test("per-pool concurrency stays out of the digest at its defaults and binds it otherwise", () => {
  const base = load([client()]).manifestHash;
  expect(base).toBe(PINNED_MAIN_HASH);
  const withPool = (extra: string) => {
    const dir = mkdtempSync(tmpdir() + "/sirius-hash-");
    try {
      const inventory = readFileSync(
        resolve(
          import.meta.dir,
          "../../../../docs/contracts/managed-inference/v1/disabled.yaml",
        ),
        "utf8",
      ).replaceAll("DISABLED", "STRICT_INCLUDED_ONLY");
      writeFileSync(
        dir + "/inventory.yaml",
        inventory.replace(/^(\s*)poolId:/m, `$1${extra}\n$1poolId:`),
      );
      writeFileSync(
        dir + "/policy",
        JSON.stringify({ schemaVersion: 1, clients: [client()] }),
      );
      Object.assign(process.env, {
        LLAMACTL_PROVIDERS_FILE: dir + "/inventory.yaml",
        SIRIUS_INCLUDED_POLICY: dir + "/policy",
      });
      return loadIncluded().manifestHash;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  expect(withPool("maxActive: 1")).toBe(base);
  expect(withPool("conservativeConcurrency: false")).toBe(base);
  expect(withPool("maxActive: 2")).not.toBe(base);
  expect(withPool("conservativeConcurrency: true")).not.toBe(base);
});
