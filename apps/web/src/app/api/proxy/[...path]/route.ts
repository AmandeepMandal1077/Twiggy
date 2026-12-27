import { NextResponse } from "next/server";
import { apiBaseUrl, errorEnvelope } from "@/lib/api-client";
import { getSessionToken } from "@/lib/session";

const ALLOWED_ROOTS = new Set(["me", "restaurants", "cart", "orders"]);

function jsonError(
  status: number,
  code: string,
  message: string,
  hint?: string,
): NextResponse {
  return NextResponse.json(errorEnvelope(code, message, hint), { status });
}

function parseSegments(raw: string[]): string[] | null {
  const decoded: string[] = [];
  for (const segment of raw) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      !value ||
      value === "." ||
      value === ".." ||
      value.includes("/") ||
      value.includes("\\") ||
      value.includes("\0")
    ) {
      return null;
    }
    decoded.push(value);
  }
  if (decoded.length === 0) return null;
  return decoded;
}

async function handleProxy(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const token = await getSessionToken();
  if (!token) {
    const response = jsonError(
      401,
      "UNAUTHENTICATED",
      "Sign in to continue.",
    );
    response.headers.set("WWW-Authenticate", "Bearer");
    return response;
  }

  const { path } = await context.params;
  const segments = parseSegments(path);
  if (!segments || !ALLOWED_ROOTS.has(segments[0])) {
    return jsonError(404, "NOT_FOUND", "Resource not found.");
  }

  const search = new URL(request.url).search;
  const upstreamUrl = `${apiBaseUrl()}/api/${segments
    .map((segment) => encodeURIComponent(segment))
    .join("/")}${search}`;
  const method = request.method.toUpperCase();
  const headers = new Headers({
    Accept: request.headers.get("accept") ?? "application/json",
    Authorization: `Bearer ${token}`,
  });

  let body: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > 0) {
      body = buffer;
      const contentType = request.headers.get("content-type");
      if (contentType) headers.set("Content-Type", contentType);
    }
  }

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method,
      headers,
      body,
      cache: "no-store",
    });
  } catch {
    return jsonError(
      502,
      "UPSTREAM_UNAVAILABLE",
      "Twiggy API is unreachable.",
    );
  }

  if (upstream.status === 204) {
    return new Response(null, { status: 204 });
  }

  const responseBody = await upstream.arrayBuffer();
  const responseHeaders = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) responseHeaders.set("Content-Type", contentType);
  return new Response(responseBody, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

/**
 * @desc Forwards an allow-listed authenticated GET request to the Twiggy API with the session bearer token.
 * @input Dynamic path segments rooted at me, restaurants, cart, or orders, plus the original query string.
 * @response Upstream JSON response and status, or a 401/404/502 error envelope.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return handleProxy(request, context);
}

/**
 * @desc Forwards an allow-listed authenticated POST request to the Twiggy API with the session bearer token.
 * @input Dynamic path segments rooted at me, restaurants, cart, or orders, plus the JSON request body.
 * @response Upstream JSON response and status, or a 401/404/502 error envelope.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return handleProxy(request, context);
}

/**
 * @desc Forwards an allow-listed authenticated PUT request to the Twiggy API with the session bearer token.
 * @input Dynamic path segments rooted at me, restaurants, cart, or orders, plus the JSON request body.
 * @response Upstream JSON response and status, or a 401/404/502 error envelope.
 */
export async function PUT(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return handleProxy(request, context);
}

/**
 * @desc Forwards an allow-listed authenticated PATCH request to the Twiggy API with the session bearer token.
 * @input Dynamic path segments rooted at me, restaurants, cart, or orders, plus the JSON request body.
 * @response Upstream JSON response and status, or a 401/404/502 error envelope.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return handleProxy(request, context);
}

/**
 * @desc Forwards an allow-listed authenticated DELETE request to the Twiggy API with the session bearer token.
 * @input Dynamic path segments rooted at me, restaurants, cart, or orders.
 * @response Upstream JSON response and status, or a 401/404/502 error envelope.
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  return handleProxy(request, context);
}
