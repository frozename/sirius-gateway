import { describe, expect, it } from 'bun:test';
import { UnauthorizedException } from '@nestjs/common';
import { BearerAuthGuard } from '../auth.guard';

/**
 * Pins the edges of BearerAuthGuard: how SIRIUS_API_KEYS is parsed
 * (whitespace, empty entries, unset), how exactly the "Bearer " prefix
 * is matched, case sensitivity, and the rejection body.
 */

const REJECTION = {
  error: {
    message: 'Invalid API key provided.',
    type: 'authentication_error',
    param: null,
    code: 'invalid_api_key',
  },
};

function guardFor(apiKeys: string | undefined) {
  const guard = new BearerAuthGuard(
    {
      get: (key: string) => (key === 'SIRIUS_API_KEYS' ? apiKeys : undefined),
    } as never,
    { getAllAndOverride: () => false } as never,
  );
  return { guard };
}

function contextFor(authorization?: string, withHeaders = true) {
  const request: { headers?: Record<string, string>; apiKey?: string } = withHeaders
    ? { headers: authorization === undefined ? {} : { authorization } }
    : {};
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => ({}),
    getClass: () => ({}),
  };
  return { context: context as never, request };
}

function rejection(apiKeys: string | undefined, authorization?: string): unknown {
  const { guard } = guardFor(apiKeys);
  const { context, request } = contextFor(authorization);
  try {
    guard.canActivate(context);
  } catch (e) {
    expect(e).toBeInstanceOf(UnauthorizedException);
    expect(request.apiKey).toBeUndefined();
    return (e as UnauthorizedException).getResponse();
  }
  throw new Error('expected the guard to reject');
}

function accepts(apiKeys: string, authorization: string): string | undefined {
  const { guard } = guardFor(apiKeys);
  const { context, request } = contextFor(authorization);
  expect(guard.canActivate(context)).toBe(true);
  return request.apiKey;
}

describe('BearerAuthGuard key list parsing', () => {
  it('trims whitespace around each configured key', () => {
    expect(accepts(' sk-a ,  sk-b\t', 'Bearer sk-a')).toBe('sk-a');
    expect(accepts(' sk-a ,  sk-b\t', 'Bearer sk-b')).toBe('sk-b');
  });

  it('ignores empty entries between commas', () => {
    expect(accepts(',,sk-a,, ,', 'Bearer sk-a')).toBe('sk-a');
  });

  it('rejects an empty bearer token when the key list holds only separators', () => {
    expect(rejection(' , ,', 'Bearer ')).toEqual(REJECTION);
  });

  it('rejects an empty bearer token against a real key list', () => {
    expect(rejection('sk-a,', 'Bearer ')).toEqual(REJECTION);
  });

  it('rejects every token when the key list is empty', () => {
    expect(rejection('', 'Bearer sk-a')).toEqual(REJECTION);
  });

  it('rejects every token when SIRIUS_API_KEYS is unset', () => {
    expect(rejection(undefined, 'Bearer sk-a')).toEqual(REJECTION);
  });

  it('does not match a key by prefix or substring', () => {
    expect(rejection('sk-abc', 'Bearer sk-ab')).toEqual(REJECTION);
    expect(rejection('sk-abc', 'Bearer sk-abcd')).toEqual(REJECTION);
    expect(rejection('sk-a,sk-b', 'Bearer sk-a,sk-b')).toEqual(REJECTION);
  });
});

describe('BearerAuthGuard Bearer prefix', () => {
  it('requires the scheme to be exactly "Bearer" in that case', () => {
    expect(rejection('sk-a', 'bearer sk-a')).toEqual(REJECTION);
    expect(rejection('sk-a', 'BEARER sk-a')).toEqual(REJECTION);
  });

  it('requires a single space after the scheme', () => {
    expect(rejection('sk-a', 'Bearersk-a')).toEqual(REJECTION);
    expect(rejection('sk-a', 'Bearer  sk-a')).toEqual(REJECTION);
    expect(rejection('sk-a', 'Bearer\tsk-a')).toEqual(REJECTION);
  });

  it('does not trim the presented token', () => {
    expect(rejection('sk-a', 'Bearer sk-a ')).toEqual(REJECTION);
    expect(rejection('sk-a', ' Bearer sk-a')).toEqual(REJECTION);
  });

  it('compares the token case-sensitively', () => {
    expect(rejection('sk-a', 'Bearer SK-A')).toEqual(REJECTION);
    expect(rejection('SK-A', 'Bearer sk-a')).toEqual(REJECTION);
  });

  it('stores the token after the prefix on the request', () => {
    expect(accepts('Bearer-x', 'Bearer Bearer-x')).toBe('Bearer-x');
  });
});

describe('BearerAuthGuard rejection and public routes', () => {
  it('returns the same body for a missing header and an unknown token', () => {
    expect(rejection('sk-a')).toEqual(REJECTION);
    expect(rejection('sk-a', 'Bearer sk-z')).toEqual(REJECTION);
  });

  it('rejects a request with no headers object', () => {
    const { guard } = guardFor('sk-a');
    const { context } = contextFor(undefined, false);
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('leaves apiKey unset on a public route even with a valid token', () => {
    const guard = new BearerAuthGuard(
      { get: () => 'sk-a' } as never,
      { getAllAndOverride: () => true } as never,
    );
    const { context, request } = contextFor('Bearer sk-a');
    expect(guard.canActivate(context)).toBe(true);
    expect(request.apiKey).toBeUndefined();
  });
});
