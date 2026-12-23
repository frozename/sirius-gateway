import { describe, expect, test } from 'bun:test';
import {
  describeTransportError,
  exitOnTransportFailure,
  IN_FLIGHT_GRACE_MS,
  type ServerLifecycle,
  type TransportFailureIo,
} from '../src/transport-failure.js';

const OVERFLOW = new Error('ReadBuffer exceeded maximum size of 10485760 bytes');
const CONTENT = 'request-content-marker';

function recordingIo() {
  const writes: string[] = [];
  const exitCodes: number[] = [];
  const exits: number[] = [];
  const timers: Array<{ ms: number; fire: () => void }> = [];
  const pendingWrites: Array<() => void> = [];
  const io: TransportFailureIo = {
    stderr: {
      write(chunk, callback) {
        writes.push(chunk);
        if (callback) pendingWrites.push(() => callback());
        return true;
      },
    },
    setExitCode(code) {
      exitCodes.push(code);
    },
    exit(code) {
      exits.push(code);
    },
    unrefTimer(fire, ms) {
      timers.push({ ms, fire });
    },
  };
  const flush = () => {
    for (const done of pendingWrites.splice(0)) done();
  };
  return { io, writes, exitCodes, exits, timers, flush };
}

const OVERFLOW_LINE =
  'sirius-mcp: stdio transport closed: a message on stdin exceeded the 10485760-byte read buffer limit\n';

describe('describeTransportError', () => {
  test('names the read buffer overflow and its limit', () => {
    expect(describeTransportError(OVERFLOW)).toBe(
      'a message on stdin exceeded the 10485760-byte read buffer limit',
    );
  });

  test('withholds messages that can echo request content', () => {
    const unknown = new Error(`Unknown message type: {"pad":"${CONTENT}"}`);
    const parse = new SyntaxError(`JSON Parse error: Unexpected identifier "${CONTENT}"`);
    expect(describeTransportError(unknown)).toBe('Error (message withheld)');
    expect(describeTransportError(parse)).toBe('SyntaxError (message withheld)');
  });

  test('keeps an errno code or a numeric code, and nothing else of the error', () => {
    const errno = Object.assign(new Error(`write EPIPE ${CONTENT}`), { code: 'EPIPE' });
    const numeric = Object.assign(new Error(`MCP error -32000: ${CONTENT}`), { code: -32000 });
    const freeform = Object.assign(new Error('boom'), { code: `not a code ${CONTENT}` });
    expect(describeTransportError(errno)).toBe('Error (code EPIPE)');
    expect(describeTransportError(numeric)).toBe('Error (code -32000)');
    expect(describeTransportError(freeform)).toBe('Error (message withheld)');
  });
});

describe('exitOnTransportFailure', () => {
  test('a close after an error logs one line naming the cause and sets exit status 1 without ending the process', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exitCodes, exits, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(OVERFLOW);
    server.onclose?.();
    flush();

    expect(writes).toEqual([OVERFLOW_LINE]);
    expect(exitCodes).toEqual([1]);
    expect(exits).toEqual([]);
  });

  test('work still pending after the grace period is cut off with exit 1 once a second line is flushed', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exits, timers, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(OVERFLOW);
    server.onclose?.();

    expect(timers.map((timer) => timer.ms)).toEqual([IN_FLIGHT_GRACE_MS]);
    expect(IN_FLIGHT_GRACE_MS).toBe(300_000);
    timers[0]!.fire();

    expect(writes).toEqual([
      OVERFLOW_LINE,
      'sirius-mcp: work still pending 300s after the transport closed; exiting\n',
    ]);
    expect(exits).toEqual([]);
    flush();
    expect(exits).toEqual([1]);
  });

  test('the line describes the last error before the close and carries no request content', () => {
    const server: ServerLifecycle = {};
    const { io, writes, timers, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(OVERFLOW);
    server.onerror?.(new Error(`Unknown message type: {"pad":"${CONTENT}"}`));
    server.onclose?.();
    timers[0]!.fire();
    flush();

    expect(writes[0]).toBe('sirius-mcp: stdio transport closed: Error (message withheld)\n');
    expect(writes.join('')).not.toContain(CONTENT);
  });

  test('an error the transport survives is not logged and changes nothing', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exitCodes, exits, timers, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(new SyntaxError('JSON Parse error'));
    flush();

    expect(writes).toEqual([]);
    expect(exitCodes).toEqual([]);
    expect(exits).toEqual([]);
    expect(timers).toEqual([]);
  });

  test('a close with no error leaves the process to end on its own with its usual status', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exitCodes, exits, timers, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onclose?.();
    flush();

    expect(writes).toEqual([]);
    expect(exitCodes).toEqual([]);
    expect(exits).toEqual([]);
    expect(timers).toEqual([]);
  });
});
