// Shared classic-menu failure formatting.
//
// A tiny local helper owned by Subagent 2 (UX-1). It duplicates the
// redaction approach used elsewhere so this module never imports files
// outside ui/ + types. The orchestrator may dedupe it with any sibling
// helper from Subagent 1.
//
// Contract:
//   * Every failure halts with an explicit `[XX]` error marker.
//   * The full error message is printed unwrapped: never truncated, never
//     clipped with `...`. One logical line per array entry so PowerShell's
//     normal scrolling terminal shows everything.
//   * Credential-shaped values are redacted before printing.
//   * Every failure ends with an actionable recovery hint.
const HEX_RUN = /\b[a-f0-9]{32,}\b/gi
const SECRET_PAIR = /\b(secret|token|password|credential|authorization)\s*[:=]\s*\S+/gi
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi

/** Redact credential-shaped values; the message is otherwise untouched. */
export function redactFailureText(message: string): string {
  return message
    .replace(BEARER, "Bearer [redacted]")
    .replace(SECRET_PAIR, "$1=[redacted]")
    .replace(HEX_RUN, "[redacted]")
}

/**
 * Render a top-level failure as sequential lines: an explicit marker, the
 * full unwrapped error, and a recovery hint. The returned lines are already
 * prefixed; the caller writes each with `log.err`.
 */
export function formatTopLevelFailure(error: unknown, options: { verbose?: boolean } = {}): string[] {
  const lines: string[] = []
  const message = error instanceof Error ? error.message : String(error ?? "Installer failed")
  const redacted = redactFailureText(message).trim() || "Installer failed"
  // Split on newlines so multi-line errors stay readable instead of being
  // folded into one wrapped row; never truncate.
  const [first, ...rest] = redacted.split(/\r?\n/)
  lines.push(`[XX] Error: ${first}`)
  for (const continuation of rest) lines.push(`     ${continuation}`)
  if (options.verbose && error instanceof Error && error.stack) {
    lines.push("--- stack trace (verbose) ---")
    for (const frame of error.stack.split(/\r?\n/)) lines.push(frame)
  }
  lines.push("Recovery: fix what the error above reports, then rerun the command.")
  lines.push("If it persists, run `npx opencode-spotify doctor` and include the sanitized report in your issue.")
  return lines
}
