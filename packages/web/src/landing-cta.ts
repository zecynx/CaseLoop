export type LandingCta =
  | { kind: "demo" }
  | { kind: "console" }
  | { kind: "setup" }
  | { kind: "login" };

/** Resolves the landing CTA from instance state (spec §9.2). */
export function resolveLandingCta(input: {
  loggedIn: boolean;
  demo: boolean;
  needsSetup: boolean;
}): LandingCta {
  if (input.demo) return { kind: "demo" };
  if (input.loggedIn) return { kind: "console" };
  if (input.needsSetup) return { kind: "setup" };
  return { kind: "login" };
}
