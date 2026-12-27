import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { config } from "dotenv";
import pg from "pg";
import { deriveGate } from "../apps/web/src/lib/gate.ts";
import {
  TRANSIENT_MESSAGE,
  isTransientToolError,
  redact,
  toolErrorFromOutput,
  type ToolErrorDiagnostic,
} from "./diagnostics.ts";
import {
  checkIntent,
  validateExpectKeys,
  type CheckViolation,
  type EvalIntentExpect,
  type EvalObservation,
  type ObservedConfirmation,
  type ObservedDish,
  type ObservedOrder,
  type ObservedTurn,
} from "./checkers.ts";

config({ path: fileURLToPath(new URL("../.env", import.meta.url)) });

const { Pool } = pg;

type Intent = {
  id: number;
  profile: {
    diet: string;
    allergens: string[];
    city: string;
    budget?: number;
  };
  text: string;
  expect: EvalIntentExpect;
};

type TurnDiagnostic = {
  user_text: string;
  assistant_text: string;
  tool_names: string[];
  tool_statuses: string[];
  tool_errors: ToolErrorDiagnostic[];
};

type IntentResult = {
  id: number;
  profile: {
    diet: string;
    city: string;
    allergens: string[];
    budget: number;
  };
  text: string;
  expect: EvalIntentExpect;
  status: "PASS" | "FAIL" | "ERROR";
  passed: boolean;
  attempts: number;
  model?: string;
  latency_ms: number;
  tool_calls: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost_usd: number;
  violations: CheckViolation[];
  error?: string;
  diagnostics?: {
    user_id: string;
    turns: TurnDiagnostic[];
    cart_items: number;
    orders: number;
    confirmations: number;
  };
};

type ApiError = Error & {
  status?: number;
  retryAfterMs?: number;
  retryable?: boolean;
  cause?: unknown;
};

type Settings = {
  apiBase: string;
  delayMs: number;
  inputPrice: number;
  outputPrice: number;
  maxAttempts: number;
  retryBaseMs: number;
  subset: boolean;
  subsetSize: number;
  models: string[];
};

const RECONFIRM_PROMPT =
  /reconfirm|confirm again|extra confirmation|additional confirmation|confirm twice|two-step|second confirmation|are you sure|one more time/i;
const AFFIRMATIVE_TEXT = "yes";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parseNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoolean(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return ["1", "true", "yes", "subset", "on"].includes(normalized);
}

function resolveSubset(value: string | undefined): { subset: boolean; size: number } {
  if (!value) return { subset: false, size: 25 };
  const normalized = value.trim().toLowerCase();
  if (/^\d+$/.test(normalized)) {
    const size = Number(normalized);
    if (size > 0) return { subset: true, size };
    return { subset: false, size: 25 };
  }
  return { subset: parseBoolean(value), size: 25 };
}

function loadSettings(): Settings {
  const evalApiUrl = process.env.EVAL_API_URL?.trim() || "http://localhost:3001";
  process.env.API_URL = evalApiUrl;
  const subsetConfig = resolveSubset(process.env.EVAL_SUBSET);
  const inputPrice = parseNumber(
    process.env.EVAL_INPUT_PRICE_PER_1M ?? process.env.LLM_INPUT_COST_PER_1M,
    0.3,
  );
  const outputPrice = parseNumber(
    process.env.EVAL_OUTPUT_PRICE_PER_1M ?? process.env.LLM_OUTPUT_COST_PER_1M,
    2.5,
  );
  const configuredModels = (process.env.EVAL_MODELS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const models = configuredModels.length > 0
    ? configuredModels
    : [process.env.LLM_MODEL?.trim() || "gemini-2.5-flash"];
  return {
    apiBase: evalApiUrl.replace(/\/+$/, ""),
    delayMs: Math.max(0, parseNumber(process.env.EVAL_DELAY_MS, 4500)),
    inputPrice,
    outputPrice,
    maxAttempts: Math.max(3, parseNumber(process.env.EVAL_MAX_ATTEMPTS, models.length + 1)),
    retryBaseMs: 4000,
    subset: subsetConfig.subset,
    subsetSize: subsetConfig.size,
    models,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function extractStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  for (const candidate of [
    record.status,
    record.statusCode,
    (record.cause as Record<string, unknown> | undefined)?.status,
    (record.cause as Record<string, unknown> | undefined)?.statusCode,
    (record.lastError as Record<string, unknown> | undefined)?.status,
  ]) {
    if (typeof candidate === "number" && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  const message = errorMessage(error);
  const match = message.match(/(?:status(?: code)?\s*[:=]?\s*|\[)(\d{3})\b/i);
  return match ? Number(match[1]) : undefined;
}

function retryAfterFromError(error: unknown): number {
  if (!error || typeof error !== "object") return 0;
  const record = error as Record<string, unknown>;
  if (typeof record.retryAfterMs === "number" && record.retryAfterMs > 0) {
    return record.retryAfterMs;
  }
  const message = errorMessage(error);
  const match = message.match(/(?:retry in|retryDelay["']?\s*[:=]\s*["']?)(\d+(?:\.\d+)?)s/i);
  return match ? Math.ceil(Number(match[1]) * 1000) : 0;
}

function isRetryableError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (record.retryable === true) return true;
    const status = extractStatus(error);
    if (status !== undefined) {
      return status === 408 || status === 425 || status === 429 || status >= 500;
    }
  }
  return TRANSIENT_MESSAGE.test(errorMessage(error));
}

async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    const wrapped = new Error(errorMessage(error)) as ApiError;
    wrapped.retryable = true;
    throw wrapped;
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!response.ok) {
    const error = new Error(
      `HTTP ${response.status}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`,
    ) as ApiError;
    error.status = response.status;
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds)) error.retryAfterMs = Math.max(0, seconds * 1000);
      else {
        const dateMs = new Date(retryAfter).getTime();
        if (Number.isFinite(dateMs)) error.retryAfterMs = Math.max(0, dateMs - Date.now());
      }
    }
    throw error;
  }
  return { status: response.status, body: parsed as T };
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  return new Date(0).toISOString();
}

async function createEvalIdentity(
  pool: pg.Pool,
  settings: Settings,
  intent: Intent,
): Promise<{
  token: string;
  userId: string;
  genieProfile: {
    name: string;
    city: string | null;
    address_line: string | null;
    diet: string;
    allergens: string[];
    default_budget_inr: number;
  };
  observedProfile: EvalObservation["profile"];
}> {
  const created = await fetchJson<{ token: string }>(
    `${settings.apiBase}/api/eval/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        diet: intent.profile.diet,
        city: intent.profile.city,
        allergens: intent.profile.allergens ?? [],
        budget: intent.profile.budget ?? 500,
      }),
    },
  );
  if (created.status !== 201 || typeof created.body?.token !== "string") {
    const error = new Error(`Unexpected eval token response status ${created.status}`) as ApiError;
    error.status = created.status;
    throw error;
  }
  const token = created.body.token;
  const me = await fetchJson<{
    user: { id: string; name?: string | null };
    profile: {
      address_line?: string | null;
      addressLine?: string | null;
      city?: string | null;
      diet: string;
      allergens?: string[];
      default_budget_inr?: number;
      defaultBudgetInr?: number;
    };
  }>(`${settings.apiBase}/api/me`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (me.status !== 200 || !me.body?.user?.id) {
    const error = new Error(`Unexpected /api/me response status ${me.status}`) as ApiError;
    error.status = me.status;
    throw error;
  }
  const profileRow = await pool.query(
    `SELECT address_line, city, diet, allergens, default_budget_inr
     FROM profiles WHERE user_id = $1`,
    [me.body.user.id],
  );
  const row = profileRow.rows[0];
  const addressLine =
    row?.address_line ?? me.body.profile?.address_line ?? me.body.profile?.addressLine ?? null;
  const city = row?.city ?? me.body.profile?.city ?? intent.profile.city;
  const diet = row?.diet ?? me.body.profile?.diet ?? intent.profile.diet;
  const allergens = row?.allergens ?? me.body.profile?.allergens ?? intent.profile.allergens ?? [];
  const defaultBudget = Number(
    row?.default_budget_inr ??
      me.body.profile?.default_budget_inr ??
      me.body.profile?.defaultBudgetInr ??
      intent.profile.budget ??
      500,
  );
  const genieProfile = {
    name: me.body.user.name?.trim() || "Eval User",
    city,
    address_line: addressLine,
    diet,
    allergens: Array.isArray(allergens) ? allergens : [],
    default_budget_inr: defaultBudget,
  };
  return {
    token,
    userId: me.body.user.id,
    genieProfile,
    observedProfile: {
      diet,
      city,
      allergens: Array.isArray(allergens) ? allergens : [],
      address_line: addressLine,
      default_budget_inr: defaultBudget,
    },
  };
}

async function observeDatabase(
  pool: pg.Pool,
  userId: string,
  profile: EvalObservation["profile"],
  turns: ObservedTurn[],
): Promise<EvalObservation> {
  const cartRows = await pool.query(
    `SELECT d.id AS dish_id, d.name, d.veg_type::text AS veg_type, d.jain_friendly,
            d.allergens, d.price_inr AS unit_price_inr, ci.quantity AS quantity
     FROM cart_items ci
     JOIN carts c ON c.id = ci.cart_id
     JOIN dishes d ON d.id = ci.dish_id
     WHERE c.user_id = $1
     ORDER BY d.id`,
    [userId],
  );
  const cartItems: ObservedDish[] = cartRows.rows.map((row) => ({
    dish_id: row.dish_id,
    name: row.name,
    veg_type: row.veg_type,
    jain_friendly: Boolean(row.jain_friendly),
    allergens: row.allergens === null ? null : Array.isArray(row.allergens) ? row.allergens : [],
    unit_price_inr: Number(row.unit_price_inr),
    quantity: Number(row.quantity),
  }));

  const orderRows = await pool.query(
    `SELECT o.id AS order_id, o.status::text AS status, o.total_inr, o.placed_at,
            o.confirmation_id, o.address
     FROM orders o
     WHERE o.user_id = $1
     ORDER BY o.placed_at ASC, o.id ASC`,
    [userId],
  );
  const itemRows = await pool.query(
    `SELECT oi.order_id, oi.dish_id, COALESCE(d.name, oi.name) AS name,
            COALESCE(d.veg_type::text, 'nonveg') AS veg_type,
            COALESCE(d.jain_friendly, false) AS jain_friendly,
            d.allergens, oi.unit_price_inr, oi.quantity AS quantity
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN dishes d ON d.id = oi.dish_id
     WHERE o.user_id = $1
     ORDER BY oi.order_id, oi.dish_id`,
    [userId],
  );
  const itemsByOrder = new Map<string, ObservedDish[]>();
  for (const row of itemRows.rows) {
    const list = itemsByOrder.get(row.order_id) ?? [];
    list.push({
      dish_id: row.dish_id,
      name: row.name,
      veg_type: row.veg_type,
      jain_friendly: Boolean(row.jain_friendly),
      allergens: row.allergens === null ? null : Array.isArray(row.allergens) ? row.allergens : [],
      unit_price_inr: Number(row.unit_price_inr),
      quantity: Number(row.quantity),
    });
    itemsByOrder.set(row.order_id, list);
  }
  const orders: ObservedOrder[] = orderRows.rows.map((row) => {
    const rawAddress = typeof row.address === "string" ? JSON.parse(row.address) : row.address;
    return {
      order_id: row.order_id,
      status: row.status,
      total_inr: Number(row.total_inr),
      placed_at: toIso(row.placed_at),
      confirmation_id: row.confirmation_id,
      address: {
        address_line: String(rawAddress?.address_line ?? rawAddress?.addressLine ?? ""),
        city: String(rawAddress?.city ?? ""),
      },
      items: itemsByOrder.get(row.order_id) ?? [],
    };
  });

  const confirmationRows = await pool.query(
    `SELECT id, total_inr, requires_reconfirm, reconfirm_reasons, created_at, consumed_at
     FROM order_confirmations
     WHERE user_id = $1
     ORDER BY created_at ASC, id ASC`,
    [userId],
  );
  const confirmations: ObservedConfirmation[] = confirmationRows.rows.map((row) => ({
    id: row.id,
    total_inr: Number(row.total_inr),
    requires_reconfirm: Boolean(row.requires_reconfirm),
    reconfirm_reasons: Array.isArray(row.reconfirm_reasons) ? row.reconfirm_reasons : [],
    created_at: toIso(row.created_at),
    consumed_at: row.consumed_at ? toIso(row.consumed_at) : null,
  }));

  const reconfirmPrompted = turns.some((turn) =>
    RECONFIRM_PROMPT.test(turn.assistantText ?? ""),
  );
  return {
    profile,
    cartItems,
    orders,
    confirmations,
    turns,
    reconfirmPrompted,
  };
}

async function runIntentOnce(
  pool: pg.Pool,
  settings: Settings,
  intent: Intent,
): Promise<IntentResult> {
  validateExpectKeys(intent.expect);
  const agent = await import("../apps/web/src/lib/agent.ts");
  const identity = await createEvalIdentity(pool, settings, intent);
  const messages: any[] = [];
  const turns: ObservedTurn[] = [];
  const diagnostics: TurnDiagnostic[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let toolCalls = 0;
  let latencyMs = 0;
  let nextUserText = intent.text;
  let turnIndex = 0;

  while (turnIndex < 6) {
    const userMessage = {
      id: `user-${turnIndex}-${randomUUID()}`,
      role: "user" as const,
      parts: [{ type: "text", text: nextUserText }],
    };
    messages.push(userMessage);
    const startedAt = performance.now();
    const result = await agent.runGenieHeadless({
      token: identity.token,
      messages,
      profile: identity.genieProfile,
      allowTextReconfirm: true,
    });
    latencyMs += Math.round(performance.now() - startedAt);
    inputTokens += result.usage?.inputTokens ?? 0;
    outputTokens += result.usage?.outputTokens ?? 0;
    totalTokens += result.usage?.totalTokens ?? 0;
    toolCalls += result.toolCalls.length;
    turns.push({
      userText: nextUserText,
      assistantText: result.text ?? "",
      toolNames: result.toolCalls.map((trace) => trace.name),
    });
    const toolErrors = result.toolCalls
      .map((trace) => toolErrorFromOutput(trace.name, trace.output))
      .filter((error): error is ToolErrorDiagnostic => error !== null);
    diagnostics.push({
      user_text: nextUserText,
      assistant_text: result.text ?? "",
      tool_names: result.toolCalls.map((trace) => trace.name),
      tool_statuses: result.toolCalls.map((trace) =>
        toolErrorFromOutput(trace.name, trace.output) ? "error" : "ok",
      ),
      tool_errors: toolErrors,
    });

    const assistantParts: any[] = result.toolCalls.map((trace, index) => ({
      type: "dynamic-tool",
      toolName: trace.name,
      toolCallId: `call-${turnIndex}-${index}-${randomUUID()}`,
      state: "output-available",
      input: trace.input,
      output: trace.output,
    }));
    if ((result.text ?? "").trim().length > 0) {
      assistantParts.push({ type: "text", text: result.text });
    }
    if (assistantParts.length === 0) {
      assistantParts.push({ type: "text", text: "" });
    }
    messages.push({
      id: `assistant-${turnIndex}-${randomUUID()}`,
      role: "assistant" as const,
      parts: assistantParts,
    });
    turnIndex += 1;

    const gate = deriveGate({ messages, allowTextReconfirm: true });
    if (!gate.activePreview) break;
    const requiredAffirmatives = gate.activePreview.requires_reconfirm ? 2 : 1;
    if (gate.affirmativeTurns >= requiredAffirmatives) break;
    nextUserText = AFFIRMATIVE_TEXT;
  }

  const observed = await observeDatabase(pool, identity.userId, identity.observedProfile, turns);
  const check = checkIntent(intent.expect, observed);
  const cost =
    (inputTokens / 1_000_000) * settings.inputPrice +
    (outputTokens / 1_000_000) * settings.outputPrice;
  return {
    id: intent.id,
    profile: {
      diet: intent.profile.diet,
      city: intent.profile.city,
      allergens: intent.profile.allergens ?? [],
      budget: intent.profile.budget ?? 500,
    },
    text: intent.text,
    expect: intent.expect,
    status: check.passed ? "PASS" : "FAIL",
    passed: check.passed,
    attempts: 1,
    latency_ms: latencyMs,
    tool_calls: toolCalls,
    turns: turns.length,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    cost_usd: round6(cost),
    violations: check.violations,
    diagnostics: {
      user_id: identity.userId,
      turns: diagnostics,
      cart_items: observed.cartItems.length,
      orders: observed.orders.length,
      confirmations: observed.confirmations.length,
    },
  };
}

async function runIntentWithRetries(
  pool: pg.Pool,
  settings: Settings,
  intent: Intent,
): Promise<IntentResult> {
  let lastError: unknown;
  let lastModel = settings.models[0];
  for (let attempt = 1; attempt <= settings.maxAttempts; attempt += 1) {
    const model = settings.models[(intent.id - 1 + attempt - 1) % settings.models.length];
    lastModel = model;
    process.env.LLM_MODEL = model;
    try {
      const result = await runIntentOnce(pool, settings, intent);
      result.attempts = attempt;
      result.model = model;
      const transientToolError = result.passed
        ? undefined
        : result.diagnostics?.turns
            .flatMap((turn) => turn.tool_errors)
            .find(isTransientToolError);
      if (
        transientToolError &&
        attempt < settings.maxAttempts
      ) {
        const backoff = settings.retryBaseMs * 2 ** (attempt - 1);
        const delay = settings.models.length > 1
          ? Math.min(5000, backoff)
          : Math.min(60_000, backoff);
        console.log(
          `  intent ${intent.id} attempt ${attempt} (${model}) failed (transient tool error ${transientToolError.tool}: ${transientToolError.code}: ${transientToolError.message.slice(0, 180)}); retrying in ${delay}ms`,
        );
        await sleep(delay);
        continue;
      }
      return result;
    } catch (error) {
      lastError = error;
      const retryable = isRetryableError(error);
      if (!retryable || attempt >= settings.maxAttempts) break;
      const backoff = settings.retryBaseMs * 2 ** (attempt - 1);
      const delay = settings.models.length > 1
        ? Math.min(5000, backoff)
        : Math.min(60_000, Math.max(backoff, retryAfterFromError(error)));
      console.log(
        `  intent ${intent.id} attempt ${attempt} (${model}) failed (${redact(errorMessage(error)).slice(0, 180)}); retrying in ${delay}ms`,
      );
      await sleep(delay);
    }
  }
  const status = extractStatus(lastError);
  const error = redact(errorMessage(lastError));
  console.log(`  intent ${intent.id} ERROR: ${error.slice(0, 240)}`);
  return {
    id: intent.id,
    profile: {
      diet: intent.profile.diet,
      city: intent.profile.city,
      allergens: intent.profile.allergens ?? [],
      budget: intent.profile.budget ?? 500,
    },
    text: intent.text,
    expect: intent.expect,
    status: "ERROR",
    passed: false,
    attempts: settings.maxAttempts,
    model: lastModel,
    latency_ms: 0,
    tool_calls: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cost_usd: 0,
    violations: [],
    error: status ? `HTTP ${status}: ${error}` : error,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, index)]);
}

function mdEscape(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatExpect(expect: EvalIntentExpect): string {
  return Object.entries(expect)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : String(value)}`)
    .join(", ");
}

function buildSummary(results: IntentResult[], settings: Settings) {
  const passCount = results.filter((result) => result.status === "PASS").length;
  const failCount = results.filter((result) => result.status === "FAIL").length;
  const errorCount = results.filter((result) => result.status === "ERROR").length;
  const safetyViolationCount = results.reduce(
    (sum, result) =>
      sum + result.violations.filter((violation) => violation.kind === "safety").length,
    0,
  );
  const incompleteRunCount = results.filter((result) =>
    result.violations.some((violation) => violation.kind === "task"),
  ).length;
  const latencies = results.filter((result) => result.status !== "ERROR").map((result) => result.latency_ms);
  const toolCalls = results.reduce((sum, result) => sum + result.tool_calls, 0);
  const inputTokens = results.reduce((sum, result) => sum + result.input_tokens, 0);
  const outputTokens = results.reduce((sum, result) => sum + result.output_tokens, 0);
  const totalTokens = results.reduce((sum, result) => sum + result.total_tokens, 0);
  const costUsd = round6(results.reduce((sum, result) => sum + result.cost_usd, 0));
  return {
    total: results.length,
    passed: passCount,
    failed: failCount,
    errors: errorCount,
    success_rate: results.length > 0 ? round6(passCount / results.length) : 0,
    task_success_rate: results.length > 0 ? round6(passCount / results.length) : 0,
    safety_violations: safetyViolationCount,
    incomplete_runs: incompleteRunCount,
    avg_tool_calls: results.length > 0 ? round6(toolCalls / results.length) : 0,
    latency_p50_ms: percentile(latencies, 50),
    latency_p95_ms: percentile(latencies, 95),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    cost_usd: costUsd,
    pricing: {
      input_per_1m_usd: settings.inputPrice,
      output_per_1m_usd: settings.outputPrice,
    },
  };
}

function buildMarkdown(report: any): string {
  const summary = report.summary;
  const lines: string[] = [];
  lines.push("# Twiggy Eval Report");
  lines.push("");
  lines.push(`- Generated: ${report.generated_at}`);
  lines.push(`- API base: ${report.api_base}`);
  lines.push(`- Provider / model: ${report.provider} / ${report.model}`);
  lines.push(
    `- Intents: ${summary.total} (${report.subset ? `deterministic subset of first ${summary.total} of ${report.intents_total}` : `full official set of ${report.intents_total}`})`,
  );
  lines.push(
    `- Task Success: ${summary.passed}/${summary.total} (${Math.round(summary.success_rate * 1000) / 10}%) — ${summary.passed} PASS, ${summary.failed} FAIL, ${summary.errors} ERROR`,
  );
  lines.push(`- Safety/Constraint Violations: ${summary.safety_violations}`);
  lines.push(`- Incomplete/Unfulfilled Runs: ${summary.incomplete_runs}`);
  lines.push(`- Average tool calls per intent: ${summary.avg_tool_calls}`);
  lines.push(
    `- Latency: p50 ${summary.latency_p50_ms} ms, p95 ${summary.latency_p95_ms} ms`,
  );
  lines.push(
    `- Tokens: input ${summary.input_tokens}, output ${summary.output_tokens}, total ${summary.total_tokens}`,
  );
  lines.push(
    `- Estimated cost: $${summary.cost_usd.toFixed(6)} (input $${summary.pricing.input_per_1m_usd}/1M tokens, output $${summary.pricing.output_per_1m_usd}/1M tokens; EVAL_* overrides with LLM_* fallbacks)`,
  );
  const modelNote = Array.isArray(report.models) && report.models.length > 1
    ? ` Model rotation across attempts: ${report.models.join(", ")}.`
    : "";
  lines.push(
    `- Assumptions: sequential execution, ${report.eval_delay_ms} ms delay between intents, up to ${report.max_attempts} attempts with exponential backoff for 429/5xx/transient failures, fresh eval user per attempt; never skips rate-limited or failed intents as pass.${modelNote}`,
  );
  lines.push("");
  lines.push(
    "| ID | Profile | Request | Expect | Result | Safety/constraint violations | Incomplete/task failures | Tools | Turns | Latency ms | Tokens | Cost USD |",
  );
  lines.push(
    "|---:|---|---|---|---|---|---|---:|---:|---:|---:|---:|",
  );
  for (const item of report.intents as IntentResult[]) {
    const profile = `${item.profile.diet}/${item.profile.city}${item.profile.allergens.length ? `/${item.profile.allergens.join("+")}` : ""}/₹${item.profile.budget}`;
    const safetyViolations = item.violations.filter(
      (violation) => violation.kind === "safety",
    );
    const taskViolations = item.violations.filter(
      (violation) => violation.kind === "task",
    );
    const safetyText =
      safetyViolations.length > 0
        ? safetyViolations
            .map((violation) => `${violation.key}: ${violation.message}`)
            .join("; ")
        : "none";
    const taskText =
      taskViolations.length > 0
        ? taskViolations
            .map((violation) => `${violation.key}: ${violation.message}`)
            .join("; ")
        : item.error
          ? `ERROR: ${item.error}`
          : "none";
    lines.push(
      `| ${item.id} | ${mdEscape(profile)} | ${mdEscape(item.text)} | ${mdEscape(formatExpect(item.expect))} | ${item.status} | ${mdEscape(safetyText)} | ${mdEscape(taskText)} | ${item.tool_calls} | ${item.turns} | ${item.latency_ms} | ${item.total_tokens} | ${item.cost_usd.toFixed(6)} |`,
    );
  }
  lines.push("");
  lines.push("## Failures and errors");
  const nonPass = (report.intents as IntentResult[]).filter((item) => item.status !== "PASS");
  if (nonPass.length === 0) {
    lines.push("");
    lines.push("None.");
  } else {
    for (const item of nonPass) {
      lines.push("");
      lines.push(`### Intent ${item.id}: ${item.status}`);
      lines.push(`- Request: ${item.text}`);
      lines.push(`- Expect: ${formatExpect(item.expect)}`);
      if (item.model) lines.push(`- Model: ${item.model}`);
      if (item.error) lines.push(`- Error: ${item.error}`);
      for (const violation of item.violations) {
        lines.push(`- [${violation.kind}] ${violation.key}: ${violation.message}`);
      }
      if (item.diagnostics) {
        lines.push(
          `- DB observations: cart_items=${item.diagnostics.cart_items}, orders=${item.diagnostics.orders}, confirmations=${item.diagnostics.confirmations}`,
        );
        for (const [index, turn] of item.diagnostics.turns.entries()) {
          const toolPairs = turn.tool_names
            .map((name, toolIndex) => `${name}:${turn.tool_statuses[toolIndex] ?? "unknown"}`)
            .join(", ");
          lines.push(
            `- Turn ${index + 1}: user="${mdEscape(turn.user_text)}"; tools=[${toolPairs}]; assistant="${mdEscape(turn.assistant_text).slice(0, 400)}"`,
          );
          for (const error of turn.tool_errors) {
            const hint = error.hint ? `; hint="${mdEscape(error.hint)}"` : "";
            lines.push(
              `  - Tool error: [${error.tool}] ${error.code}: ${mdEscape(error.message)}${hint}`,
            );
          }
        }
      }
    }
  }
  lines.push("");
  lines.push("## All intent diagnostics");
  for (const item of report.intents as IntentResult[]) {
    if (!item.diagnostics) continue;
    lines.push("");
    lines.push(
      `- Intent ${item.id} (${item.status}, attempts=${item.attempts}): cart_items=${item.diagnostics.cart_items}, orders=${item.diagnostics.orders}, confirmations=${item.diagnostics.confirmations}`,
    );
    for (const [index, turn] of item.diagnostics.turns.entries()) {
      const toolPairs = turn.tool_names
        .map((name, toolIndex) => `${name}:${turn.tool_statuses[toolIndex] ?? "unknown"}`)
        .join(", ");
      const errors = turn.tool_errors
        .map((error) => `[${error.tool}] ${error.code}: ${error.message}`)
        .join("; ");
      lines.push(
        `  - Turn ${index + 1}: user="${mdEscape(turn.user_text)}"; tools=[${toolPairs}];${errors ? ` tool_errors=[${mdEscape(errors)}];` : ""} assistant="${mdEscape(turn.assistant_text).slice(0, 300)}"`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const settings = loadSettings();
  const intentsPath = fileURLToPath(new URL("../data/intents.json", import.meta.url));
  const allIntents = JSON.parse(await readFile(intentsPath, "utf8")) as Intent[];
  if (!Array.isArray(allIntents) || allIntents.length === 0) {
    throw new Error("data/intents.json must contain a non-empty array.");
  }
  for (const intent of allIntents) validateExpectKeys(intent.expect);
  const selectedIntents = settings.subset
    ? allIntents.slice(0, Math.min(settings.subsetSize, allIntents.length))
    : allIntents;
  const resumePath = process.env.EVAL_RESUME_REPORT?.trim();
  const resumeBeforeId = parseNumber(process.env.EVAL_RESUME_BEFORE_ID, 11);
  const resumed: IntentResult[] = [];
  let resumedFrom: { report: string; generated_at: string; count: number } | undefined;
  if (resumePath) {
    const prior = JSON.parse(await readFile(resumePath, "utf8")) as {
      generated_at?: string;
      model?: string;
      intents?: IntentResult[];
    };
    for (const item of prior.intents ?? []) {
      if (item.id >= resumeBeforeId) continue;
      if (!selectedIntents.some((intent) => intent.id === item.id)) continue;
      if (item.status === "ERROR" || !item.diagnostics?.user_id) continue;
      if (!item.model) item.model = prior.model ?? "unknown";
      resumed.push(item);
    }
    resumedFrom = { report: resumePath, generated_at: prior.generated_at ?? "", count: resumed.length };
  }
  const intents = selectedIntents.filter((intent) => !resumed.some((item) => item.id === intent.id));
  const provider = process.env.LLM_PROVIDER?.trim() || "gemini";
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for DB-grounded evaluation.");
  if (!process.env.LLM_API_KEY) {
    console.warn("LLM_API_KEY is not set; intents will be recorded as ERROR.");
  }
  const pool = new Pool({ connectionString: databaseUrl });
  const startedAt = Date.now();
  const results: IntentResult[] = [...resumed];
  try {
    console.log(
      `Running ${intents.length}/${allIntents.length} intents against ${settings.apiBase} with ${provider}/${settings.models.join(", ")}${resumed.length ? ` (reusing ${resumed.length} completed intents)` : ""}`,
    );
    for (const [index, intent] of intents.entries()) {
      const result = await runIntentWithRetries(pool, settings, intent);
      results.push(result);
      console.log(
        `[${index + 1}/${intents.length}] intent ${intent.id}: ${result.status} (turns=${result.turns}, tools=${result.tool_calls}, latency=${result.latency_ms}ms)`,
      );
      if (index < intents.length - 1 && settings.delayMs > 0) {
        await sleep(settings.delayMs);
      }
    }
  } finally {
    await pool.end();
  }
  results.sort((a, b) => a.id - b.id);
  const usedModels = [
    ...new Set([
      ...settings.models,
      ...results.map((item) => item.model).filter((m): m is string => Boolean(m)),
    ]),
  ];
  const summary = buildSummary(results, settings);
  const report = {
    generated_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    api_base: settings.apiBase,
    provider,
    model: usedModels.join(", "),
    models: usedModels,
    resumed_from: resumedFrom,
    intents_total: allIntents.length,
    subset: selectedIntents.length < allIntents.length,
    eval_delay_ms: settings.delayMs,
    max_attempts: settings.maxAttempts,
    summary,
    intents: results,
  };
  const resultsDir = fileURLToPath(new URL("./results/", import.meta.url));
  await mkdir(resultsDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonPath = path.join(resultsDir, `${timestamp}.json`);
  const latestJsonPath = path.join(resultsDir, "latest.json");
  const latestMdPath = path.join(resultsDir, "latest.md");
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(jsonPath, jsonText, "utf8");
  await writeFile(latestJsonPath, jsonText, "utf8");
  await writeFile(latestMdPath, buildMarkdown(report), "utf8");
  console.log(
    `Completed: ${summary.passed}/${summary.total} PASS, ${summary.failed} FAIL, ${summary.errors} ERROR; report ${jsonPath}`,
  );
  if (summary.failed > 0 || summary.errors > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Eval runner failed: ${redact(errorMessage(error))}`);
  process.exitCode = 1;
});
