import { describe, expect, it } from "vitest";
import { i18n } from "../i18n";

describe("landing locale messages", () => {
  it("compiles messages that contain an at-sign literally", () => {
    expect(i18n.global.t("page.landing.agent.bullet1")).toContain(
      "@caseloop/api-client",
    );
  });
});
