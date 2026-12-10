import { describe, expect, it } from "vitest";
import { resolveLandingCta } from "./landing-cta";

describe("resolveLandingCta", () => {
  it("prioritizes demo, then console, setup, login", () => {
    expect(resolveLandingCta({ loggedIn: true, demo: true, needsSetup: false })).toEqual({ kind: "demo" });
    expect(resolveLandingCta({ loggedIn: true, demo: false, needsSetup: true })).toEqual({ kind: "console" });
    expect(resolveLandingCta({ loggedIn: false, demo: false, needsSetup: true })).toEqual({ kind: "setup" });
    expect(resolveLandingCta({ loggedIn: false, demo: false, needsSetup: false })).toEqual({ kind: "login" });
  });
});
