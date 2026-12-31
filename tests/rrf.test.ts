import { describe, expect, test } from "bun:test";
import { reciprocalRankFusion } from "../src/rrf";

describe("reciprocal rank fusion", () => {
  test("promotes candidates supported by both retrieval lanes", () => {
    const lexical = [{ skill_id: "a" }, { skill_id: "b" }, { skill_id: "c" }];
    const semantic = [{ skill_id: "b" }, { skill_id: "a" }, { skill_id: "d" }];

    expect(reciprocalRankFusion(lexical, semantic).map((item) => item.skill_id)).toEqual(["a", "b", "c", "d"]);
  });

  test("breaks a tied score by lexical rank", () => {
    const order = (lexical: string[], semantic: string[]) =>
      reciprocalRankFusion(
        lexical.map((skill_id) => ({ skill_id })),
        semantic.map((skill_id) => ({ skill_id })),
      ).map((item) => item.skill_id);

    expect(order(["z"], ["a"])).toEqual(["z", "a"]);
    expect(order(["z", "a"], ["a", "z"])).toEqual(["z", "a"]);
  });
});
