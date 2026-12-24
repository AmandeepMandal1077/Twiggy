import express, { type Express } from "express";
import { AppError } from "@twiggy/shared";
import { checkDbHealth } from "./db/index.js";
import { env } from "./env.js";
import { mcpRouter } from "./mcp/mcp.routes.js";
import { errorHandler } from "./middleware/error-handler.js";
import { authRouter, evalRouter, meRouter } from "./routes/auth.routes.js";
import { cartRouter } from "./routes/cart.routes.js";
import { catalogRouter } from "./routes/catalog.routes.js";
import { orderRouter } from "./routes/order.routes.js";

const OPENAPI_SPEC = {
  openapi: "3.0.3",
  info: { title: "Twiggy Commerce API", version: "1.0.0" },
  paths: {
    "/healthz": { get: { summary: "Database health check" } },
    "/api/auth/signup": { post: { summary: "Create user account" } },
    "/api/auth/login": {
      post: { summary: "Authenticate and issue session token" },
    },
    "/api/auth/logout": { post: { summary: "Revoke current session token" } },
    "/api/me": { get: { summary: "Get authenticated user and profile" } },
    "/api/me/profile": {
      put: { summary: "Update user profile and guardrails" },
    },
    "/api/me/mcp-token": {
      post: { summary: "Mint a personal MCP bearer token" },
    },
    "/api/eval/token": {
      post: { summary: "Create temporary eval user and token" },
    },
    "/api/restaurants": {
      get: { summary: "Search city restaurants and dishes" },
    },
    "/api/restaurants/{id}": { get: { summary: "Get restaurant details" } },
    "/api/restaurants/{id}/menu": {
      get: { summary: "Get guardrail-filtered menu" },
    },
    "/api/cart": {
      get: { summary: "View live cart" },
      delete: { summary: "Clear cart" },
    },
    "/api/cart/items": { post: { summary: "Add or update cart item" } },
    "/api/cart/items/{dishId}": { delete: { summary: "Remove cart item" } },
    "/api/orders/preview": {
      post: { summary: "Validate cart and issue confirmation preview" },
    },
    "/api/orders": {
      post: { summary: "Place order from valid confirmation id" },
      get: { summary: "List recent user orders" },
    },
    "/api/orders/{id}": {
      get: { summary: "Track and lazily advance an order" },
    },
    "/api/orders/{id}/cancel": {
      post: { summary: "Cancel order while PLACED or ACCEPTED" },
    },
    "/mcp": {
      post: { summary: "Stateless Streamable HTTP MCP endpoint" },
    },
  },
};

/**
 * @desc Constructs and configures the Express application with CORS, health, OpenAPI, REST routes, MCP endpoint, and error handling.
 * @input None.
 * @response Configured Express application instance.
 */
export function createApp(): Express {
  const app = express();
  const allowedOrigins = env.ALLOWED_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (
      origin &&
      (allowedOrigins.includes("*") || allowedOrigins.includes(origin))
    ) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET,POST,PUT,DELETE,OPTIONS",
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,Accept,MCP-Protocol-Version",
    );
    res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate");
    if (req.method === "OPTIONS") {
      res.status(204).send();
      return;
    }
    next();
  });

  app.use(express.json({ limit: "1mb" }));

  app.get("/healthz", async (_req, res) => {
    const healthy = await checkDbHealth();
    res.status(healthy ? 200 : 503).json({ ok: healthy });
  });

  app.get("/openapi.json", (_req, res) => {
    res.status(200).json(OPENAPI_SPEC);
  });

  app.use("/api/auth", authRouter);
  app.use("/api/me", meRouter);
  app.use("/api/eval", evalRouter);
  app.use("/api/restaurants", catalogRouter);
  app.use("/api/cart", cartRouter);
  app.use("/api/orders", orderRouter);
  app.use("/mcp", mcpRouter);

  app.use((_req, _res, next) => {
    next(
      new AppError("NOT_FOUND", "Requested route was not found.", {
        hint: "Inspect GET /openapi.json for available endpoints.",
      }),
    );
  });

  app.use(errorHandler);
  return app;
}
