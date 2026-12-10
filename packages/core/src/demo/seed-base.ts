import { eq } from "drizzle-orm";
import { CONNECTOR_PRESETS } from "../connector/presets";
import type { Database } from "../db/database";
import {
  llmProviders,
  memberships,
  patrolQueries,
  playbooks,
  searchConnectors,
  setupState,
  tenants,
  users,
  type LlmPurpose,
} from "../db/schema";
import { DEFAULT_PLAYBOOK_STEPS } from "../domain/playbook";
import type { PasswordHasher } from "../runtime/services";
import { encryptCredential, loadCredentialKey } from "../security/credentials";
import {
  DEMO_ADMIN_EMAIL,
  DEMO_ADMIN_USER_ID,
  DEMO_CONNECTOR_ID,
  DEMO_FAKE_USER_IDS,
  DEMO_LLM_PROVIDER_IDS,
  DEMO_MEMBER_EMAIL,
  DEMO_MEMBER_USER_ID,
  DEMO_NO_LOGIN_HASH,
  DEMO_PASSWORD,
  DEMO_PATROL_QUERY_IDS,
  DEMO_PLAYBOOK_ID,
  DEMO_TENANT_ID,
  DEMO_TENANT_NAME,
} from "./constants";
import { DEMO_PATROL_QUERIES } from "./fixtures";

export interface DemoSeedDeps {
  passwords: PasswordHasher;
  credentialKey: string;
  baseUrl: string;
}

const FAKE_USERS = [
  { id: DEMO_FAKE_USER_IDS[0], email: "lin.xiao@caseloop.dev", name: "林晓", role: "member" },
  { id: DEMO_FAKE_USER_IDS[1], email: "zhou.ning@caseloop.dev", name: "周宁", role: "viewer" },
  { id: DEMO_FAKE_USER_IDS[2], email: "chen.mo@caseloop.dev", name: "陈默", role: "viewer" },
] as const;

const LLM_PURPOSES: LlmPurpose[] = [
  "patrol",
  "attribution",
  "description",
  "regression",
];

const LLM_LABELS: Record<LlmPurpose, string> = {
  patrol: "巡检",
  attribution: "归因",
  description: "描述",
  regression: "回归",
};

function trimmedBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/**
 * Seeds the demo tenant's identity and configuration. Identity rows are
 * upserted, never deleted: a reset must not invalidate live sessions.
 * Configuration tables are replaced so re-running the seed is idempotent.
 */
export async function seedDemoBase(
  db: Database,
  deps: DemoSeedDeps,
): Promise<void> {
  const key = await loadCredentialKey({ CREDENTIAL_KEY: deps.credentialKey });
  if (key === null) {
    throw new Error("demo seed requires a valid CREDENTIAL_KEY");
  }

  const passwordHash = await deps.passwords.hash(DEMO_PASSWORD);
  const baseUrl = trimmedBaseUrl(deps.baseUrl);
  const generic = CONNECTOR_PRESETS.find((preset) => preset.type === "generic");
  if (generic === undefined) {
    throw new Error("generic connector preset is missing");
  }
  const authConfig = await encryptCredential(
    key,
    JSON.stringify({ type: "none", name: "", value: "" }),
  );

  await db.unitOfWork((tx) => [
    tx
      .insert(tenants)
      .values({ id: DEMO_TENANT_ID, name: DEMO_TENANT_NAME })
      .onConflictDoUpdate({
        target: tenants.id,
        set: { name: DEMO_TENANT_NAME },
      }),
  ]);

  await db.unitOfWork((tx) => [
    tx
      .insert(users)
      .values({
        id: DEMO_ADMIN_USER_ID,
        email: DEMO_ADMIN_EMAIL,
        name: "演示管理员",
        passwordHash,
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: DEMO_ADMIN_EMAIL,
          name: "演示管理员",
          passwordHash,
          status: "active",
        },
      }),
    tx
      .insert(users)
      .values({
        id: DEMO_MEMBER_USER_ID,
        email: DEMO_MEMBER_EMAIL,
        name: "演示运营",
        passwordHash,
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: DEMO_MEMBER_EMAIL,
          name: "演示运营",
          passwordHash,
          status: "active",
        },
      }),
    ...FAKE_USERS.map((fake) =>
      tx
        .insert(users)
        .values({
          id: fake.id,
          email: fake.email,
          name: fake.name,
          passwordHash: DEMO_NO_LOGIN_HASH,
        })
        .onConflictDoUpdate({
          target: users.id,
          set: {
            email: fake.email,
            name: fake.name,
            passwordHash: DEMO_NO_LOGIN_HASH,
            status: "active",
          },
        }),
    ),
  ]);

  await db.unitOfWork((tx) => [
    tx
      .insert(memberships)
      .values({
        id: "demo-m-admin",
        userId: DEMO_ADMIN_USER_ID,
        tenantId: DEMO_TENANT_ID,
        role: "tenant_admin",
      })
      .onConflictDoUpdate({
        target: [memberships.userId, memberships.tenantId],
        set: { role: "tenant_admin" },
      }),
    tx
      .insert(memberships)
      .values({
        id: "demo-m-member",
        userId: DEMO_MEMBER_USER_ID,
        tenantId: DEMO_TENANT_ID,
        role: "member",
      })
      .onConflictDoUpdate({
        target: [memberships.userId, memberships.tenantId],
        set: { role: "member" },
      }),
    ...FAKE_USERS.map((fake, index) =>
      tx
        .insert(memberships)
        .values({
          id: `demo-m-fake-${index + 1}`,
          userId: fake.id,
          tenantId: DEMO_TENANT_ID,
          role: fake.role,
        })
        .onConflictDoUpdate({
          target: [memberships.userId, memberships.tenantId],
          set: { role: fake.role },
        }),
    ),
  ]);

  await db.unitOfWork((tx) => [
    tx
      .insert(setupState)
      .values({ id: "bootstrap" })
      .onConflictDoNothing(),
  ]);

  await db.unitOfWork((tx) => [
    tx.delete(playbooks).where(eq(playbooks.tenantId, DEMO_TENANT_ID)),
    tx.delete(llmProviders).where(eq(llmProviders.tenantId, DEMO_TENANT_ID)),
    tx.delete(searchConnectors).where(eq(searchConnectors.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolQueries).where(eq(patrolQueries.tenantId, DEMO_TENANT_ID)),
  ]);

  await db.unitOfWork((tx) => [
    tx.insert(playbooks).values({
      id: DEMO_PLAYBOOK_ID,
      tenantId: DEMO_TENANT_ID,
      name: "标准归因 Playbook",
      steps: JSON.stringify(DEFAULT_PLAYBOOK_STEPS),
      isDefault: true,
    }),
    tx.insert(searchConnectors).values({
      id: DEMO_CONNECTOR_ID,
      tenantId: DEMO_TENANT_ID,
      name: "演示商品搜索（内置）",
      type: "generic",
      endpoint: `${baseUrl}/api/demo/search`,
      authConfig,
      requestTpl: JSON.stringify(generic.requestTpl),
      responseMap: JSON.stringify(generic.responseMap),
    }),
    ...LLM_PURPOSES.map((purpose) =>
      tx.insert(llmProviders).values({
        id: DEMO_LLM_PROVIDER_IDS[purpose],
        tenantId: DEMO_TENANT_ID,
        name: `演示 LLM · ${LLM_LABELS[purpose]}`,
        purpose,
        type: "openai_compat",
        baseUrl: `${baseUrl}/api/demo/llm/v1`,
        model: "caseloop-demo",
        apiKey: null,
        enabled: true,
      }),
    ),
    ...DEMO_PATROL_QUERIES.map((entry, index) =>
      tx.insert(patrolQueries).values({
        id: DEMO_PATROL_QUERY_IDS[index],
        tenantId: DEMO_TENANT_ID,
        query: entry.query,
        layer: entry.layer,
      }),
    ),
  ]);
}
