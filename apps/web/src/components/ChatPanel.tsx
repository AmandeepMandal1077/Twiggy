"use client";

import { useChat } from "@ai-sdk/react";
import {
  getToolName,
  isDynamicToolUIPart,
  isToolUIPart,
  DefaultChatTransport,
  type UIMessage,
} from "ai";
import {
  AlertTriangle,
  ArrowUp,
  Flame,
  Info,
  Leaf,
  LoaderCircle,
  RefreshCw,
  RotateCw,
  ShoppingBag,
  Sparkles,
} from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ConfirmCard } from "@/components/ConfirmCard";
import { ToolChip, type ToolStatus } from "@/components/ToolChip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { errorMessageFor } from "@/lib/api-client";
import { deriveGate, type ConfirmAction } from "@/lib/gate";

const transport = new DefaultChatTransport({ api: "/api/chat" });

const STARTERS = [
  {
    icon: Flame,
    label: "Something spicy under ₹300",
    prompt: "Order something spicy under ₹300 that arrives in 30 minutes",
  },
  {
    icon: Leaf,
    label: "Vegetarian dinner",
    prompt: "Find me a vegetarian dinner within my budget",
  },
  {
    icon: ShoppingBag,
    label: "What is in my cart?",
    prompt: "What is in my cart right now?",
  },
  {
    icon: Sparkles,
    label: "Track my last order",
    prompt: "Track my latest order",
  },
] as const;

interface ChatPanelProps {
  stalePreviewId: string | null;
  onPreviewActive: (confirmationId: string | null) => void;
  onTurnComplete: () => void | Promise<void>;
}

type ToolPart = {
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
};

type RequestBody = Record<string, unknown>;

function isFailureOutput(output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  const record = output as { ok?: unknown; isError?: unknown };
  return record.ok === false || record.isError === true;
}

function toolStatus(part: ToolPart): ToolStatus {
  if (part.state === "output-available") {
    return isFailureOutput(part.output) ? "error" : "ok";
  }
  if (part.state === "output-error") return "error";
  return "running";
}

function textParts(message: UIMessage): string[] {
  return message.parts
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string"
        ? record.text
        : "";
    })
    .filter((text) => text.trim().length > 0);
}

function isStepLimitPart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const record = part as { type?: unknown; data?: unknown };
  if (record.type !== "data-step-limit") return false;
  return (
    !!record.data &&
    typeof record.data === "object" &&
    (record.data as { reached?: unknown }).reached === true
  );
}

export function ChatPanel({
  stalePreviewId,
  onPreviewActive,
  onTurnComplete,
}: ChatPanelProps) {
  const [input, setInput] = useState("");
  const [stepLimitReached, setStepLimitReached] = useState(false);
  const lastRequestBodyRef = useRef<RequestBody | undefined>(undefined);
  const bottomRef = useRef<HTMLDivElement>(null);

  const { messages, sendMessage, regenerate, clearError, status, error } =
    useChat<UIMessage>({
      transport,
      onData: (part) => {
        if (isStepLimitPart(part)) setStepLimitReached(true);
      },
      onFinish: () => {
        void onTurnComplete();
      },
      onError: () => {
        void onTurnComplete();
      },
    });

  const busy = status === "submitted" || status === "streaming";
  const gate = useMemo(
    () => deriveGate({ messages, allowTextReconfirm: false }),
    [messages],
  );
  const activePreview = gate.activePreview;
  const activePreviewId = activePreview?.confirmation_id ?? null;
  const stale = !!activePreviewId && stalePreviewId === activePreviewId;

  useEffect(() => {
    onPreviewActive(activePreviewId);
  }, [activePreviewId, onPreviewActive]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages, status, error, stepLimitReached, activePreviewId]);

  function dispatch(text: string, body?: RequestBody) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setStepLimitReached(false);
    setInput("");
    lastRequestBodyRef.current = body;
    if (error) clearError();
    sendMessage({ text: trimmed }, body ? { body } : undefined);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    dispatch(input);
  }

  function handleRetry() {
    if (busy) return;
    setStepLimitReached(false);
    clearError();
    const body = lastRequestBodyRef.current;
    regenerate(body ? { body } : undefined);
  }

  function handleConfirmAction(action: ConfirmAction, confirmationId: string) {
    dispatch(
      action === "confirm"
        ? "Confirm this order."
        : "Reconfirm and place this order.",
      { confirmAction: action, confirmationId },
    );
  }

  return (
    <section
      aria-label="Genie chat"
      className="glass-panel flex h-[68dvh] min-h-[480px] min-w-0 flex-col overflow-hidden rounded-3xl lg:h-[calc(100dvh-180px)] lg:min-h-[560px]"
    >
      <header className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-4 py-3.5 sm:px-5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-2xl border border-white/15 bg-white text-black shadow-[0_0_30px_-10px_rgba(255,255,255,0.85)]">
            <Sparkles className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold tracking-tight">
              Genie
            </h2>
            <p className="truncate text-[11px] text-white/40">
              MCP ordering assistant
            </p>
          </div>
        </div>
        <span className="glass-chip inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[10px] text-white/55">
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-full ${
              busy ? "animate-pulse bg-white" : "bg-white/60"
            }`}
          />
          {busy ? "Thinking" : "Ready"}
        </span>
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <div className="min-w-0 space-y-4 px-4 py-5 sm:px-5">
          {messages.length === 0 ? (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              className="flex min-h-[300px] flex-col items-center justify-center px-2 text-center"
            >
              <span className="flex size-14 items-center justify-center rounded-2xl border border-white/15 bg-white/[0.05] shadow-[0_0_50px_-20px_rgba(255,255,255,0.55)]">
                <Sparkles className="size-6 text-white/85" />
              </span>
              <h3 className="mt-4 text-lg font-semibold tracking-tight">
                What are you craving?
              </h3>
              <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-white/45">
                Genie searches live menus, respects your diet and allergens, and
                never places an order without your confirmation.
              </p>
              <div className="mt-6 grid w-full max-w-lg gap-2 sm:grid-cols-2">
                {STARTERS.map((starter) => {
                  const Icon = starter.icon;
                  return (
                    <motion.button
                      key={starter.label}
                      type="button"
                      whileHover={{ y: -1 }}
                      whileTap={{ scale: 0.985 }}
                      disabled={busy}
                      onClick={() => dispatch(starter.prompt)}
                      className="glass-chip flex items-center gap-2.5 rounded-2xl px-3.5 py-3 text-left text-xs text-white/70 transition-colors hover:border-white/25 hover:bg-white/[0.07] hover:text-white disabled:opacity-50"
                    >
                      <Icon className="size-3.5 shrink-0 text-white/45" />
                      <span className="min-w-0 break-words">
                        {starter.label}
                      </span>
                    </motion.button>
                  );
                })}
              </div>
            </motion.div>
          ) : null}

          {messages.map((message) => {
            const texts = textParts(message);
            const toolParts = message.parts.filter(
              (part) => isToolUIPart(part) || isDynamicToolUIPart(part),
            );
            const isUser = message.role === "user";
            if (texts.length === 0 && toolParts.length === 0) return null;

            return (
              <motion.div
                key={message.id}
                initial={{ opacity: 0, y: 7 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                className={`flex min-w-0 flex-col gap-2.5 ${
                  isUser ? "items-end" : "items-start"
                }`}
              >
                {texts.map((text, index) => (
                  <div
                    key={`${message.id}-text-${index}`}
                    className={`max-w-[92%] whitespace-pre-wrap break-words px-4 py-2.5 text-sm leading-relaxed sm:max-w-[85%] ${
                      isUser
                        ? "rounded-2xl rounded-br-md border border-white/15 bg-white/[0.09] text-white"
                        : "rounded-2xl rounded-bl-md border border-white/[0.07] bg-white/[0.025] text-white/85"
                    }`}
                  >
                    {text}
                  </div>
                ))}
                {toolParts.map((part) => {
                  const typed = part as unknown as ToolPart;
                  return (
                    <div key={part.toolCallId} className="w-full max-w-2xl">
                      <ToolChip
                        name={getToolName(part)}
                        status={toolStatus(typed)}
                        input={typed.input}
                        output={typed.output}
                        errorText={typed.errorText}
                      />
                    </div>
                  );
                })}
              </motion.div>
            );
          })}

          {busy ? (
            <div className="flex items-center gap-2 px-1 text-xs text-white/45">
              <LoaderCircle className="size-3.5 animate-spin" />
              Genie is thinking…
            </div>
          ) : null}

          {stepLimitReached ? (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-2xl border border-white/15 bg-white/[0.045] px-3.5 py-3 text-xs leading-relaxed text-white/70"
            >
              <Info className="mt-0.5 size-4 shrink-0 text-white/55" />
              Genie reached the 8-step limit for this turn. Ask a follow-up to
              continue where it left off.
            </div>
          ) : null}

          {error && !busy ? (
            <div
              role="alert"
              className="flex flex-col gap-3 rounded-2xl border border-white/15 bg-white/[0.05] px-3.5 py-3 text-xs leading-relaxed text-white/75 sm:flex-row sm:items-center sm:justify-between"
            >
              <span className="flex min-w-0 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-white/55" />
                <span className="min-w-0 break-words">
                  {errorMessageFor(error)}
                </span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRetry}
                className="shrink-0 rounded-xl border-white/15 bg-white/[0.04] text-white/80 hover:bg-white/[0.1] hover:text-white"
              >
                <RotateCw className="size-3.5" />
                Retry
              </Button>
            </div>
          ) : null}

          {activePreview && !stale ? (
            <ConfirmCard
              key={activePreview.confirmation_id}
              preview={activePreview}
              busy={busy}
              onConfirm={() =>
                handleConfirmAction("confirm", activePreview.confirmation_id)
              }
              onReconfirm={() =>
                handleConfirmAction("reconfirm", activePreview.confirmation_id)
              }
              onChange={() =>
                dispatch("I want to change something before placing the order.")
              }
            />
          ) : null}

          {activePreview && stale ? (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-2xl border border-white/15 bg-white/[0.045] px-3.5 py-3 text-xs leading-relaxed text-white/70"
            >
              <RefreshCw className="mt-0.5 size-4 shrink-0 text-white/55" />
              Your cart changed after this preview was created, so the old
              confirmation was invalidated. Ask Genie to preview your order
              again for a fresh confirmation.
            </div>
          ) : null}

          <div ref={bottomRef} />
        </div>
      </ScrollArea>

      <form
        onSubmit={handleSubmit}
        className="border-t border-white/[0.08] bg-black/20 px-3 py-3 sm:px-4"
      >
        <div className="flex items-center gap-2">
          <Input
            aria-label="Message Genie"
            name="message"
            autoComplete="off"
            placeholder="Ask Genie for a dish, craving, or budget…"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            disabled={busy}
            className="h-11 min-w-0 flex-1 rounded-xl border-white/10 bg-white/[0.04] px-3.5 text-sm placeholder:text-white/30"
          />
          <motion.div whileHover={busy ? undefined : { y: -1 }} whileTap={busy ? undefined : { scale: 0.96 }}>
            <Button
              type="submit"
              size="icon-lg"
              aria-label="Send message"
              disabled={busy || input.trim().length === 0}
              className="size-11 rounded-xl bg-white text-black shadow-[0_0_30px_-12px_rgba(255,255,255,0.9)] hover:bg-white/85"
            >
              {busy ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </Button>
          </motion.div>
        </div>
        <p className="mt-2 px-1 text-[10px] text-white/30">
          Preview first. Confirm in the card. Genie never places an order without
          you.
        </p>
      </form>
    </section>
  );
}
