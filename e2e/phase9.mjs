import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TestRun, API_URL, WEB_URL, MCP_URL, IS_LOCAL, apiReq, evalUser, sleep, assert, closePool,
} from "./lib.mjs";
import { withMcp } from "./mcp-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = new TestRun("phase9");

await run.test("health endpoint returns 200 ok", async () => {
  const r = await apiReq("/healthz");
  assert(r.status === 200 && r.body?.ok === true, `healthz failed ${r.status} ${r.text}`);
  return { status: r.status, body: r.body };
});

await run.test("CORS allows configured web origin (API + MCP) and exposes required headers", async () => {
  const pre = await fetch(`${API_URL}/api/restaurants`, {
    method: "OPTIONS",
    headers: {
      Origin: WEB_URL,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  const acao = pre.headers.get("access-control-allow-origin");
  assert(pre.status === 204 || pre.status === 200, `preflight status ${pre.status}`);
  assert(acao === WEB_URL || acao === "*", `API CORS origin expected ${WEB_URL}, got ${acao}`);
  const allowHeaders = (pre.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  assert(allowHeaders.includes("authorization") && allowHeaders.includes("content-type"), `CORS allow headers missing: ${allowHeaders}`);
  const methods = pre.headers.get("access-control-allow-methods") ?? "";
  assert(/GET/.test(methods) && /POST/.test(methods), `CORS methods missing: ${methods}`);

  const mcpPre = await fetch(MCP_URL, {
    method: "OPTIONS",
    headers: {
      Origin: WEB_URL,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version",
    },
  });
  const mcpAcao = mcpPre.headers.get("access-control-allow-origin");
  assert(mcpPre.status === 204 || mcpPre.status === 200, `MCP preflight status ${mcpPre.status}`);
  assert(mcpAcao === WEB_URL || mcpAcao === "*", `MCP CORS origin expected ${WEB_URL}, got ${mcpAcao}`);
  return {
    api: { status: pre.status, allowOrigin: acao, methods, allowHeaders },
    mcp: { status: mcpPre.status, allowOrigin: mcpAcao },
  };
});

await run.test("non-loopback binding (PORT, all interfaces) on local API", async () => {
  if (!IS_LOCAL) return { skipped: "requires local network inspection" };
  const u = new URL(API_URL);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  const cable = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
  assert(cable?.address, "no non-loopback IPv4 interface found");
  const urls = [`http://127.0.0.1:${port}/healthz`, `http://${cable.address}:${port}/healthz`];
  const results = [];
  for (const url of urls) {
    const r = await fetch(url);
    const body = await r.json().catch(() => null);
    assert(r.status === 200 && body?.ok === true, `not reachable at ${url}: ${r.status}`);
    results.push({ url, status: r.status });
  }
  return { results };
});

await run.test("rate limits do not break a normal session: 15 back-to-back eval users each work on MCP", async () => {
  const results = [];
  for (let i = 0; i < 15; i++) {
    const u = await evalUser({ diet: "veg", city: "Bengaluru", allergens: ["peanut"], budget: 500 });
    const list = await withMcp(u.token, (c) => c.listTools());
    assert(list.tools?.length === 8, `user ${i} mcp tools ${list.tools?.length}`);
    results.push(u.userId);
  }
  assert(new Set(results).size === 15, "15 distinct throwaway users");
  // Quick burst on a single MCP token (well below 120/min) must not break.
  const u = await evalUser({ diet: "veg", city: "Bengaluru", allergens: [], budget: 500 });
  const counts = [];
  await withMcp(u.token, async (conn) => {
    for (let i = 0; i < 15; i++) {
      const res = await conn.call("view_cart", {});
      assert(!res.isError, `view_cart burst ${i} failed`);
      counts.push(1);
    }
  });
  return { evalUsers: results.length, mcpBurst: counts.length };
});

if (IS_LOCAL) {
  await run.test(".env.example lists every env var used by code", async () => {
    const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
    const documented = new Set(
      example.split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1]).filter(Boolean),
    );
    const files = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", "dist", "tests"].includes(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (/\.(ts|tsx|mjs|js)$/.test(ent.name)) files.push(full);
      }
    };
    for (const d of ["apps/api/src", "apps/web/src", "eval", "packages/shared/src"]) walk(path.join(ROOT, d));
    const used = new Set();
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      for (const m of text.matchAll(/process\.env\.([A-Z0-9_]+)/g)) used.add(m[1]);
      for (const m of text.matchAll(/process\.env\[["']([A-Z0-9_]+)["']\]/g)) used.add(m[1]);
      if (f.endsWith("env.ts")) {
        for (const m of text.matchAll(/^\s{2}([A-Z][A-Z0-9_]+)\s*:/gm)) used.add(m[1]);
      }
    }
    const knownNext = new Set(["NODE_ENV", "NEXT_TELEMETRY_DISABLED", "HOSTNAME"]);
    const missing = [...used].filter((k) => !documented.has(k) && !knownNext.has(k)).sort();
    assert(missing.length === 0, `.env.example missing: ${missing.join(", ")}`);
    return { documented: [...documented].length, used: [...used].length, missing };
  });

  await run.test("no localhost backend URL or secrets embedded in web production bundles", async () => {
    const nextDir = path.join(ROOT, "apps/web/.next");
    assert(fs.existsSync(nextDir), "apps/web/.next missing; run web production build first");
    const envText = fs.existsSync(path.join(ROOT, ".env")) ? fs.readFileSync(path.join(ROOT, ".env"), "utf8") : "";
    const envMap = Object.fromEntries(
      envText.split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]),
    );
    const secrets = [envMap.LLM_API_KEY, envMap.DATABASE_URL].filter((v) => v && v.length >= 8);
    const hits = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (/\.(js|html|json|txt|rsc)$/.test(ent.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (text.includes("localhost:3001") || text.includes("127.0.0.1:3001")) hits.push({ file: path.relative(ROOT, full), match: "localhost:3001" });
          for (const s of secrets) if (text.includes(s)) hits.push({ file: path.relative(ROOT, full), match: "secret" });
        }
      }
    };
    walk(nextDir);
    assert(hits.length === 0, `forbidden values in build: ${JSON.stringify(hits.slice(0, 5))}`);
    return { checked: "apps/web/.next", forbiddenHits: hits.length };
  });
} else {
  run.skip(".env.example lists every env var used by code", "static repo check; run on local checkout");
  run.skip("no localhost backend URL or secrets embedded in web production bundles", "requires local production build artifacts");
}

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
