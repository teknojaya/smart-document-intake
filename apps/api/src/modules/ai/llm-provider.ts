import type { z } from "zod";

/**
 * Provider-neutral contract for structured generation. The pipeline depends only
 * on this interface: Ollama (prototype, Apple Silicon) and vLLM (production, NVIDIA
 * GPU, OpenAI-compatible API) are interchangeable implementations.
 */
export interface StructuredRequest<T> {
  /** Short name for logs/metrics, e.g. "classify". */
  task: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  schemaName: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** Time the server spent loading the model into memory (cold start), if reported. */
  loadMs?: number;
  /** Prompt processing ("prefill") time, if reported. */
  promptEvalMs?: number;
  /** Token generation ("decode") time, if reported. */
  evalMs?: number;
}

export interface StructuredResponse<T> {
  data: T;
  /** Raw model output of the accepted attempt (for audit/debug; never logged by default). */
  raw: string;
  model: string;
  provider: string;
  /** Wall-clock latency across all attempts. */
  latencyMs: number;
  attempts: number;
  usage: LlmUsage;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>>;
  health(): Promise<{ ok: boolean; detail: string }>;
}

export abstract class LlmError extends Error {
  abstract readonly retryable: boolean;
}
/** Server down, model not loaded, HTTP 5xx: worth retrying later (queue backoff). */
export class LlmUnavailableError extends LlmError {
  override name = "LlmUnavailableError";
  readonly retryable = true;
}
export class LlmTimeoutError extends LlmError {
  override name = "LlmTimeoutError";
  readonly retryable = true;
}
/** Output could not be parsed or validated even after the repair attempt. */
export class LlmInvalidOutputError extends LlmError {
  override name = "LlmInvalidOutputError";
  readonly retryable = false;
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(message);
  }
}
