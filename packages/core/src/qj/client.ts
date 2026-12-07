import { eq } from "drizzle-orm";
import { z } from "zod";
import type { NormalizedItem } from "../connector/rest";
import {
  decryptCredential,
  loadCredentialKey,
} from "../crypto/credentials";
import type { Database } from "../db/database";
import { qjIntegrations } from "../db/schema";
import type { ActionServices } from "../runtime/services";

export const QJ_JUDGING_MODES = [
  "human_llm",
  "llm_panel",
  "llm_cascade",
] as const;

export type QjJudgingMode = (typeof QJ_JUDGING_MODES)[number];

const baseConfigSchema = z.object({
  baseUrl: z.string().url(),
  projectId: z.string().trim().min(1),
  token: z.string().trim().min(1),
  judgingMode: z.enum(QJ_JUDGING_MODES),
  llmConfigIds: z.array(z.string().trim().min(1)),
});

export const qjConfigSchema = baseConfigSchema.superRefine((value, ctx) => {
  const ids = value.llmConfigIds;
  if (value.judgingMode === "human_llm") {
    if (ids.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["llmConfigIds"],
        message: "human_llm requires exactly one LLM config",
      });
    }
    return;
  }

  if (ids.length !== 2 || new Set(ids).size !== 2) {
    ctx.addIssue({
      code: "custom",
      path: ["llmConfigIds"],
      message: `${value.judgingMode} requires exactly two distinct LLM configs`,
    });
  }
});

export type QjConfig = z.infer<typeof qjConfigSchema>;

export class QjError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
    this.name = "QjError";
  }
}

async function errorCode(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (body !== null && typeof body === "object") {
      const error = (body as { error?: unknown }).error;
      if (typeof error === "string" && error.length > 0) return error;
      if (error !== null && typeof error === "object") {
        const code = (error as { code?: unknown }).code;
        if (typeof code === "string" && code.length > 0) return code;
      }
    }
  } catch {
    // Non-JSON error body: use the HTTP status below.
  }
  return `http_${response.status}`;
}

export async function qjRequest<T = unknown>(
  config: QjConfig,
  method: string,
  path: string,
  body?: unknown,
  fetchFn: typeof fetch = fetch,
): Promise<T> {
  const base = config.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.token}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";

  const response = await fetchFn(`${base}/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new QjError(response.status, await errorCode(response));
  }
  if (response.status === 204) return undefined as T;

  const text = await response.text();
  if (text.trim() === "") return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new QjError(502, "invalid_response");
  }
}

export async function qjEnsureQuery(
  config: QjConfig,
  query: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await qjRequest(
    config,
    "POST",
    `/projects/${encodeURIComponent(config.projectId)}/queries/import`,
    { format: "jsonl", content: JSON.stringify({ text: query }) },
    fetchFn,
  );
}

export async function qjCreateRound(
  config: QjConfig,
  name: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await qjRequest<{ round?: { id?: unknown } }>(
    config,
    "POST",
    `/projects/${encodeURIComponent(config.projectId)}/rounds`,
    {
      name,
      judging: {
        mode: config.judgingMode,
        llm_config_ids: config.llmConfigIds,
      },
    },
    fetchFn,
  );
  const id = response?.round?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new QjError(502, "invalid_response");
  }
  return id;
}

export async function qjImportResults(
  config: QjConfig,
  roundId: string,
  items: NormalizedItem[],
  query: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const content = items
    .map((item, index) =>
      JSON.stringify({
        query,
        product_id: item.item_id,
        title: item.title ?? "",
        rank: index + 1,
        category: item.category ?? "",
        price: item.price ?? "",
      }),
    )
    .join("\n");

  await qjRequest(
    config,
    "POST",
    `/rounds/${encodeURIComponent(roundId)}/import-results`,
    { format: "jsonl", content },
    fetchFn,
  );
}

export async function qjStartRound(
  config: QjConfig,
  roundId: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await qjRequest(
    config,
    "POST",
    `/rounds/${encodeURIComponent(roundId)}/start`,
    undefined,
    fetchFn,
  );
}

export async function qjProgress(
  config: QjConfig,
  roundId: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ status: string; percent?: number }> {
  const response = await qjRequest<{ status?: unknown; percent?: unknown }>(
    config,
    "GET",
    `/rounds/${encodeURIComponent(roundId)}/progress`,
    undefined,
    fetchFn,
  );
  if (typeof response?.status !== "string") {
    throw new QjError(502, "invalid_response");
  }
  return {
    status: response.status,
    ...(typeof response.percent === "number"
      ? { percent: response.percent }
      : {}),
  };
}

export async function qjMetrics(
  config: QjConfig,
  roundId: string,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  return qjRequest(
    config,
    "GET",
    `/rounds/${encodeURIComponent(roundId)}/metrics`,
    undefined,
    fetchFn,
  );
}

/**
 * Consumer-side loader: never throws. A missing row, missing credential key,
 * decrypt failure, or corrupt stored JSON all degrade to "not configured".
 */
export async function loadQjConfig(
  db: Database,
  services: ActionServices,
  tenantId: string,
): Promise<QjConfig | null> {
  try {
    const [row] = await db
      .select()
      .from(qjIntegrations)
      .where(eq(qjIntegrations.tenantId, tenantId))
      .limit(1);
    if (row === undefined) return null;

    const key = await loadCredentialKey({
      CREDENTIAL_KEY: services.credentialKey,
    });
    if (key === null) return null;

    const plaintext = await decryptCredential(key, row.config);
    const parsed = qjConfigSchema.safeParse(JSON.parse(plaintext));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
