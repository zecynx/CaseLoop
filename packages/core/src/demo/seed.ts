import { eq, inArray } from "drizzle-orm";
import type { Database } from "../db/database";
import {
  apiTokens,
  attributions,
  attributionRuns,
  auditLogs,
  caseEvents,
  cases,
  llmProviders,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
  playbooks,
  qjIntegrations,
  regressionRuns,
  searchConnectors,
  snapshots,
  trustPolicies,
} from "../db/schema";
import { DEMO_TENANT_ID } from "./constants";
import { seedDemoBase, type DemoSeedDeps } from "./seed-base";
import { seedDemoCases } from "./seed-cases";
import { seedDemoAudit, seedDemoPatrol } from "./seed-patrol";

/**
 * Removes every business row for the demo tenant while preserving identity
 * rows (`tenants`/`users`/`memberships`) and `setup_state`. Live sessions stay
 * valid across a reset because user ids never change.
 */
export async function wipeDemoTenant(db: Database): Promise<void> {
  // Include visitor-created cases, not just the fixed seed ids: their
  // timeline/attribution rows must be removed before `cases` (FK).
  const demoTenantCaseIds = db
    .select({ id: cases.id })
    .from(cases)
    .where(eq(cases.tenantId, DEMO_TENANT_ID));
  await db.unitOfWork((tx) => [
    tx.delete(auditLogs).where(eq(auditLogs.tenantId, DEMO_TENANT_ID)),
    tx.delete(regressionRuns).where(eq(regressionRuns.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolHits).where(eq(patrolHits.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolRuns).where(eq(patrolRuns.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolTasks).where(eq(patrolTasks.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolQueries).where(eq(patrolQueries.tenantId, DEMO_TENANT_ID)),
    tx.delete(attributionRuns).where(eq(attributionRuns.tenantId, DEMO_TENANT_ID)),
    tx.delete(attributions).where(inArray(attributions.caseId, demoTenantCaseIds)),
    tx.delete(caseEvents).where(inArray(caseEvents.caseId, demoTenantCaseIds)),
    tx.delete(snapshots).where(eq(snapshots.tenantId, DEMO_TENANT_ID)),
    tx.delete(cases).where(eq(cases.tenantId, DEMO_TENANT_ID)),
    tx.delete(playbooks).where(eq(playbooks.tenantId, DEMO_TENANT_ID)),
    tx.delete(llmProviders).where(eq(llmProviders.tenantId, DEMO_TENANT_ID)),
    tx.delete(searchConnectors).where(eq(searchConnectors.tenantId, DEMO_TENANT_ID)),
    tx.delete(qjIntegrations).where(eq(qjIntegrations.tenantId, DEMO_TENANT_ID)),
    tx.delete(trustPolicies).where(eq(trustPolicies.tenantId, DEMO_TENANT_ID)),
    tx.delete(apiTokens).where(eq(apiTokens.tenantId, DEMO_TENANT_ID)),
  ]);
}

/** Full demo reset: wipe business rows, then rebuild the narrative. */
export async function seedDemoData(
  db: Database,
  deps: DemoSeedDeps,
): Promise<void> {
  await wipeDemoTenant(db);
  await seedDemoBase(db, deps);
  await seedDemoCases(db, deps);
  await seedDemoPatrol(db);
  await seedDemoAudit(db);
}
