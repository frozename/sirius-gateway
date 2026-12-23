/**
 * The vectors of an OpenAI-shaped embedding reply, in input order. The
 * wire order is not trusted: rows are sorted by index, and the indexes
 * must name every input position exactly once. Every vector must be an
 * array. The gateway never asks for base64, so a string vector is a reply
 * in an encoding nobody requested; it is rejected rather than decoded or
 * dropped.
 */
export function orderEmbeddings(
  data: readonly { index: number; embedding: readonly number[] | string }[],
): number[][] {
  const seen = new Set<number>();

  for (const row of data) {
    if (!Number.isInteger(row.index)) {
      throw new Error(`Non-integer index: ${row.index}`);
    }
    if (seen.has(row.index)) {
      throw new Error(`Duplicate index: ${row.index}`);
    }
    seen.add(row.index);
  }

  for (let expected = 0; expected < data.length; expected++) {
    if (!seen.has(expected)) {
      throw new Error(`Missing index: ${expected}`);
    }
  }

  const ordered = [...data].sort((a, b) => a.index - b.index);
  return ordered.map((row) => {
    if (!Array.isArray(row.embedding)) {
      throw new Error(`Embedding at index ${row.index} is not an array of numbers`);
    }
    return [...row.embedding];
  });
}
