export const ERROR_CODES = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  NOT_FOUND: "NOT_FOUND",
  EMAIL_TAKEN: "EMAIL_TAKEN",
  PROFILE_INCOMPLETE: "PROFILE_INCOMPLETE",
  ALLERGEN_CONFLICT: "ALLERGEN_CONFLICT",
  DIET_CONFLICT: "DIET_CONFLICT",
  RESTAURANT_CLOSED: "RESTAURANT_CLOSED",
  CART_RESTAURANT_MISMATCH: "CART_RESTAURANT_MISMATCH",
  CART_EMPTY: "CART_EMPTY",
  CONFIRMATION_INVALID: "CONFIRMATION_INVALID",
  CONFIRMATION_EXPIRED: "CONFIRMATION_EXPIRED",
  CONFIRMATION_STALE: "CONFIRMATION_STALE",
  RECONFIRM_REQUIRED: "RECONFIRM_REQUIRED",
  NEEDS_USER_CONFIRMATION: "NEEDS_USER_CONFIRMATION",
  CANCEL_NOT_ALLOWED: "CANCEL_NOT_ALLOWED",
  RATE_LIMITED: "RATE_LIMITED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  EMAIL_TAKEN: 409,
  PROFILE_INCOMPLETE: 422,
  ALLERGEN_CONFLICT: 422,
  DIET_CONFLICT: 422,
  RESTAURANT_CLOSED: 409,
  CART_RESTAURANT_MISMATCH: 409,
  CART_EMPTY: 409,
  CONFIRMATION_INVALID: 422,
  CONFIRMATION_EXPIRED: 422,
  CONFIRMATION_STALE: 409,
  RECONFIRM_REQUIRED: 409,
  NEEDS_USER_CONFIRMATION: 409,
  CANCEL_NOT_ALLOWED: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    hint?: string;
    details?: Record<string, unknown>;
  };
}

/**
 * @desc Typed domain error carrying an API error code, HTTP status, recovery hint, and structured details.
 * @input code - Canonical Twiggy error code; message - Safe user-facing text; options - Optional hint, details, or HTTP override.
 * @response AppError instance convertible to the standard JSON error envelope.
 */
export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly hint: string | undefined;
  public readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      hint?: string;
      details?: Record<string, unknown>;
      statusCode?: number;
    },
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = options?.statusCode ?? ERROR_HTTP_STATUS[code];
    this.hint = options?.hint;
    this.details = options?.details;
  }

  /**
   * @desc Serialises the error into the shared REST and MCP error envelope.
   * @input None.
   * @response ErrorEnvelope object without stack traces.
   */
  public toEnvelope(): ErrorEnvelope {
    return buildErrorEnvelope(this.code, this.message, this.hint, this.details);
  }
}

/**
 * @desc Formats an error code and message into the shared Twiggy error envelope.
 * @input code - Canonical error code; message - Safe description; hint - Optional next-step hint; details - Optional metadata object.
 * @response Standard ErrorEnvelope JSON object.
 */
export function buildErrorEnvelope(
  code: ErrorCode,
  message: string,
  hint?: string,
  details?: Record<string, unknown>,
): ErrorEnvelope {
  const error: ErrorEnvelope["error"] = { code, message };
  if (hint !== undefined) {
    error.hint = hint;
  }
  if (details !== undefined && Object.keys(details).length > 0) {
    error.details = details;
  }
  return { error };
}
