/**
 * Makes a stdio transport failure visible. The SDK's StdioServerTransport
 * closes itself after an error it cannot recover from, such as one
 * incoming line larger than its 10 MiB read buffer (kept at the SDK
 * default on purpose). With no handlers on the server the process then
 * ends with status 0 and nothing on stderr, and the client is left with a
 * dead session and no reason. This logs one line naming the cause and
 * exits 1.
 *
 * Errors the transport survives (a malformed line it skips) are only
 * remembered, not logged: the server never closes its own transport, so
 * the last error reported before a close is the one that closed it.
 *
 * SDK error messages can echo request content (`Unknown message type:
 * {...}`, JSON parse errors quoting the input), so stderr only ever gets a
 * description assembled from content-free parts.
 */

export interface ServerLifecycle {
  onerror?: (error: Error) => void;
  onclose?: () => void;
}

export interface TransportFailureIo {
  stderr: { write(chunk: string, callback: (error?: Error | null) => void): unknown };
  exit(code: number): void;
}

const READ_BUFFER_OVERFLOW = /^ReadBuffer exceeded maximum size of (\d+) bytes$/;
const ERRNO_CODE = /^[A-Z][A-Z0-9_]*$/;

export function describeTransportError(error: Error): string {
  const overflow = READ_BUFFER_OVERFLOW.exec(error.message);
  if (overflow) {
    return `a message on stdin exceeded the ${overflow[1]}-byte read buffer limit`;
  }
  const code: unknown = (error as { code?: unknown }).code;
  const detail =
    (typeof code === 'string' && ERRNO_CODE.test(code)) || Number.isInteger(code)
      ? `code ${String(code)}`
      : 'message withheld';
  return `${error.name || 'Error'} (${detail})`;
}

export function exitOnTransportFailure(server: ServerLifecycle, io: TransportFailureIo): void {
  let lastError: Error | undefined;
  server.onerror = (error) => {
    lastError = error;
  };
  server.onclose = () => {
    if (lastError === undefined) return;
    const line = `sirius-mcp: stdio transport closed: ${describeTransportError(lastError)}\n`;
    io.stderr.write(line, () => io.exit(1));
  };
}
