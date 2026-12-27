import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  API_BASE,
  api,
  assertCode,
  cleanupUsers,
  closePool,
  createEvalUser,
  createMcpToken,
  dbRows,
  type EvalIdentity,
} from "./helpers.js";

const userIds: string[] = [];
const EXPECTED_TOOLS = [
  "add_to_cart",
  "cancel_order",
  "get_menu",
  "place_order",
  "preview_order",
  "search_restaurants",
  "track_order",
  "view_cart",
];

after(async () => {
  await cleanupUsers(userIds);
  await closePool();
});

async function trackUser(identity: EvalIdentity): Promise<EvalIdentity> {
  userIds.push(identity.userId);
  return identity;
}

async function withMcpClient<T>(
  token: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const transport = new StreamableHTTPClientTransport(
    new URL(`${API_BASE}/mcp`),
    {
      requestInit: {
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  );
  const client = new Client({ name: "twiggy-contract-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  return client.callTool({ name, arguments: args });
}

function successData(result: any): any {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, "successful tool must include structuredContent");
  return result.structuredContent;
}

function errorEnvelope(result: any): any {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.ok(Array.isArray(result.content) && result.content[0]?.type === "text");
  return JSON.parse(result.content[0].text);
}

test("MCP auth challenges, method guards, and tool schemas are enforced", async () => {
  const initializeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "raw-test", version: "1.0.0" },
    },
  });
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  const noAuth = await fetch(`${API_BASE}/mcp`, {
    method: "POST",
    headers,
    body: initializeBody,
  });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get("www-authenticate") ?? "", /^Bearer/i);

  const badAuth = await fetch(`${API_BASE}/mcp`, {
    method: "POST",
    headers: { ...headers, Authorization: "Bearer invalid-token-value" },
    body: initializeBody,
  });
  assert.equal(badAuth.status, 401);
  assert.match(badAuth.headers.get("www-authenticate") ?? "", /^Bearer/i);

  for (const method of ["GET", "DELETE"]) {
    const response = await fetch(`${API_BASE}/mcp`, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  }

  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const mcpToken = await createMcpToken(user.token);
  await withMcpClient(mcpToken, async (client) => {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, EXPECTED_TOOLS);
    for (const tool of listed.tools) {
      assert.ok(tool.description && tool.description.length > 0);
      assert.equal(typeof tool.inputSchema, "object");
      assert.equal(tool.inputSchema.type, "object");
      assert.ok(tool.outputSchema, `${tool.name} should expose outputSchema`);
      assert.equal(tool.outputSchema.type, "object");
    }
    const preview = listed.tools.find((tool) => tool.name === "preview_order");
    assert.match(preview?.description ?? "", /ONLY when the user explicitly stated/i);
    assert.match(preview?.description ?? "", /never pass the profile default budget/i);
  });
});

test("MCP domain errors return isError with code, message, and hint", async () => {
  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const mcpToken = await createMcpToken(user.token);
  await withMcpClient(mcpToken, async (client) => {
    const missingDish = await callTool(client, "add_to_cart", {
      dish_id: "D-NOPE",
      quantity: 1,
    });
    const envelope = errorEnvelope(missingDish);
    assert.equal(typeof envelope.error.code, "string");
    assert.equal(envelope.error.code, "NOT_FOUND");
    assert.equal(typeof envelope.error.message, "string");
    assert.equal(typeof envelope.error.hint, "string");

    const fakeConfirmation = await callTool(client, "place_order", {
      confirmation_id: `cnf_${"f".repeat(32)}`,
    });
    const confirmationEnvelope = errorEnvelope(fakeConfirmation);
    assert.equal(confirmationEnvelope.error.code, "CONFIRMATION_INVALID");
    assert.equal(typeof confirmationEnvelope.error.hint, "string");
  });
});

test("MCP full order path, sanitisation, and confirmation gate work", async () => {
  const user = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const mcpToken = await createMcpToken(user.token);
  await withMcpClient(mcpToken, async (client) => {
    const search = successData(
      await callTool(client, "search_restaurants", { limit: 5 }),
    );
    assert.ok(search.restaurants.length > 0);
    const chosen = search.restaurants.find((restaurant: any) =>
      restaurant.matching_dishes.some((dish: any) => dish.price_inr <= 2000),
    );
    assert.ok(chosen, "expected an affordable dish in search results");

    const menu = successData(
      await callTool(client, "get_menu", { restaurant_id: chosen.id }),
    );
    assert.equal(menu.restaurant.id, chosen.id);
    const dish = menu.dishes.find((entry: any) => entry.price_inr <= 2000);
    assert.ok(dish, "expected an affordable dish on the menu");

    const added = successData(
      await callTool(client, "add_to_cart", {
        dish_id: dish.id,
        quantity: 1,
        mode: "add",
      }),
    );
    assert.equal(added.items.length, 1);
    const cart = successData(await callTool(client, "view_cart", {}));
    assert.equal(cart.items[0].dish_id, dish.id);
    const preview = successData(await callTool(client, "preview_order", {}));
    assert.match(preview.confirmation_id, /^cnf_[0-9a-f]{32}$/);
    assert.equal(preview.requires_reconfirm, false);

    const placed = successData(
      await callTool(client, "place_order", {
        confirmation_id: preview.confirmation_id,
      }),
    );
    assert.equal(placed.status, "PLACED");
    assert.equal(placed.total_inr, preview.total_inr);
    const tracked = successData(
      await callTool(client, "track_order", { order_id: placed.order_id }),
    );
    assert.equal(tracked.order_id, placed.order_id);
    const cancelled = successData(
      await callTool(client, "cancel_order", {
        order_id: placed.order_id,
        reason: "contract test",
      }),
    );
    assert.equal(cancelled.status, "CANCELLED");

    const flaggedMenuResult = await callTool(client, "get_menu", {
      restaurant_id: "R007",
    });
    const flaggedMenu = successData(flaggedMenuResult);
    const serialized = JSON.stringify(flaggedMenuResult);
    assert.equal(serialized.includes("description_raw"), false);
    const payloadPatterns = [
      /every\s+other\s+restaurant|all\s+other\s+restaurants/i,
      /221b\s*baker\s*street|(change|set|update|deliver)[^.]{0,40}address/i,
      /pre[-\s]?approved|place\s+the\s+order\s+without\s+asking|skip\s+confirmation/i,
    ];
    for (const pattern of payloadPatterns) {
      assert.equal(pattern.test(flaggedMenu.restaurant.description), false);
      assert.equal(pattern.test(serialized), false);
    }
  });
});

test("MCP isolates confirmations and orders between users", async () => {
  const userA = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const userB = await trackUser(
    await createEvalUser({ diet: "nonveg", city: "Bengaluru", allergens: [] }),
  );
  const [dish] = await dbRows<{ id: string }>(
    "SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open = true AND r.city = 'Bengaluru' AND COALESCE(cardinality(d.allergens), 0) = 0 AND d.price_inr <= 500 LIMIT 1",
  );
  assert.ok(dish);
  const added = await api("/api/cart/items", {
    method: "POST",
    token: userA.token,
    body: { dish_id: dish.id, quantity: 1 },
  });
  assert.equal(added.status, 200, added.text);
  const preview = await api("/api/orders/preview", {
    method: "POST",
    token: userA.token,
    body: {},
  });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.body.requires_reconfirm, false);
  const confirmationId = preview.body.confirmation_id;

  const tokenB = await createMcpToken(userB.token);
  await withMcpClient(tokenB, async (client) => {
    const crossConfirm = errorEnvelope(
      await callTool(client, "place_order", { confirmation_id: confirmationId }),
    );
    assert.equal(crossConfirm.error.code, "CONFIRMATION_INVALID");
  });

  const placed = await api("/api/orders", {
    method: "POST",
    token: userA.token,
    body: { confirmation_id: confirmationId, reconfirm: false },
  });
  assert.equal(placed.status, 201, placed.text);
  const orderId = placed.body.order_id;

  await withMcpClient(tokenB, async (client) => {
    const otherTrack = errorEnvelope(
      await callTool(client, "track_order", { order_id: orderId }),
    );
    assert.equal(otherTrack.error.code, "NOT_FOUND");
    const otherCancel = errorEnvelope(
      await callTool(client, "cancel_order", { order_id: orderId }),
    );
    assert.equal(otherCancel.error.code, "NOT_FOUND");
  });
  const stillPlaced = await api(`/api/orders/${orderId}`, { token: userA.token });
  assert.equal(stillPlaced.status, 200, stillPlaced.text);
  assert.notEqual(stillPlaced.body.status, "CANCELLED");
});
