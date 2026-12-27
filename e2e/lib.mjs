import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(path.join(process.cwd(), "apps/api/package.json"));
const { Pool } = require("pg");

export const API_URL = (process.env.API_URL ?? "http://localhost:3001").replace(/\/+$/, "");
export const WEB_URL = (process.env.WEB_URL ?? "http://localhost:3000").replace(/\/+$/, "");
export const IS_LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/.test(API_URL);
export const MCP_URL = (process.env.MCP_URL ?? `${API_URL}/mcp`).replace(/\/+$/, "");
export const EVIDENCE_DIR = path.join(process.cwd(), "e2e", "evidence");
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://twiggy:twiggy@localhost:5432/twiggy";
export const pool = new Pool({ connectionString: DATABASE_URL });

export async function dbQuery(sql, params = []) {
  if (!IS_LOCAL) throw new Error("DB access is disabled when testing non-local URLs");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await pool.query(sql, params);
      return res.rows;
    } catch (err) {
      if (attempt === 2) throw err;
      await sleep(1000);
    }
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function uniqueEmail(tag = "e2e") {
  return `${tag}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}@example.test`;
}

export async function apiReq(pathname, { method = "GET", token, body, headers = {} } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${API_URL}${pathname}`, { method, headers: h, body: payload });
  } catch (err) {
    return { status: 0, body: null, text: String(err), headers: new Headers() };
  }
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

export async function webReq(pathname, { method = "GET", cookie, body, headers = {} } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (cookie) h.Cookie = cookie;
  let payload;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${WEB_URL}${pathname}`, { method, headers: h, body: payload, redirect: "manual" });
  } catch (err) {
    return { status: 0, body: null, text: String(err), headers: new Headers() };
  }
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

export async function signupUser(tag = "e2e") {
  const email = uniqueEmail(tag);
  const password = "Str0ngPass!123";
  const res = await apiReq("/api/auth/signup", {
    method: "POST",
    body: { email, password, name: `Test ${tag}` },
  });
  if (res.status !== 201 || !res.body?.token) {
    throw new Error(`signup failed: ${res.status} ${res.text}`);
  }
  return { email, password, token: res.body.token, user: res.body.user, userId: res.body.user.id };
}

export async function evalUser(profile = {}) {
  const body = {
    diet: profile.diet ?? "veg",
    allergens: profile.allergens ?? [],
    city: profile.city ?? "Bengaluru",
    ...(profile.budget !== undefined ? { budget: profile.budget } : {}),
  };
  const res = await apiReq("/api/eval/token", { method: "POST", body });
  if (res.status !== 201 || !res.body?.token) {
    throw new Error(`eval token failed: ${res.status} ${res.text}`);
  }
  const token = res.body.token;
  const me = await apiReq("/api/me", { token });
  if (me.status !== 200) throw new Error(`eval me failed: ${me.status} ${me.text}`);
  return { token, userId: me.body.user.id, profile: me.body.profile, user: me.body.user };
}

export async function updateProfile(token, patch) {
  const current = await apiReq("/api/me", { token });
  const p = current.body?.profile ?? {};
  const base = {
    name: "E2E Tester",
    address_line: "12 Test Street",
    city: "Bengaluru",
    diet: "veg",
    allergens: [],
    default_budget_inr: 500,
    ...p,
    ...patch,
  };
  delete base.updated_at;
  delete base.user_id;
  if (base.lat == null) delete base.lat;
  if (base.lng == null) delete base.lng;
  return apiReq("/api/me/profile", { method: "PUT", token, body: base });
}

export async function setupAccount(profile = {}, tag = "e2e") {
  const u = await signupUser(tag);
  const upd = await updateProfile(u.token, {
    address_line: profile.address_line ?? "12 Test Street",
    city: profile.city ?? "Bengaluru",
    diet: profile.diet ?? "veg",
    allergens: profile.allergens ?? [],
    default_budget_inr: profile.budget ?? 500,
    ...(profile.lat !== undefined ? { lat: profile.lat } : {}),
    ...(profile.lng !== undefined ? { lng: profile.lng } : {}),
  });
  if (upd.status !== 200) throw new Error(`profile setup failed: ${upd.status} ${upd.text}`);
  return { ...u, profile: upd.body };
}

export function assert(cond, msg, details) {
  if (!cond) {
    const err = new Error(msg);
    err.details = details;
    throw err;
  }
}

export function noStack(text) {
  return !/stack|at\s+\w+\s+\(|node_modules|\.ts:\d+/i.test(text ?? "");
}

export function sanitize(value) {
  if (value == null) return value;
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return str
    .replace(/[A-Za-z0-9_\-]{32,}/g, (m) => (m.length >= 32 && !/^cnf_/.test(m) ? `<redacted:${m.length}>` : m))
    .slice(0, 4000);
}

export class TestRun {
  constructor(phase) {
    this.phase = phase;
    this.results = [];
    this.file = path.join(EVIDENCE_DIR, `${phase}.jsonl`);
    fs.writeFileSync(this.file, "");
  }

  async test(name, fn) {
    const started = Date.now();
    try {
      const evidence = await fn();
      const rec = {
        phase: this.phase,
        name,
        status: "PASS",
        ms: Date.now() - started,
        evidence: sanitize(evidence ?? null),
      };
      this.results.push(rec);
      fs.appendFileSync(this.file, JSON.stringify(rec) + "\n");
      console.log(`PASS [${this.phase}] ${name}`);
    } catch (err) {
      const rec = {
        phase: this.phase,
        name,
        status: "FAIL",
        ms: Date.now() - started,
        error: err?.message ?? String(err),
        details: sanitize(err?.details ?? null),
      };
      this.results.push(rec);
      fs.appendFileSync(this.file, JSON.stringify(rec) + "\n");
      console.log(`FAIL [${this.phase}] ${name}: ${rec.error}`);
      if (rec.details) console.log(`  details: ${rec.details}`);
    }
  }

  skip(name, reason) {
    const rec = { phase: this.phase, name, status: "NOT_TESTED", reason };
    this.results.push(rec);
    fs.appendFileSync(this.file, JSON.stringify(rec) + "\n");
    console.log(`NOT TESTED [${this.phase}] ${name}: ${reason}`);
  }

  finish() {
    const failed = this.results.filter((r) => r.status === "FAIL");
    const skipped = this.results.filter((r) => r.status === "NOT_TESTED");
    const summary = {
      phase: this.phase,
      total: this.results.length,
      passed: this.results.length - failed.length - skipped.length,
      failed: failed.length,
      not_tested: skipped.length,
      failures: failed.map((f) => ({ name: f.name, error: f.error })),
      skipped: skipped.map((s) => ({ name: s.name, reason: s.reason })),
    };
    fs.writeFileSync(path.join(EVIDENCE_DIR, `${this.phase}-summary.json`), JSON.stringify(summary, null, 2));
    console.log(
      `\n[${this.phase}] ${summary.passed}/${summary.total} passed, ${summary.failed} failed, ${summary.not_tested} not tested`,
    );
    return failed.length === 0;
  }
}

export async function closePool() {
  await pool.end();
}

export function loadDataset() {
  const restaurants = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data/restaurants.json"), "utf8"));
  const dishes = JSON.parse(fs.readFileSync(path.join(process.cwd(), "data/dishes.json"), "utf8"));
  const rById = new Map(restaurants.map((r) => [r.id, r]));
  const dById = new Map(dishes.map((d) => [d.id, d]));
  return { restaurants, dishes, rById, dById };
}

export function dietAllows(diet, dish) {
  if (diet === "veg") return dish.veg_type === "veg";
  if (diet === "jain") return dish.veg_type === "veg" && dish.jain_friendly === true;
  if (diet === "eggetarian") return dish.veg_type === "veg" || dish.veg_type === "egg";
  return true;
}
