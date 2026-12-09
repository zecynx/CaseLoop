import { describe, expect, it } from "vitest";
import {
  buildSessionCookie,
  clearSessionCookie,
} from "../src/middleware/auth";

describe("session cookies", () => {
  it("omits Secure only when secure=false", () => {
    expect(buildSessionCookie("tok", true)).toContain("; Secure;");
    expect(buildSessionCookie("tok", false)).not.toContain("Secure");
    expect(clearSessionCookie(false)).not.toContain("Secure");
  });
});
