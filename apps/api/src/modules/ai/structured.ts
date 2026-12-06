import { z } from "zod";

/** Zod schema -> JSON Schema, used to constrain decoding on the server side. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

export type ParseOutcome<T> = { ok: true; data: T } | { ok: false; issues: string[] };

/**
 * Two independent checks:
 * 1. JSON.parse - is it JSON at all? (constrained decoding makes this almost
 *    always true, but a truncated response is still possible).
 * 2. Zod - does it match the schema? Constrained decoding is not a guarantee
 *    (e.g. number ranges, string formats, engines that ignore the schema), so the
 *    application validates every response itself.
 */
export function parseStructured<T>(raw: string, schema: z.ZodType<T>): ParseOutcome<T> {
  let json: unknown;
  try {
    json = JSON.parse(stripFences(raw));
  } catch {
    return { ok: false, issues: ["Response is not valid JSON (possibly truncated)."] };
  }
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, data: result.data };
  return {
    ok: false,
    issues: result.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
  };
}

function stripFences(s: string): string {
  const t = s.trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
  return m ? m[1]! : t;
}
