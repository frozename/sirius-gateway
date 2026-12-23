export function orderEmbeddings(
  data: readonly { index: number; embedding: readonly number[] }[],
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
  return ordered.map((row) => [...row.embedding]);
}
