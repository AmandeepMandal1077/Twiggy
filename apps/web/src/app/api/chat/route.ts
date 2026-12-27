import { createUIMessageStreamResponse, type UIMessage } from "ai";
import { NextResponse } from "next/server";
import {
  ApiRequestError,
  errorEnvelope,
  isErrorEnvelope,
  type ApiErrorEnvelope,
} from "@/lib/api-client";
import {
  GenieConfigError,
  runGenieStream,
  type GenieTurnOptions,
} from "@/lib/agent";
import type { ConfirmAction } from "@/lib/gate";
import { getSessionToken } from "@/lib/session";

const MAX_MESSAGES = 100;

function errorResponse(error: ApiErrorEnvelope, status: number): NextResponse {
  return NextResponse.json(error, { status });
}

function isUIMessage(value: unknown): value is UIMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  if (typeof message.id !== "string" || message.id.length === 0) return false;
  if (message.role !== "user" && message.role !== "assistant") return false;
  if (!Array.isArray(message.parts)) return false;
  return message.parts.every(
    (part) =>
      !!part &&
      typeof part === "object" &&
      typeof (part as { type?: unknown }).type === "string",
  );
}

/**
 * @desc Streams a Genie chat turn backed by the Twiggy MCP server and the server-side confirmation gate.
 * @input JSON body { messages: UIMessage[], confirmAction?: "confirm" | "reconfirm", confirmationId?: string } and the session cookie.
 * @response A UI message stream from AI SDK v7, or a 400/401/502/503 JSON error envelope.
 */
export async function POST(request: Request): Promise<Response> {
  const token = await getSessionToken();
  if (!token) {
    const response = errorResponse(
      errorEnvelope("UNAUTHENTICATED", "Sign in to chat with Genie."),
      401,
    );
    response.headers.set("WWW-Authenticate", "Bearer");
    return response;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(
      errorEnvelope("VALIDATION_ERROR", "Invalid JSON request body."),
      400,
    );
  }

  if (!body || typeof body !== "object") {
    return errorResponse(
      errorEnvelope("VALIDATION_ERROR", "Request body must be an object."),
      400,
    );
  }
  const record = body as Record<string, unknown>;
  if (
    !Array.isArray(record.messages) ||
    record.messages.length === 0 ||
    record.messages.length > MAX_MESSAGES ||
    !record.messages.every(isUIMessage)
  ) {
    return errorResponse(
      errorEnvelope(
        "VALIDATION_ERROR",
        "messages must be a non-empty array of valid chat messages.",
      ),
      400,
    );
  }

  let confirmAction: ConfirmAction | null = null;
  if (record.confirmAction !== undefined && record.confirmAction !== null) {
    if (
      record.confirmAction !== "confirm" &&
      record.confirmAction !== "reconfirm"
    ) {
      return errorResponse(
        errorEnvelope(
          "VALIDATION_ERROR",
          "confirmAction must be confirm or reconfirm.",
        ),
        400,
      );
    }
    confirmAction = record.confirmAction;
  }

  let confirmationId: string | null = null;
  if (record.confirmationId !== undefined && record.confirmationId !== null) {
    if (
      typeof record.confirmationId !== "string" ||
      record.confirmationId.length === 0
    ) {
      return errorResponse(
        errorEnvelope(
          "VALIDATION_ERROR",
          "confirmationId must be a non-empty string.",
        ),
        400,
      );
    }
    confirmationId = record.confirmationId;
  }

  if (confirmAction && !confirmationId) {
    return errorResponse(
      errorEnvelope(
        "VALIDATION_ERROR",
        "confirmationId is required when confirmAction is provided.",
      ),
      400,
    );
  }

  const options: GenieTurnOptions = {
    token,
    messages: record.messages,
    confirmAction,
    confirmationId,
    allowTextReconfirm: false,
    abortSignal: request.signal,
  };

  try {
    const stream = await runGenieStream(options);
    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    if (error instanceof GenieConfigError) {
      return errorResponse(
        errorEnvelope(error.code, error.message),
        503,
      );
    }
    if (error instanceof ApiRequestError) {
      if (error.status === 401) {
        return errorResponse(error.envelope, 401);
      }
      if (isErrorEnvelope(error.envelope)) {
        return errorResponse(error.envelope, 502);
      }
    }
    return errorResponse(
      errorEnvelope(
        "CHAT_FAILED",
        error instanceof Error ? error.message : "Genie is unavailable.",
      ),
      500,
    );
  }
}
