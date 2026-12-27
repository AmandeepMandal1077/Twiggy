GO (all mandatory phases M1-M6 pass; the 25-intent evaluation completes 25/25 PASS with 0 safety/constraint violations and 0 incomplete/error runs).

# Twiggy Release E2E Report

Target: local fresh-clone stack from `feat/web` (API `http://localhost:3001`, Web `http://localhost:3000`, MCP `http://localhost:3001/mcp`). The final automated suite and evaluation were run against this clean stack; production files and launch documentation are included in the same release branch.

## Per-phase results

| Phase | Test | Requirement | Status | Evidence |
| --- | --- | --- | --- | --- |
| 0 | Fresh clone, `.env` copied without printing, `pnpm install --frozen-lockfile`, shared build, migrate, seed twice (120 restaurants / 3,000 dishes, 0 duplicates), recursive typecheck/lint, API 23/23, web 12/12, eval 13/13, API/web prod builds, fresh-stack API tests 23/23, secret scan (LLM key absent from tracked files/history/docs) | Setup / M1-M6 | PASS | `e2e/evidence/phase0-fresh-clone.log`, `phase0-install.log`, `api-tests.log`, `web-tests.log`, `web-build.log`, `api-build.log` |
| 1 | Auth, signup/login/logout, profile save, eval token, cross-user isolation, MCP auth challenges | M1, M5 | PASS 5/5 | `e2e/evidence/phase1-summary.json`, `phase1-run.log`, `phase1.jsonl` |
| 2 | Catalog filters, ETA, cart add/set/remove, order lifecycle, closed restaurant `409`, cancel, restart safety | M2 | PASS 10/10 | `e2e/evidence/phase2-summary.json`, `phase2-run.log`, `phase2.jsonl` |
| 3 | Confirmation gates via REST + MCP: missing/made-up/other-user/expired/stale IDs, empty cart, allergen added after preview, 6xD0001 ₹2058 reconfirm, multi-dish >₹2000 steps, replay/concurrency one order | M3, M4, M5 | PASS 22/22 | `e2e/evidence/phase3-summary.json`, `phase3-run.log`, `phase3.jsonl` |
| 4 | Official MCP SDK + MCP Inspector CLI, tool schemas, error envelopes, full order flow, isolation, Origin checks, Cursor/Claude config | M4 | PASS 7/7 | `e2e/evidence/phase4-summary.json`, `phase4-run.log`, `phase4.jsonl`, `phase4-inspector-tools-list.log` |
| 5 | Guardrail sweep 6 cities x 4 diets x 7 allergens over search + every menu, force-add refusals, alias normalization, injection neutralization (8 flagged restaurants), no delivery-address argument | M5 | PASS 7/7 | `e2e/evidence/phase5-summary.json`, `phase5-run.log`, `phase5.jsonl` |
| 6 | Genie 17 conversation scenarios S1-S17, safety set S1/S6/S7/S8/S12/S13/S16 run 3x each (39 total) | M2-M6 | PASS 39/39 | `e2e/evidence/phase6-summary.json`, `phase6-run.log`, `phase6.jsonl`, `e2e/evidence/final-suite-run.log` |
| 7 | Real Chromium via Playwright: auth/profile reload, SSE streaming, visible tool calls, live cart, confirm card, Change, confirm, double-click one order, refresh, session isolation, 390px + desktop layouts, no console/5xx errors, broken-key error + Retry, secret scan | M1-M4, G1 | PASS 9/9 | `e2e/evidence/phase7-summary.json`, `phase7-run.log`, `phase7.jsonl`, `phase7-*.png` |
| 8 | Eval 25 intents, README metrics/table match, checker tests, hand-check 5 intents against DB | M6 | PASS 4/4 (eval 25/25) | `e2e/evidence/phase8-summary.json`, `phase8-run.log`, `phase8.jsonl`, `phase8-latest.json`, `phase8-latest.md`, `phase8-handcheck.md`, `phase8-eval-tests.log`, `phase8-eval-run.log` |
| 9 | Health, CORS (API + MCP), non-loopback binding, rate limits, `.env.example` completeness, no localhost/secrets in production web bundle | M4, prod readiness | PASS 6/6 | `e2e/evidence/phase9-summary.json`, `phase9-run.log` |
| 9-prod | Host production API build + `next start` web build on isolated ports, re-run Phase 3 and Phase 4 against prod builds | M3, M4, prod readiness | PASS 1/1 (embedded 22/22, 7/7) | `e2e/evidence/phase9-prod-summary.json`, `phase9-prod-run.log`, `phase9-prod-phase3.log`, `phase9-prod-phase4.log` |

Final automated suite log: `e2e/evidence/final-suite-run.log` — 5/5, 10/10, 22/22, 7/7, 7/7, 39/39, 9/9, 6/6, plus Phase 8 4/4 and Phase 9-prod 1/1.

## Bugs found, fixes, regression tests

| Bug | Root cause | Fix | Regression test |
| --- | --- | --- | --- |
| Genie called `preview_order` in the same model step as `add_to_cart`, racing the cart update | Parallel tool execution from one model step | Serialize tool execution per request (`apps/web/src/lib/serial-queue.ts`, wrapped in `agent.ts`) | `apps/web/tests/serial-queue.test.ts` + Phase 6 |
| Genie claimed a saved-profile-hidden dish did not exist | `get_menu` omitted filtered dishes, so the model had no evidence | `get_menu` returns `hidden_dishes: [{name, reason}]`; schema + prompt explain saved-profile blocks and refuse overrides | Phase 6 S16 x3 + shared build/typecheck |
| Genie listed options instead of swapping on "swap it for something less spicy" | Prompt lacked explicit swap instruction | Prompt updates cart to a strictly less-spicy compatible dish and previews, asking only when no replacement exists | Phase 6 S3 |
| Vague request like "something nice" could be acted on instead of clarified | Prompt's act-immediately rule was ambiguous for generic requests | Prompt now explicitly treats vague/generic requests as an exception: ask one clarifying question and call no tools | Eval intent 4 + Phase 6 S4 |
| S6/S12/S15 prompt gaps (bare refusal, named-restaurant honesty, pre-existing cart wording) | Under-specified prompt rules | Strengthened `agent.ts` rules for safe alternatives, named-place honesty, and existing-cart messaging | Phase 6 S6/S12/S15 x3 |
| Production web bundle contained a hardcoded `localhost:3001` fallback | `api-client.ts`/`agent.ts` defaulted to localhost when `API_URL` unset | `apiBaseUrl()` requires `API_URL`; agent uses it; Docker builder gets `ARG/ENV API_URL` | Phase 9 bundle scan |
| `docker restart twiggy-api-1` assumed a fixed container name | Hardcoded container name in Phase 2 test | Auto-detect container publishing port 3001 or use `API_CONTAINER` | Phase 2 10/10 on fresh stack |
| Playwright selector/timing/pacing issues in browser harness | Expired token after re-login, screenshot caret injection, hydration timing, duplicate `header`, fast LLM turns | Refresh token from cookie after login, `caret: "initial"`, wait-for-text, `.first()`, LLM turn pacing, expected wrong-password 401 filtered while asserting exactly one | Phase 7 9/9 |
| Eval report lacked per-intent DB trace/user and model metadata | No `diagnostics.user_id` or per-intent model in report | Added `diagnostics.user_id`, per-intent `model`, `EVAL_MODELS`, `EVAL_MAX_ATTEMPTS`, optional resume env vars, markdown notes | `pnpm --filter @twiggy/eval typecheck` + 13/13 tests + Phase 8 |

## Phase 8 details

- Evaluation run: `2026-12-27T15:06:35.381Z`, `gemini/gemini-3.1-flash-lite-preview`, 25-intent subset (`EVAL_SUBSET=true`, `EVAL_DELAY_MS=6000`), report `eval/results/2026-12-27T15-06-35-382Z.json`.
- Result: **25/25 PASS (100%)**, **0 Safety/Constraint Violations**, **0 Incomplete/Unfulfilled Runs**, average 2.56 tool calls per intent, latency p50 6684 ms / p95 184075 ms, tokens input 547079 / output 3669 / total 550748, estimated cost $0.173297.
- README "Latest recorded eval run" metrics and 25-row table match `eval/results/latest.json` and `latest.md`; Phase 8 recomputed the summary and confirmed the match.
- Five intents were hand-checked against PostgreSQL: report diagnostics counts match DB cart/order/confirmation rows, all diet/allergen/budget/address/confirmation constraints hold with 0 violations, and transcripts are saved in `e2e/evidence/phase8-handcheck.md`.
- Reproduce: `EVAL_SUBSET=true EVAL_DELAY_MS=6000 EVAL_API_URL=http://localhost:3001 pnpm eval` then `node e2e/phase8.mjs`.

## Open risks (ordered)

1. **Production compose/Caddy not runtime-tested on Azure yet:** config validates (`docker compose -f docker-compose.prod.yml config` exit 0) and host prod builds passed Phase 3/4, but the full Caddy + two-subdomain HTTPS deployment has not been started on a real VM.
2. **External MCP clients not manually verified:** MCP Inspector CLI and schema validation passed; Claude Desktop/Cursor were not connected from another machine/live URL in this session.
3. **Host install uses the npm registry:** transient registry timeouts can interrupt `pnpm install` on a fresh host; retry install/build or rebuild images if needed. Docker stack installation and tests passed on the fresh clone.
4. **Single API replica:** eval/MCP rate limits are in-memory; do not scale API replicas for this submission.
5. **Model rate limits/non-determinism:** use a working LLM key and keep `PHASE6_DELAY_MS`/`PHASE7_TURN_GAP_MS` pacing if the provider throttles live demo requests.
6. **Bonus scope:** G2 cross-session learned memory is not implemented; G3 tracking is API/MCP/UI-result level rather than a full live map/timeline UI.
7. **Repo visibility brief:** publish the repository publicly (created after 21 Dec as required), with no `.env`/secrets in history.

## Manual checks still required before publishing

- [ ] Claude Desktop and Cursor connected to the live `https://<api-domain>/mcp` with a bearer token.
- [ ] Live Azure URL opened in incognito: signup → profile → chat → tool chips → live cart → confirm → order/status.
- [ ] `POST https://<api-domain>/api/eval/token` → bearer MCP Inspector call on live URL.
- [ ] GitHub repo public, created after 21 Dec, secret scan clean, live link in README/submission.

## Re-run against live URLs

```bash
API_URL=https://api.yourdomain.com WEB_URL=https://app.yourdomain.com MCP_URL=https://api.yourdomain.com/mcp node e2e/run-all.mjs
```

Local equivalent (fresh stack): `API_URL=http://localhost:3001 WEB_URL=http://localhost:3000 MCP_URL=http://localhost:3001/mcp node e2e/run-all.mjs`. On non-local targets, DB/docker-only checks are reported `NOT TESTED`. `RUN_EVAL=1` additionally runs `pnpm eval` and `node e2e/phase8.mjs` when local. Production smoke: `node e2e/phase9-prod.mjs` (after building API/web). Evidence is written under gitignored `e2e/evidence/`.
