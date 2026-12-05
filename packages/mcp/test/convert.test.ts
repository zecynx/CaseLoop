import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { jsonSchemaToZodShape } from "../src/convert.js";

describe("jsonSchemaToZodShape", () => {
  it("converts object with required string + optional enum", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: {
        query: { type: "string", description: "search query" },
        status: {
          type: "string",
          enum: ["new", "closed"],
          description: "case status",
        },
        limit: { type: "integer" },
        verbose: { type: "boolean" },
      },
      required: ["query"],
    });
    const schema = z.object(shape);

    expect(schema.safeParse({ query: "q" }).success).toBe(true);
    expect(
      schema.safeParse({
        query: "q",
        status: "closed",
        limit: 3,
        verbose: true,
      }).success,
    ).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ query: "q", status: "bogus" }).success).toBe(
      false,
    );
  });

  it("supports arrays of simple items and enum-only properties", () => {
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
        choice: { enum: ["a", "b"] },
      },
      required: ["tags", "choice"],
    });
    const schema = z.object(shape);

    expect(schema.safeParse({ tags: ["x", "y"], choice: "a" }).success).toBe(
      true,
    );
    expect(schema.safeParse({ tags: ["x"], choice: "c" }).success).toBe(false);
  });

  it("falls back to z.any and warns for unsupported constructs", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const shape = jsonSchemaToZodShape({
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { x: { type: "string" } },
        },
        tuple: { type: "array", items: [{ type: "string" }] },
      },
      required: ["nested", "tuple"],
    });
    const schema = z.object(shape);

    expect(
      schema.safeParse({ nested: { anything: 1 }, tuple: ["a"] }).success,
    ).toBe(true);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
