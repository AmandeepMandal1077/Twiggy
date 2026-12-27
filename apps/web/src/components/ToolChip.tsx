"use client";

import { ChevronDown, Wrench } from "lucide-react";
import { motion } from "motion/react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";

export type ToolStatus = "running" | "ok" | "error";

interface ToolChipProps {
  name: string;
  status: ToolStatus;
  input?: unknown;
  output?: unknown;
  errorText?: string;
}

function formatValue(value: unknown): string {
  if (value === undefined) return "No data yet";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  running: "running",
  ok: "ok",
  error: "error",
};

export function ToolChip({
  name,
  status,
  input,
  output,
  errorText,
}: ToolChipProps) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="w-full"
    >
      <Collapsible className="group w-full rounded-xl border border-white/[0.09] bg-black/25">
        <CollapsibleTrigger className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left outline-none transition-colors hover:bg-white/[0.045] focus-visible:ring-2 focus-visible:ring-ring">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${
              status === "running"
                ? "animate-pulse bg-white/80"
                : status === "ok"
                  ? "bg-white"
                  : "border border-white/70 bg-transparent"
            }`}
          />
          <Wrench className="size-3.5 shrink-0 text-white/40" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-white/85">
            {name}
          </span>
          <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.14em] text-white/40">
            {STATUS_LABEL[status]}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-white/40 transition-transform duration-200 group-data-[state=open]:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
          <div className="space-y-3 border-t border-white/[0.08] px-3 py-3">
            <div className="min-w-0 space-y-1.5">
              <p className="text-[10px] font-medium uppercase tracking-[0.14em] text-white/35">
                Arguments
              </p>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.08] bg-black/40 p-2.5 font-mono text-[11px] leading-relaxed text-white/70">
                {formatValue(input)}
              </pre>
            </div>
            {errorText ? (
              <div className="min-w-0 space-y-1.5">
                <p className="text-[10px] font-medium uppercase tracking-[0.14em] text-white/35">
                  Error
                </p>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.08] bg-black/40 p-2.5 font-mono text-[11px] leading-relaxed text-white/70">
                  {errorText}
                </pre>
              </div>
            ) : null}
            {output !== undefined ? (
              <div className="min-w-0 space-y-1.5">
                <p className="text-[10px] font-medium uppercase tracking-[0.14em] text-white/35">
                  Result
                </p>
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.08] bg-black/40 p-2.5 font-mono text-[11px] leading-relaxed text-white/70">
                  {formatValue(output)}
                </pre>
              </div>
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </motion.div>
  );
}
