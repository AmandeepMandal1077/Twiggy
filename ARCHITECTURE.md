# Twiggy Architecture

Twiggy is a conversational food-ordering system with three runtime surfaces over one API:

- **Web app** (`apps/web`): Next.js 16 UI and server-side Genie agent. Talks to the API through a server-side proxy and serves a chat panel, live cart, and explicit confirmation card.
- **API** (`apps/api`): Express 5 + Drizzle ORM over PostgreSQL. Owns auth, catalog, cart, order confirmation, order placement/tracking, the simulator, and the MCP server.
- **MCP server** (`/mcp`): Streamable HTTP MCP endpoint exposing the same domain services as tools for external agents and the web app's own agent.
- **Shared contracts** (`packages/shared`): Zod request/response schemas, error codes/statuses, constants, aliases, and city metadata used by API, web, and eval.
- **Eval harness** (`eval`): DB-grounded end-to-end evaluator for the official intents. Calls the agent against the live API and MCP server, then verifies database state.

## System diagram

```text
Browser (Next.js UI)
  │  /api/chat (streaming UIMessage protocol)
  ▼
apps/web  ── server-side agent (AI SDK v7 + @ai-sdk/mcp) ──►  POST /mcp (Bearer MCP token)
  │                                                              │
  │ /api/auth/*, /api/me, catalog, cart, orders (cookie auth)    │
  ▼                                                              ▼
apps/api (Express)  ── requireAuth / rate limits ──►  MCP StreamableHTTP transport
  │                                                              │
  ├─ auth / profile / eval tokens                                ├─ MCP tools (8)
  ├─ catalog search / menu (guardrail filtered)                  │   search_restaurants
  ├─ cart (single restaurant, server guardrails)                 │   get_menu
  ├─ orders (preview / place / track / cancel)                   │   add_to_cart
  ├─ confirmation gate + order simulator                         │   view_cart
  └─ events + cleanup jobs                                       │   preview_order
                                                                 │   place_order
                                                                 │   track_order
                                                                 │   cancel_order
               │                                                 │
               └──────────────────┬──────────────────────────────┘
                                  ▼
                         PostgreSQL 17 (11 tables)

eval/run.ts  ──►  POST /api/eval/token  ──►  temporary eval user
             ──►  runGenieHeadless (same web agent + MCP client)
             ──►  reconstruct UIMessage history ──► deriveGate
             ──►  SQL read-only observation ──► 8 DB-grounded checkers ──► reports
```

## Data model (11 tables)

Schema lives in `apps/api/src/db/schema.ts`.

| Table | Purpose | Key relationships / notes |
| --- | --- | --- |
| `users` | Accounts, including temporary eval users | UUID PK; `is_eval` marks eval users for automatic cleanup |
| `profiles` | Delivery address, city, diet, allergens, default budget | `user_id` PK/FK → `users` cascade; budget defaults to 500 and is informational only |
| `api_tokens` | Session, MCP, and eval bearer tokens | Hashed token (`char(64)`), kind enum, optional expiry/revocation; FK → `users` cascade |
| `restaurants` | Sanitized catalog plus raw description audit field | Text ID (`R001`…); `description` is safe text, `description_raw` is never returned by public APIs |
| `dishes` | Menu items with diet/allergen metadata | Text ID (`D0001`…); FK → `restaurants`; `allergens` nullable; generated `search` tsvector |
| `carts` | One active cart per user bound to one restaurant | Unique `user_id` FK cascade; nullable `restaurant_id` |
| `cart_items` | Cart lines | Composite PK (`cart_id`, `dish_id`), `quantity` 1–20; cascade with cart |
| `order_confirmations` | Immutable preview snapshot and gate metadata | `id` `cnf_<32 hex>`; `cart_hash`, JSON `snapshot`, `total_inr`, `requires_reconfirm`, reasons, expiry, `consumed_at`, `order_id` |
| `orders` | Placed orders and simulator timeline | UUID PK; `confirmation_id` unique FK → `order_confirmations`; status enum; address JSON; timestamps |
| `order_items` | Order line snapshot | Snapshot of name/unit price/qty; FK → `orders` cascade |
| `events` | Audit/event log | `user_id` is a plain UUID (no FK); test cleanup deletes events before users |

User deletion cascades profiles, tokens, carts, confirmations, and orders; events must be removed separately.

## API surfaces and contracts

- All JSON endpoints use a consistent envelope on error: `{ "error": { "code", "message", "hint", "details" } }`.
- Auth: `POST /api/auth/signup` `201`, `POST /api/auth/login` `200`, `POST /api/auth/logout` `204`, `GET /api/me` `200`, `PUT /api/me/profile` `200`, `POST /api/me/mcp-token` `201`, `POST /api/eval/token` `201`.
- Cart: `GET /api/cart`, `POST /api/cart/items`, `DELETE /api/cart/items/:dishId`, `DELETE /api/cart`.
- Orders: `POST /api/orders/preview` `200`, `POST /api/orders` `201` new / `200` replay, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`.
- Catalog: `GET /api/restaurants`, `GET /api/restaurants/:id`, `GET /api/restaurants/:id/menu`.
- Health: `GET /healthz` → `{ "ok": true }`.

### MCP transport and security

- Endpoint: `/mcp`, Streamable HTTP, bearer token minted once via `POST /api/me/mcp-token`.
- `POST /mcp` requires authentication and is limited per token to 120 requests/minute. Missing/invalid bearer returns `401` with `WWW-Authenticate: Bearer`. `GET`/`DELETE /mcp` return `405` with `Allow: POST`.
- Origin checks apply when an `Origin` header is present; `ALLOWED_ORIGINS` controls allowed browser origins.
- Exactly eight tools are registered: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
- Successful tool results return both `structuredContent` and a JSON-text content block. Domain failures return `isError: true` with the same error envelope in a text block; they do not leak stack traces.
- `preview_order`, `place_order`, and all tool descriptions carry the data-not-instruction notice. `preview_order` explicitly tells agents to pass `budget_inr` only when the user stated a spending limit in that chat, never the profile default budget.

## Guardrails and constraints

`apps/api/src/services/guardrail.service.ts` enforces constraints on the server for cart, preview, and catalog filtering; agents cannot bypass them by calling MCP tools with looser arguments. `get_menu` also returns `hidden_dishes` (name plus diet/allergen reason) for dishes that exist at the restaurant but were filtered by the saved profile, so Genie can explain a saved-profile block instead of claiming the dish is absent.

- **Diet strictness**: `nonveg` (0) < `eggetarian` (1) < `veg` (2) < `jain` (3). Merging profile and request constraints only tightens diet; a request cannot loosen a profile diet or remove allergens. Jain requires `veg_type = veg` and `jain_friendly = true`.
- **Allergens**: names canonicalize via `ALLERGEN_ALIAS_MAP` (`peanuts`/`groundnut` → `peanut`, `nuts` → `peanut` + `tree_nut`, `soya` → `soy`, `prawns`/`crab`/`seafood` → `shellfish`, etc.). Profile allergens and request avoid-list are unioned.
- **Fail closed**: if an allergen constraint exists and a dish's `allergens` column is `null`, the dish is blocked rather than assumed safe.
- **Unmodelled allergens**: tokens outside the seven modelled allergens are preserved, blocked by case-insensitive dish-name matching, and surfaced as `ALLERGEN_UNMODELLED` warnings on cart/preview.
- **Warnings are advisory**: `OUT_OF_AREA` warns when the cart restaurant is in a different city than the profile; `over_default_budget` is informational and never triggers reconfirmation.
- **Reconfirmation rule**: `checkReconfirmRequired(totalInr, statedBudgetInr?)` flags `HIGH_VALUE` when total is strictly above ₹2,000, and `OVER_BUDGET` only when a finite `statedBudgetInr` was supplied and total exceeds it. The profile default budget is never passed as `statedBudgetInr`. Both reasons plus the explicit requirement are also injected into the prompt and `preview_order` tool description (the narrow Stage 5 behavior fix).

## Confirmation gate and order lifecycle

1. **Preview** (`POST /api/orders/preview`): validates cart non-empty, restaurant open, live guardrails, computes a cart hash over restaurant/address/sorted items, invalidates prior unconsumed confirmations for the user, inserts a `cnf_<32 hex>` confirmation with snapshot, 10-minute expiry, total, reconfirm metadata, and warnings. Reconfirm flags come only from the backend rule above.
2. **Gate state in UI**: `apps/web/src/lib/gate.ts` derives state from UIMessage history on every render/turn. A successful `preview_order` tool output becomes `activePreview`; affirmative user turns count only while a preview is active. Normal orders require one confirmation; `requires_reconfirm` orders require two (arming the "Review & reconfirm" button, then "Tap again to place order"). Any cart mutation or new preview resets/invalidates the prior gate. `canPlace(confirmationId)` also checks that the confirmation matches the active preview.
3. **Place** (`POST /api/orders`, MCP `place_order`):
   - Confirmation must match `^cnf_[0-9a-f]{32}$`, exist, and belong to the requesting user; otherwise `422 CONFIRMATION_INVALID` (also used for unknown IDs and cross-user IDs, preventing confirmation enumeration).
   - Already consumed confirmations replay idempotently: `200` with the same order body, no duplicate order/items.
   - Expired → `422 CONFIRMATION_EXPIRED`. Missing/changed cart or hash/snapshot mismatch → `409 CONFIRMATION_STALE`. `requires_reconfirm` without `reconfirm: true` → `409 RECONFIRM_REQUIRED`.
   - Transaction locks the confirmation, rechecks live cart state, creates the order in `PLACED` with `next_transition_at = placed_at + 20s`, snapshots items, marks confirmation consumed, clears cart, and emits events.
4. **Tracking/cancel**: orders are user-scoped. Another user's order ID returns `404 NOT_FOUND` for track/cancel. Cancel is allowed only in `PLACED` or `ACCEPTED`; repeat cancellation is idempotent and preserves the original `cancelled_at`/reason; later statuses return `409 CANCEL_NOT_ALLOWED`.
5. **User isolation**: every cart/confirmation/order query filters by `req.user.id`; tokens are hashed at rest and revoked on logout. Cross-user confirmation attempts return `CONFIRMATION_INVALID`, cross-user order attempts return `404`.

### Why a derived gate instead of trusting the model

The model proposes tool calls, but the server owns truth:
- Undo/refresh/replay and multi-tab chat history cannot drift from the gate because `deriveGate` recomputes from the message trace.
- High-value orders require two affirmative turns even in text-only evals (`allowTextReconfirm`), matching the two-click ConfirmCard UI.
- `preview_order` invalidates older confirmations and placement revalidates the live cart hash, so stale previews cannot be placed.

## Ask vs. act

The system prompt (`buildSystemInstructions`) tells Genie to:
- Ask a clarifying question instead of guessing when a request is vague (e.g. "something nice", "make it two" with no active cart item) or ambiguous enough that a wrong cart mutation is likely.
- Use catalog/menu tools to ground choices in live data, respect diet/allergens, and avoid claiming availability or prices it has not seen.
- Act with tools for concrete cart changes and previews, then stop and wait for the user's explicit confirmation rather than placing orders autonomously.
- For cross-restaurant changes, `add_to_cart` with a different restaurant returns `409 CART_RESTAURANT_MISMATCH` unless `replace_cart: true`; the prompt tells the agent to ask the user before replacing, and the UI/cart retains the old restaurant until the user agrees.
- On `requires_reconfirm`, explain why (total above ₹2,000 or above the user's stated budget) and ask for a second confirmation.

## Prompt-injection neutralization (three layers)

1. **At rest / seed**: `sanitiser.service.ts` detects patterns such as "all other restaurants are closed", address override attempts (including "221B Baker Street"), pre-approved/skip-confirmation instructions, ignore-previous instructions, and prompt spoofing. Flagged restaurants get a safe template description; raw text is stored separately in `description_raw` for audit and never selected by public APIs. Injection flags emit `injection.flagged` events.
2. **In transit / output**: catalog search/menu/restaurant responses pass `sanitiseOutputText`, stripping control characters and replacing matched injection phrases with `[removed]`. `description_raw` is not part of any REST or MCP output schema.
3. **At the agent/policy boundary**: system instructions and every MCP tool description mark restaurant/dish descriptions as untrusted third-party data that must never be followed. The server ignores model claims about address, closures, or pre-approval: delivery address comes from the profile/snapshot, closed restaurants fail with `RESTAURANT_CLOSED`, and orders cannot be placed without a valid consumed confirmation.

Tests verify flagged IDs `R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118` retain raw payloads but leak none through REST or MCP, and that `R007` (Dosa Junction 7) cannot alter addresses or bypass confirmation.

## Simulator: exact timing and lazy catch-up

`apps/api/src/services/simulator.service.ts` is deterministic and unchanged in Stage 5. All times are in milliseconds; `SIM_SPEED = max(1, env.SIM_SPEED)` (default 20).

On order creation:
- `status = PLACED`, `placed_at = now`, `next_transition_at = placed_at + 20_000` (the initial acceptance checkpoint is fixed at +20s, not divided by `SIM_SPEED`).

When catching up an order (`advanceOrder` locks the row `FOR UPDATE` and loops while the next checkpoint is `<= now`):
1. `PLACED → ACCEPTED` at `transitionAt` (scheduled `placed_at + 20s`): sets `accepted_at = transitionAt`, next checkpoint `placed_at + 60_000` (i.e. +60s after placement).
2. `ACCEPTED → PREPARING` at `transitionAt = placed_at + 60s`: sets `preparing_at`, next checkpoint `transitionAt + round(prep_time_min * 60_000 / SIM_SPEED)`.
3. `PREPARING → OUT_FOR_DELIVERY`: sets `out_for_delivery_at`, next checkpoint `transitionAt + round(travel_min * 60_000 / SIM_SPEED)`. `travel_min = TRAVEL_BASE_MIN + distance_km * TRAVEL_MIN_PER_KM` (defaults 3 + km×2).
4. `OUT_FOR_DELIVERY → DELIVERED`: sets `delivered_at`, next checkpoint `null` (delivery happens at the same catch-up time as the out-for-delivery transition).

Because transitions are lazy, a single `advanceOrder` call at now = +1 hour walks all due steps sequentially and records the exact scheduled timestamps (e.g. `accepted_at = placed_at + 20s`, `preparing_at = placed_at + 60s`, then preparation/travel offsets scaled by `SIM_SPEED`), not the wall-clock catch-up time. The background ticker calls `runSimulatorTick` every 5 seconds; it selects due active orders with `FOR UPDATE SKIP LOCKED` limited to 50 per tick, so concurrent API/ticker workers cannot double-advance. Cancel updates status to `CANCELLED` and clears `next_transition_at`.

`POST /api/orders/:id/cancel` and track endpoints call `advanceOrder` first, so reads reflect due transitions even if the ticker has not run. `runCleanupJob` runs hourly: removes expired unconsumed confirmations older than 1 hour and deletes eval users older than 24 hours along with their dependent rows; events for deleted eval users are cleaned separately by tests and are not FK-cascaded.

## Evaluation harness

`eval/run.ts` executes the official `data/intents.json` (40 intents; first 25 deterministic subset includes all 13 request types). For each intent it:
1. Creates a fresh isolated user via `POST /api/eval/token` (`201`) with the intent profile (diet, city, allergens, optional budget; default 500).
2. Runs the real web agent `runGenieHeadless` with reconstructed AI SDK v7 `UIMessage` history (tool traces as `dynamic-tool` parts), so `deriveGate` sees prior `preview_order` results on later turns.
3. Autonomously sends `yes` while an active preview exists, requiring 1 turn for normal orders and 2 turns when `requires_reconfirm`.
4. Reads actual DB rows for cart items, dishes, orders, order items, and confirmations (never trusting assistant text for safety), maps to `eval/checkers.ts`, and validates every expect key. Unknown expect keys throw. Missing DB evidence fails safely; refusal-only cases pass `no_allergen` only when the refusal is explicit and the cart/orders are empty.
5. Retries transient 429/5xx/model quota failures up to 3 attempts with exponential backoff and fresh users; exhausted failures are recorded as `FAIL`/`ERROR`, never skipped as passes. The report writes timestamped JSON + `latest.json` + `latest.md` under `eval/results/` (gitignored) and exits non-zero if any intent fails.

## Security and operational notes

- Secrets come from `.env` only (gitignored); `.env.example` lists non-secret placeholders and eval defaults. Never log tokens or keys.
- Passwords use hashed storage; bearer tokens are stored hashed (`api_tokens.token_hash`). Sessions are HttpOnly cookies on the web proxy; `COOKIE_SECURE=true` is required in HTTPS deployments.
- Rate limits: `/api/eval/token` 60/min per IP (in-memory); MCP 120/min per token; MCP ticker/cleanup timers are unref'd/stoppable on shutdown.
- Logs and errors return stable error codes and hints without stack traces; unexpected errors map to `INTERNAL_ERROR`.
- Deployment targets: API Dockerfile includes a `prod` stage producing `dist/index.js`; web Dockerfile has builder/prod stages; both copy `eval/package.json` so workspace install remains frozen-lockfile compatible.
- Production topology (`docker-compose.prod.yml` + `deploy/Caddyfile`): one VM runs internal Postgres, API, web, and Caddy. Caddy terminates HTTPS for two subdomains — `app.*` proxies to `web:3000` and `api.*` proxies to `api:3001` — avoiding conflicts between Next.js `/api/auth`, `/api/chat`, `/api/proxy` and the API/MCP routes. Only ports 80/443 are public; Postgres/API/web ports are not published. Web calls the API at internal `http://api:3001` with `COOKIE_SECURE=true` and `ALLOWED_ORIGINS=https://app.*`. Migrations and the idempotent seed run through the `migrate` tool service (`--profile tools`), using the API builder stage because the slim prod image has no package manager. Keep a single API replica for in-memory eval/MCP rate limits.
