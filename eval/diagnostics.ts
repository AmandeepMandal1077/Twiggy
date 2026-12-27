export type ToolErrorDiagnostic = {
  tool: string;
  code: string;
  message: string;
  hint?: string;
};

export const TRANSIENT_MESSAGE =
  /429|rate.?limit|resource_exhausted|quota|too many (?:mcp )?requests|overloaded|unavailable|service unavailable|internal server error|fetch failed|failed to fetch|econnreset|econnrefused|etimedout|enotfound|socket hang up|network|timeout|retry in \d/i;

export function redact(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(
      /("?(?:token|password|api[_-]?key|authorization)"?\s*[:=]\s*"?)[^"\s,}]+/gi,
      "$1[redacted]",
    );
}

export function toolErrorFromOutput(
  tool: string,
  output: unknown,
): ToolErrorDiagnostic | null {
  if (!output || typeof output !== "object") return null;
  const record = output as Record<string, unknown>;
  if (record.isError !== true) return null;
  const raw =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : {};
  const error: ToolErrorDiagnostic = {
    tool,
    code: typeof raw.code === "string" ? raw.code : "MCP_ERROR",
    message: redact(
      typeof raw.message === "string"
        ? raw.message
        : "The tool returned an error.",
    ).slice(0, 500),
  };
  if (typeof raw.hint === "string" && raw.hint.trim().length > 0) {
    error.hint = redact(raw.hint).slice(0, 300);
  }
  return error;
}

export function isTransientToolError(error: ToolErrorDiagnostic): boolean {
  return (
    error.code === "MCP_CALL_FAILED" &&
    TRANSIENT_MESSAGE.test(error.message)
  );
}
