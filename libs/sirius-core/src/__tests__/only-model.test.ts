import { expect, test } from 'bun:test';
import { onlyModel } from '../only-model';

test('no only model when SIRIUS_ONLY_MODEL is unset or blank', () => {
  expect(onlyModel({})).toBeUndefined();
  expect(onlyModel({ SIRIUS_ONLY_MODEL: '   ', SIRIUS_ONLY_PROVIDER: 'hosted' })).toBeUndefined();
});

test('the provider defaults to openai and the owner is optional', () => {
  expect(onlyModel({ SIRIUS_ONLY_MODEL: ' only-model ' })).toEqual({ model: 'only-model', provider: 'openai' });
  expect(onlyModel({ SIRIUS_ONLY_MODEL: 'only-model', SIRIUS_ONLY_PROVIDER: '' })).toEqual({ model: 'only-model', provider: 'openai' });
});

test('an explicit provider and owner are read', () => {
  expect(onlyModel({
    SIRIUS_ONLY_MODEL: 'only-model',
    SIRIUS_ONLY_PROVIDER: 'hosted',
    SIRIUS_ONLY_OWNED_BY: 'example-owner',
  })).toEqual({ model: 'only-model', provider: 'hosted', ownedBy: 'example-owner' });
});

test('process.env is the default source', () => {
  const old = process.env.SIRIUS_ONLY_MODEL;
  process.env.SIRIUS_ONLY_MODEL = 'only-model';
  try {
    expect(onlyModel()?.model).toBe('only-model');
  } finally {
    if (old === undefined) delete process.env.SIRIUS_ONLY_MODEL; else process.env.SIRIUS_ONLY_MODEL = old;
  }
});
