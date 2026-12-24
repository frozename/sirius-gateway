import { describe, it, expect, mock } from 'bun:test';
import { ModelsController } from './models.controller';

type Live = { id: string; provider: string; created?: number; ownedBy?: string };
type Registry = { modelId: string; provider: string };

async function listVia(live: Live[], registry: Registry[]) {
  const formatModelList = mock((models: Live[]) => ({ object: 'list', data: models }));
  const formatError = mock(() => ({ error: 'unexpected' }));
  const res: any = {
    status: mock().mockReturnThis(),
    send: mock().mockReturnThis(),
  };
  const controller = new ModelsController(
    { listModels: mock(async () => live) } as any,
    { formatModelList, formatError } as any,
    { listModels: mock(() => registry), getCapabilities: mock() } as any,
  );

  await controller.listModels(res);

  expect(formatError).not.toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalled();
  expect(formatModelList).toHaveBeenCalledTimes(1);
  const [call] = formatModelList.mock.calls;
  return (call?.[0] ?? []) as Live[];
}

describe('ModelsController.listModels merge', () => {
  it('keeps only the first live entry when providers report the same id', async () => {
    const merged = await listVia(
      [
        { id: 'shared', provider: 'prov-a', created: 1 },
        { id: 'shared', provider: 'prov-b', created: 2 },
        { id: 'solo', provider: 'prov-b' },
      ],
      [],
    );

    expect(merged).toEqual([
      { id: 'shared', provider: 'prov-a', created: 1 },
      { id: 'solo', provider: 'prov-b' },
    ]);
  });

  it('adds each unseen registry id once, after live entries', async () => {
    const merged = await listVia(
      [{ id: 'live-1', provider: 'prov-a' }],
      [
        { modelId: 'live-1', provider: 'prov-x' },
        { modelId: 'reg-1', provider: 'prov-y' },
        { modelId: 'reg-1', provider: 'prov-z' },
        { modelId: '', provider: 'prov-empty' },
      ],
    );

    expect(merged).toEqual([
      { id: 'live-1', provider: 'prov-a' },
      { id: 'reg-1', provider: 'prov-y', ownedBy: 'prov-y' },
    ]);
  });

  it('returns ids that are unique across the whole list', async () => {
    const merged = await listVia(
      [
        { id: 'm1', provider: 'p1' },
        { id: 'm2', provider: 'p1' },
        { id: 'm1', provider: 'p2' },
      ],
      [
        { modelId: 'm2', provider: 'p3' },
        { modelId: 'm3', provider: 'p3' },
        { modelId: 'm3', provider: 'p4' },
      ],
    );

    const ids = merged.map((m) => m.id);
    expect(ids).toEqual(['m1', 'm2', 'm3']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('does not modify the list returned by the gateway', async () => {
    const live: Live[] = [
      { id: 'a', provider: 'p1' },
      { id: 'a', provider: 'p2' },
    ];
    const snapshot = structuredClone(live);

    await listVia(live, [{ modelId: 'b', provider: 'p3' }]);

    expect(live).toEqual(snapshot);
    expect(live).toHaveLength(2);
  });
});
