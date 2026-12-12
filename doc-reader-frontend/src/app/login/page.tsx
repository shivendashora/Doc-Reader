"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { AuthLayout, Field, FormError, SubmitButton } from "@/components/auth-form";
import { getToken, login } from "@/lib/api";
import { useSearchString } from "@/lib/use-client";

export default function LoginPage() {
  const router = useRouter();
  const params = new URLSearchParams(useSearchString());
  const [typedEmail, setEmail] = useState<string | null>(null);
  const email = typedEmail ?? params.get("email") ?? "";
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notice = params.has("registered")
    ? "Account created. You can log in now."
    : params.has("expired")
      ? "Your session ended. Log in again to continue."
      : null;

  useEffect(() => {
    if (getToken()) router.replace("/chat");
  }, [router]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await login(email.trim(), password);
      router.replace("/chat");
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <AuthLayout
      title="Log in"
      subtitle="Welcome back. Your documents are where you left them."
      footer={
        <>
          New here?{" "}
          <Link href="/signup" className="font-medium text-accent underline-offset-2 hover:underline">
            Create an account
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} className="space-y-4">
        {notice && !error && (
          <p className="rounded border border-accent/20 bg-accent-soft px-3 py-2 text-sm text-accent">{notice}</p>
        )}
        <FormError message={error} />
        <Field
          label="Email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={busy}
        />
        <Field
          label="Password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
        <SubmitButton busy={busy} busyLabel="Logging in…">
          Log in
        </SubmitButton>
      </form>
    </AuthLayout>
  );
}
