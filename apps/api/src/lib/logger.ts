import pino from "pino";

/**
 * Structured logger. Redaction is a second line of defence: code should never
 * pass secrets to the logger in the first place.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: [
      "password",
      "pass",
      "*.password",
      "*.pass",
      "auth",
      "*.auth",
      "IMAP_PASSWORD",
      "authorization",
      "*.authorization",
    ],
    censor: "[REDACTED]",
  },
  transport: process.stdout.isTTY
    ? { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname" } }
    : undefined,
});
