import { assertApprovedEndpoint } from "../../lib/endpoints";
import type { LlmProvider, StructuredRequest, StructuredResponse } from "./llm-provider";
import { LlmInvalidOutputError, LlmTimeoutError, LlmUnavailableError } from "./llm-provider";
import { parseStructured, toJsonSchema } from "./structured";

/**
 * Production candidate: a PRIVATE vLLM server (OpenAI-compatible API) on a GPU in
 * Indonesia. Uses `response_format: json_schema` (vLLM structured outputs).
 * Status: unit-tested with a mocked server only; not run against real vLLM yet.
 * Note: "OpenAI-compatible" is an API shape. No request goes to OpenAI; the
 * endpoint allow-list blocks any non-approved host.
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name = "openai-compatible";
  constructor(
    private readonly o: { baseUrl: string; model: string; timeoutMs: number; apiKey?: string },
  ) {
    assertApprovedEndpoint(o.baseUrl, "LLM");
  }
  get model() {
    return this.o.model;
  }

  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    const started = performance.now();
    const messages = [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
    let issues: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const timeoutMs = req.timeoutMs ?? this.o.timeoutMs;
      let res: Response;
      try {
        res = await fetch(new URL("/v1/chat/completions", this.o.baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(this.o.apiKey ? { Authorization: `Bearer ${this.o.apiKey}` } : {}) },
          body: JSON.stringify({
            model: this.o.model,
            messages,
            temperature: 0,
            seed: 42,
            max_tokens: req.maxOutputTokens ?? 1500,
            response_format: { type: "json_schema", json_schema: { name: req.schemaName, schema: toJsonSchema(req.schema), strict: true } },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if ((err as Error).name === "TimeoutError") throw new LlmTimeoutError(`${req.task}: no response within ${timeoutMs} ms`);
        throw new LlmUnavailableError(`${req.task}: LLM endpoint not reachable`);
      }
      if (!res.ok) throw new LlmUnavailableError(`${req.task}: LLM HTTP ${res.status}`);
      const body = (await res.json()) as {
        model: string;
        choices: { message: { content: string }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const raw = body.choices[0]?.message.content ?? "";
      const parsed = parseStructured(raw, req.schema);
      if (parsed.ok) {
        return { data: parsed.data, raw, model: body.model, provider: this.name, latencyMs: Math.round(performance.now() - started), attempts: attempt, usage: { promptTokens: body.usage?.prompt_tokens, completionTokens: body.usage?.completion_tokens } };
      }
      issues = parsed.issues;
      messages.push({ role: "assistant", content: raw.slice(0, 4000) }, { role: "user", content: `Your JSON did not pass validation:\n- ${issues.join("\n- ")}\nReturn the corrected JSON only.` });
    }
    throw new LlmInvalidOutputError(`${req.task}: model output failed validation after repair attempt`, issues);
  }

  async health() {
    try {
      const res = await fetch(new URL("/v1/models", this.o.baseUrl), { signal: AbortSignal.timeout(3000) });
      return { ok: res.ok, detail: `HTTP ${res.status}` };
    } catch {
      return { ok: false, detail: "not reachable" };
    }
  }
}
