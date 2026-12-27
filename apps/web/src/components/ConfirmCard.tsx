"use client";

import {
  AlertTriangle,
  Banknote,
  Clock,
  MapPin,
  Pencil,
  ShieldAlert,
  Store,
} from "lucide-react";
import { motion } from "motion/react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { formatInr, type PreviewOrder } from "@/lib/api-client";

interface ConfirmCardProps {
  preview: PreviewOrder;
  busy: boolean;
  onConfirm: () => void;
  onReconfirm: () => void;
  onChange: () => void;
}

const WARNING_LABELS: Record<string, string> = {
  OUT_OF_AREA: "This restaurant is outside your delivery area.",
  ALLERGEN_UNMODELLED:
    "Some allergen information is not modelled for this menu. Check with the restaurant before ordering.",
};

function warningText(code: string): string {
  return WARNING_LABELS[code] ?? code.replaceAll("_", " ").toLowerCase();
}

function reasonText(code: string, budget: number): string {
  if (code === "HIGH_VALUE") return "Order total is above ₹2,000.";
  if (code === "OVER_BUDGET") {
    return `Order total is above your default budget of ${formatInr(budget)}.`;
  }
  return code.replaceAll("_", " ").toLowerCase();
}

export function ConfirmCard({
  preview,
  busy,
  onConfirm,
  onReconfirm,
  onChange,
}: ConfirmCardProps) {
  const [armed, setArmed] = useState(false);
  const needsReconfirm = preview.requires_reconfirm;
  const budget = preview.cart.budget_inr;
  const warnings = preview.warnings ?? [];
  const reasons = preview.reconfirm_reasons ?? [];

  function handlePrimary() {
    if (busy) return;
    if (!needsReconfirm) {
      onConfirm();
      return;
    }
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    onReconfirm();
  }

  function handleChange() {
    if (busy) return;
    setArmed(false);
    onChange();
  }

  const primaryLabel = busy
    ? "Working…"
    : needsReconfirm
      ? armed
        ? "Tap again to place order"
        : "Review & reconfirm"
      : "Confirm order";

  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
      aria-label="Order confirmation"
      className="overflow-hidden rounded-2xl border border-white/20 bg-white/[0.045] shadow-[0_0_50px_-24px_rgba(255,255,255,0.55),inset_0_1px_0_0_rgba(255,255,255,0.12)]"
    >
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-white/40">
              {needsReconfirm ? "Extra confirmation required" : "Ready to place"}
            </p>
            <h3 className="mt-1 text-sm font-semibold tracking-tight text-white">
              Review your order
            </h3>
          </div>
          {needsReconfirm ? (
            <Badge
              variant="outline"
              className="border-white/25 bg-white/[0.06] text-[10px] text-white/85"
            >
              <ShieldAlert className="size-3" />
              Reconfirm
            </Badge>
          ) : (
            <Badge
              variant="outline"
              className="border-white/15 bg-white/[0.04] text-[10px] text-white/65"
            >
              Secure preview
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-white/60">
          <span className="inline-flex items-center gap-1.5">
            <Store className="size-3.5 text-white/40" />
            {preview.cart.restaurant?.name ?? "Restaurant"}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Clock className="size-3.5 text-white/40" />
            {preview.eta_minutes} min ETA
          </span>
        </div>

        <div className="space-y-2 rounded-xl border border-white/[0.08] bg-black/25 p-3">
          {preview.cart.items.map((item) => (
            <div
              key={item.dish_id}
              className="flex items-start justify-between gap-3 text-xs"
            >
              <span className="min-w-0 flex-1 break-words text-white/80">
                <span className="mr-1.5 font-mono text-white/45">
                  {item.quantity}×
                </span>
                {item.name}
              </span>
              <span className="shrink-0 font-mono text-white/75">
                {formatInr(item.line_total_inr)}
              </span>
            </div>
          ))}
        </div>

        <div className="grid gap-2.5 text-xs sm:grid-cols-2">
          <div className="flex items-start gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <MapPin className="mt-0.5 size-3.5 shrink-0 text-white/40" />
            <span className="min-w-0">
              <span className="block text-[10px] uppercase tracking-[0.12em] text-white/35">
                Deliver to
              </span>
              <span className="mt-0.5 block break-words text-white/75">
                {preview.delivery_address.address_line},{" "}
                {preview.delivery_address.city}
              </span>
            </span>
          </div>
          <div className="flex items-start gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <Banknote className="mt-0.5 size-3.5 shrink-0 text-white/40" />
            <span className="min-w-0">
              <span className="block text-[10px] uppercase tracking-[0.12em] text-white/35">
                Payment
              </span>
              <span className="mt-0.5 block text-white/75">
                Cash on delivery (COD)
              </span>
            </span>
          </div>
        </div>

        {reasons.length > 0 || warnings.length > 0 ? (
          <ul className="space-y-1.5 rounded-xl border border-white/12 bg-white/[0.035] p-3 text-xs text-white/70">
            {reasons.map((reason) => (
              <li key={reason} className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-white/55" />
                <span>{reasonText(reason, budget)}</span>
              </li>
            ))}
            {warnings.map((warning) => (
              <li key={warning} className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-white/55" />
                <span>{warningText(warning)}</span>
              </li>
            ))}
          </ul>
        ) : null}

        {needsReconfirm ? (
          <p
            role="status"
            className="rounded-xl border border-white/15 bg-white/[0.04] px-3 py-2.5 text-xs leading-relaxed text-white/70"
          >
            {armed
              ? "Armed. Click “Tap again to place order” to send your reconfirm. Nothing has been ordered yet."
              : "This order needs an extra confirmation. Click “Review & reconfirm” first, then click again to place it."}
          </p>
        ) : null}

        <Separator className="bg-white/10" />

        <div className="flex items-center justify-between gap-3">
          <span className="text-[10px] uppercase tracking-[0.14em] text-white/40">
            Total · COD
          </span>
          <span className="font-mono text-xl font-semibold tracking-tight text-white">
            {formatInr(preview.total_inr)}
          </span>
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            onClick={handleChange}
            className="h-10 rounded-xl border-white/12 bg-white/[0.03] text-white/80 hover:bg-white/[0.08] hover:text-white"
          >
            <Pencil className="size-3.5" />
            Change
          </Button>
          <motion.div
            whileHover={busy ? undefined : { y: -1 }}
            whileTap={busy ? undefined : { scale: 0.985 }}
            className="flex-1"
          >
            <Button
              type="button"
              size="lg"
              disabled={busy}
              onClick={handlePrimary}
              className={`h-10 w-full rounded-xl transition-colors ${
                armed
                  ? "bg-white text-black hover:bg-white/85"
                  : "bg-white text-black shadow-[0_0_32px_-14px_rgba(255,255,255,0.95)] hover:bg-white/85"
              }`}
            >
              {primaryLabel}
            </Button>
          </motion.div>
        </div>
      </div>
    </motion.section>
  );
}
