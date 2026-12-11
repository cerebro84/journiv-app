import { useRef, useState, useSyncExternalStore } from "react";
import {
  accountSnapshot,
  clearAccountSession,
  completeTwoFactor,
  loginWithPassword,
  saveAccountSession,
  subscribeAccount,
  TwoFactorRequiredError,
} from "../../../lib/ente/account";
import { EnteProxyClient } from "../../../lib/ente/api";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { SettingsRow, SettingsSection } from "../SettingsSection";

/**
 * Sign in to an Ente account (phase 2a).
 *
 * Custody: the password exists only inside the login call — never stored,
 * never persisted, never sent to journiv's database; only SRP proof math
 * crosses the network. The museum token and the account master key live in
 * this tab's sessionStorage and die with it; the server holds nothing
 * (docs/ente-integration.md § phase 2 custody model).
 *
 * Two-factor flow: the first login step fails with TwoFactorRequiredError;
 * the KEK is held only in this component's ref until the TOTP step swaps it
 * for the sealed token.
 */
export function EnteAccountForm({ museumUrl }: { museumUrl: string }) {
  // Reactive: the signed-in state appears without a remount.
  const session = useSyncExternalStore(subscribeAccount, accountSnapshot);
  const clientRef = useRef<EnteProxyClient | null>(null);
  const getClient = () => (clientRef.current ??= new EnteProxyClient());
  const kekRef = useRef<Uint8Array | null>(null);
  const totpSessionIdRef = useRef<string | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [awaitingTotp, setAwaitingTotp] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setEmail("");
    setPassword("");
    setTotp("");
    setAwaitingTotp(false);
    kekRef.current = null;
    totpSessionIdRef.current = null;
    setPending(false);
  };

  const signIn = async () => {
    setError(null);
    setPending(true);
    try {
      if (awaitingTotp) {
        const kek = kekRef.current;
        const sessionId = totpSessionIdRef.current;
        if (!kek || !sessionId) {
          throw new Error("the login session expired — start again");
        }
        const session = await completeTwoFactor(getClient(), {
          code: totp.trim(),
          twoFactorSessionId: sessionId,
          kek,
        });
        saveAccountSession({ ...session, email: email.trim() });
        reset();
        return;
      }
      const session = await loginWithPassword(
        getClient(),
        email.trim(),
        password,
      );
      saveAccountSession(session);
      reset();
    } catch (err) {
      if (err instanceof TwoFactorRequiredError) {
        // Keep the KEK and the pending session id only in this component's
        // refs until the TOTP step — nothing durable. The password's job is
        // done; drop it from state now.
        kekRef.current = err.kek;
        totpSessionIdRef.current = err.twoFactorSessionId;
        setPassword("");
        setAwaitingTotp(true);
        return;
      }
      setError(
        err instanceof Error ? err.message : "could not sign in to Ente",
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <SettingsSection
      title="Ente account"
      intro="Sign in with your Ente account to browse every album you own — not just shared ones. Your password never leaves this browser: the login is SRP, and only handshake math crosses Journiv's proxy. Account keys stay in this tab."
      footer={
        session ? (
          <Button variant="ghost" onClick={() => clearAccountSession()}>
            Sign out
          </Button>
        ) : (
          <Button
            variant="default"
            disabled={
              pending ||
              email.trim().length === 0 ||
              password.length === 0 ||
              (awaitingTotp && totp.trim().length === 0)
            }
            onClick={() => {
              void signIn();
            }}
          >
            {pending ? "Signing in…" : awaitingTotp ? "Verify code" : "Sign in"}
          </Button>
        )
      }
    >
      <SettingsRow label="Server">
        <p className="jv-settings-row__readonly">{museumUrl}</p>
      </SettingsRow>
      {session ? (
        <SettingsRow label="Status">
          <p className="jv-settings-row__readonly">Signed in</p>
          <p className="jv-caption">
            {session.email} — account keys kept in this tab only
          </p>
        </SettingsRow>
      ) : (
        <>
          <SettingsRow label="Email" htmlFor="ente-account-email">
            <Input
              id="ente-account-email"
              type="email"
              autoComplete="off"
              autoCapitalize="none"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow
            label="Password"
            htmlFor="ente-account-password"
            description="Never sent anywhere — the login is SRP, so only proof math crosses the network."
          >
            <Input
              id="ente-account-password"
              type="password"
              autoComplete="off"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </SettingsRow>
          {awaitingTotp && (
            <SettingsRow
              label="Two-factor code"
              htmlFor="ente-account-totp"
              description="The 6-digit code from your authenticator app."
            >
              <Input
                id="ente-account-totp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={totp}
                onChange={(event) => setTotp(event.target.value)}
              />
              <Button
                variant="ghost"
                onClick={() => {
                  kekRef.current = null;
                  totpSessionIdRef.current = null;
                  setAwaitingTotp(false);
                  setError(null);
                }}
              >
                Start over
              </Button>
            </SettingsRow>
          )}
          {error && (
            <p className="jv-caption jv-immich-mode__album-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </SettingsSection>
  );
}
