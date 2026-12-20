import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountSnapshot,
  clearAccountSession,
  rememberDevice,
  rememberedDeviceFor,
  rememberedDeviceSnapshot,
  resetAccountStoresForTests,
  pendingRevocationsSnapshot,
  revocationsUnreadable,
  saveAccountSession,
  unlockRememberedDevice,
  type AccountSession,
} from "../../../lib/ente/account";
import { EnteProxyClient } from "../../../lib/ente/api";
import { EnteAccountForm } from "./EnteAccountForm";

vi.mock("../../../api/client/baseUrl", () => ({
  apiBaseUrl: () => "https://journiv.example",
}));

// The form is exercised without crypto: unlock is stubbed per test, and the
// real chain is covered end to end in lib/ente/account.test.ts.
vi.mock("../../../lib/ente/account", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../lib/ente/account")>();
  return {
    ...actual,
    unlockRememberedDevice: vi.fn(actual.unlockRememberedDevice),
  };
});

// This host runs heavily loaded; the default 5 s flakes on render alone.
vi.setConfig({ testTimeout: 25_000 });

/**
 * The three states of the account section: signed in, remembered-and-locked
 * (phase 2c), and a fresh sign-in form — plus the two actions that are easy
 * to wire wrong: a successful unlock, and Forget while an unlock is in
 * flight.
 */
const SESSION: AccountSession = {
  email: "writer@example.com",
  userId: 7,
  token: "museum-token",
  masterKeyB64: "bWFzdGVyLWtleQ==",
  keyAttributes: {
    kekSalt: "c2FsdA==",
    encryptedKey: "ZW5j",
    keyDecryptionNonce: "bm9uY2U=",
    publicKey: "cHVi",
    encryptedSecretKey: "ZXNr",
    secretKeyDecryptionNonce: "c2tu",
    memLimit: 8192,
    opsLimit: 1,
  },
};

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetAccountStoresForTests();
  vi.restoreAllMocks();
});

afterEach(() => {
  clearAccountSession();
});

describe("Ente account form", () => {
  it("a failed sign-in with the remember box unticked writes no record", async () => {
    // HONEST LIMIT: this holds a login open and toggles the box, but the
    // login then fails, so `finishLogin` never runs. It pins the negative
    // half (an unticked box writes nothing) and cannot distinguish the fixed
    // ref read from the old captured-closure read. The positive half needs a
    // successful SRP + Argon2id login inside a suite that already owns the
    // account store, and a second login for the same account would collide
    // with the first's remember record. Until that harness exists, the
    // completion path is covered by inspection of `finishLogin`, not here.
    let release: () => void = () => {};
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const login = vi
      .spyOn(EnteProxyClient.prototype, "srpAttributes")
      .mockImplementation(async () => {
        await parked;
        throw new Error("stop here");
      });
    const start = () => {
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "writer@example.com" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "correct horse battery staple" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    };

    // 1. Ticked at start, unticked while the login runs: nothing persisted.
    render(<EnteAccountForm museumUrl="https://ente.example" />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Remember this device" }),
    );
    start();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Remember this device" }),
    );
    release();
    await waitFor(() => expect(screen.getByText("stop here")).toBeTruthy(), {
      timeout: 20_000,
    });
    expect(login).toHaveBeenCalledTimes(1);
    // finishLogin is only reached on success, so this pins the earlier half:
    // an unticked box at the end never records anything.
    expect(localStorage.getItem(`ente:device:${SESSION.token}`)).toBeNull();
  });

  it("renders a remembered device locked — only the password is asked for", async () => {
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    expect(screen.getByText("writer@example.com")).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    // No full login form and no second-factor step: the token already exists.
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.queryByLabelText("Two-factor code")).toBeNull();
    // Unlock is offered but inert until the password is typed.
    const unlock = screen.getByRole("button", {
      name: "Unlock",
    }) as HTMLButtonElement;
    expect(unlock.disabled).toBe(true);
  });

  it("unlocks with the password and shows the signed-in state", async () => {
    vi.mocked(unlockRememberedDevice).mockResolvedValueOnce(SESSION);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));

    await waitFor(() => expect(screen.getByText("Signed in")).toBeTruthy());
    expect(accountSnapshot()?.token).toBe(SESSION.token);
    // The form drops the plaintext password on success.
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("forget this device returns to the full sign-in form", async () => {
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await waitFor(() => expect(rememberedDeviceSnapshot()).toBeNull());
    expect(screen.getByLabelText("Email")).toBeTruthy();
    // The fresh form re-offers the remember opt-in (unchecked by default).
    expect(screen.getByText("Remember this device")).toBeTruthy();
    const remember = screen.getByRole("checkbox", {
      name: "Remember this device",
    });
    expect(remember.getAttribute("aria-checked")).toBe("false");
  });

  it("forgetting a locked device also revokes its recorded token", async () => {
    const revoke = vi
      .spyOn(EnteProxyClient.prototype, "accountLogout")
      .mockResolvedValue(undefined);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith(SESSION.token));
    expect(rememberedDeviceSnapshot()).toBeNull();
    expect(screen.queryByText(/may still be valid/)).toBeNull();
  });

  it("says so, and retries, when forgetting cannot reach the server", async () => {
    const revoke = vi
      .spyOn(EnteProxyClient.prototype, "accountLogout")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    // The record is gone but the token may not be: say so, do not claim it.
    await waitFor(() =>
      expect(screen.getByText(/may still be valid/)).toBeTruthy(),
    );
    expect(rememberedDeviceSnapshot()).toBeNull();
    expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]);

    fireEvent.click(screen.getByRole("button", { name: "Retry revocation" }));
    await waitFor(() => expect(pendingRevocationsSnapshot()).toStrictEqual([]));
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/may still be valid/)).toBeNull();
  });

  it("refuses to commit an unlock whose record changed while it ran", async () => {
    let finish: (session: AccountSession) => void = () => {};
    vi.mocked(unlockRememberedDevice).mockImplementationOnce(
      () =>
        new Promise<AccountSession>((resolve) => {
          finish = resolve;
        }),
    );
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    // Another tab replaced the record while Argon2id was running; the epoch
    // cannot see that, so the live record is compared at commit time.
    rememberDevice({ ...SESSION, token: "another-tab-token" });
    await act(async () => {
      finish(SESSION);
    });

    await waitFor(() =>
      expect(screen.getByText(/remembered sign-in changed/)).toBeTruthy(),
    );
    expect(accountSnapshot()).toBeNull();
    expect(screen.queryByText("Signed in")).toBeNull();
  });

  it("reads storage at commit time — another tab's Forget is seen without its event", async () => {
    let finish: (session: AccountSession) => void = () => {};
    vi.mocked(unlockRememberedDevice).mockImplementationOnce(
      () =>
        new Promise<AccountSession>((resolve) => {
          finish = resolve;
        }),
    );
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    // Delete the record the way another tab does: storage only. The module
    // cache still holds the old record, because jsdom never delivers the
    // `storage` event — exactly the race the cache-based check missed.
    localStorage.removeItem(`ente:device:${SESSION.token}`);
    expect(rememberedDeviceSnapshot()?.token).toBe(SESSION.token);
    await act(async () => {
      finish(SESSION);
    });

    await waitFor(() =>
      expect(screen.getByText(/remembered sign-in changed/)).toBeTruthy(),
    );
    expect(accountSnapshot()).toBeNull();
  });

  it("a deferred unlock cannot resurrect a session after Forget", async () => {
    let finish: (session: AccountSession) => void = () => {};
    // Not Once: the form may mount a second time after Forget, and a stub that
    // was consumed would fall back to the real crypto chain in the stub.
    vi.mocked(unlockRememberedDevice).mockImplementation(
      () =>
        new Promise<AccountSession>((resolve) => {
          finish = resolve;
        }),
    );
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    // The record goes away while Argon2id is still running. Forget awaits its
    // revocation, so the fresh form only appears once that settles.
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await act(async () => {
      finish(SESSION);
    });

    await waitFor(() => expect(screen.queryByText("Unlocking…")).toBeNull(), {
      timeout: 5000,
    });
    expect(accountSnapshot()).toBeNull();
    expect(screen.queryByText("Signed in")).toBeNull();
  });

  it("an unlock torn down by navigation commits nothing", async () => {
    let finish: (session: AccountSession) => void = () => {};
    vi.mocked(unlockRememberedDevice).mockImplementationOnce(
      () =>
        new Promise<AccountSession>((resolve) => {
          finish = resolve;
        }),
    );
    rememberDevice(SESSION);
    const { unmount } = render(
      <EnteAccountForm museumUrl="https://ente.example" />,
    );

    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    // Navigating away rebuilds settings with query defaults, so the form is
    // torn down rather than hidden — the attempt must die with it.
    unmount();
    await act(async () => {
      finish(SESSION);
    });
    expect(accountSnapshot()).toBeNull();
  });

  it("keeps the remembered record when the token could not be parked durably", async () => {
    // Storage refuses the park, so a reload would lose the token unless the
    // record stays. The revocation is offline, so nothing is confirmed.
    // Restored in `finally`: a throwing setItem left in place makes every
    // later test's `rememberDevice` a silent no-op.
    //
    // The spy is on `Storage.prototype`, which is only how a park is written:
    // `src/test/setup.ts` gives `localStorage` an own-property `setItem` (it
    // still writes) while `sessionStorage` stays jsdom's prototype-based
    // Storage (it throws). Normalising that asymmetry would turn this test
    // into a confusing failure — the record would never land either.
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    try {
      vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockRejectedValue(
        new Error("offline"),
      );
      rememberDevice(SESSION);
      render(<EnteAccountForm museumUrl="https://ente.example" />);
      fireEvent.click(
        screen.getByRole("button", { name: "Forget this device" }),
      );
      await waitFor(() =>
        expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]),
      );
      // The record is the only durable handle left: it must still be there.
      expect(rememberedDeviceSnapshot()?.token).toBe(SESSION.token);
      expect(
        localStorage.getItem(`ente:device:${SESSION.token}`),
      ).not.toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it("drops the record once the park is durable, even if revocation is unconfirmed", async () => {
    vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockRejectedValue(
      new Error("offline"),
    );
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await waitFor(() => expect(rememberedDeviceSnapshot()).toBeNull());
    expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]);
    expect(screen.getByText(/may still be valid/)).toBeTruthy();
  });

  it("a failed Forget leaves a retry that can be run twice without diverging", async () => {
    // Reached from the LOCKED state, which is the only state where Forget
    // parks a token: the locked footer has no Sign out, so the in-flight
    // Sign-out path cannot be entered from here at all. What this pins is the
    // consequence that matters — an offline Forget keeps the warning and a
    // second attempt neither duplicates nor loses the parked token.
    let calls = 0;
    const logout = vi
      .spyOn(EnteProxyClient.prototype, "accountLogout")
      .mockImplementation(async () => {
        calls++;
        throw new Error("offline");
      });
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await waitFor(() =>
      expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]),
    );
    expect(screen.getByText(/may still be valid/)).toBeTruthy();
    expect(rememberedDeviceSnapshot()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry revocation" }));
    await waitFor(() =>
      expect(screen.getByText(/could not be confirmed revoked/)).toBeTruthy(),
    );
    // Still exactly one parked token, after two failed attempts.
    expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]);
    expect(logout.mock.calls.length).toBeGreaterThan(1);
    expect(calls).toBe(logout.mock.calls.length);
  });

  it("a second Sign out never invents a warning for a token that was revoked", async () => {
    // The second click cannot revoke — a request is already in flight — so it
    // parks the token, which is the safe direction. If the in-flight call is
    // revoking this very token, its confirmation must clear that park, or the
    // row would tell the user to retry a token museum has just deleted.
    saveAccountSession(SESSION);
    // A box, not a plain `let`: TypeScript narrows a `let` to `null` here
    // because the assignment happens inside a callback it cannot see.
    const pending: { release: (() => void) | null } = { release: null };
    vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          pending.release = resolve;
        }),
    );
    render(<EnteAccountForm museumUrl="https://ente.example" />);
    const button = screen.getByRole("button", { name: "Sign out" });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(accountSnapshot()).toBeNull());
    expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]);

    pending.release?.();
    await waitFor(() => expect(pendingRevocationsSnapshot()).toStrictEqual([]));
    expect(screen.queryByText(/may still be valid/)).toBeNull();
  });

  it("keeps the record when the pending store cannot be read", async () => {
    // Fail closed: the retry lives in sessionStorage, and if that store cannot
    // be enumerated the warning may not render. Dropping the record then would
    // delete the only handle to a token that is still live.
    rememberDevice(SESSION);
    vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockRejectedValue(
      new Error("offline"),
    );
    const originalKey = Storage.prototype.key;
    const spy = vi.spyOn(Storage.prototype, "key").mockImplementation(function (
      this: Storage,
      index: number,
    ) {
      if (this === sessionStorage) throw new Error("store unavailable");
      return originalKey.call(this, index);
    });
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));

    await waitFor(() => expect(revocationsUnreadable()).toBe(true));
    expect(rememberedDeviceFor(SESSION.token)).not.toBeNull();
    // The record is still on screen, so the user can act on it. Await the
    // re-render: the unreadable flag can flip before React paints the card,
    // which made this assertion flake on a loaded host.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Unlock" })).toBeTruthy(),
    );
    spy.mockRestore();
  });

  it("surfaces other remembered sign-ins and forgets them on request", async () => {
    // The locked state is where records most often coexist: sign in with
    // Remember, close the tab, sign in again elsewhere. The older record
    // holds a live token that nothing used to show.
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    const older = {
      ...SESSION,
      token: "older-sign-in",
      email: "older@example.com",
    };
    rememberDevice(older);
    const logout = vi
      .spyOn(EnteProxyClient.prototype, "accountLogout")
      .mockResolvedValue(undefined);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    expect(screen.getByText("1 other sign-in on this device")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Forget them" }));

    await waitFor(() => expect(screen.queryByText(/other sign-in/)).toBeNull());
    // Dropping the record alone would leave that session open at museum with
    // no handle left to revoke it, so the revocation comes first.
    expect(logout).toHaveBeenCalledWith("older-sign-in");
    expect(rememberedDeviceFor(older.token)).toBeNull();
    expect(pendingRevocationsSnapshot()).toStrictEqual([]);
    // The record the user is looking at is not the one forgotten.
    expect(rememberedDeviceFor(SESSION.token)?.token).toBe(SESSION.token);
  });

  it("a signed-in session is only 'Remembered' if its own record exists", async () => {
    // `remembered` is the NEWEST record overall, which belongs to whichever
    // sign-in happened last. Reading it here claimed "Remembered" for a
    // session that was not, and offered a Forget that did nothing.
    saveAccountSession(SESSION);
    rememberDevice({ ...SESSION, token: "another-sign-in" });
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    expect(screen.queryByText("Remembered")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Forget this device" }),
    ).toBeNull();
    // The other record is still accounted for, with its own action.
    expect(screen.getByText("1 other sign-in on this device")).toBeTruthy();
  });

  it("an offline Sign out parks its token, and the warning survives the state change", async () => {
    // With another record present the form lands on that record's locked
    // screen, which used to render no warning at all — and the token was not
    // parked, so nothing could retry it either.
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    rememberDevice({ ...SESSION, token: "another-sign-in" });
    vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockRejectedValue(
      new Error("offline"),
    );
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Forget this device" }),
      ).toBeTruthy(),
    );
    expect(screen.getByText(/could not be revoked yet/)).toBeTruthy();
    // The parked row carries the retry; the notice only says the local exit
    // happened.
    expect(screen.getByText(/may still be valid/)).toBeTruthy();
    expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]);
  });

  it("an unconfirmed revocation warns instead of losing the handle", async () => {
    // Museum unreachable: the record must not vanish without a trace while
    // the session it named is still open.
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    const older = { ...SESSION, token: "older-sign-in" };
    rememberDevice(older);
    vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockRejectedValue(
      new Error("offline"),
    );
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget them" }));

    await waitFor(() =>
      expect(
        screen.getByText(/revocation has not been confirmed/),
      ).toBeTruthy(),
    );
    // The park is durable, so the retry lives in the warning row and the
    // record's job is done.
    expect(pendingRevocationsSnapshot()).toStrictEqual(["older-sign-in"]);
    expect(rememberedDeviceFor(older.token)).toBeNull();
  });

  it("forget while signed in keeps the tab session", async () => {
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await waitFor(() => expect(rememberedDeviceSnapshot()).toBeNull());
    expect(accountSnapshot()?.token).toBe(SESSION.token);
    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(screen.queryByText("This device")).toBeNull();
  });

  it("sign out revokes the session token and clears both stores", async () => {
    const revoke = vi
      .spyOn(EnteProxyClient.prototype, "accountLogout")
      .mockResolvedValue(undefined);
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(accountSnapshot()).toBeNull());
    expect(revoke).toHaveBeenCalledWith(SESSION.token);
    expect(rememberedDeviceSnapshot()).toBeNull();
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("still signs out locally when the server cannot revoke", async () => {
    vi.spyOn(EnteProxyClient.prototype, "accountLogout").mockRejectedValue(
      new Error("offline"),
    );
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(accountSnapshot()).toBeNull());
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.getByText(/could not be revoked yet/)).toBeTruthy();
    // Parked, so the warning survives this screen and carries a retry.
    expect(pendingRevocationsSnapshot()).toStrictEqual([SESSION.token]);
  });
});
