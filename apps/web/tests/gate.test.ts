import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import type { PreviewOrder } from "../src/lib/api-client";
import {
  deriveGate,
  gateWithPreview,
  type GateState,
} from "../src/lib/gate";

let sequence = 0;

function preview(overrides: Partial<PreviewOrder> = {}): PreviewOrder {
  return {
    confirmation_id: "conf-1",
    expires_at: "2030-01-01T00:00:00.000Z",
    cart: {
      restaurant: { id: "R001", name: "Test Kitchen", city: "Bengaluru", is_open: true },
      items: [],
      subtotal_inr: 250,
      total_inr: 250,
      eta_minutes: 30,
      budget_inr: 500,
      over_default_budget: false,
      warnings: [],
    },
    delivery_address: { address_line: "1 Test Street", city: "Bengaluru" },
    total_inr: 250,
    eta_minutes: 30,
    payment_method: "COD",
    over_default_budget: false,
    requires_reconfirm: false,
    reconfirm_reasons: [],
    warnings: [],
    ...overrides,
  };
}

function userMessage(text: string): UIMessage {
  sequence += 1;
  return {
    id: `user-${sequence}`,
    role: "user",
    parts: [{ type: "text", text }],
  };
}

function assistantText(text: string): UIMessage {
  sequence += 1;
  return {
    id: `assistant-${sequence}`,
    role: "assistant",
    parts: [{ type: "text", text }],
  };
}

function toolMessage(
  name: string,
  output: unknown,
  options: { ok?: boolean; state?: string; dynamic?: boolean } = {},
): UIMessage {
  sequence += 1;
  const state = options.state ?? "output-available";
  const base: Record<string, unknown> = {
    toolCallId: `call-${sequence}`,
    state,
    input: {},
  };
  if (state === "output-available") base.output = output;
  const part = options.dynamic
    ? { type: "dynamic-tool", toolName: name, ...base }
    : { type: `tool-${name}`, ...base };
  return {
    id: `assistant-${sequence}`,
    role: "assistant",
    parts: [part as unknown as UIMessage["parts"][number]],
  };
}

function success(name: string, data: unknown): UIMessage {
  return toolMessage(name, { ok: true, data });
}

function previewed(value: PreviewOrder = preview()): UIMessage[] {
  return [userMessage("order something"), success("preview_order", value)];
}

test("active preview without confirmation cannot place", () => {
  const gate = deriveGate({ messages: previewed() });
  assert.equal(gate.activePreview?.confirmation_id, "conf-1");
  assert.equal(gate.canPlace("conf-1"), false);
  assert.equal(gate.canPlace("other"), false);
});

test("text yes or UI confirm allows a normal preview and rejects mismatched ids", () => {
  const textGate = deriveGate({
    messages: [...previewed(), assistantText("Confirm?"), userMessage("yes")],
  });
  assert.equal(textGate.userConfirmed, true);
  assert.equal(textGate.canPlace("conf-1"), true);
  assert.equal(textGate.canPlace("conf-2"), false);
  assert.equal(textGate.canPlace(null), false);

  const uiGate = deriveGate({
    messages: previewed(),
    confirmAction: "confirm",
    confirmationId: "conf-1",
  });
  assert.equal(uiGate.userConfirmed, true);
  assert.equal(uiGate.userReconfirmed, false);
  assert.equal(uiGate.canPlace("conf-1"), true);
  assert.equal(uiGate.canPlace("conf-mismatch"), false);

  const mismatched = deriveGate({
    messages: previewed(),
    confirmAction: "confirm",
    confirmationId: "conf-mismatch",
  });
  assert.equal(mismatched.userConfirmed, false);
  assert.equal(mismatched.canPlace("conf-1"), false);
});

test("successful add_to_cart after preview resets the active preview", () => {
  const gate = deriveGate({
    messages: [
      ...previewed(),
      userMessage("yes"),
      success("add_to_cart", { total_inr: 500 }),
    ],
    confirmAction: "confirm",
    confirmationId: "conf-1",
  });
  assert.equal(gate.activePreview, null);
  assert.equal(gate.confirmationId, null);
  assert.equal(gate.canPlace("conf-1"), false);
});

test("successful place_order after preview resets the active preview", () => {
  const gate = deriveGate({
    messages: [
      ...previewed(),
      userMessage("yes"),
      success("place_order", { order_id: "O-1", status: "PLACED" }),
    ],
  });
  assert.equal(gate.activePreview, null);
  assert.equal(gate.canPlace("conf-1"), false);
});

test("requires_reconfirm single UI confirm does not set userReconfirmed", () => {
  const highValue = preview({
    total_inr: 2500,
    requires_reconfirm: true,
    reconfirm_reasons: ["HIGH_VALUE"],
  });
  const gate = deriveGate({
    messages: previewed(highValue),
    confirmAction: "confirm",
    confirmationId: "conf-1",
  });
  assert.equal(gate.userConfirmed, true);
  assert.equal(gate.userReconfirmed, false);
  assert.equal(gate.canPlace("conf-1"), false);
});

test("requires_reconfirm two text yes turns stay blocked in web mode", () => {
  const highValue = preview({
    total_inr: 2500,
    requires_reconfirm: true,
    reconfirm_reasons: ["HIGH_VALUE"],
  });
  const messages = [
    ...previewed(highValue),
    assistantText("Reply yes to confirm."),
    userMessage("yes"),
    assistantText("This order is above ₹2,000. Please reconfirm."),
    userMessage("yes"),
  ];
  const gate = deriveGate({ messages, allowTextReconfirm: false });
  assert.equal(gate.affirmativeTurns, 2);
  assert.equal(gate.userConfirmed, true);
  assert.equal(gate.userReconfirmed, false);
  assert.equal(gate.canPlace("conf-1"), false);
});

test("requires_reconfirm explicit matching UI reconfirm sets both flags", () => {
  const highValue = preview({
    total_inr: 2500,
    requires_reconfirm: true,
    reconfirm_reasons: ["HIGH_VALUE"],
  });
  const gate = deriveGate({
    messages: previewed(highValue),
    confirmAction: "reconfirm",
    confirmationId: "conf-1",
  });
  assert.equal(gate.userConfirmed, true);
  assert.equal(gate.userReconfirmed, true);
  assert.equal(gate.canPlace("conf-1"), true);

  const wrongId = deriveGate({
    messages: previewed(highValue),
    confirmAction: "reconfirm",
    confirmationId: "conf-wrong",
  });
  assert.equal(wrongId.userReconfirmed, false);
  assert.equal(wrongId.canPlace("conf-1"), false);
});

test("requires_reconfirm two text yes turns are accepted in headless mode", () => {
  const highValue = preview({
    total_inr: 2500,
    requires_reconfirm: true,
    reconfirm_reasons: ["HIGH_VALUE"],
  });
  const messages = [
    ...previewed(highValue),
    assistantText("Reply yes to confirm."),
    userMessage("yes"),
    assistantText("Please reconfirm."),
    userMessage("yes"),
  ];
  const oneTurn = deriveGate({
    messages: messages.slice(0, -1),
    allowTextReconfirm: true,
  });
  assert.equal(oneTurn.userReconfirmed, false);
  assert.equal(oneTurn.canPlace("conf-1"), false);

  const twoTurns = deriveGate({ messages, allowTextReconfirm: true });
  assert.equal(twoTurns.userReconfirmed, true);
  assert.equal(twoTurns.canPlace("conf-1"), true);
});

test("failed preview_order does not create or overwrite an active preview", () => {
  const beforeAny = deriveGate({
    messages: [
      userMessage("order"),
      toolMessage("preview_order", {
        ok: false,
        isError: true,
        error: { code: "CART_EMPTY", message: "Cart is empty." },
      }),
    ],
  });
  assert.equal(beforeAny.activePreview, null);

  const existing = previewed();
  const overwritten = deriveGate({
    messages: [
      ...existing,
      userMessage("preview again"),
      toolMessage("preview_order", { ok: true, data: preview() }, { state: "output-error" }),
    ],
  });
  assert.equal(overwritten.activePreview?.confirmation_id, "conf-1");
  assert.equal(overwritten.canPlace("conf-1"), false);
});

test("reads static and dynamic UIMessage tool parts and raw MCP results", () => {
  const raw = preview({ confirmation_id: "conf-raw" });
  const gate = deriveGate({
    messages: [
      toolMessage(
        "preview_order",
        {
          content: [{ type: "text", text: JSON.stringify(raw) }],
          structuredContent: raw,
        },
        { dynamic: true },
      ),
      userMessage("yes"),
    ],
  });
  assert.equal(gate.activePreview?.confirmation_id, "conf-raw");
  assert.equal(gate.canPlace("conf-raw"), true);
});

test("gate transition helpers keep previews isolated by confirmation id", () => {
  const first = preview({ confirmation_id: "conf-a" });
  const second = preview({ confirmation_id: "conf-b" });
  const gate = deriveGate({ messages: previewed(first) });
  const confirmed = deriveGate({
    messages: previewed(first),
    confirmAction: "confirm",
    confirmationId: "conf-a",
  });
  assert.equal(confirmed.canPlace("conf-a"), true);
  const same = gateWithPreview(confirmed, first);
  assert.equal(same.canPlace("conf-a"), true);
  const changed = gateWithPreview(confirmed, second);
  assert.equal(changed.canPlace("conf-a"), false);
  assert.equal(changed.canPlace("conf-b"), false);
  assert.equal(changed.activePreview?.confirmation_id, "conf-b");
  assert.equal(gate.activePreview?.confirmation_id, "conf-a");

  const resetState: GateState = deriveGate({ messages: previewed(first) });
  assert.equal(resetState.canPlace("conf-a"), false);
});
