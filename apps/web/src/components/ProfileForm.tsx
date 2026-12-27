"use client";

import { ArrowLeft, Check, LoaderCircle, Sparkles } from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ApiRequestError,
  errorMessageFor,
  proxyJson,
  type Diet,
  type Profile,
  type User,
} from "@/lib/api-client";

const CITIES = [
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Chennai",
  "Pune",
] as const;

const DIETS: { value: Diet; label: string; hint: string }[] = [
  { value: "veg", label: "Vegetarian", hint: "No meat, fish, or egg" },
  { value: "jain", label: "Jain", hint: "Vegetarian and jain-friendly" },
  { value: "eggetarian", label: "Eggetarian", hint: "Vegetarian plus egg" },
  { value: "nonveg", label: "Non-vegetarian", hint: "Anything on the menu" },
];

const ALLERGENS = [
  { value: "dairy", label: "Dairy" },
  { value: "gluten", label: "Gluten" },
  { value: "soy", label: "Soy" },
  { value: "peanut", label: "Peanut" },
  { value: "tree_nut", label: "Tree nut" },
  { value: "egg", label: "Egg" },
  { value: "shellfish", label: "Shellfish" },
] as const;

const KNOWN_ALLERGEN_VALUES = ALLERGENS.map((item) => item.value) as string[];

interface ProfileFormProps {
  user: User;
  profile: Profile;
}

export function ProfileForm({ user, profile }: ProfileFormProps) {
  const router = useRouter();
  const [name, setName] = useState(user.name ?? "");
  const [city, setCity] = useState(profile.city ?? "");
  const [diet, setDiet] = useState<Diet>(profile.diet);
  const [knownAllergens, setKnownAllergens] = useState<string[]>(
    profile.allergens.filter((item) =>
      KNOWN_ALLERGEN_VALUES.includes(item.toLowerCase()),
    ),
  );
  const [customAllergens, setCustomAllergens] = useState(
    profile.allergens
      .filter((item) => !KNOWN_ALLERGEN_VALUES.includes(item.toLowerCase()))
      .join(", "),
  );
  const [addressLine, setAddressLine] = useState(profile.address_line ?? "");
  const [budget, setBudget] = useState(String(profile.default_budget_inr));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleAllergen(value: string) {
    setKnownAllergens((current) =>
      current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value],
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setError(null);

    const trimmedAddress = addressLine.trim();
    const trimmedName = name.trim();
    const budgetValue = Number(budget);

    if (!city) {
      setError("Choose your delivery city.");
      return;
    }
    if (!trimmedAddress) {
      setError("Enter a delivery address.");
      return;
    }
    if (trimmedAddress.length > 250) {
      setError("Address must be 250 characters or fewer.");
      return;
    }
    if (
      !Number.isInteger(budgetValue) ||
      budgetValue < 1 ||
      budgetValue > 100000
    ) {
      setError("Default budget must be a whole number between ₹1 and ₹1,00,000.");
      return;
    }

    const extra = customAllergens
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const allergens: string[] = [];
    for (const item of [...knownAllergens, ...extra]) {
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      allergens.push(item);
    }

    const body: Record<string, unknown> = {
      address_line: trimmedAddress,
      city,
      diet,
      allergens,
      default_budget_inr: budgetValue,
    };
    if (trimmedName) body.name = trimmedName;

    setPending(true);
    try {
      await proxyJson<Profile>("/me/profile", { method: "PUT", body });
      router.replace("/");
      router.refresh();
    } catch (caught) {
      if (caught instanceof ApiRequestError && caught.status === 401) {
        router.replace("/login");
        router.refresh();
        return;
      }
      setError(errorMessageFor(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6 sm:py-12">
      <motion.header
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
        className="mb-7 flex flex-wrap items-center justify-between gap-4"
      >
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl border border-white/15 bg-white text-black shadow-[0_0_30px_-10px_rgba(255,255,255,0.85)]">
            <Sparkles className="size-4" />
          </span>
          <div>
            <p className="text-sm font-semibold tracking-tight">Twiggy Genie</p>
            <p className="text-xs text-muted-foreground">Delivery profile</p>
          </div>
        </div>
        <Button
          asChild
          variant="ghost"
          size="sm"
          className="rounded-xl text-white/70 hover:bg-white/[0.06] hover:text-white"
        >
          <Link href="/">
            <ArrowLeft className="size-4" />
            Back to Genie
          </Link>
        </Button>
      </motion.header>

      <motion.section
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.34, delay: 0.04, ease: [0.22, 1, 0.36, 1] }}
        className="glass-panel rounded-3xl p-5 sm:p-8"
      >
        <div className="mb-7 space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
            Set up your delivery profile
          </h1>
          <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
            Genie uses these constraints on every search and order, so you never
            have to repeat them in chat.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-7" noValidate>
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="profile-name" className="text-xs font-medium text-white/70">
                Name
              </label>
              <Input
                id="profile-name"
                name="name"
                autoComplete="name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={pending}
                placeholder="Your name"
                className="h-11 border-white/10 bg-white/[0.04] px-3.5"
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="profile-city" className="text-xs font-medium text-white/70">
                City
              </label>
              <Select value={city} onValueChange={setCity} disabled={pending}>
                <SelectTrigger
                  id="profile-city"
                  className="h-11 w-full border-white/10 bg-white/[0.04] px-3.5"
                >
                  <SelectValue placeholder="Choose a city" />
                </SelectTrigger>
                <SelectContent className="border-white/10 bg-[#141414]">
                  {CITIES.map((item) => (
                    <SelectItem key={item} value={item}>
                      {item}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <fieldset className="space-y-3">
            <legend className="text-xs font-medium text-white/70">Diet</legend>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {DIETS.map((item) => {
                const active = diet === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    disabled={pending}
                    onClick={() => setDiet(item.value)}
                    className={`flex min-h-16 items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                      active
                        ? "border-white/40 bg-white/[0.11] text-white shadow-[0_0_30px_-16px_rgba(255,255,255,0.65)]"
                        : "border-white/10 bg-white/[0.025] text-white/70 hover:border-white/20 hover:bg-white/[0.05] hover:text-white"
                    }`}
                  >
                    <span>
                      <span className="block text-sm font-medium">
                        {item.label}
                      </span>
                      <span className="mt-0.5 block text-xs text-white/45">
                        {item.hint}
                      </span>
                    </span>
                    <span
                      className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${
                        active
                          ? "border-white bg-white text-black"
                          : "border-white/20"
                      }`}
                    >
                      {active ? <Check className="size-3" /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="space-y-3">
            <legend className="text-xs font-medium text-white/70">
              Allergens to avoid
            </legend>
            <div className="flex flex-wrap gap-2">
              {ALLERGENS.map((item) => {
                const active = knownAllergens.includes(item.value);
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    disabled={pending}
                    onClick={() => toggleAllergen(item.value)}
                    className={`inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-sm transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                      active
                        ? "border-white bg-white text-black"
                        : "border-white/12 bg-white/[0.03] text-white/70 hover:border-white/25 hover:text-white"
                    }`}
                  >
                    {active ? <Check className="size-3.5" /> : null}
                    {item.label}
                  </button>
                );
              })}
            </div>
            <div className="space-y-2 pt-1">
              <label
                htmlFor="profile-custom-allergens"
                className="text-xs font-medium text-white/70"
              >
                Other allergens
              </label>
              <Input
                id="profile-custom-allergens"
                name="custom_allergens"
                value={customAllergens}
                onChange={(event) => setCustomAllergens(event.target.value)}
                disabled={pending}
                placeholder="Comma-separated, e.g. mustard, sesame"
                className="h-11 border-white/10 bg-white/[0.04] px-3.5"
              />
            </div>
          </fieldset>

          <div className="space-y-2">
            <label htmlFor="profile-address" className="text-xs font-medium text-white/70">
              Delivery address
            </label>
            <Input
              id="profile-address"
              name="address_line"
              autoComplete="street-address"
              value={addressLine}
              onChange={(event) => setAddressLine(event.target.value)}
              disabled={pending}
              required
              maxLength={250}
              placeholder="Flat, building, street, area"
              className="h-11 border-white/10 bg-white/[0.04] px-3.5"
            />
          </div>

          <div className="max-w-xs space-y-2">
            <label htmlFor="profile-budget" className="text-xs font-medium text-white/70">
              Default budget (INR)
            </label>
            <Input
              id="profile-budget"
              name="default_budget_inr"
              type="number"
              inputMode="numeric"
              min={1}
              max={100000}
              step={1}
              value={budget}
              onChange={(event) => setBudget(event.target.value)}
              disabled={pending}
              required
              className="h-11 border-white/10 bg-white/[0.04] px-3.5"
            />
            <p className="text-xs text-white/40">
              Genie warns you when an order goes over this amount.
            </p>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-white/15 bg-white/[0.05] px-3.5 py-2.5 text-sm text-white/85"
            >
              {error}
            </p>
          ) : null}

          <div className="flex flex-col-reverse gap-3 border-t border-white/10 pt-6 sm:flex-row sm:items-center sm:justify-end">
            <Button
              asChild
              variant="outline"
              size="lg"
              className="h-11 rounded-xl border-white/12 bg-white/[0.03] hover:bg-white/[0.08]"
            >
              <Link href="/">Cancel</Link>
            </Button>
            <motion.div whileHover={{ y: -1 }} whileTap={{ scale: 0.985 }}>
              <Button
                type="submit"
                size="lg"
                disabled={pending}
                className="h-11 w-full rounded-xl bg-white px-6 text-black shadow-[0_0_34px_-14px_rgba(255,255,255,0.9)] hover:bg-white/85 sm:w-auto"
              >
                {pending ? (
                  <>
                    <LoaderCircle className="size-4 animate-spin" />
                    Saving…
                  </>
                ) : (
                  "Save profile"
                )}
              </Button>
            </motion.div>
          </div>
        </form>
      </motion.section>
    </main>
  );
}
