/** The only model this gateway serves: it lists and routes only this model. */
export interface OnlyModel {
  model: string;
  /** Provider that serves the model; defaults to 'openai'. */
  provider: string;
  /** When set, the upstream listing must report this owner. */
  ownedBy?: string;
}

/**
 * Reads the only model from SIRIUS_ONLY_MODEL, SIRIUS_ONLY_PROVIDER and
 * SIRIUS_ONLY_OWNED_BY. Unset or blank SIRIUS_ONLY_MODEL means every model is served.
 */
export function onlyModel(env: Record<string, string | undefined> = process.env): OnlyModel | undefined {
  const model = env.SIRIUS_ONLY_MODEL?.trim();
  if (!model) return undefined;
  const provider = env.SIRIUS_ONLY_PROVIDER?.trim() || 'openai';
  const ownedBy = env.SIRIUS_ONLY_OWNED_BY?.trim();
  return ownedBy ? { model, provider, ownedBy } : { model, provider };
}
