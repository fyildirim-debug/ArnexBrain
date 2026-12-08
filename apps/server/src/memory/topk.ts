/**
 * Top-k selection (min-heap): the k highest-scoring of n items, O(n log k). Used instead of a full
 * sort; the result is in descending score order, first seen first on ties (the same order as a full sort).
 */
export function topK<T>(items: Iterable<T>, k: number, score: (x: T) => number): T[] {
  if (k <= 0) return [];
  const heap: Array<{ x: T; s: number; i: number }> = [];
  // The heap root is the worst item: low score, later seen on ties
  const worse = (a: { s: number; i: number }, b: { s: number; i: number }) => a.s < b.s || (a.s === b.s && a.i > b.i);
  const up = (j: number) => {
    while (j > 0) {
      const p = (j - 1) >> 1;
      if (!worse(heap[j]!, heap[p]!)) break;
      [heap[j], heap[p]] = [heap[p]!, heap[j]!];
      j = p;
    }
  };
  const down = (j: number) => {
    for (;;) {
      const l = 2 * j + 1, r = l + 1;
      let m = j;
      if (l < heap.length && worse(heap[l]!, heap[m]!)) m = l;
      if (r < heap.length && worse(heap[r]!, heap[m]!)) m = r;
      if (m === j) break;
      [heap[j], heap[m]] = [heap[m]!, heap[j]!];
      j = m;
    }
  };
  let i = 0;
  for (const x of items) {
    const node = { x, s: score(x), i: i++ };
    if (heap.length < k) { heap.push(node); up(heap.length - 1); }
    else if (worse(heap[0]!, node)) { heap[0] = node; down(0); }
  }
  return heap.sort((a, b) => b.s - a.s || a.i - b.i).map((n) => n.x);
}
