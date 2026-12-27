import { spawnSync } from "node:child_process";
import { IS_LOCAL, API_URL, WEB_URL, MCP_URL } from "./lib.mjs";

// DB-access checks are automatically reported NOT TESTED when API_URL is not local.
const phases = (process.env.PHASES ?? "phase1,phase2,phase3,phase4,phase5,phase6,phase7,phase9")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

console.log(`Twiggy E2E run: API_URL=${API_URL} WEB_URL=${WEB_URL} MCP_URL=${MCP_URL} local=${IS_LOCAL}`);
let failed = 0;
const results = [];
for (const phase of phases) {
  console.log(`\n===== ${phase} =====`);
  const res = spawnSync(process.execPath, [`e2e/${phase}.mjs`], {
    stdio: "inherit",
    env: process.env,
  });
  const ok = res.status === 0;
  if (!ok) failed++;
  results.push({ phase, exitCode: res.status, ok });
}
if (IS_LOCAL && process.env.RUN_EVAL === "1") {
  console.log("\n===== eval run =====");
  const res = spawnSync(
    process.platform === "win32" ? "pnpm.cmd" : "pnpm",
    ["eval"],
    { stdio: "inherit", env: process.env, shell: process.platform === "win32" },
  );
  results.push({ phase: "eval", exitCode: res.status, ok: res.status === 0 });
  if (res.status !== 0) failed++;
  console.log("\n===== phase8 (eval report validation) =====");
  const check = spawnSync(process.execPath, ["e2e/phase8.mjs"], {
    stdio: "inherit",
    env: process.env,
  });
  results.push({ phase: "phase8", exitCode: check.status, ok: check.status === 0 });
  if (check.status !== 0) failed++;
}
console.log("\n===== summary =====");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.phase} (exit ${r.exitCode})`);
console.log(failed === 0 ? "ALL PHASES PASSED" : `${failed} PHASE(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
