import pino, { type Logger } from "pino";

/**
 * JSON logs to stdout. Belt and braces: anything named like a secret or a
 * signed link is redacted even if a caller passes it by mistake.
 */
export function createLogger(level = "info"): Logger {
  return pino({
    level,
    base: { service: "ms-voice-bridge" },
    redact: {
      paths: [
        "password",
        "*.password",
        "secret",
        "*.secret",
        "url",
        "*.url",
        "upload_url",
        "*.upload_url",
        "authorization",
        "*.authorization",
      ],
      censor: "[redacted]",
    },
  });
}

/** Phone numbers are logged by their last 4 digits only. */
export function last4(n: string | null | undefined): string {
  if (!n) return "";
  const digits = n.replace(/\D/g, "");
  return digits.length <= 4 ? "…" : `…${digits.slice(-4)}`;
}
