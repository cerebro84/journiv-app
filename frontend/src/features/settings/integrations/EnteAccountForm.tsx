import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  accountSnapshot,
  clearAccountSession,
  clearPendingRevocation,
  completeTwoFactor,
  forgetDevice,
  loginWithPassword,
  isRevocationDurable,
  markRevocationPending,
  otherRememberedDevices,
  rememberDevice,
  rememberedDeviceFor,
  rememberedDeviceSnapshot,
  revocationsUnreadable,
  readRememberedDeviceFromStorage,
  retryPendingRevocations,
  pendingRevocationsSnapshot,
  revokeAccountToken,
  saveAccountSession,
  subscribeAccount,
  subscribeRememberedDevice,
  subscribeRevocationPending,
  TwoFactorRequiredError,
  unlockRememberedDevice,
  type AccountSession,
} from "../../../lib/ente/account";
import { EnteProxyClient } from "../../../lib/ente/api";
import { Button } from "../../../components/ui/button";
import { Checkbox } from "../../../components/ui/checkbox";
import { Input } from "../../../components/ui/input";
import { SettingsRow, SettingsSection } from "../SettingsSection";

/**
 * Sign in to an Ente account (phase 2a), and reopen one (phase 2c).
 *
 * Custody: the password exists only inside the login call — never stored,
 * never persisted, never sent to journiv's database; only SRP proof math
 * crosses the network. The museum token and the account master key live in
 * this tab's sessionStorage and die with it.
 *
 * "Remember this device" persists the token and the (ciphertext-only)
 * keyAttributes in localStorage, never the master key: reopening asks for the
 * password once and unwraps the key here. Sign out asks museum to revoke this
 * session first (best-effort) and then clears both stores; forgetting a
 * remembered device revokes its token too, and says so when that fails.
 *
 * Two-factor flow: the first login step fails with TwoFactorRequiredError;
 * the KEK is held only in this component's ref until the TOTP step swaps it
 * for the sealed token. Unlock after a remembered sign-in asks for no code —
 * the token was already issued and TOTP guards its issuance.
 */
export function EnteAccountForm({ museumUrl }: { museumUrl: string }) {
  // Reactive: both stores settle without a remount.
  const session = useSyncExternalStore(subscribeAccount, accountSnapshot);
  const remembered = useSyncExternalStore(
    subscribeRememberedDevice,
    rememberedDeviceSnapshot,
  );
  // Tokens this tab could not revoke yet: shown, and retryable, until they
  // succeed.
  const pendingRevocations = useSyncExternalStore(
    subscribeRevocationPending,
    pendingRevocationsSnapshot,
  );
  const clientRef = useRef<EnteProxyClient | null>(null);
  const getClient = () => (clientRef.current ??= new EnteProxyClient());
  const kekRef = useRef<Uint8Array | null>(null);
  const totpSessionIdRef = useRef<string | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [rememberOnDevice, setRememberOnDevice] = useState(false);
  const [awaitingTotp, setAwaitingTotp] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Bumped by "Forget this device" and by unmount: an unlock already
  // awaiting Argon2id must not resurrect a session (or post a stale error)
  // once the record is gone or this screen is no longer showing.
  const unlockEpoch = useRef(0);

  useEffect(() => {
    return () => {
      // Leaving the screen mid-unlock abandons the attempt.
      unlockEpoch.current++;
    };
  }, []);

  const locked = !session && remembered !== null;

  // The record for the session on screen. `remembered` is the newest record
  // globally, which belongs to whichever sign-in happened last — a different
  // token as soon as two records coexist. Using it for a signed-in session
  // claimed "Remembered" for a device that was not, and offered a Forget that
  // silently did nothing.
  const sessionRecord = session ? rememberedDeviceFor(session.token) : null;

  // Records for OTHER tokens: they hold live museum tokens but no screen
  // showed them, because only the newest record is displayed. Surfaced here
  // so the user can find and forget them.
  const currentToken = session?.token ?? remembered?.token ?? null;
  const otherRecords =
    currentToken === null ? [] : otherRememberedDevices(currentToken);

  // The choice the user last made, readable from an async completion that
  // closed over an older render (the checkbox stays live while signing in).
  const rememberChoice = useRef(false);

  const reset = () => {
    setEmail("");
    setPassword("");
    setTotp("");
    setAwaitingTotp(false);
    kekRef.current = null;
    totpSessionIdRef.current = null;
    setPending(false);
    setNotice(null);
  };

  const finishLogin = (next: AccountSession) => {
    saveAccountSession(next);
    // Read the choice now, not from the render that started the request: the
    // checkbox stays live while the login is in flight, and whichever way it
    // was last set is what the user chose to persist.
    if (rememberChoice.current) rememberDevice(next);
    // A record for a DIFFERENT token is another sign-in's — possibly another
    // tab's or another account's. Only this token's own record is this
    // sign-in's to drop (round 6: the shared cell could delete it).
    else forgetDevice(next.token);
    reset();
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
        const next = await completeTwoFactor(getClient(), {
          code: totp.trim(),
          twoFactorSessionId: sessionId,
          kek,
        });
        finishLogin({ ...next, email: email.trim() });
        return;
      }
      const next = await loginWithPassword(getClient(), email.trim(), password);
      finishLogin(next);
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

  const unlock = async () => {
    if (!remembered) return;
    const epoch = ++unlockEpoch.current;
    const device = remembered;
    setError(null);
    setPending(true);
    try {
      const next = await unlockRememberedDevice(device, password);
      if (unlockEpoch.current !== epoch) return; // forgotten or unmounted
      // The record must still be the one this attempt started with: another
      // tab may have forgotten or replaced it while Argon2id ran. The epoch
      // cannot see that, and the `storage` event that updates the cache can
      // arrive after the KDF finishes — so read storage itself, and compare
      // the account as well as the token (a re-remembered record with the
      // same token but another account is still a different record).
      const live = readRememberedDeviceFromStorage();
      if (
        live === null ||
        live.token !== device.token ||
        live.userId !== device.userId ||
        live.email !== device.email
      ) {
        setPassword("");
        setError(
          "this device's remembered sign-in changed while unlocking — sign in again",
        );
        return;
      }
      saveAccountSession(next);
      setPassword("");
    } catch (err) {
      if (unlockEpoch.current !== epoch) return;
      setError(
        err instanceof Error ? err.message : "could not unlock this device",
      );
    } finally {
      if (unlockEpoch.current === epoch) setPending(false);
    }
  };

  // One in flight at a time: a second Forget while the first is still
  // revoking would read a record the first has already deleted.
  // One revocation in flight at a time, shared by Forget, Retry and Sign out:
  // two requests for the same token would race, and a duplicate that failed
  // after the original succeeded would claim a token was kept that was in
  // fact revoked.
  const revoking = useRef(false);

  const forget = async () => {
    if (revoking.current) return;
    revoking.current = true;
    // Anything already awaiting the KDF is now stale.
    unlockEpoch.current++;
    setError(null);
    setNotice(null);
    try {
      await attemptForget();
    } finally {
      revoking.current = false;
    }
  };

  /** Revoke the remembered token (locked only), then drop the record. */
  /**
   * Forget every remembered record that is not the one on screen.
   *
   * These are not the user's current device: nothing depends on their tokens,
   * so each is parked, revoked at museum, and dropped on confirmation — the
   * same rule as forgetting a locked device. Dropping the record alone would
   * be worse than leaving it visible: the handle would go, and the session it
   * names would stay open and un-revocable.
   */
  const attemptForgetOthers = async (tokens: string[]): Promise<void> => {
    if (revoking.current) return;
    revoking.current = true;
    setPending(true);
    try {
      for (const token of tokens) {
        markRevocationPending(token);
        const durable = isRevocationDurable(token);
        if (await revokeAccountToken(getClient(), token)) {
          clearPendingRevocation(token);
          forgetDevice(token);
          continue;
        }
        // Unconfirmed: a durable, readable park hands the retry to the
        // warning row and the record can go. A memory-only park — or a store
        // we cannot read back, in which case the warning may not render
        // either — is the only copy left, so the record stays.
        if (durable && !revocationsUnreadable()) forgetDevice(token);
      }
    } finally {
      revoking.current = false;
      setPending(false);
    }
  };

  const attemptForget = async (): Promise<void> => {
    // Locked means there is no live session, so the remembered token is
    // disposable: revoke it before dropping the last copy. Signed in, the
    // live session's token is still in use — leave it to Sign out.
    const disposableToken = locked ? (remembered?.token ?? null) : null;
    if (!disposableToken) {
      // Signed in: the narrow action drops ONLY this session's own record if
      // one exists for it; another token's record is not ours to delete.
      const ownToken = session?.token ?? null;
      if (ownToken) forgetDevice(ownToken);
      setPassword("");
      return;
    }
    // Park before deleting, and keep the record when the park did not reach
    // storage: that record IS the only handle a reload would still have. The
    // token is dropped from the record only once it is durably parked, or
    // once its revocation is confirmed.
    markRevocationPending(disposableToken);
    const durable = isRevocationDurable(disposableToken);
    setPassword("");
    setPending(true);
    try {
      if (await revokeAccountToken(getClient(), disposableToken)) {
        forgetDevice(disposableToken);
        return;
      }
      // Unconfirmed. Durable, readable park: the record's job is done, drop
      // it — the warning row now carries the retry. Memory-only park (or a
      // store whose contents cannot be read back): keep the record, or a
      // reload would leave no copy of a session still open at museum.
      if (durable && !revocationsUnreadable()) forgetDevice(disposableToken);
    } finally {
      setPending(false);
    }
  };

  const retryRevocation = async () => {
    if (revoking.current) return;
    revoking.current = true;
    setPending(true);
    setNotice(null);
    try {
      const stillPending = await retryPendingRevocations(getClient());
      if (stillPending.length > 0) {
        const count =
          stillPending.length === 1
            ? "A sign-in token"
            : `${stillPending.length} sign-in tokens`;
        setNotice(
          `${count} could not be confirmed revoked yet. ${
            stillPending.length === 1 ? "It is" : "They are"
          } kept in this tab — retry when your Ente server is reachable, or revoke the session in Ente if the device was lost.`,
        );
      }
    } finally {
      revoking.current = false;
      setPending(false);
    }
  };

  const signOut = async () => {
    // Never gate the LOCAL exit: a user who wants out must get out even while
    // another revocation is in flight. Only the network call is skipped when
    // one is already running (it would be a duplicate, and the token it is
    // revoking may be this very session's).
    if (revoking.current) {
      // Park it anyway: this click cannot revoke, so the token is live with
      // no other handle the moment the session goes. If the in-flight call is
      // revoking this very token, its confirmation clears the park
      // (`revokeAccountToken`), so the warning disappears instead of lying.
      const token = session?.token ?? null;
      if (token) markRevocationPending(token);
      clearAccountSession();
      return;
    }
    revoking.current = true;
    // Not gated on `pending`: an unlock can be several seconds of Argon2id,
    // and a user who wants out must not be told to wait for it.
    const token = session?.token ?? null;
    setError(null);
    setPending(true);
    let revoked = false;
    try {
      // Museum's /users/logout terminates exactly the session whose token is
      // presented. Best-effort: offline, the local sign-out still completes.
      if (token) revoked = await revokeAccountToken(getClient(), token);
    } finally {
      // Park BEFORE the session (and its record) is cleared: this token is
      // still open at museum, and the park is the only handle a reload would
      // have. Without it the warning lived in component state only and
      // vanished on navigation, leaving a live token nobody could find.
      if (!revoked && token) markRevocationPending(token);
      revoking.current = false;
      clearAccountSession();
      setPending(false);
    }
    if (!revoked) {
      // The parked-token row below carries the warning and the retry; saying
      // it twice reads as two separate problems.
      setNotice(
        "Signed out on this device. This session's token could not be revoked yet — retry below, or revoke it in Ente.",
      );
    }
  };

  return (
    <SettingsSection
      title="Ente account"
      intro="Sign in with your Ente account to browse every album you own — not just shared ones. Your password never leaves this browser: the login is SRP, and only handshake math crosses Journiv's proxy. Account keys stay in this tab."
      footer={
        session ? (
          <>
            {sessionRecord && (
              <Button
                variant="ghost"
                onClick={() => {
                  void forget();
                }}
              >
                {pending ? "Forgetting…" : "Forget this device"}
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={() => {
                void signOut();
              }}
            >
              {pending ? "Signing out…" : "Sign out"}
            </Button>
          </>
        ) : locked ? (
          <Button
            variant="default"
            disabled={pending || password.length === 0}
            onClick={() => {
              void unlock();
            }}
          >
            {pending ? "Unlocking…" : "Unlock"}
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
      {pendingRevocations.length > 0 && (
        <SettingsRow label="Sign-in token">
          <p className="jv-caption" role="alert">
            {pendingRevocations.length === 1
              ? "A sign-in token from this tab may still be valid: its revocation has not been confirmed."
              : `${pendingRevocations.length} sign-in tokens from this tab may still be valid: their revocation has not been confirmed.`}{" "}
            Retry once it is reachable — or revoke the session in Ente if the
            device was lost. They are kept in this tab until then, and forgotten
            when the tab closes.
          </p>
          <Button
            variant="ghost"
            onClick={() => {
              void retryRevocation();
            }}
          >
            Retry revocation
          </Button>
        </SettingsRow>
      )}
      {notice && (
        <SettingsRow label="Notice">
          <p className="jv-caption" role="alert">
            {notice}
          </p>
        </SettingsRow>
      )}
      {otherRecords.length > 0 && (
        <SettingsRow label="Also remembered">
          <p className="jv-settings-row__readonly">
            {otherRecords.length === 1
              ? "1 other sign-in on this device"
              : `${otherRecords.length} other sign-ins on this device`}
          </p>
          <p className="jv-caption">
            Each holds a sign-in token that is still valid but is not shown
            anywhere else. Forgetting them signs those sessions out at Ente too.
          </p>
          <Button
            variant="ghost"
            disabled={pending}
            onClick={() => {
              void attemptForgetOthers(
                otherRecords.map((record) => record.token),
              );
            }}
          >
            {pending ? "Forgetting…" : "Forget them"}
          </Button>
        </SettingsRow>
      )}
      {session ? (
        <>
          <SettingsRow label="Status">
            <p className="jv-settings-row__readonly">Signed in</p>
            <p className="jv-caption">
              {session.email} — account keys kept in this tab only
            </p>
          </SettingsRow>
          {sessionRecord && (
            <SettingsRow label="This device">
              <p className="jv-settings-row__readonly">Remembered</p>
              <p className="jv-caption">
                The sign-in token is kept here; the key is not.
              </p>
            </SettingsRow>
          )}
        </>
      ) : locked ? (
        <>
          <SettingsRow label="Account">
            <p className="jv-settings-row__readonly">{remembered.email}</p>
            <p className="jv-caption">
              Remembered on this device. Only the sign-in token and encrypted
              key details are stored — unlocking needs your password.
            </p>
          </SettingsRow>
          <SettingsRow
            label="Password"
            htmlFor="ente-account-unlock-password"
            description="Unlocks the account key in this tab. No code is asked for: the sign-in token was issued when you logged in."
          >
            <Input
              id="ente-account-unlock-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <Button
              variant="ghost"
              onClick={() => {
                void forget();
              }}
            >
              Forget this device
            </Button>
          </SettingsRow>
          {error && (
            <p className="jv-caption jv-immich-mode__album-error" role="alert">
              {error}
            </p>
          )}
        </>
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
          <SettingsRow
            label="Remember this device"
            htmlFor="ente-account-remember"
            description="Keeps only your sign-in token here. The key is never stored — you type your password once to unlock after reopening."
          >
            <Checkbox
              id="ente-account-remember"
              checked={rememberOnDevice}
              onCheckedChange={(on) => {
                rememberChoice.current = on === true;
                setRememberOnDevice(on === true);
              }}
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
