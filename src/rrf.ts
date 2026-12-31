export interface RankedItem {
  skill_id: string;
}

export function reciprocalRankFusion<T extends RankedItem>(lexical: T[], semantic: T[], rankConstant = 60): T[] {
  const byId = new Map<string, { item: T; score: number; lexical: number; semantic: number }>();
  const add = (items: T[], lane: "lexical" | "semantic") => {
    items.forEach((item, index) => {
      const current = byId.get(item.skill_id) ?? {
        item,
        score: 0,
        lexical: Number.POSITIVE_INFINITY,
        semantic: Number.POSITIVE_INFINITY,
      };
      current.score += 1 / (rankConstant + index + 1);
      current[lane] = index;
      byId.set(item.skill_id, current);
    });
  };
  add(lexical, "lexical");
  add(semantic, "semantic");
  // Equal scores go to the better lexical rank, with lexical misses last. No
  // further key is needed: two skills with the same score cannot share a lexical
  // rank, and cannot both be absent from the lexical list.
  return [...byId.values()]
    .sort((a, b) => b.score - a.score || a.lexical - b.lexical)
    .map((entry) => entry.item);
}
