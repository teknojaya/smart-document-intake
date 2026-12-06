import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LlmInvalidOutputError, LlmTimeoutError, LlmUnavailableError, OllamaProvider, OpenAiCompatibleProvider, parseStructured, toJsonSchema } from "../src/modules/ai";
import { assertApprovedEndpoint } from "../src/lib/endpoints";

const Schema = z.object({ documentType: z.enum(["INVOICE", "OTHER"]), total: z.number().nullable() });
const ollama = () => new OllamaProvider({ baseUrl: "http://127.0.0.1:11534", model: "qwen2.5:7b", timeoutMs: 1000, numCtx: 8192, keepAlive: "30m" });
const req = { task: "t", system: "s", user: "u", schema: Schema, schemaName: "x" };
const chat = (content: string, extra = {}) => new Response(JSON.stringify({ model: "qwen2.5:7b", message: { content }, prompt_eval_count: 100, eval_count: 20, load_duration: 5e6, ...extra }), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("structured output parsing", () => {
  it("accepts valid JSON that matches the schema (and tolerates ``` fences)", () => {
    expect(parseStructured('{"documentType":"INVOICE","total":5}', Schema)).toEqual({ ok: true, data: { documentType: "INVOICE", total: 5 } });
    expect(parseStructured('```json\n{"documentType":"OTHER","total":null}\n```', Schema).ok).toBe(true);
  });
  it("rejects malformed / truncated JSON", () => {
    expect(parseStructured('{"documentType":"INVOICE","tot', Schema)).toMatchObject({ ok: false });
  });
  it("rejects JSON that violates the schema, naming the field", () => {
    const r = parseStructured('{"documentType":"RECEIPT","total":"5"}', Schema);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.issues.join(" ")).toMatch(/documentType/);
  });
  it("produces a JSON Schema with nullable fields for constrained decoding", () => {
    const js = toJsonSchema(Schema) as { properties: Record<string, unknown>; required: string[] };
    expect(js.required).toEqual(["documentType", "total"]);
    expect(JSON.stringify(js.properties.total)).toContain("null");
  });
});

describe("OllamaProvider (mocked HTTP)", () => {
  it("sends the JSON schema as `format`, temperature 0, and reports tokens/latency", async () => {
    const f = vi.fn().mockResolvedValue(chat('{"documentType":"INVOICE","total":1}'));
    vi.stubGlobal("fetch", f);
    const r = await ollama().generateStructured(req);
    const body = JSON.parse(f.mock.calls[0]![1].body);
    expect(body.format.properties.documentType.enum).toEqual(["INVOICE", "OTHER"]);
    expect(body.options.temperature).toBe(0);
    expect(r).toMatchObject({ attempts: 1, usage: { promptTokens: 100, completionTokens: 20, loadMs: 5 } });
  });
  it("repairs once when the first answer is malformed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(chat("not json")).mockResolvedValueOnce(chat('{"documentType":"OTHER","total":null}')));
    const r = await ollama().generateStructured(req);
    expect(r.attempts).toBe(2);
    expect(r.data.documentType).toBe("OTHER");
  });
  it("gives up after the repair attempt with a non-retryable error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => chat('{"documentType":"RECEIPT"}')));
    const err = await ollama().generateStructured(req).catch((e) => e);
    expect(err).toBeInstanceOf(LlmInvalidOutputError);
    expect(err.retryable).toBe(false);
  });
  it("maps connection failures and missing models to retryable LlmUnavailableError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    await expect(ollama().generateStructured(req)).rejects.toBeInstanceOf(LlmUnavailableError);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "model not found" }), { status: 404 })));
    await expect(ollama().generateStructured(req)).rejects.toThrow(/not installed/);
  });
  it("maps timeouts to retryable LlmTimeoutError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new Error("t"), { name: "TimeoutError" })));
    const err = await ollama().generateStructured(req).catch((e) => e);
    expect(err).toBeInstanceOf(LlmTimeoutError);
    expect(err.retryable).toBe(true);
  });
});

describe("OpenAiCompatibleProvider (vLLM shape, mocked HTTP)", () => {
  it("uses response_format json_schema and parses choices[0]", async () => {
    const f = vi.fn().mockResolvedValue(new Response(JSON.stringify({ model: "Qwen/Qwen2.5-7B-Instruct", choices: [{ message: { content: '{"documentType":"INVOICE","total":2}' } }], usage: { prompt_tokens: 9, completion_tokens: 3 } })));
    vi.stubGlobal("fetch", f);
    const r = await new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:8000", model: "Qwen/Qwen2.5-7B-Instruct", timeoutMs: 1000 }).generateStructured(req);
    expect(JSON.parse(f.mock.calls[0]![1].body).response_format.type).toBe("json_schema");
    expect(r.usage.promptTokens).toBe(9);
  });
});

describe("approved AI endpoints", () => {
  it("allows loopback, refuses external hosts", () => {
    expect(() => assertApprovedEndpoint("http://127.0.0.1:11534", "LLM")).not.toThrow();
    expect(() => assertApprovedEndpoint("https://api.openai.com/v1", "LLM")).toThrow(/not on the approved list/);
    expect(() => new OllamaProvider({ baseUrl: "http://evil.example.com", model: "m", timeoutMs: 1, numCtx: 1, keepAlive: "1m" })).toThrow();
  });
});
