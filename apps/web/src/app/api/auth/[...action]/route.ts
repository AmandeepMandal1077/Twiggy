import { NextResponse } from "next/server";
import {
  apiBaseUrl,
  errorEnvelope,
  isErrorEnvelope,
  type User,
} from "@/lib/api-client";
import {
  clearSessionCookie,
  getSessionToken,
  setSessionCookie,
} from "@/lib/session";

const ALLOWED_ACTIONS = new Set(["signup", "login", "logout"]);

function envelopeResponse(
  status: number,
  code: string,
  message: string,
  hint?: string,
): NextResponse {
  return NextResponse.json(errorEnvelope(code, message, hint), { status });
}

/**
 * @desc Proxies signup and login to the Twiggy API, stores the bearer token in an HttpOnly cookie, and clears it on logout.
 * @input action - Dynamic route segments identifying signup, login, or logout; request body - JSON credentials for signup or login.
 * @response JSON user object on signup or login, or { ok: true } on logout, with the session cookie managed via Set-Cookie.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ action: string[] }> },
): Promise<NextResponse> {
  const { action } = await context.params;
  const name = action.length === 1 ? action[0] : "";
  if (!ALLOWED_ACTIONS.has(name)) {
    return envelopeResponse(404, "NOT_FOUND", "Auth action not found.");
  }

  if (name === "logout") {
    const token = await getSessionToken();
    if (token) {
      try {
        await fetch(`${apiBaseUrl()}/api/auth/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
      } catch {
        return clearLogoutResponse();
      }
    }
    return clearLogoutResponse();
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return envelopeResponse(400, "VALIDATION_ERROR", "Invalid request body.");
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${apiBaseUrl()}/api/auth/${name}`, {
      method: "POST",
      headers: {
        "Content-Type":
          request.headers.get("content-type") ?? "application/json",
        Accept: "application/json",
      },
      body: rawBody,
      cache: "no-store",
    });
  } catch {
    return envelopeResponse(
      502,
      "UPSTREAM_UNAVAILABLE",
      "Twiggy API is unreachable.",
    );
  }

  let payload: unknown = null;
  try {
    payload = await upstream.json();
  } catch {
    payload = null;
  }

  if (!upstream.ok) {
    if (isErrorEnvelope(payload)) {
      return NextResponse.json(payload, { status: upstream.status });
    }
    return envelopeResponse(
      upstream.status,
      "AUTH_FAILED",
      "Authentication request failed.",
    );
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    !("token" in payload) ||
    typeof (payload as { token?: unknown }).token !== "string" ||
    !("user" in payload)
  ) {
    return envelopeResponse(
      502,
      "INVALID_UPSTREAM_RESPONSE",
      "Twiggy API returned an unexpected auth response.",
    );
  }

  const token = (payload as { token: string }).token;
  const user = (payload as { user: User }).user;
  const response = NextResponse.json(
    { user },
    { status: upstream.status === 201 ? 201 : 200 },
  );
  setSessionCookie(response, token);
  return response;
}

function clearLogoutResponse(): NextResponse {
  const response = NextResponse.json({ ok: true }, { status: 200 });
  clearSessionCookie(response);
  return response;
}
