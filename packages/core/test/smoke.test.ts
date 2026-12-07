import { describe, expect, it } from "vitest";
import "../src/actions/index";
import { dispatchAction } from "../src/actions/dispatch";
import type { Actor } from "../src/actions/types";
import { auditLogs, cases } from "../src/db/schema";
import type { EnrichQueueMessage } from "../src/queues";
import type { JobQueue, PasswordHasher } from "../src/runtime/services";
import { createTestDatabase } from "./support/sqlite";

const tenantId = "tenant-smoke";

const actor: Actor = {
  type: "user",
  userId: "user-smoke",
  tenantId,
  role: "tenant_admin",
  authMethod: "session",
  scopes: ["*"],
};

const passwords: PasswordHasher = {
  hash: async (password) => `hash:${password}`,
  verify: async () => true,
};

describe("core dispatch smoke", () => {
  it("runs case.create on plain SQLite and queues enrichment", async () => {
    const { db } = createTestDatabase();
    const sent: EnrichQueueMessage[] = [];
    const enrichQueue: JobQueue<EnrichQueueMessage> = {
      async send(body) {
        sent.push(body);
      },
    };

    const output = (await dispatchAction(
      { db, services: { enrichQueue }, passwords },
      actor,
      "case.create",
      { query: "蓝牙耳机 延迟", severity: "high" },
    )) as { id: string; status: string };

    expect(output.status).toBe("new");

    const caseRows = await db.select().from(cases);
    expect(caseRows).toHaveLength(1);
    expect(caseRows[0]?.id).toBe(output.id);

    const auditRows = await db.select().from(auditLogs);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.action).toBe("case.create");

    expect(sent).toEqual([{ caseId: output.id, tenantId }]);
  });
});
