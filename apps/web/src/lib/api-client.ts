import type {
  CartOutput,
  DietPref,
  GetMenuOutput,
  OrderOutput,
  PreviewOrderOutput,
  ProfileDto,
  RelaxationHint,
  SearchRestaurantsOutput,
  UserDto,
} from "@twiggy/shared";

export type User = UserDto;
export type Profile = Omit<ProfileDto, "user_id">;
export type Cart = CartOutput;
export type PreviewOrder = PreviewOrderOutput;
export type Order = OrderOutput;
export type SearchRestaurants = SearchRestaurantsOutput;
export type Menu = GetMenuOutput;
export type Relaxation = RelaxationHint;
export type Diet = DietPref;

export interface MeResponse {
  user: User;
  profile: Profile;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  hint?: string;
  details?: unknown;
}

export interface ApiErrorEnvelope {
  error: ApiErrorBody;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly envelope: ApiErrorEnvelope;

  constructor(status: number, envelope: ApiErrorEnvelope) {
    super(envelope.error.message);
    this.name = "ApiRequestError";
    this.status = status;
    this.envelope = envelope;
  }
}

export function apiBaseUrl(): string {
  const configured = process.env.API_URL?.trim();
  if (!configured) throw new Error("API_URL is not configured.");
  return configured.replace(/\/+$/, "");
}

export function errorEnvelope(
  code: string,
  message: string,
  hint?: string,
  details?: unknown,
): ApiErrorEnvelope {
  return {
    error: {
      code,
      message,
      ...(hint ? { hint } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export function isErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (!value || typeof value !== "object") return false;
  const error = (value as { error?: unknown }).error;
  return (
    !!error &&
    typeof error === "object" &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string"
  );
}

async function errorFromResponse(response: Response): Promise<ApiRequestError> {
  let envelope: ApiErrorEnvelope = errorEnvelope(
    "REQUEST_FAILED",
    `Request failed with status ${response.status}.`,
  );
  try {
    const payload: unknown = await response.json();
    if (isErrorEnvelope(payload)) envelope = payload;
  } catch {
    const text = await response.text().catch(() => "");
    if (text) envelope = errorEnvelope("REQUEST_FAILED", text);
  }
  return new ApiRequestError(response.status, envelope);
}

interface ServerApiOptions {
  token?: string;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export async function serverApi<T>(
  path: string,
  options: ServerApiOptions = {},
): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      cache: "no-store",
      signal: options.signal,
    });
  } catch {
    throw new ApiRequestError(
      502,
      errorEnvelope("UPSTREAM_UNAVAILABLE", "Twiggy API is unreachable."),
    );
  }
  if (!response.ok) throw await errorFromResponse(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

interface ProxyOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export async function proxyJson<T>(
  path: string,
  options: ProxyOptions = {},
): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(`/api/proxy${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      cache: "no-store",
      signal: options.signal,
    });
  } catch {
    throw new ApiRequestError(
      502,
      errorEnvelope("UPSTREAM_UNAVAILABLE", "Twiggy API is unreachable."),
    );
  }
  if (!response.ok) throw await errorFromResponse(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function errorMessageFor(error: unknown): string {
  if (error instanceof ApiRequestError) {
    const { message, hint } = error.envelope.error;
    return hint ? `${message} ${hint}` : message;
  }
  if (error instanceof Error) {
    try {
      const parsed: unknown = JSON.parse(error.message);
      if (isErrorEnvelope(parsed)) {
        const { message, hint } = parsed.error;
        return hint ? `${message} ${hint}` : message;
      }
    } catch {
      if (error.message) return error.message;
    }
  }
  return "Something went wrong. Please try again.";
}

export function formatInr(value: number): string {
  return `₹${new Intl.NumberFormat("en-IN").format(value)}`;
}
