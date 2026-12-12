import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountSnapshot,
  clearAccountSession,
  rememberDevice,
  rememberedDeviceSnapshot,
  resetAccountStoresForTests,
  saveAccountSession,
  type AccountSession,
} from "../../../lib/ente/account";
import { EnteAccountForm } from "./EnteAccountForm";

vi.mock("../../../api/client/baseUrl", () => ({
  apiBaseUrl: () => "https://journiv.example",
}));

// This host runs heavily loaded; the default 5 s flakes on render alone.
vi.setConfig({ testTimeout: 25_000 });

/**
 * The three states of the account section, with no network and no crypto:
 * signed in, remembered-and-locked (phase 2c), and a fresh sign-in form.
 * Unlocking itself is covered end to end in lib/ente/account.test.ts.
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

  it("forget this device returns to the full sign-in form", async () => {
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    await waitFor(() => expect(rememberedDeviceSnapshot()).toBeNull());
    expect(screen.getByLabelText("Email")).toBeTruthy();
    // The fresh form re-offers the remember opt-in.
    expect(screen.getByText("Remember this device")).toBeTruthy();
  });

  it("sign out clears the tab session and the remembered device together", async () => {
    saveAccountSession(SESSION);
    rememberDevice(SESSION);
    render(<EnteAccountForm museumUrl="https://ente.example" />);

    expect(screen.getByText("Signed in")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(accountSnapshot()).toBeNull());
    expect(rememberedDeviceSnapshot()).toBeNull();
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });
});
