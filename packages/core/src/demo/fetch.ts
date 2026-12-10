import { demoSearch } from "./fixtures";
import { demoLlmContent, type DemoLlmMessage } from "./llm-fixture";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

/**
 * Demo-only fetch wrapper: connector captures and LLM calls aimed at the
 * demo fixtures are answered in-process. Cloudflare Workers cannot reliably
 * fetch their own workers.dev URL, so the seeded connector/LLM providers
 * would otherwise fail with `http_error`. Every other URL falls through to
 * the real fetch.
 */
export function createDemoFetch(
  baseUrl: string,
  fallback: typeof fetch = fetch,
): typeof fetch {
  const base = new URL(baseUrl).origin;
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);

    if (url.origin === base && url.pathname === "/api/demo/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length === 0 || query.length > 200) {
        return json({ error: "invalid_params" }, 400);
      }
      const parsedSize = Number.parseInt(url.searchParams.get("size") ?? "10", 10);
      const size =
        Number.isFinite(parsedSize) && parsedSize > 0
          ? Math.min(parsedSize, 20)
          : 10;
      return json(demoSearch(query, size));
    }

    if (
      url.origin === base &&
      url.pathname === "/api/demo/llm/v1/chat/completions"
    ) {
      let body: unknown;
      try {
        body = JSON.parse(typeof init?.body === "string" ? init.body : "");
      } catch {
        return json({ error: "invalid_params" }, 400);
      }
      const messages = (body as { messages?: unknown }).messages;
      if (
        !Array.isArray(messages) ||
        messages.length === 0 ||
        !messages.every(
          (message) =>
            message !== null &&
            typeof message === "object" &&
            typeof (message as { role?: unknown }).role === "string" &&
            typeof (message as { content?: unknown }).content === "string",
        )
      ) {
        return json({ error: "invalid_params" }, 400);
      }
      return json({
        id: "chatcmpl-demo",
        object: "chat.completion",
        model: "caseloop-demo",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: demoLlmContent(messages as DemoLlmMessage[]),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }

    return fallback(input, init);
  };
}
