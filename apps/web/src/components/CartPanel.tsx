"use client";

import {
  AlertTriangle,
  Clock,
  LoaderCircle,
  Minus,
  Plus,
  RefreshCw,
  ShoppingBag,
  Store,
  Trash2,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { formatInr, type Cart } from "@/lib/api-client";

interface CartPanelProps {
  cart: Cart;
  busy: boolean;
  error: string | null;
  stale: boolean;
  onSetQuantity: (dishId: string, quantity: number) => void;
  onClear: () => void;
}

const WARNING_LABELS: Record<string, string> = {
  OUT_OF_AREA: "This restaurant is outside your delivery area.",
  ALLERGEN_UNMODELLED:
    "Some allergen information is not modelled for this menu.",
};

function warningLabel(code: string): string {
  return WARNING_LABELS[code] ?? code.replaceAll("_", " ").toLowerCase();
}

export function CartPanel({
  cart,
  busy,
  error,
  stale,
  onSetQuantity,
  onClear,
}: CartPanelProps) {
  const itemCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);
  const isEmpty = cart.items.length === 0;
  const restaurant = cart.restaurant;
  const closed = !!restaurant && !restaurant.is_open;

  return (
    <section
      aria-label="Live cart"
      aria-busy={busy}
      className="glass-panel flex min-w-0 flex-col rounded-3xl p-4 sm:p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-xl border border-white/10 bg-white/[0.05]">
            <ShoppingBag className="size-4 text-white/80" />
          </span>
          <div>
            <h2 className="text-sm font-semibold tracking-tight">Live cart</h2>
            <p className="text-[11px] text-white/40">
              {restaurant?.name ?? "No restaurant yet"}
            </p>
          </div>
        </div>
        <Badge
          variant="outline"
          className="border-white/12 bg-white/[0.04] font-mono text-[10px] text-white/65"
        >
          {itemCount} {itemCount === 1 ? "item" : "items"}
        </Badge>
      </div>

      {restaurant ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-white/45">
          <span className="glass-chip inline-flex items-center gap-1.5 rounded-full px-2.5 py-1">
            <Store className="size-3" />
            {restaurant.name}
          </span>
          <span
            className={`glass-chip inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 ${
              closed ? "text-white/80" : "text-white/50"
            }`}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${
                closed ? "border border-white/70" : "bg-white"
              }`}
            />
            {closed ? "Closed" : "Open"}
          </span>
          {cart.eta_minutes !== null ? (
            <span className="glass-chip inline-flex items-center gap-1.5 rounded-full px-2.5 py-1">
              <Clock className="size-3" />
              {cart.eta_minutes} min
            </span>
          ) : null}
        </div>
      ) : null}

      <AnimatePresence initial={false}>
        {stale && !isEmpty ? (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            className="mt-3 flex items-start gap-2 rounded-xl border border-white/15 bg-white/[0.05] px-3 py-2.5 text-[11px] leading-relaxed text-white/70"
          >
            <RefreshCw className="mt-0.5 size-3.5 shrink-0 text-white/50" />
            Your cart changed. The previous order preview is stale — ask Genie to
            preview your order again.
          </motion.div>
        ) : null}
      </AnimatePresence>

      <Separator className="my-4 bg-white/10" />

      {isEmpty ? (
        <div className="flex flex-1 flex-col items-center justify-center px-4 py-10 text-center">
          <span className="flex size-12 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.035]">
            <ShoppingBag className="size-5 text-white/50" />
          </span>
          <p className="mt-3.5 text-sm font-medium text-white/85">
            Your cart is empty
          </p>
          <p className="mt-1 max-w-[240px] text-xs leading-relaxed text-white/40">
            Ask Genie for a dish, a craving, or a budget. Items will appear here
            as they are added.
          </p>
        </div>
      ) : (
        <>
          <ScrollArea className="max-h-[300px] min-h-0 lg:max-h-[calc(100dvh-450px)]">
            <div className="space-y-2 pr-2">
              {cart.items.map((item) => (
                <motion.article
                  key={item.dish_id}
                  layout="position"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="rounded-2xl border border-white/[0.08] bg-white/[0.025] p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="break-words text-sm font-medium leading-snug text-white/90">
                        {item.name}
                      </p>
                      <p className="mt-1 text-[11px] text-white/40">
                        {formatInr(item.unit_price_inr)} each · spice{" "}
                        {item.spice_level}/5
                      </p>
                    </div>
                    <span className="shrink-0 font-mono text-xs text-white/80">
                      {formatInr(item.line_total_inr)}
                    </span>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-black/25 p-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Decrease ${item.name} quantity`}
                        disabled={busy || item.quantity <= 1}
                        onClick={() =>
                          onSetQuantity(item.dish_id, item.quantity - 1)
                        }
                        className="rounded-full text-white/70 hover:bg-white/10 hover:text-white"
                      >
                        <Minus className="size-3" />
                      </Button>
                      <span
                        aria-label={`${item.name} quantity`}
                        className="min-w-6 text-center font-mono text-xs text-white"
                      >
                        {item.quantity}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Increase ${item.name} quantity`}
                        disabled={busy || item.quantity >= 20}
                        onClick={() =>
                          onSetQuantity(item.dish_id, item.quantity + 1)
                        }
                        className="rounded-full text-white/70 hover:bg-white/10 hover:text-white"
                      >
                        <Plus className="size-3" />
                      </Button>
                    </div>
                    <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-white/30">
                      max 20
                    </span>
                  </div>
                </motion.article>
              ))}
            </div>
          </ScrollArea>

          <div className="mt-4 space-y-2.5 border-t border-white/10 pt-4 text-xs">
            <div className="flex items-center justify-between text-white/45">
              <span>Subtotal</span>
              <span className="font-mono text-white/65">
                {formatInr(cart.subtotal_inr)}
              </span>
            </div>
            {cart.eta_minutes !== null ? (
              <div className="flex items-center justify-between text-white/45">
                <span>Estimated arrival</span>
                <span className="text-white/65">{cart.eta_minutes} min</span>
              </div>
            ) : null}
            <div className="flex items-center justify-between text-white/45">
              <span>Budget</span>
              <span
                className={`font-mono ${
                  cart.over_default_budget ? "text-white" : "text-white/65"
                }`}
              >
                {formatInr(cart.total_inr)} / {formatInr(cart.budget_inr)}
              </span>
            </div>
            <div className="flex items-baseline justify-between pt-1">
              <span className="text-[11px] uppercase tracking-[0.14em] text-white/40">
                Total
              </span>
              <span className="font-mono text-xl font-semibold tracking-tight text-white">
                {formatInr(cart.total_inr)}
              </span>
            </div>
          </div>

          {closed ||
          cart.over_default_budget ||
          cart.warnings.length > 0 ? (
            <ul className="mt-3 space-y-1.5 rounded-xl border border-white/12 bg-white/[0.035] px-3 py-2.5 text-[11px] leading-relaxed text-white/70">
              {closed ? (
                <li className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-white/55" />
                  This restaurant is currently closed.
                </li>
              ) : null}
              {cart.over_default_budget ? (
                <li className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-white/55" />
                  Total is above your default budget of{" "}
                  {formatInr(cart.budget_inr)}.
                </li>
              ) : null}
              {cart.warnings.map((warning) => (
                <li key={warning} className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-white/55" />
                  {warningLabel(warning)}
                </li>
              ))}
            </ul>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            onClick={onClear}
            className="mt-4 h-10 w-full rounded-xl border-white/10 bg-transparent text-white/65 hover:bg-white/[0.06] hover:text-white"
          >
            {busy ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            {busy ? "Updating cart…" : "Clear cart"}
          </Button>
        </>
      )}

      {error ? (
        <p
          role="alert"
          className="mt-3 rounded-xl border border-white/15 bg-white/[0.05] px-3 py-2.5 text-xs leading-relaxed text-white/80"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
