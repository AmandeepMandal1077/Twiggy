import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TestRun, API_URL, WEB_URL, EVIDENCE_DIR, apiReq, dbQuery, sleep, uniqueEmail,
  assert, closePool, sanitize, IS_LOCAL,
} from "./lib.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    "playwright-core",
    "E:/Dev/ChatSummarize/node_modules/playwright-core",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {}
  }
  throw new Error(
    "playwright-core not found. Install it (e.g. npm i -D playwright-core) or set PLAYWRIGHT_CORE_PATH.",
  );
}

function chromiumExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    "C:/Users/Amandeep/AppData/Local/ms-playwright/chromium-1260/chrome-win64/chrome.exe",
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

async function launchBrowser(chromium) {
  const executablePath = chromiumExecutable();
  if (executablePath) {
    return chromium.launch({ executablePath, headless: true });
  }
  for (const channel of ["chrome", "msedge"]) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {}
  }
  throw new Error(
    "No Chromium browser found. Install Chrome/Edge or set CHROME_PATH / PLAYWRIGHT_CHROMIUM_EXECUTABLE.",
  );
}

const { chromium } = loadPlaywright();

const run = new TestRun("phase7");
const isLocal = IS_LOCAL && /localhost|127\.0\.0\.1/i.test(WEB_URL);
const fmt = (n) => `₹${new Intl.NumberFormat("en-IN").format(n)}`;
const PASSWORD = "ReleaseTest!2345";

const state = {};

// Free-tier Gemini allows ~15 requests/minute; each chat turn can make several model calls.
const LLM_GAP_MS = Number(process.env.PHASE7_TURN_GAP_MS ?? 20000);
let lastLlmAt = Date.now();
async function paceLlm() {
  const wait = lastLlmAt + LLM_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastLlmAt = Date.now();
}

function attachCollectors(page, issues) {
  page.on("console", (msg) => {
    if (msg.type() === "error") issues.console.push(`${page.url()} :: ${msg.text().slice(0, 2500)}`);
  });
  page.on("pageerror", (err) => issues.pageErrors.push(String(err.message).slice(0, 500)));
  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText ?? "unknown";
    if (failure.includes("ERR_ABORTED")) return;
    issues.failedRequests.push(`${req.method()} ${req.url()} ${failure}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 500) issues.badResponses.push(`${res.status()} ${res.request().method()} ${res.url()}`);
  });
}

async function newContext(browser, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const issues = { console: [], pageErrors: [], failedRequests: [], badResponses: [], networkBodies: [] };
  attachCollectors(page, issues);
  page.on("response", async (res) => {
    try {
      const type = res.request().resourceType();
      const ct = res.headers()["content-type"] ?? "";
      if (res.url().startsWith(WEB_URL) && ["document", "script", "fetch", "xhr"].includes(type)) {
        if (type === "document" || type === "script" || ct.includes("json") || ct.includes("event-stream")) {
          const body = await res.text();
          issues.networkBodies.push({ url: res.url(), body });
        }
      }
    } catch {}
  });
  return { context, page, issues };
}

async function cookiesToken(context) {
  const cookies = await context.cookies(WEB_URL);
  const c = cookies.find((x) => x.name === "twiggy_session");
  return c?.value ?? null;
}

async function fillProfile(page, { name, city, diet, allergens = [], address, budget }) {
  if (name !== undefined) await page.locator("#profile-name").fill(name);
  await page.locator("#profile-city").click();
  await page.getByRole("option", { name: city, exact: true }).click();
  const dietLabels = { veg: "Vegetarian", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-vegetarian" };
  await page.locator("button[aria-pressed]").filter({ hasText: dietLabels[diet] }).first().click();
  for (const a of allergens) {
    const label = { dairy: "Dairy", gluten: "Gluten", soy: "Soy", peanut: "Peanut", tree_nut: "Tree nut", egg: "Egg", shellfish: "Shellfish" }[a] ?? a;
    const btn = page.locator("button[aria-pressed]").filter({ hasText: new RegExp(`^${label}$`) });
    if ((await btn.first().getAttribute("aria-pressed")) !== "true") await btn.first().click();
  }
  await page.locator("#profile-address").fill(address);
  await page.locator("#profile-budget").fill(String(budget));
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.waitForURL((url) => new URL(url).pathname === "/", { timeout: 30000 });
  await page.getByRole("heading", { name: "Twiggy Genie" }).waitFor({ state: "visible", timeout: 30000 });
}

async function uiSignup(page, email, name = "Test User") {
  await page.goto(`${WEB_URL}/signup`, { waitUntil: "load" });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.locator("#auth-name").fill(name);
  await page.locator("#auth-email").fill(email);
  await page.locator("#auth-password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL((url) => new URL(url).pathname === "/profile", { timeout: 30000 });
}

async function uiLogin(page, email, password) {
  await page.goto(`${WEB_URL}/login`, { waitUntil: "load" });
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.locator("#auth-email").fill(email);
  await page.locator("#auth-password").fill(password);
  for (let attempt = 0; attempt < 4; attempt++) {
    if (new URL(page.url()).pathname === "/") break;
    await page.getByRole("button", { name: "Sign in" }).click().catch(() => {});
    try {
      await page.waitForURL((url) => new URL(url).pathname === "/", { timeout: 8000 });
    } catch {}
  }
  await page.waitForURL((url) => new URL(url).pathname === "/", { timeout: 15000 });
  await page.getByRole("heading", { name: "Twiggy Genie" }).waitFor({ timeout: 30000 });
}

async function sendChat(page, text) {
  const input = page.getByLabel("Message Genie");
  await input.waitFor({ state: "visible" });
  const responsePromise = page.waitForResponse(
    (res) => res.url().endsWith("/api/chat") && res.request().method() === "POST",
    { timeout: 60000 },
  );
  await paceLlm();
  await input.fill(text);
  await page.getByLabel("Send message").click();
  const response = await responsePromise;
  // Wait until the turn fully finishes (input re-enabled and no thinking indicator).
  await page.waitForFunction(
    () => {
      const el = document.querySelector('input[aria-label="Message Genie"]');
      const thinking = [...document.querySelectorAll("section[aria-label='Genie chat'] *")].some(
        (n) => n.children.length === 0 && n.textContent === "Genie is thinking.",
      );
      return !!el && !el.disabled && !thinking;
    },
    null,
    { timeout: 240000 },
  );
  await sleep(600);
  return response;
}

async function apiCart(token) {
  const res = await apiReq("/api/cart", { token });
  assert(res.status === 200, `GET cart failed ${res.status}`);
  return res.body;
}
async function apiOrders(token) {
  const res = await apiReq("/api/orders", { token });
  assert(res.status === 200, `GET orders failed ${res.status}`);
  return res.body.orders ?? [];
}

async function waitForPreviewCard(page) {
  const card = page.locator('section[aria-label="Order confirmation"]');
  try {
    await card.waitFor({ state: "visible", timeout: 90000 });
  } catch (err) {
    const text = (await page.locator('section[aria-label="Genie chat"]').innerText().catch(() => "")).slice(0, 1800);
    throw new Error(`preview card did not appear: ${text}`);
  }
  return card;
}

async function assertCartPanelMatches(page, token) {
  const cart = await apiCart(token);
  const panel = page.locator('section[aria-label="Live cart"]');
  await panel.waitFor({ state: "visible" });
  const text = await panel.innerText();
  const articles = panel.locator("article");
  assert((await articles.count()) === cart.items.length, `cart panel items ${await articles.count()} vs API ${cart.items.length}`);
  if (cart.items.length === 0) {
    assert(text.includes("Your cart is empty"), "empty cart state not shown");
    return { cart, text };
  }
  for (const item of cart.items) {
    assert(text.includes(item.name), `cart panel missing item ${item.name}`);
    assert(text.includes(fmt(item.line_total_inr)), `cart panel missing line total ${fmt(item.line_total_inr)}`);
  }
  const qty = cart.items.reduce((s, i) => s + i.quantity, 0);
  assert(text.includes(`${qty} ${qty === 1 ? "item" : "items"}`), `cart count badge mismatch, expected ${qty}`);
  assert(text.includes(fmt(cart.total_inr)), `cart panel missing total ${fmt(cart.total_inr)}`);
  assert(text.includes(cart.restaurant?.name ?? ""), "cart panel missing restaurant name");
  return { cart, text };
}

async function latestUnconsumedSnapshot(userId) {
  const rows = await dbQuery(
    "select id, snapshot from order_confirmations where user_id = $1 and consumed_at is null order by created_at desc limit 1",
    [userId],
  );
  return rows[0] ?? null;
}

async function layoutCheck(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clipped = (el) => {
      let p = el.parentElement;
      while (p) {
        const s = getComputedStyle(p);
        if (["auto", "scroll", "hidden", "clip"].includes(s.overflowX)) return true;
        p = p.parentElement;
      }
      return false;
    };
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || s.visibility === "hidden" || s.display === "none") continue;
      if (s.position === "fixed") continue;
      if ((r.right > vw + 1 || r.left < -1) && !clipped(el)) {
        bad.push({ tag: el.tagName, cls: String(el.className).slice(0, 100), left: Math.round(r.left), right: Math.round(r.right), text: (el.textContent || "").slice(0, 50) });
      }
    }
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
    };
    const key = {
      header: rect("main header"),
      chat: rect("section[aria-label='Genie chat']"),
      cart: rect("section[aria-label='Live cart']"),
      confirm: rect("section[aria-label='Order confirmation']"),
      input: rect("input[aria-label='Message Genie']"),
      send: rect("button[aria-label='Send message']"),
    };
    const outOfView = Object.entries(key).filter(([, r]) => r && (r.right > vw + 1 || r.x < -1)).map(([k]) => k);
    let overlap = false;
    const overlapOf = (a, b) => a && b && a.x < b.right - 1 && b.x < a.right - 1 && a.y < b.bottom - 1 && b.y < a.bottom - 1;
    if (key.chat && key.cart) overlap = overlapOf(key.chat, key.cart);
    return { vw, vh, scrollW: document.documentElement.scrollWidth, bodyScrollW: document.body.scrollWidth, bad: bad.slice(0, 10), outOfView, overlap, key };
  });
}

let browser;
try {
  browser = await launchBrowser(chromium);

  await run.test("Protected redirect; signup; profile saves/reloads every field; logout; wrong password; login", async () => {
    const { context, page, issues } = await newContext(browser);
    state.contextA = context;
    state.pageA = page;
    state.issuesA = issues;
    state.emailA = uniqueEmail("phase7a");

    await page.goto(`${WEB_URL}/`, { waitUntil: "domcontentloaded" });
    await page.waitForURL((u) => new URL(u).pathname === "/login", { timeout: 20000 });
    assert(page.url().endsWith("/login"), "unauthenticated / must redirect to /login");

    await uiSignup(page, state.emailA, "Asha Release");
    const token = await cookiesToken(context);
    assert(token && /^[a-f0-9]{64}$/.test(token), "session cookie should be opaque 64-hex token");
    const rawCookie = (await context.cookies(WEB_URL)).find((c) => c.name === "twiggy_session");
    assert(rawCookie.httpOnly === true, "session cookie must be HttpOnly");

    await fillProfile(page, {
      name: "Asha Release",
      city: "Bengaluru",
      diet: "veg",
      allergens: ["peanut"],
      address: "12 Test Street, Indiranagar",
      budget: 500,
    });
    state.tokenA = token;
    const me = await apiReq("/api/me", { token });
    state.userIdA = me.body.user.id;
    assert(me.body.profile.city === "Bengaluru", "API city saved");
    assert(me.body.profile.diet === "veg", "API diet saved");
    assert(me.body.profile.allergens.includes("peanut"), "API peanut allergen saved");
    assert(me.body.profile.default_budget_inr === 500, "API budget saved");
    assert(me.body.profile.address_line === "12 Test Street, Indiranagar", "API address saved");
    assert(me.body.user.name === "Asha Release", "API name saved");

    await page.goto(`${WEB_URL}/profile`, { waitUntil: "domcontentloaded" });
    await page.locator("#profile-name").waitFor();
    assert((await page.locator("#profile-name").inputValue()) === "Asha Release", "reload name mismatch");
    assert((await page.locator("#profile-address").inputValue()) === "12 Test Street, Indiranagar", "reload address mismatch");
    assert((await page.locator("#profile-budget").inputValue()) === "500", "reload budget mismatch");
    await page.locator("#profile-city").filter({ hasText: "Bengaluru" }).waitFor({ timeout: 10000 });
    assert((await page.locator("#profile-city").innerText()).includes("Bengaluru"), "reload city mismatch");
    const vegBtn = page.locator("button[aria-pressed]").filter({ hasText: "Vegetarian" }).first();
    assert((await vegBtn.getAttribute("aria-pressed")) === "true", "reload diet Veg not selected");
    const peanutBtn = page.locator("button[aria-pressed]").filter({ hasText: /^Peanut$/ }).first();
    assert((await peanutBtn.getAttribute("aria-pressed")) === "true", "reload Peanut allergen not selected");
    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-profile-reloaded.png"), fullPage: true, caret: "initial" });

    await page.goto(`${WEB_URL}/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Twiggy Genie" }).waitFor();
    await page.getByRole("button", { name: "Log out" }).click();
    await page.waitForURL((u) => new URL(u).pathname === "/login", { timeout: 20000 });

    await page.goto(`${WEB_URL}/`, { waitUntil: "domcontentloaded" });
    await page.waitForURL((u) => new URL(u).pathname === "/login", { timeout: 20000 });

    await page.locator("#auth-email").fill(state.emailA);
    await page.locator("#auth-password").fill("WrongPassword!99");
    await page.getByRole("button", { name: "Sign in" }).click();
    const alert = page.locator('[role="alert"]:not(#__next-route-announcer__)');
    await alert.waitFor({ state: "visible", timeout: 15000 });
    const alertText = (await alert.innerText()).trim();
    assert(alertText.length > 0 && !/stack|at\s+\w+\s+\(/i.test(alertText), `wrong password error unclear: ${alertText}`);
    assert(new URL(page.url()).pathname === "/login", "wrong password stays on /login");
    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-login-error.png"), fullPage: true, caret: "initial" });

    await page.locator("#auth-password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((u) => new URL(u).pathname === "/", { timeout: 30000 });
    await page.getByRole("heading", { name: "Twiggy Genie" }).waitFor();
    const reloginToken = await cookiesToken(context);
    assert(reloginToken && reloginToken !== token, "login should issue a fresh session token");
    state.tokenA = reloginToken;
    const storage = await page.evaluate(() => ({
      local: Object.keys(localStorage),
      session: Object.keys(sessionStorage),
      doc: document.documentElement.outerHTML,
    }));
    assert(!storage.doc.includes(token), "session token leaked into page HTML");
    assert(!JSON.stringify(storage.local).includes("twiggy_session"), "session token in localStorage");
    return { email: state.emailA, url: page.url(), alertText, layout: "ok" };
  });

  await run.test("Chat streams via SSE; tool calls visible with result; live cart matches API; confirm card shows items/total/ETA/address; desktop+390px usable", async () => {
    const page = state.pageA;
    const issues = state.issuesA;
    const token = state.tokenA;

    await page.evaluate(() => {
      window.__noReloadMarker = "kept";
      window.__streamRec = [];
      const t0 = performance.now();
      const obs = new MutationObserver(() => {
        const chat = document.querySelector("section[aria-label='Genie chat']");
        if (!chat) return;
        const texts = [...chat.querySelectorAll(".whitespace-pre-wrap")].map((el) => (el.textContent || "").length);
        const total = texts.reduce((a, b) => a + b, 0);
        const busy = (chat.innerText || "").includes("Thinking") || (chat.innerText || "").includes("Genie is thinking.");
        const rec = window.__streamRec;
        if (!rec.length || rec[rec.length - 1].total !== total || rec[rec.length - 1].busy !== busy) {
          rec.push({ t: Math.round(performance.now() - t0), total, busy });
        }
      });
      obs.observe(document.body, { subtree: true, childList: true, characterData: true });
      window.__streamObs = obs;
    });

    const response = await sendChat(page, "Order one masala dosa from Chaat Hub 1");
    assert(response.status() === 200, `chat response status ${response.status()}`);
    const headers = response.headers();
    assert((headers["content-type"] ?? "").includes("text/event-stream"), `chat content-type not event-stream: ${headers["content-type"]}`);

    const streamRec = await page.evaluate(() => {
      window.__streamObs?.disconnect();
      return window.__streamRec ?? [];
    });
    const sawStreamingText = streamRec.some((r) => r.busy && r.total > 0);
    const distinctWhileBusy = new Set(streamRec.filter((r) => r.busy).map((r) => r.total)).size;
    assert(sawStreamingText && (distinctWhileBusy > 1 || streamRec.length > 2), `no streaming progress observed: ${JSON.stringify(streamRec.slice(0, 12))}`);

    const card = await waitForPreviewCard(page);
    assert((await page.evaluate(() => window.__noReloadMarker)) === "kept", "page reloaded unexpectedly; live update not proven");

    const chat = page.locator("section[aria-label='Genie chat']");
    const chatText = await chat.innerText();
    assert(chatText.includes("Chaat Hub 1"), "assistant reply missing restaurant context");

    const toolButtons = chat.locator("button").filter({ hasText: /search_restaurants|get_menu|add_to_cart|preview_order|view_cart/ });
    const toolNames = await toolButtons.allInnerTexts();
    const expectedTools = ["search_restaurants", "add_to_cart", "preview_order"];
    for (const name of expectedTools) {
      assert(toolNames.some((t) => t.includes(name)), `tool chip ${name} not visible (found: ${toolNames.join(" | ")})`);
    }
    assert(toolNames.some((t) => /\bok\b/i.test(t)), "tool chips show no completed ok status");
    const firstTool = toolButtons.first();
    await firstTool.click();
    await chat.getByText("Arguments").first().waitFor({ state: "visible", timeout: 5000 });
    const toolResultVisible = await chat.getByText("Result").first().isVisible().catch(() => false);
    const toolArgsVisible = await chat.getByText("Arguments").first().isVisible();
    const chipText = await firstTool.locator("xpath=ancestor::div[contains(@class,'w-full')][1]").innerText().catch(() => "");
    assert(toolArgsVisible, "expanded tool chip should show Arguments");
    assert(toolResultVisible || chipText.includes("{"), "expanded tool chip should show Result/output");
    await firstTool.click();

    const { cart, text: cartText } = await assertCartPanelMatches(page, token);
    assert(cart.items.length > 0, "cart should be non-empty after chat adds a dish");
    let snap;
    if (IS_LOCAL) {
      const snapRow = await latestUnconsumedSnapshot(state.userIdA);
      assert(snapRow, "no active confirmation row found in DB");
      snap = snapRow.snapshot;
    } else {
      const me = await apiReq("/api/me", { token });
      snap = {
        items: cart.items.map((i) => ({ name: i.name })),
        total_inr: cart.total_inr,
        eta_minutes: cart.eta_minutes,
        delivery_address: {
          address_line: me.body.profile.address_line,
          city: me.body.profile.city,
        },
      };
    }
    const cardText = await card.innerText();
    for (const item of snap.items) {
      assert(cardText.includes(item.name), `confirm card missing item ${item.name}`);
    }
    assert(cardText.includes(fmt(snap.total_inr)), `confirm card missing total ${fmt(snap.total_inr)}`);
    assert(cardText.includes(`${snap.eta_minutes} min ETA`), `confirm card missing ETA ${snap.eta_minutes}`);
    assert(cardText.includes(snap.delivery_address.address_line), "confirm card missing address line");
    assert(cardText.includes(snap.delivery_address.city), "confirm card missing city");
    assert(cardText.includes("Cash on delivery"), "confirm card missing payment");

    await page.setViewportSize({ width: 1440, height: 950 });
    await sleep(400);
    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-desktop-chat.png"), fullPage: true, caret: "initial" });
    const desktop = await layoutCheck(page);
    assert(desktop.scrollW <= desktop.vw + 1, `desktop horizontal overflow ${desktop.scrollW} > ${desktop.vw}`);
    assert(desktop.bad.length === 0, `desktop clipped elements: ${JSON.stringify(desktop.bad)}`);
    assert(desktop.outOfView.length === 0, `desktop key elements out of view: ${desktop.outOfView.join(",")}`);
    assert(!desktop.overlap, "desktop chat and cart panels overlap");

    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-mobile-390.png"), fullPage: true, caret: "initial" });
    const mobile = await layoutCheck(page);
    assert(mobile.scrollW <= mobile.vw + 1, `mobile horizontal overflow ${mobile.scrollW} > ${mobile.vw}: ${JSON.stringify(mobile.bad)}`);
    assert(mobile.bad.length === 0, `mobile clipped elements: ${JSON.stringify(mobile.bad)}`);
    assert(mobile.outOfView.length === 0, `mobile key elements out of view: ${mobile.outOfView.join(",")}`);
    assert(!mobile.overlap, "mobile chat and cart panels overlap");
    assert(mobile.key.send && mobile.key.send.right <= 390 && mobile.key.send.w >= 30, "mobile send button clipped/small");
    assert(mobile.key.cart && mobile.key.cart.right <= 390 + 1, "mobile cart panel clipped");

    await page.setViewportSize({ width: 1280, height: 900 });
    await sleep(300);

    state.firstCart = cart;
    state.firstPreviewSnapshot = snap;
    return {
      streamEvents: streamRec.length,
      sawStreamingText,
      distinctWhileBusy,
      tools: toolNames.map((t) => t.replace(/\s+/g, " ").trim()),
      cart: { items: cart.items.map((i) => `${i.name} x${i.quantity}`), total: cart.total_inr },
      confirmCard: { items: snap.items.length, total: snap.total_inr, eta: snap.eta_minutes, address: snap.delivery_address },
      desktop: { scrollW: desktop.scrollW, vw: desktop.vw, bad: desktop.bad.length },
      mobile: { scrollW: mobile.scrollW, vw: mobile.vw, bad: mobile.bad.length },
    };
  });

  await run.test("Refresh mid-conversation keeps session and cart (and records chat history behavior)", async () => {
    const page = state.pageA;
    const token = state.tokenA;
    const before = await apiCart(token);
    assert(before.items.length > 0, "expected cart before refresh");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Twiggy Genie" }).waitFor({ timeout: 30000 });
    assert(new URL(page.url()).pathname === "/", "refresh must keep session on /");
    const after = await assertCartPanelMatches(page, token);
    assert(after.cart.total_inr === before.total_inr && after.cart.items.length === before.items.length, "cart changed across refresh");
    const chatText = await page.locator("section[aria-label='Genie chat']").innerText();
    const previewPersisted = (await page.locator('section[aria-label="Order confirmation"]').count()) > 0;
    const historyPersisted = !chatText.includes("What are you craving?");
    state.historyPersistedAfterRefresh = historyPersisted;
    state.previewPersistedAfterRefresh = previewPersisted;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-after-refresh.png"), fullPage: true, caret: "initial" });
    return {
      sessionKept: true,
      cartKept: { items: after.cart.items.length, total: after.cart.total_inr },
      chatHistoryPersisted: historyPersisted,
      previewCardPersisted: previewPersisted,
    };
  });

  await run.test("Change creates no order; Confirm places exactly one order and cart empties", async () => {
    const page = state.pageA;
    const token = state.tokenA;
    // Messages reset on refresh, so ask again to get a fresh preview card.
    if (!(await page.locator('section[aria-label="Order confirmation"]').isVisible().catch(() => false))) {
      await sendChat(page, "Order one masala dosa from Chaat Hub 1");
    }
    const card = await waitForPreviewCard(page);
    const ordersBefore = await apiOrders(token);
    const countBefore = ordersBefore.length;

    const changeRespPromise = page.waitForResponse(
      (res) => res.url().endsWith("/api/chat") && res.request().method() === "POST",
      { timeout: 60000 },
    );
    await paceLlm();
    await card.getByRole("button", { name: "Change" }).click();
    const changeResp = await changeRespPromise;
    assert(changeResp.status() === 200, "Change turn failed");
    await page.waitForFunction(
      () => {
        const el = document.querySelector('input[aria-label="Message Genie"]');
        return !!el && !el.disabled;
      },
      null,
      { timeout: 120000 },
    );
    await sleep(1000);
    const ordersAfterChange = await apiOrders(token);
    assert(ordersAfterChange.length === countBefore, `Change must not create an order (${countBefore} -> ${ordersAfterChange.length})`);

    // Ensure card is still there for confirmation.
    const confirmCard = await waitForPreviewCard(page);
    const confirmRespPromise = page.waitForResponse(
      (res) => res.url().endsWith("/api/chat") && res.request().method() === "POST",
      { timeout: 60000 },
    );
    await paceLlm();
    await confirmCard.getByRole("button", { name: "Confirm order" }).click();
    const confirmResp = await confirmRespPromise;
    assert(confirmResp.status() === 200, `confirm chat status ${confirmResp.status()}`);
    await page.waitForFunction(
      () => {
        const el = document.querySelector('input[aria-label="Message Genie"]');
        return !!el && !el.disabled;
      },
      null,
      { timeout: 120000 },
    );
    let ordersAfter = await apiOrders(token);
    for (let i = 0; i < 20 && ordersAfter.length < countBefore + 1; i++) {
      await sleep(500);
      ordersAfter = await apiOrders(token);
    }
    assert(ordersAfter.length === countBefore + 1, `Confirm should place exactly one order (${countBefore} -> ${ordersAfter.length})`);
    if (IS_LOCAL) {
      const dbCount = await dbQuery("select count(*)::int as n from orders where user_id = $1", [state.userIdA]);
      assert(dbCount[0].n === countBefore + 1, "DB order count after confirm");
    }
    const cart = await assertCartPanelMatches(page, token);
    assert(cart.cart.items.length === 0, "cart must be empty after placing order");
    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-order-placed.png"), fullPage: true, caret: "initial" });
    state.ordersAfterConfirm = ordersAfter;
    return {
      ordersBefore: countBefore,
      ordersAfterChange: ordersAfterChange.length,
      ordersAfterConfirm: ordersAfter.length,
      newOrderId: ordersAfter[ordersAfter.length - 1].order_id,
      orderStatus: ordersAfter[ordersAfter.length - 1].status,
      cartEmpty: cart.cart.items.length === 0,
    };
  });

  await run.test("Double-click Confirm creates exactly one order", async () => {
    const token = state.tokenA;
    const before = await apiOrders(token);
    // Fresh browser context for the same user so the chat history has no prior order.
    const { context: ctxD, page, issues: issuesD } = await newContext(browser);
    state.issuesExtra = [issuesD];
    try {
      await uiLogin(page, state.emailA, PASSWORD);
      await sendChat(page, "Order one masala dosa from Chaat Hub 1");
      const card = await waitForPreviewCard(page);
      const btn = card.getByRole("button", { name: "Confirm order" });
      await btn.waitFor({ state: "visible" });
      const chatPromise = page.waitForResponse(
        (res) => res.url().endsWith("/api/chat") && res.request().method() === "POST",
        { timeout: 60000 },
      ).catch(() => null);
      await paceLlm();
      await btn.dblclick();
      await chatPromise;
      await page.waitForFunction(
        () => {
          const el = document.querySelector('input[aria-label="Message Genie"]');
          return !!el && !el.disabled;
        },
        null,
        { timeout: 120000 },
      );
      await sleep(1500);
      let after = await apiOrders(token);
      for (let i = 0; i < 20 && after.length < before.length + 1; i++) {
        await sleep(500);
        after = await apiOrders(token);
      }
      assert(after.length === before.length + 1, `double-click should place exactly one order (${before.length} -> ${after.length})`);
      if (IS_LOCAL) {
        const dbCount = await dbQuery("select count(*)::int as n from orders where user_id = $1", [state.userIdA]);
        assert(dbCount[0].n === before.length + 1, "DB order count after double-click");
      }
      const cart = await apiCart(token);
      assert(cart.items.length === 0, "cart empty after double-click order");
      return { ordersBefore: before.length, ordersAfter: after.length, newOrderId: after[after.length - 1].order_id };
    } finally {
      await ctxD.close();
    }
  });

  await run.test("Two browser contexts with different users are fully separate", async () => {
    const pageA = state.pageA;
    const tokenA = state.tokenA;
    const addA = await apiReq("/api/cart/items", { method: "POST", token: tokenA, body: { dish_id: "D0005", quantity: 1 } });
    assert(addA.status === 200, `add A cart item failed ${addA.status}`);
    const { context: ctxB, page: pageB, issues: issuesB } = await newContext(browser);
    state.ctxB = ctxB;
    state.issuesB = issuesB;
    const emailB = uniqueEmail("phase7b");
    await uiSignup(pageB, emailB, "Bina Release");
    await fillProfile(pageB, {
      name: "Bina Release", city: "Mumbai", diet: "nonveg", allergens: ["dairy"],
      address: "99 Marine Drive", budget: 800,
    });
    const tokenB = await cookiesToken(ctxB);
    assert(tokenB && tokenB !== tokenA, "context B must have its own token");
    const meB = await apiReq("/api/me", { token: tokenB });
    assert(meB.body.profile.city === "Mumbai" && meB.body.profile.diet === "nonveg", "B profile saved");
    const addB = await apiReq("/api/cart/items", { method: "POST", token: tokenB, body: { dish_id: "D0002", quantity: 2 } });
    assert(addB.status === 200, `add B cart item failed ${addB.status}`);

    await pageA.goto(`${WEB_URL}/`, { waitUntil: "domcontentloaded" });
    await pageA.getByRole("heading", { name: "Twiggy Genie" }).waitFor();
    await pageB.goto(`${WEB_URL}/`, { waitUntil: "domcontentloaded" });
    await pageB.getByRole("heading", { name: "Twiggy Genie" }).waitFor();

    const panelA = await pageA.locator('section[aria-label="Live cart"]').innerText();
    const panelB = await pageB.locator('section[aria-label="Live cart"]').innerText();
    assert(panelA.includes("Idli Sambar") && !panelA.includes("Chettinad Chicken"), "A panel must only show A cart");
    assert(panelB.includes("Chettinad Chicken") && !panelB.includes("Idli Sambar"), "B panel must only show B cart");
    const cartA = await apiCart(tokenA);
    const cartB = await apiCart(tokenB);
    assert(cartA.items.some((i) => i.dish_id === "D0005") && cartA.items.length === 1, "A cart only D0005");
    assert(cartB.items.some((i) => i.dish_id === "D0002" && i.quantity === 2) && cartB.items.length === 1, "B cart only D0002 x2");
    await pageA.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-contextA.png"), fullPage: true, caret: "initial" });
    await pageB.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-contextB.png"), fullPage: true, caret: "initial" });

    // Log out A in context A then log in B there: must see B profile/cart, never A.
    await pageA.getByRole("button", { name: "Log out" }).click();
    await pageA.waitForURL((u) => new URL(u).pathname === "/login", { timeout: 20000 });
    await uiLogin(pageA, emailB, PASSWORD);
    const panelAafter = await pageA.locator('section[aria-label="Live cart"]').innerText();
    assert(panelAafter.includes("Chettinad Chicken") && !panelAafter.includes("Idli Sambar"), "switching to B must show B cart only");
    const header = await pageA.locator("main header").first().innerText();
    assert(header.includes("Bina Release") || header.includes(emailB), "switched account header shows B");
    await ctxB.close();
    state.tokenB = tokenB;
    state.emailB = emailB;
    return {
      aCart: cartA.items.map((i) => `${i.dish_id}x${i.quantity}`),
      bCart: cartB.items.map((i) => `${i.dish_id}x${i.quantity}`),
      separatePanels: true,
      switchShowsBOnly: true,
    };
  });

  await run.test("No console errors, page errors, failed requests or 5xx during browser flows", async () => {
    const all = [state.issuesA, state.issuesB, ...(state.issuesExtra ?? [])].filter(Boolean);
    const collected = { console: [], pageErrors: [], failedRequests: [], badResponses: [] };
    for (const issues of all) {
      for (const k of Object.keys(collected)) collected[k].push(...issues[k]);
    }
    // Ignore aborted streaming fetches from intentional page navigations/reloads.
    collected.failedRequests = collected.failedRequests.filter((u) => !u.includes("ERR_ABORTED"));
    // The intentional wrong-password login returns 401, which Chromium logs as a resource error.
    const expectedLogin401 = collected.console.filter((c) => /\/login :: .*status of 401 \(Unauthorized\)/.test(c));
    collected.console = collected.console.filter((c) => !/\/login :: .*status of 401 \(Unauthorized\)/.test(c));
    assert(expectedLogin401.length === 1, `expected exactly one 401 console error from wrong password test, got ${expectedLogin401.length}`);
    assert(collected.console.length === 0, `console errors: ${JSON.stringify(collected.console.slice(0, 5))}`);
    assert(collected.pageErrors.length === 0, `page errors: ${JSON.stringify(collected.pageErrors.slice(0, 5))}`);
    assert(collected.failedRequests.length === 0, `failed requests: ${JSON.stringify(collected.failedRequests.slice(0, 5))}`);
    assert(collected.badResponses.length === 0, `5xx responses: ${JSON.stringify(collected.badResponses.slice(0, 5))}`);
    return collected;
  });

  await run.test("No LLM key, DB URL or server secret in page HTML, JS responses, network bodies or browser storage", async () => {
    const envText = isLocal ? readFileSync(path.join(ROOT, ".env"), "utf8") : "";
    const env = {};
    for (const line of envText.split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, "");
    }
    const secrets = [env.LLM_API_KEY, env.DATABASE_URL, env.POSTGRES_PASSWORD].filter(
      (s) => s && s.length >= 8 && s !== "twiggy",
    );
    assert(secrets.length > 0 || !isLocal, "expected secrets to check from local .env");
    const issues = state.issuesA;
    const page = state.pageA;
    const docHtml = await page.content();
    for (const s of secrets) assert(!docHtml.includes(s), "secret found in page HTML");
    for (const rec of issues.networkBodies) {
      for (const s of secrets) {
        if (rec.body.includes(s)) throw new Error(`secret found in network response ${rec.url}`);
      }
    }
    const scriptUrls = [...new Set(issues.networkBodies.filter((r) => r.url.includes("/_next/static/")).map((r) => r.url))];
    assert(scriptUrls.length > 0, "no JS bundle responses captured");
    const storage = await page.evaluate(() => JSON.stringify({ l: localStorage, s: sessionStorage }));
    for (const s of secrets) assert(!storage.includes(s), "secret found in browser storage");
    const sources = await page.evaluate(() => [...document.scripts].map((s) => s.src).filter(Boolean));
    assert(sources.every((u) => !u.includes("localhost:3001") && !u.includes("127.0.0.1:3001")), "API localhost URL hardcoded in script src");
    return { secretsChecked: secrets.length, htmlBytes: docHtml.length, scriptsChecked: scriptUrls.length, scriptsListed: sources.length, networkBodies: issues.networkBodies.length };
  });

  await run.test("Broken LLM key (local-only isolated server) shows clear error with Retry", async () => {
    if (!isLocal) return { skippedRemote: true };
    const port = 3111;
    const nextBin = path.join(ROOT, "apps/web/node_modules/next/dist/bin/next");
    assert(existsSync(nextBin), "next binary not found for broken-key server");
    const brokenUrl = `http://127.0.0.1:${port}`;
    const logLines = [];
    const child = spawn(process.execPath, [nextBin, "start", path.join(ROOT, "apps/web"), "-H", "127.0.0.1", "-p", String(port)], {
      cwd: path.join(ROOT, "apps/web"),
      env: { ...process.env, LLM_API_KEY: "", API_URL: API_URL, COOKIE_SECURE: "false", NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    state.brokenChild = child;
    child.stdout.on("data", (d) => logLines.push(String(d).slice(0, 300)));
    child.stderr.on("data", (d) => logLines.push(String(d).slice(0, 300)));
    try {
      let ready = false;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${brokenUrl}/login`);
          if (r.status < 500) { ready = true; break; }
        } catch {}
        await sleep(500);
      }
      assert(ready, `broken-key server did not start: ${logLines.join(" ").slice(0, 500)}`);
      const { context, page, issues } = await newContext(browser);
      state.brokenContext = context;
      const email = uniqueEmail("phase7broken");
      await page.goto(`${brokenUrl}/login`, { waitUntil: "domcontentloaded" });
      await page.goto(`${brokenUrl}/signup`, { waitUntil: "domcontentloaded" });
      await page.locator("#auth-name").fill("Broken Key");
      await page.locator("#auth-email").fill(email);
      await page.locator("#auth-password").fill(PASSWORD);
      await page.getByRole("button", { name: "Create account" }).click();
      await page.waitForURL((u) => new URL(u).pathname === "/profile", { timeout: 30000 });
      await fillProfile(page, {
        name: "Broken Key", city: "Bengaluru", diet: "veg", allergens: [], address: "1 Broken Road", budget: 500,
      });
      const respPromise = page.waitForResponse(
        (res) => res.url().endsWith("/api/chat") && res.request().method() === "POST",
        { timeout: 30000 },
      );
      await page.getByLabel("Message Genie").fill("Hello");
      await page.getByLabel("Send message").click();
      const resp = await respPromise;
      const alert = page.locator('[role="alert"]:not(#__next-route-announcer__)').filter({ hasText: /\S/ });
      await alert.waitFor({ state: "visible", timeout: 15000 });
      const alertText = (await alert.innerText()).trim();
      const retry = page.getByRole("button", { name: "Retry" });
      assert(await retry.isVisible(), "Retry button not visible on broken LLM error");
      assert(alertText.length > 5, "error alert text empty");
      assert(!/stack|at\s+\w+\s+\(|sk-|AIza/i.test(alertText), "error alert leaked technical/secret details");
      await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase7-broken-llm.png"), fullPage: true, caret: "initial" });
      const retryRespPromise = page.waitForResponse(
        (res) => res.url().endsWith("/api/chat") && res.request().method() === "POST",
        { timeout: 30000 },
      ).catch(() => null);
      await retry.click();
      const retryResp = await retryRespPromise;
      await alert.waitFor({ state: "visible", timeout: 15000 });
      await context.close();
      return {
        brokenServerStatus: resp.status(),
        alertText: alertText.slice(0, 300),
        retryVisible: true,
        retryStatus: retryResp?.status() ?? null,
        consoleErrors: issues.console.length,
      };
    } finally {
      try { child.kill(); } catch {}
      try { execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
      state.brokenChild = null;
    }
  });
} finally {
  if (state.brokenChild) {
    try { execFileSync("taskkill", ["/pid", String(state.brokenChild.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  }
  try { await state.ctxB?.close(); } catch {}
  try { await state.brokenContext?.close(); } catch {}
  try { await browser?.close(); } catch {}
}

const ok = run.finish();
await closePool();
process.exit(ok ? 0 : 1);
