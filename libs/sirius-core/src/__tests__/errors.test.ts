import { describe, expect, it } from 'bun:test';
import { UnsupportedRequestError } from '@sirius/core';

describe('UnsupportedRequestError', () => {
  it('carries a message, a machine-readable code and a 400 status by default', () => {
    const error = new UnsupportedRequestError('no remote images', 'unsupported_image_url');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UnsupportedRequestError');
    expect(error.message).toBe('no remote images');
    expect(error.code).toBe('unsupported_image_url');
    expect(error.status).toBe(400);
  });

  it('takes an explicit 4xx status', () => {
    expect(new UnsupportedRequestError('m', 'c', 422).status).toBe(422);
  });
});
