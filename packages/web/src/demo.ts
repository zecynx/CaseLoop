/**
 * Public demo-instance constants. The credentials are intentionally public:
 * the accounts are shared, role-limited demo logins (admin/member, write
 * guard on config endpoints, daily reseed).
 */
export const DEMO_ADMIN_EMAIL = "demo-admin@caseloop.dev";
export const DEMO_MEMBER_EMAIL = "demo-member@caseloop.dev";
export const DEMO_PASSWORD = "demo2026";
export const GITHUB_URL = "https://github.com/zecynx/CaseLoop";

export type DemoRole = "admin" | "member";

export function demoCredentials(role: DemoRole): {
  email: string;
  password: string;
} {
  return {
    email: role === "admin" ? DEMO_ADMIN_EMAIL : DEMO_MEMBER_EMAIL,
    password: DEMO_PASSWORD,
  };
}
