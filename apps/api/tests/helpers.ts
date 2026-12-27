import { pool } from "../src/db/index.js";

export const API_BASE = process.env.TEST_API_URL ?? "http://localhost:3001";

export interface ApiResult<T = any> {
  status: number;
  body: T;
  text: string;
  headers: Headers;
}

export interface EvalIdentity {
  token: string;
  userId: string;
  profile: {
    city: string;
    diet: string;
    allergens: string[];
    default_budget_inr: number;
  };
}

export async function api<T = any>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.headers ?? {}),
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    body,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: response.status, body: parsed as T, text, headers: response.headers };
}

export async function createEvalUser(input: {
  diet: string;
  city: string;
  allergens?: string[];
  budget?: number;
}): Promise<EvalIdentity> {
  const created = await api<{ token: string }>("/api/eval/token", {
    method: "POST",
    body: {
      diet: input.diet,
      city: input.city,
      allergens: input.allergens ?? [],
      budget: input.budget ?? 500,
    },
  });
  if (created.status !== 201) {
    throw new Error(`eval token failed: ${created.status} ${created.text}`);
  }
  const token = created.body.token;
  const me = await api("/api/me", { token });
  if (me.status !== 200) {
    throw new Error(`me failed: ${me.status} ${me.text}`);
  }
  return {
    token,
    userId: me.body.user.id,
    profile: me.body.profile,
  };
}

export async function createMcpToken(token: string): Promise<string> {
  const result = await api<{ token: string }>("/api/me/mcp-token", {
    method: "POST",
    token,
    body: { label: "contract-test" },
  });
  if (result.status !== 201) {
    throw new Error(`mcp token failed: ${result.status} ${result.text}`);
  }
  return result.body.token;
}

export async function cleanupUsers(userIds: string[]): Promise<void> {
  const unique = Array.from(new Set(userIds.filter(Boolean)));
  if (unique.length === 0) return;
  await pool.query("DELETE FROM events WHERE user_id = ANY($1::uuid[])", [unique]);
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [unique]);
}

export async function cleanupUser(userId: string): Promise<void> {
  await cleanupUsers([userId]);
}

export async function dbRows<T = any>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await pool.query(sql, params);
  return result.rows as T[];
}

export async function latestConfirmation(userId: string): Promise<any> {
  const rows = await dbRows(
    "SELECT * FROM order_confirmations WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
    [userId],
  );
  if (!rows[0]) throw new Error(`no confirmation for user ${userId}`);
  return rows[0];
}

export async function latestOrder(userId: string): Promise<any> {
  const rows = await dbRows(
    "SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1",
    [userId],
  );
  if (!rows[0]) throw new Error(`no order for user ${userId}`);
  return rows[0];
}

export function assertCode(result: ApiResult, status: number, code: string): void {
  if (result.status !== status) {
    throw new Error(`expected status ${status}, got ${result.status}: ${result.text}`);
  }
  if (!result.body || result.body.error?.code !== code) {
    throw new Error(`expected error code ${code}, got ${result.text}`);
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
