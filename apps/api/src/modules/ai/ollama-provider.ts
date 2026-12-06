import { assertApprovedEndpoint } from "../../lib/endpoints";
import type { LlmProvider, StructuredRequest, StructuredResponse } from "./llm-provider";
import { LlmInvalidOutputError, LlmTimeoutError, LlmUnavailableError } from "./llm-provider";
import { parseStructured, toJsonSchema } from "./structured";

export interface OllamaOptions {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** Context window in tokens. Ollama's default is small; documents need more. */
  numCtx: number;
  /** How long the model stays loaded after a request (avoids cold starts). */
  keepAlive: string;
}

interface OllamaChatResponse {
  model: string;
  message?: { content?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  load_duration?: number;
  prompt_eval_duration?: number;
  eval_duration?: number;
  error?: string;
}

const ns = (v?: number) => (v === undefined ? undefined : Math.round(v / 1e6));

/**
 * Ollama /api/chat with `format: <JSON Schema>`: the server constrains decoding
 * to the schema (grammar-based sampling). temperature 0 + fixed seed for
 * repeatable extraction. One bounded "repair" retry if validation still fails.
 */
export class OllamaProvider implements LlmProvider {
  readonly name = "ollama";
  constructor(private readonly o: OllamaOptions) {
    assertApprovedEndpoint(o.baseUrl, "LLM");
  }
  get model() {
    return this.o.model;
  }

  async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    const started = performance.now();
    const format = toJsonSchema(req.schema);
    const messages = [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
    let lastIssues: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const res = await this.chat(messages, format, req);
      const raw = res.message?.content ?? "";
      const parsed = parseStructured(raw, req.schema);
      if (parsed.ok) {
        return {
          data: parsed.data,
          raw,
          model: res.model,
          provider: this.name,
          latencyMs: Math.round(performance.now() - started),
          attempts: attempt,
          usage: { promptTokens: res.prompt_eval_count, completionTokens: res.eval_count, loadMs: ns(res.load_duration), promptEvalMs: ns(res.prompt_eval_duration), evalMs: ns(res.eval_duration) },
        };
      }
      lastIssues = res.done_reason === "length" ? ["Output was cut off at the token limit.", ...parsed.issues] : parsed.issues;
      // Repair attempt: show the model its own output and the validation errors.
      messages.push({ role: "assistant", content: raw.slice(0, 4000) });
      messages.push({ role: "user", content: `Your JSON did not pass validation:\n- ${lastIssues.join("\n- ")}\nReturn the corrected JSON only.` });
    }
    throw new LlmInvalidOutputError(`${req.task}: model output failed validation after repair attempt`, lastIssues);
  }

  private async chat(messages: { role: string; content: string }[], format: object, req: StructuredRequest<unknown>): Promise<OllamaChatResponse> {
    const timeoutMs = req.timeoutMs ?? this.o.timeoutMs;
    let res: Response;
    try {
      res = await fetch(new URL("/api/chat", this.o.baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.o.model,
          messages,
          stream: false,
          format,
          keep_alive: this.o.keepAlive,
          options: { temperature: 0, seed: 42, num_ctx: this.o.numCtx, num_predict: req.maxOutputTokens ?? 1500 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if ((err as Error).name === "TimeoutError") throw new LlmTimeoutError(`${req.task}: no response within ${timeoutMs} ms`);
      throw new LlmUnavailableError(`${req.task}: Ollama not reachable`);
    }
    const body = (await res.json().catch(() => ({}))) as OllamaChatResponse;
    if (res.status === 404) throw new LlmUnavailableError(`${req.task}: model "${this.o.model}" is not installed`);
    if (!res.ok) throw new LlmUnavailableError(`${req.task}: Ollama HTTP ${res.status}`);
    return body;
  }

  async health() {
    try {
      const res = await fetch(new URL("/api/tags", this.o.baseUrl), { signal: AbortSignal.timeout(3000) });
      const body = (await res.json()) as { models?: { name: string }[] };
      const has = body.models?.some((m) => m.name === this.o.model);
      return { ok: !!has, detail: has ? `${this.o.model} available` : `${this.o.model} not installed` };
    } catch {
      return { ok: false, detail: "Ollama not reachable" };
    }
  }
}
