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
  rememberedDeviceSnapshot,
  resetAccountStoresForTests,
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
  it("renders a remembered device locked — only the password is asked for", () => {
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
  });

  it("a deferred unlock cannot resurrect a session after Forget", async () => {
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
    // The record goes away while Argon2id is still running.
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await act(async () => {
      finish(SESSION);
    });

    await waitFor(() => expect(screen.getByLabelText("Email")).toBeTruthy());
    expect(accountSnapshot()).toBeNull();
    expect(screen.queryByText("Signed in")).toBeNull();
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
    expect(screen.getByText(/may still be valid/)).toBeTruthy();
  });
});
