/** Every variable the only-model mode and the local server read. Tests save and restore all of them. */
export const ONLY_MODEL_ENV_KEYS = ['SIRIUS_ONLY_MODEL', 'SIRIUS_ONLY_PROVIDER', 'SIRIUS_ONLY_OWNED_BY', 'SIRIUS_LOCAL_SERVER'] as const;

/** Snapshot of ONLY_MODEL_ENV_KEYS; call the result to put them back. */
export function saveOnlyModelEnv(): () => void {
  const saved = ONLY_MODEL_ENV_KEYS.map((k) => [k, process.env[k]] as const);
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
}

/** Sets SIRIUS_ONLY_MODEL, SIRIUS_ONLY_PROVIDER and SIRIUS_ONLY_OWNED_BY, clearing the ones not given. */
export function setOnlyModel(only: { model?: string; provider?: string; ownedBy?: string }): void {
  const values = { SIRIUS_ONLY_MODEL: only.model, SIRIUS_ONLY_PROVIDER: only.provider, SIRIUS_ONLY_OWNED_BY: only.ownedBy };
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

/** Replaces fetch with one that records each JSON body and answers with `reply`. */
export function captureFetch(reply: (body: Record<string, unknown>) => Response): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    return reply(body);
  }) as unknown as typeof fetch;
  return bodies;
}
