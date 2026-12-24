/**
 * A request an adapter cannot send as given, found before any upstream
 * call. It is the caller's error: the policy layer neither retries it nor
 * counts it against the provider, and the gateway answers it with a 4xx
 * when no other provider in the chain takes the request.
 */
export class UnsupportedRequestError extends Error {
  override readonly name = 'UnsupportedRequestError';

  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 422 = 400,
  ) {
    super(message);
  }
}
