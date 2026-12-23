/**
 * Makes a stdio transport failure visible. The SDK's StdioServerTransport
 * closes itself after an error it cannot recover from, such as one
 * incoming line larger than its 10 MiB read buffer (kept at the SDK
 * default on purpose). With no handlers on the server the process then
 * ends with status 0 and nothing on stderr, and the client is left with a
 * dead session and no reason. This logs one line naming the cause and
 * makes the process end with status 1.
 *
 * The process is not killed on the spot. Closing the transport only fires
 * the abort signal of in-flight requests, and the tool handlers do not
 * watch it, so a call that already reached the gateway keeps running and
 * still writes its audit entry; the process ends once that work is done.
 * Work still pending after `IN_FLIGHT_GRACE_MS` is treated as hung and
 * the process exits 1 anyway, so a stuck call cannot keep a session that
 * can no longer answer alive indefinitely.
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
  stderr: { write(chunk: string, callback?: (error?: Error | null) => void): unknown };
  /** Sets the status the process ends with once its pending work is done. */
  setExitCode(code: number): void;
  /** Ends the process now, dropping whatever work is still pending. */
  exit(code: number): void;
  /** Runs `callback` after `ms` without keeping the process alive by itself. */
  unrefTimer(callback: () => void, ms: number): void;
}

/**
 * Longer than one sirius-api chat call can take with the gateway's
 * default policy (three 60 s attempts plus backoff), so a call that was
 * in flight when the transport failed can finish and be audited.
 */
export const IN_FLIGHT_GRACE_MS = 300_000;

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
    io.stderr.write(`sirius-mcp: stdio transport closed: ${describeTransportError(lastError)}\n`);
    io.setExitCode(1);
    io.unrefTimer(() => {
      io.stderr.write(
        `sirius-mcp: work still pending ${IN_FLIGHT_GRACE_MS / 1000}s after the transport closed; exiting\n`,
        () => io.exit(1),
      );
    }, IN_FLIGHT_GRACE_MS);
  };
}
