import { describe, expect, it } from "vitest";
import { parseCliArgs, UsageError } from "../src/args.js";

describe("parseCliArgs", () => {
  it("parses global flags and keeps command positionals", () => {
    const args = parseCliArgs([
      "--base-url",
      "https://cl.example.com",
      "--token",
      "cl_test",
      "--api-prefix",
      "/api",
      "--timeout",
      "2500",
      "--json",
      "case",
      "list",
    ]);

    expect(args.flags).toEqual({
      baseUrl: "https://cl.example.com",
      token: "cl_test",
      apiPrefix: "/api",
      timeout: "2500",
    });
    expect(args.json).toBe(true);
    expect(args.help).toBe(false);
    expect(args.version).toBe(false);
    expect(args.positionals).toEqual(["case", "list"]);
  });

  it("parses subcommand options", () => {
    const args = parseCliArgs([
      "case",
      "create",
      "--query",
      "蓝牙耳机",
      "--severity",
      "high",
    ]);

    expect(args.positionals).toEqual(["case", "create"]);
    expect(args.options.query).toBe("蓝牙耳机");
    expect(args.options.severity).toBe("high");
    expect(args.json).toBe(false);
  });

  it("supports short help, version and output aliases", () => {
    expect(parseCliArgs(["-h"]).help).toBe(true);
    expect(parseCliArgs(["-v"]).version).toBe(true);

    const exportArgs = parseCliArgs([
      "export",
      "cases",
      "-o",
      "out.csv",
      "--format",
      "csv",
    ]);
    expect(exportArgs.options.output).toBe("out.csv");
    expect(exportArgs.options.format).toBe("csv");
  });

  it("keeps the --config path and transition target", () => {
    const args = parseCliArgs([
      "--config",
      "/tmp/caseloop.json",
      "case",
      "transition",
      "c1",
      "--to",
      "fixing",
    ]);

    expect(args.flags.config).toBe("/tmp/caseloop.json");
    expect(args.positionals).toEqual(["case", "transition", "c1"]);
    expect(args.options.to).toBe("fixing");
  });

  it("rejects unknown flags as usage errors", () => {
    expect(() => parseCliArgs(["case", "list", "--nope"])).toThrow(UsageError);
  });

  it("rejects an option that is missing its value", () => {
    expect(() => parseCliArgs(["case", "get", "--status"])).toThrow(UsageError);
  });
});
