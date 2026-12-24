import { describe, expect, it } from 'bun:test';
import { UnsupportedRequestError } from '@sirius/core';
import type { UnifiedAiRequest } from '@sirius/core';
import { toOllamaRequest } from '../ollama.mapper';
import { makeUnifiedRequest } from '../../../sirius-core/src/__tests__/fixtures';

/**
 * Ollama /api/chat decodes every `images` entry as raw base64 and never
 * fetches a URL (#87). Base64 data URLs lose their prefix (#86); other
 * data URLs are percent-decoded and base64-encoded locally; any other URL
 * is refused before the request is built, so no upstream call is made.
 */

function withImage(imageUrl: string): UnifiedAiRequest {
  return makeUnifiedRequest({
    model: 'llava',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image_url', imageUrl },
        ],
      },
    ],
  });
}

function imagesFor(imageUrl: string): string[] | undefined {
  return toOllamaRequest(withImage(imageUrl)).messages[0]?.images;
}

function refusalFor(imageUrl: string): UnsupportedRequestError {
  try {
    toOllamaRequest(withImage(imageUrl));
  } catch (error) {
    expect(error).toBeInstanceOf(UnsupportedRequestError);
    return error as UnsupportedRequestError;
  }
  throw new Error(`expected ${imageUrl} to be refused`);
}

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('toOllamaRequest image URLs (#87)', () => {
  describe('remote URLs are refused before any upstream call', () => {
    it.each([
      'https://example.com/cat.png',
      'http://example.com/cat.png',
      'HTTPS://EXAMPLE.COM/CAT.PNG',
      'http://127.0.0.1:11434/api/tags',
    ])('refuses %s with a 400 invalid request', (url) => {
      const error = refusalFor(url);
      expect(error.status).toBe(400);
      expect(error.code).toBe('unsupported_image_url');
      expect(error.message).toContain('Ollama');
      expect(error.message).toContain('data:<mime>;base64,');
    });

    it('does not echo the refused URL in the error message', () => {
      const error = refusalFor('https://example.com/private-token-abc123.png');
      expect(error.message).not.toContain('example.com');
      expect(error.message).not.toContain('abc123');
    });

    it.each(['file:///etc/passwd', 'ftp://example.com/cat.png', 'blob:https://example.com/1'])(
      'refuses the non-data scheme %s',
      (url) => {
        expect(refusalFor(url).code).toBe('unsupported_image_url');
      },
    );

    it.each([
      ' https://example.com/cat.png',
      '\thttp://example.com/cat.png',
      '//example.com/cat.png',
      '//cdn.example.com/a/b.png?x=1',
    ])('refuses the URL-like value %j that has no leading scheme', (url) => {
      expect(refusalFor(url).code).toBe('unsupported_image_url');
    });

    it('refuses a raw value that cannot be base64', () => {
      expect(refusalFor('not base64: cat.png').code).toBe('unsupported_image_url');
    });

    it('refuses a data URL with no comma', () => {
      expect(refusalFor('data:image/png;base64').code).toBe('unsupported_image_url');
    });
  });

  describe('non-base64 data URLs are encoded locally', () => {
    it('base64-encodes a plain data URL body', () => {
      expect(imagesFor('data:,hello')).toEqual([b64('hello')]);
    });

    it('percent-decodes the body before encoding', () => {
      expect(imagesFor('data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22x%22%2F%3E')).toEqual([
        b64('<svg xmlns="x"/>'),
      ]);
    });

    it('keeps literal characters and UTF-8 text as their UTF-8 bytes', () => {
      expect(imagesFor('data:text/plain;charset=utf-8,<svg/>é')).toEqual([b64('<svg/>é')]);
    });

    it('decodes percent escapes to raw bytes, including ones that are not valid UTF-8', () => {
      expect(imagesFor('data:application/octet-stream,%FF%00%89PNG')).toEqual([
        Buffer.from([0xff, 0x00, 0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      ]);
    });

    it('keeps a stray percent sign that starts no escape as a literal byte', () => {
      expect(imagesFor('data:,100%')).toEqual([b64('100%')]);
      expect(imagesFor('data:,%zz')).toEqual([b64('%zz')]);
    });

    it('encodes a body of over 1 MB with no percent escapes', () => {
      const body = `<svg>${'a'.repeat(1_100_000)}</svg>`;
      expect(imagesFor(`data:image/svg+xml;utf8,${body}`)).toEqual([b64(body)]);
    });

    it('encodes a body of over 1 MB made only of percent escapes', () => {
      const body = '%41'.repeat(400_000);
      expect(imagesFor(`data:,${body}`)).toEqual([b64('A'.repeat(400_000))]);
    });

    it('accepts a data URL with surrounding whitespace', () => {
      expect(imagesFor('  data:image/png;base64,aW1hZ2Utb25l\n')).toEqual(['aW1hZ2Utb25l']);
    });

    it('encodes an empty data URL body as an empty string', () => {
      expect(imagesFor('data:,')).toEqual(['']);
    });
  });

  describe('existing forms are unchanged', () => {
    it('still strips the prefix of a base64 data URL', () => {
      expect(imagesFor('data:image/png;base64,aW1hZ2Utb25l')).toEqual(['aW1hZ2Utb25l']);
    });

    it('still passes a raw base64 payload through', () => {
      expect(imagesFor('aW1hZ2UtdGhyZWU=')).toEqual(['aW1hZ2UtdGhyZWU=']);
    });

    it('still passes a raw base64 payload that starts with slashes through', () => {
      // A JPEG payload starts with "/9j/"; one that starts "//" is base64 too.
      expect(imagesFor('/9j/4AAQSkZJRg==')).toEqual(['/9j/4AAQSkZJRg==']);
      expect(imagesFor('//8AAP8=')).toEqual(['//8AAP8=']);
    });
  });
});
