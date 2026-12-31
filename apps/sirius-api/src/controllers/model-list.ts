export interface LiveModel {
  readonly id: string;
  readonly provider: string;
  readonly created?: number;
  readonly ownedBy?: string;
}

export interface RegistryModel {
  readonly modelId: string;
  readonly provider: string;
}

export interface MergedModel {
  id: string;
  provider: string;
  created?: number;
  ownedBy?: string;
}

export function mergeModelLists(
  live: readonly LiveModel[],
  registry: readonly RegistryModel[],
): MergedModel[] {
  const seen = new Set<string>();
  const out: MergedModel[] = [];

  for (const entry of live) {
    if (!entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push({ ...entry });
  }

  for (const rm of registry) {
    if (!rm.modelId || seen.has(rm.modelId)) continue;
    seen.add(rm.modelId);
    out.push({ id: rm.modelId, provider: rm.provider, ownedBy: rm.provider });
  }

  return out;
}
