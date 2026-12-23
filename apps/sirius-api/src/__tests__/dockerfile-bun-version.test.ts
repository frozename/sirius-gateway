import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

// The container image must run the Bun that CI checks the code against.
// check.yml holds the pin; the Dockerfile stages and the README's
// description of the image follow it, so a bump that misses one fails here.
const root = resolve(import.meta.dir, '../../../..');

function read(path: string): string {
  return readFileSync(resolve(root, path), 'utf8');
}

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
}
interface Workflow {
  jobs: Record<string, { steps?: Step[] }>;
}

function ciBunVersions(): string[] {
  const workflow = parse(read('.github/workflows/check.yml')) as Workflow;
  return Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'))
    .map((step) => String(step.with?.['bun-version']));
}

describe('sirius-api image Bun version', () => {
  const versions = ciBunVersions();
  const version = versions[0] ?? '';

  test('check.yml pins one exact Bun version', () => {
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions).size).toBe(1);
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('both Dockerfile stages build from the CI Bun version', () => {
    const stages = [
      ...read('apps/sirius-api/Dockerfile').matchAll(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/gim),
    ].map((match) => ({ image: match[1], stage: match[2] }));
    expect(stages).toEqual([
      { image: `oven/bun:${version}`, stage: 'builder' },
      { image: `oven/bun:${version}-slim`, stage: 'runtime' },
    ]);
  });

  test('the README names the image tags the Dockerfile uses', () => {
    const tags = [...read('README.md').matchAll(/oven\/bun:([\w.-]+)/g)].map((match) => match[1]);
    expect(tags).toEqual([version, `${version}-slim`]);
  });
});
