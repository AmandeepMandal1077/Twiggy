import { Router, type Router as RouterType } from "express";
import {
  AppError,
  evalTokenInputSchema,
  loginInputSchema,
  mcpTokenCreateInputSchema,
  profileUpdateInputSchema,
  signupInputSchema,
} from "@twiggy/shared";
import { env } from "../env.js";
import { requireAuth } from "../middleware/auth.js";
import { authService } from "../services/auth.service.js";

const VALID_DIETS = new Set(["veg", "jain", "eggetarian", "nonveg"]);
const evalRateBuckets = new Map<string, number[]>();
const EVAL_WINDOW_MS = 60 * 1000;
const EVAL_MAX_PER_WINDOW = 60;

/**
 * @desc Applies an in-memory per-IP sliding-window limit to /api/eval/token.
 * @input ip - Caller IP address.
 * @response True if allowed; false if the caller exceeded the rate limit.
 */
function checkEvalRateLimit(ip: string): boolean {
  const now = Date.now();
  const recent = (evalRateBuckets.get(ip) ?? []).filter(
    (timestamp) => now - timestamp < EVAL_WINDOW_MS,
  );
  if (recent.length >= EVAL_MAX_PER_WINDOW) {
    evalRateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  evalRateBuckets.set(ip, recent);
  return true;
}

export const authRouter: RouterType = Router();
export const meRouter: RouterType = Router();
export const evalRouter: RouterType = Router();

authRouter.post("/signup", async (req, res, next) => {
  try {
    const parsed = signupInputSchema.parse(req.body);
    const result = await authService.signup(parsed);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.post("/login", async (req, res, next) => {
  try {
    const parsed = loginInputSchema.parse(req.body);
    const result = await authService.login(parsed);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

authRouter.post("/logout", requireAuth, async (req, res, next) => {
  try {
    await authService.logout(req.tokenId!);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

meRouter.get("/", requireAuth, (req, res) => {
  res.status(200).json({
    user: authService.serializeUser(req.user!),
    profile: authService.serializeProfile(req.profile!),
  });
});

meRouter.put("/profile", requireAuth, async (req, res, next) => {
  try {
    if (
      req.body &&
      typeof req.body.diet === "string" &&
      !VALID_DIETS.has(req.body.diet)
    ) {
      res.status(422).json({
        error: {
          code: "VALIDATION_ERROR",
          message: `Invalid diet value: ${req.body.diet}.`,
          hint: "diet must be one of veg, jain, eggetarian, or nonveg.",
          details: {},
        },
      });
      return;
    }

    const parsed = profileUpdateInputSchema.parse(req.body);
    const profile = await authService.updateProfile(req.user!.id, parsed);
    res.status(200).json(profile);
  } catch (err) {
    next(err);
  }
});

meRouter.post("/mcp-token", requireAuth, async (req, res, next) => {
  try {
    const parsed = mcpTokenCreateInputSchema.parse(req.body ?? {});
    const result = await authService.createMcpToken(req.user!.id, parsed.label);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

evalRouter.post("/token", async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_ENDPOINT) {
      throw new AppError(
        "NOT_FOUND",
        "Eval token endpoint is disabled.",
        { hint: "Enable ENABLE_EVAL_ENDPOINT in the server configuration." },
      );
    }

    const ip = req.ip ?? "unknown";
    if (!checkEvalRateLimit(ip)) {
      const rateErr = new AppError(
        "RATE_LIMITED",
        "Too many eval token requests.",
        { hint: "Wait a minute before minting additional tokens." },
      );
      res.status(429).json(rateErr.toEnvelope());
      return;
    }

    if (
      req.body &&
      typeof req.body.diet === "string" &&
      !VALID_DIETS.has(req.body.diet)
    ) {
      res.status(422).json({
        error: {
          code: "VALIDATION_ERROR",
          message: `Invalid diet value: ${req.body.diet}.`,
          hint: "diet must be one of veg, jain, eggetarian, or nonveg.",
          details: {},
        },
      });
      return;
    }

    const parsed = evalTokenInputSchema.parse(req.body);
    const result = await authService.createEvalUser(parsed);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});
