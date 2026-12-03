/** 字面相似度（中文以兩字為單位比對） */
export function similarity(a: string, b: string): number {
  const grams = (t: string) => { const s = t.replace(/[\s\p{P}\p{S}]/gu, ''); const g = new Set<string>(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); return g; };
  const x = grams(a), y = grams(b);
  if (!x.size || !y.size) return 0;
  let hit = 0; for (const g of x) if (y.has(g)) hit++;
  return hit / Math.min(x.size, y.size);
}
