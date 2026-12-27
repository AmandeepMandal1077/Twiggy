import type { UIMessage } from "ai";
import type { PreviewOrder } from "./api-client";

export type ConfirmAction = "confirm" | "reconfirm";

export interface GateInput {
  messages: UIMessage[];
  confirmAction?: ConfirmAction | null;
  confirmationId?: string | null;
  allowTextReconfirm?: boolean;
}

export interface GateState {
  activePreview: PreviewOrder | null;
  confirmationId: string | null;
  userConfirmed: boolean;
  userReconfirmed: boolean;
  affirmativeTurns: number;
  canPlace(confirmationId?: string | null): boolean;
}

const AFFIRMATIVE =
  /^(?:yes|yeah|yep|yup|confirm|confirmed|place(?: it| the order)?|go ahead|proceed|do it|ok(?:ay)?|sure)(?: please)?[.!]*$/i;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function extractEnvelopeError(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = payload as { error?: unknown };
  if (!candidate.error || typeof candidate.error !== "object") return null;
  const error = candidate.error as { code?: unknown; message?: unknown };
  if (typeof error.code === "string" || typeof error.message === "string") {
    return typeof error.message === "string"
      ? error.message
      : "The tool returned an error.";
  }
  return null;
}

function normaliseToolOutput(output: unknown): Record<string, unknown> | null {
  if (!output || typeof output !== "object") return null;
  const record = output as Record<string, unknown>;
  if (typeof record.ok === "boolean") {
    if (!record.ok) return null;
    return record.data && typeof record.data === "object"
      ? (record.data as Record<string, unknown>)
      : null;
  }
  if (record.isError === true) return null;
  const content = Array.isArray(record.content) ? record.content : null;
  const contentText = content
    ?.map((part) =>
      part && typeof part === "object" && "text" in part
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");
  if (contentText) {
    const parsed = parseJson(contentText);
    if (extractEnvelopeError(parsed)) return null;
  }
  if (record.structuredContent && typeof record.structuredContent === "object") {
    return record.structuredContent as Record<string, unknown>;
  }
  if (contentText) {
    const parsed = parseJson(contentText);
    if (parsed && typeof parsed === "object") {
      return parsed as Record<string, unknown>;
    }
  }
  return record;
}

function toolPartInfo(
  part: UIMessage["parts"][number],
): { name: string; state: string; output?: unknown } | null {
  if (!part || typeof part !== "object") return null;
  const typed = part as Record<string, unknown>;
  if (typeof typed.type !== "string") return null;
  if (typed.type === "dynamic-tool") {
    if (typeof typed.toolName !== "string") return null;
    return {
      name: typed.toolName,
      state: String(typed.state ?? ""),
      output: typed.output,
    };
  }
  if (typed.type.startsWith("tool-")) {
    return {
      name: typed.type.slice(5),
      state: String(typed.state ?? ""),
      output: typed.output,
    };
  }
  return null;
}

function isPreviewOrder(value: Record<string, unknown>): value is PreviewOrder {
  return (
    typeof value.confirmation_id === "string" &&
    value.confirmation_id.length > 0 &&
    !!value.cart &&
    typeof value.cart === "object"
  );
}

function textOf(message: UIMessage): string {
  return message.parts
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const typed = part as { type?: unknown; text?: unknown };
      return typed.type === "text" && typeof typed.text === "string"
        ? typed.text
        : "";
    })
    .join(" ")
    .trim();
}

export function isAffirmativeText(text: string): boolean {
  return AFFIRMATIVE.test(text.trim());
}

function buildGateState(
  base: Omit<GateState, "canPlace">,
): GateState {
  const state: GateState = {
    ...base,
    canPlace(confirmationId) {
      if (!state.activePreview || !state.confirmationId) return false;
      if (!confirmationId || confirmationId !== state.confirmationId) {
        return false;
      }
      if (confirmationId !== state.activePreview.confirmation_id) return false;
      if (!state.userConfirmed) return false;
      if (state.activePreview.requires_reconfirm && !state.userReconfirmed) {
        return false;
      }
      return true;
    },
  };
  return state;
}

function emptyState(): GateState {
  return buildGateState({
    activePreview: null,
    confirmationId: null,
    userConfirmed: false,
    userReconfirmed: false,
    affirmativeTurns: 0,
  });
}

export function deriveGate(input: GateInput): GateState {
  let activePreview: PreviewOrder | null = null;
  let confirmationId: string | null = null;
  let userConfirmed = false;
  let userReconfirmed = false;
  let affirmativeTurns = 0;

  const reset = () => {
    activePreview = null;
    confirmationId = null;
    userConfirmed = false;
    userReconfirmed = false;
    affirmativeTurns = 0;
  };

  for (const message of input.messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "user") {
      if (activePreview && isAffirmativeText(textOf(message))) {
        affirmativeTurns += 1;
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    if (!Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      const info = toolPartInfo(part);
      if (!info || info.state !== "output-available") continue;
      const data = normaliseToolOutput(info.output);
      if (!data) continue;
      if (info.name === "preview_order") {
        if (!isPreviewOrder(data)) continue;
        if (confirmationId !== data.confirmation_id) {
          activePreview = data;
          confirmationId = data.confirmation_id;
          userConfirmed = false;
          userReconfirmed = false;
          affirmativeTurns = 0;
        } else {
          activePreview = data;
        }
        continue;
      }
      if (info.name === "add_to_cart" || info.name === "place_order") {
        reset();
      }
    }
  }

  const explicitMatches =
    !!activePreview &&
    !!confirmationId &&
    !!input.confirmationId &&
    input.confirmationId === confirmationId;

  if (explicitMatches) {
    if (input.confirmAction === "confirm") userConfirmed = true;
    if (input.confirmAction === "reconfirm") {
      userConfirmed = true;
      userReconfirmed = true;
    }
  }

  if (affirmativeTurns >= 1) userConfirmed = true;
  if (input.allowTextReconfirm && affirmativeTurns >= 2) {
    userReconfirmed = true;
  }

  return buildGateState({
    activePreview,
    confirmationId,
    userConfirmed,
    userReconfirmed,
    affirmativeTurns,
  });
}

export function gateWithPreview(
  state: GateState,
  preview: PreviewOrder,
): GateState {
  if (state.confirmationId === preview.confirmation_id) {
    return buildGateState({
      activePreview: preview,
      confirmationId: preview.confirmation_id,
      userConfirmed: state.userConfirmed,
      userReconfirmed: state.userReconfirmed,
      affirmativeTurns: state.affirmativeTurns,
    });
  }
  return buildGateState({
    activePreview: preview,
    confirmationId: preview.confirmation_id,
    userConfirmed: false,
    userReconfirmed: false,
    affirmativeTurns: 0,
  });
}

export function gateAfterCartChange(): GateState {
  return emptyState();
}

export function gateAfterOrderPlaced(): GateState {
  return emptyState();
}
