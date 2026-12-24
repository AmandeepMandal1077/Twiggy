import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
  type Router as RouterType,
} from "express";
import { buildErrorEnvelope } from "@twiggy/shared";
import { env } from "../env.js";
import { requireAuth } from "../middleware/auth.js";
import { createMcpServer } from "./server.js";

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 120;

interface RateEntry {
  count: number;
  resetAt: number;
}

const tokenBuckets = new Map<string, RateEntry>();

const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of tokenBuckets.entries()) {
    if (entry.resetAt <= now) {
      tokenBuckets.delete(key);
    }
  }
}, RATE_LIMIT_WINDOW_MS);
sweepTimer.unref();

function parseAllowedOrigins(): string[] {
  return env.ALLOWED_ORIGINS
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function validateOrigin(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (!origin) {
    next();
    return;
  }

  const allowed = parseAllowedOrigins();
  if (
    allowed.length === 0 ||
    allowed.includes("*") ||
    allowed.includes(origin)
  ) {
    next();
    return;
  }

  res
    .status(403)
    .json(
      buildErrorEnvelope(
        "VALIDATION_ERROR",
        "Origin is not allowed.",
        "Use an allowed Origin header or omit it for non-browser MCP clients.",
      ),
    );
}

function enforceMcpRateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const key = req.tokenId ?? req.user!.id;
  const now = Date.now();
  const existing = tokenBuckets.get(key);

  if (!existing || existing.resetAt <= now) {
    tokenBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    next();
    return;
  }

  if (existing.count >= RATE_LIMIT_MAX) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((existing.resetAt - now) / 1000),
    );
    res.setHeader("Retry-After", String(retryAfterSec));
    res
      .status(429)
      .json(
        buildErrorEnvelope(
          "RATE_LIMITED",
          "Too many MCP requests for this token.",
          `Retry after ${retryAfterSec} seconds.`,
        ),
      );
    return;
  }

  existing.count += 1;
  next();
}

export const mcpRouter: RouterType = Router();

mcpRouter.use(validateOrigin);

/**
 * @desc Handle stateless Streamable HTTP MCP requests authenticated per user
 * @input POST /mcp JSON-RPC payload with Authorization: Bearer <token>
 * @response 200 JSON-RPC/SSE response stream, 401 before JSON-RPC on bad auth, 429 on rate limit
 */
mcpRouter.post(
  "/",
  requireAuth,
  enforceMcpRateLimit,
  async (req: Request, res: Response) => {
    const server = createMcpServer({
      userId: req.user!.id,
      profile: req.profile!,
    });

    const transport = new StreamableHTTPServerTransport();

    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("MCP transport error:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  },
);

/**
 * @desc Reject standalone SSE stream openings because MCP server runs statelessly
 * @input GET /mcp
 * @response 405 Method Not Allowed
 */
mcpRouter.get("/", (_req: Request, res: Response) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
});

/**
 * @desc Reject session teardown requests because MCP server runs statelessly
 * @input DELETE /mcp
 * @response 405 Method Not Allowed
 */
mcpRouter.delete("/", (_req: Request, res: Response) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
});
