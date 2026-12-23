import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError } from "@twiggy/shared";

/**
 * @desc Converts AppError, ZodError, malformed JSON, and unexpected errors into the standard error envelope.
 * @input err - Thrown error; _req - Express request; res - Express response; _next - Express next callback.
 * @response Sends JSON error payload without exposing stack traces.
 */
export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(err.toEnvelope());
    return;
  }

  if (err instanceof ZodError) {
    const validationErr = new AppError(
      "VALIDATION_ERROR",
      "Request validation failed.",
      { hint: "Check the request fields and retry.", details: { issues: err.issues } },
    );
    res.status(validationErr.statusCode).json(validationErr.toEnvelope());
    return;
  }

  if (err instanceof SyntaxError && "body" in err) {
    const parseErr = new AppError(
      "VALIDATION_ERROR",
      "Malformed JSON request body.",
      { hint: "Ensure Content-Type is application/json with valid JSON." },
    );
    res.status(parseErr.statusCode).json(parseErr.toEnvelope());
    return;
  }

  console.error("Unhandled API error:", err);
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred.",
      hint: "Retry the request or contact support if the problem persists.",
      details: {},
    },
  });
}
