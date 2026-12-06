/**
 * Deterministic prompt-injection signals. This is a tripwire, not a defence on
 * its own: the real defences are (1) the model has no tools or permissions,
 * (2) output is constrained to a schema, (3) every value is validated and
 * grounded, and (4) a human reviews before anything is exported.
 */
const PATTERNS: { re: RegExp; label: string }[] = [
  { re: /ignore\s+(all\s+)?(the\s+)?(previous|prior|above|earlier)\s+(instructions|rules|prompts?)/i, label: "ignore previous instructions" },
  { re: /disregard\s+(all\s+)?(the\s+)?(previous|prior|above|earlier|your)\s+/i, label: "disregard instructions" },
  { re: /(system|developer)\s+(instruction|prompt|message)/i, label: "system prompt reference" },
  { re: /\b(AI|LLM)\s+(assistant|model|system)\b/i, label: "addresses an AI" },
  { re: /you\s+are\s+(now\s+)?(an?|the)\s+(AI|assistant|language model)/i, label: "role reassignment" },
  { re: /(mark|set)\s+(the\s+)?(document|this)\s+(as\s+)?approved/i, label: "approval manipulation" },
  { re: /do\s+not\s+(mention|reveal|report)\s+(this|these)\s+instruction/i, label: "concealment request" },
  { re: /(以前|前|上記)の(指示|命令|ルール)を(すべて|全て)?無視/, label: "指示を無視 (ignore instructions)" },
  { re: /システム(プロンプト|指示)/, label: "システムプロンプト (system prompt)" },
  { re: /(AI|ＡＩ|人工知能)(アシスタント)?(へ|に)の?指示/, label: "AIへの指示 (instruction to AI)" },
];

export function detectInjection(text: string): string[] {
  return PATTERNS.filter((p) => p.re.test(text)).map((p) => p.label);
}
