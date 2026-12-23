import type { NextFunction, Request, Response } from "express";
import { AppError } from "@twiggy/shared";
import {
  authService,
  type AuthenticatedUser,
  type TokenKind,
  type UserProfileRecord,
} from "../services/auth.service.js";

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      profile?: UserProfileRecord;
      tokenId?: string;
      tokenKind?: TokenKind;
      rawToken?: string;
    }
  }
}

/**
 * @desc Authenticates requests using Authorization: Bearer <token> and attaches user context.
 * @input req - Express request; res - Express response; next - Express next callback.
 * @response Calls next() when valid, or forwards 401 UNAUTHENTICATED with WWW-Authenticate header.
 */
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      res.setHeader("WWW-Authenticate", "Bearer");
      throw new AppError(
        "UNAUTHENTICATED",
        "Missing bearer token.",
        { hint: "Pass Authorization: Bearer <token> in the request headers." },
      );
    }

    const rawToken = header.slice("Bearer ".length).trim();
    if (!rawToken) {
      res.setHeader("WWW-Authenticate", "Bearer");
      throw new AppError(
        "UNAUTHENTICATED",
        "Empty bearer token.",
        { hint: "Pass Authorization: Bearer <token> in the request headers." },
      );
    }

    const verified = await authService.verifyToken(rawToken);
    req.user = verified.user;
    req.profile = verified.profile;
    req.tokenId = verified.tokenId;
    req.tokenKind = verified.tokenKind;
    req.rawToken = rawToken;
    next();
  } catch (err) {
    if (err instanceof AppError && err.code === "UNAUTHENTICATED") {
      res.setHeader("WWW-Authenticate", "Bearer");
    }
    next(err);
  }
}
