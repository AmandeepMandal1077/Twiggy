"use client";

import { ArrowRight, LoaderCircle, Sparkles } from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isErrorEnvelope } from "@/lib/api-client";

interface AuthFormProps {
  mode: "login" | "signup";
}

export function AuthForm({ mode }: AuthFormProps) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isSignup = mode === "signup";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setError(null);
    if (isSignup && !name.trim()) {
      setError("Please enter your name.");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    setPending(true);
    try {
      const response = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isSignup
            ? { name: name.trim(), email: email.trim(), password }
            : { email: email.trim(), password },
        ),
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        if (isErrorEnvelope(payload)) {
          const { message, hint } = payload.error;
          setError(hint ? `${message} ${hint}` : message);
        } else {
          setError("Authentication failed. Please try again.");
        }
        return;
      }
      router.replace(isSignup ? "/profile" : "/");
      router.refresh();
    } catch {
      setError("Could not reach Twiggy. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="relative flex min-h-dvh items-center justify-center overflow-hidden px-4 py-10 sm:px-6">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-72 bg-gradient-to-b from-white/[0.06] to-transparent" />
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
        className="glass-panel relative w-full max-w-md rounded-3xl p-6 sm:p-8"
      >
        <Link
          href="/"
          className="mb-8 inline-flex items-center gap-2.5 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex size-9 items-center justify-center rounded-xl border border-white/15 bg-white text-black shadow-[0_0_28px_-8px_rgba(255,255,255,0.8)]">
            <Sparkles className="size-4" />
          </span>
          <span className="text-lg font-semibold tracking-tight">
            Twiggy Genie
          </span>
        </Link>

        <div className="mb-7 space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
            {isSignup ? "Create your account" : "Welcome back"}
          </h1>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {isSignup
              ? "Set up your delivery profile, then let Genie find and order your next meal."
              : "Sign in to chat with Genie, review the cart, and place orders."}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {isSignup ? (
            <div className="space-y-2">
              <label htmlFor="auth-name" className="text-xs font-medium text-white/70">
                Name
              </label>
              <Input
                id="auth-name"
                name="name"
                autoComplete="name"
                placeholder="Aarav Sharma"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                disabled={pending}
                className="h-11 border-white/10 bg-white/[0.04] px-3.5"
              />
            </div>
          ) : null}

          <div className="space-y-2">
            <label htmlFor="auth-email" className="text-xs font-medium text-white/70">
              Email
            </label>
            <Input
              id="auth-email"
              name="email"
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              disabled={pending}
              className="h-11 border-white/10 bg-white/[0.04] px-3.5"
            />
          </div>

          <div className="space-y-2">
            <label htmlFor="auth-password" className="text-xs font-medium text-white/70">
              Password
            </label>
            <Input
              id="auth-password"
              name="password"
              type="password"
              autoComplete={isSignup ? "new-password" : "current-password"}
              placeholder="At least 8 characters"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              minLength={8}
              disabled={pending}
              className="h-11 border-white/10 bg-white/[0.04] px-3.5"
            />
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-white/15 bg-white/[0.05] px-3.5 py-2.5 text-sm text-white/85"
            >
              {error}
            </p>
          ) : null}

          <motion.div whileHover={{ y: -1 }} whileTap={{ scale: 0.985 }}>
            <Button
              type="submit"
              size="lg"
              disabled={pending}
              className="h-11 w-full rounded-xl bg-white text-black shadow-[0_0_34px_-14px_rgba(255,255,255,0.9)] hover:bg-white/85"
            >
              {pending ? (
                <>
                  <LoaderCircle className="size-4 animate-spin" />
                  {isSignup ? "Creating account…" : "Signing in…"}
                </>
              ) : (
                <>
                  {isSignup ? "Create account" : "Sign in"}
                  <ArrowRight className="size-4" />
                </>
              )}
            </Button>
          </motion.div>
        </form>

        <div className="mt-6 flex items-center gap-3">
          <span className="h-px flex-1 bg-white/10" />
          <span className="text-[11px] uppercase tracking-[0.18em] text-white/40">
            {isSignup ? "Already have an account?" : "New to Twiggy?"}
          </span>
          <span className="h-px flex-1 bg-white/10" />
        </div>

        <Button
          asChild
          variant="outline"
          size="lg"
          className="mt-4 h-11 w-full rounded-xl border-white/12 bg-white/[0.03] hover:bg-white/[0.08]"
        >
          <Link href={isSignup ? "/login" : "/signup"}>
            {isSignup ? "Sign in instead" : "Create an account"}
          </Link>
        </Button>
      </motion.div>
    </main>
  );
}
