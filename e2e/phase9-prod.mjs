import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TestRun, EVIDENCE_DIR, sleep, assert } from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = new TestRun("phase9-prod");

function parseEnvFile(file) {
  const out = {};
  const text = readFileSync(file, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

async function waitHttp(url, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res.status;
    } catch {}
    await sleep(500);
  }
  return null;
}

const API_PORT = Number(process.env.PROD_API_PORT ?? 3010);
const WEB_PORT = Number(process.env.PROD_WEB_PORT ?? 3110);
const apiUrl = `http://127.0.0.1:${API_PORT}`;
const webUrl = `http://127.0.0.1:${WEB_PORT}`;
let apiProc;
let webProc;

await run.test("Production API + web builds start on PORT and pass Phase 3 and Phase 4", async () => {
  const envFile = parseEnvFile(path.join(ROOT, ".env"));
  const origins = new Set(
    `${envFile.ALLOWED_ORIGINS ?? ""},${webUrl},http://localhost:3000`
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const apiEnv = {
    ...process.env,
    ...envFile,
    NODE_ENV: "production",
    PORT: String(API_PORT),
    DATA_DIR: path.join(ROOT, "data"),
    ALLOWED_ORIGINS: [...origins].join(","),
    ENABLE_EVAL_ENDPOINT: "true",
  };
  apiProc = spawn(process.execPath, [path.join(ROOT, "apps/api/dist/index.js")], {
    cwd: ROOT,
    env: apiEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let apiLog = "";
  apiProc.stdout.on("data", (d) => (apiLog += d));
  apiProc.stderr.on("data", (d) => (apiLog += d));

  const health = await waitHttp(`${apiUrl}/healthz`);
  assert(health === 200, `prod API health not 200: ${health}\n${apiLog.slice(-1000)}`);

  const nextBin = path.join(ROOT, "apps/web/node_modules/next/dist/bin/next");
  webProc = spawn(process.execPath, [nextBin, "start", path.join(ROOT, "apps/web"), "-H", "127.0.0.1", "-p", String(WEB_PORT)], {
    cwd: path.join(ROOT, "apps/web"),
    env: {
      ...process.env,
      ...envFile,
      NODE_ENV: "production",
      API_URL: apiUrl,
      COOKIE_SECURE: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let webLog = "";
  webProc.stdout.on("data", (d) => (webLog += d));
  webProc.stderr.on("data", (d) => (webLog += d));

  const loginStatus = await waitHttp(`${webUrl}/login`);
  assert(loginStatus === 200, `prod web /login not 200: ${loginStatus}\n${webLog.slice(-1000)}`);

  const results = {};
  for (const phase of ["phase3", "phase4"]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, "e2e", `${phase}.mjs`)], {
      cwd: ROOT,
      env: {
        ...process.env,
        API_URL: apiUrl,
        WEB_URL: webUrl,
        MCP_URL: `${apiUrl}/mcp`,
      },
      encoding: "utf8",
      timeout: 300000,
    });
    const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    writeFileSync(path.join(EVIDENCE_DIR, `phase9-prod-${phase}.log`), log);
    results[phase] = { status: r.status, tail: log.trim().split(/\r?\n/).slice(-2) };
    assert(r.status === 0, `${phase} against prod builds failed (${r.status}): ${log.slice(-1200)}`);
  }
  return { apiUrl, webUrl, health, loginStatus, results };
});

function stopProc(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      proc.kill("SIGTERM");
    }
  } catch {}
}

stopProc(apiProc);
stopProc(webProc);
const ok = run.finish();
process.exit(ok ? 0 : 1);
