import { describe, expect, it } from "vitest";
import { demoSearch } from "../src/demo/fixtures";
import { demoLlmContent } from "../src/demo/llm-fixture";

describe("demoSearch", () => {
  it("returns deterministic results, caps size, and supports zero-result", () => {
    expect(demoSearch("无线蓝牙耳机", 5).data).toHaveLength(5);
    expect(demoSearch("无线蓝牙耳机", 99).data.length).toBeLessThanOrEqual(8);
    expect(demoSearch("零结果测试词", 5).data).toEqual([]);
    expect(demoSearch("儿童保温杯", 10).data.length).toBe(4);
  });
});

describe("demoLlmContent", () => {
  it("returns valid attribution JSON", () => {
    const json = JSON.parse(demoLlmContent([
      { role: "system", content: "你是电商搜索 badcase 归因助手。只输出 JSON。" },
      { role: "user", content: "```json\n{\"query\":\"无线蓝牙耳机\"}\n```" },
    ]));
    expect(json.category).toBe("召回");
    expect(json.confidence).toBeGreaterThan(0);
    expect(typeof json.hypothesis).toBe("string");
  });

  it("returns patrol scores matching the item count and a regression verdict", () => {
    const scores = JSON.parse(demoLlmContent([
      { role: "system", content: "你是电商搜索巡检助手。相关性评分。" },
      { role: "user", content: "```json\n{\"items\":[{},{},{},{}]}\n```" },
    ]));
    expect(scores.scores).toHaveLength(4);

    const verdict = JSON.parse(demoLlmContent([
      { role: "system", content: "你是电商搜索 badcase 回归验证助手。" },
      { role: "user", content: "```json\n{\"query\":\"猫粮\"}\n```" },
    ]));
    expect(verdict.passed).toBe(true);
  });
});
