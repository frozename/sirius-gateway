import { describe, expect, test } from 'bun:test';
import {
  describeTransportError,
  exitOnTransportFailure,
  type ServerLifecycle,
  type TransportFailureIo,
} from '../src/transport-failure.js';

const OVERFLOW = new Error('ReadBuffer exceeded maximum size of 10485760 bytes');
const CONTENT = 'request-content-marker';

function recordingIo() {
  const writes: string[] = [];
  const exits: number[] = [];
  const pending: Array<() => void> = [];
  const io: TransportFailureIo = {
    stderr: {
      write(chunk, callback) {
        writes.push(chunk);
        pending.push(() => callback());
        return true;
      },
    },
    exit(code) {
      exits.push(code);
    },
  };
  const flush = () => {
    for (const done of pending.splice(0)) done();
  };
  return { io, writes, exits, flush };
}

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
  test('a close after an error logs one line naming the cause, then exits 1', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exits, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(OVERFLOW);
    server.onclose?.();

    expect(writes).toEqual([
      'sirius-mcp: stdio transport closed: a message on stdin exceeded the 10485760-byte read buffer limit\n',
    ]);
    expect(exits).toEqual([]);
    flush();
    expect(exits).toEqual([1]);
  });

  test('the line describes the last error before the close and carries no request content', () => {
    const server: ServerLifecycle = {};
    const { io, writes, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(OVERFLOW);
    server.onerror?.(new Error(`Unknown message type: {"pad":"${CONTENT}"}`));
    server.onclose?.();
    flush();

    expect(writes).toEqual(['sirius-mcp: stdio transport closed: Error (message withheld)\n']);
    expect(writes.join('')).not.toContain(CONTENT);
  });

  test('an error the transport survives is not logged and does not exit', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exits, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onerror?.(new SyntaxError('JSON Parse error'));
    flush();

    expect(writes).toEqual([]);
    expect(exits).toEqual([]);
  });

  test('a close with no error leaves the process to end on its own', () => {
    const server: ServerLifecycle = {};
    const { io, writes, exits, flush } = recordingIo();
    exitOnTransportFailure(server, io);

    server.onclose?.();
    flush();

    expect(writes).toEqual([]);
    expect(exits).toEqual([]);
  });
});
