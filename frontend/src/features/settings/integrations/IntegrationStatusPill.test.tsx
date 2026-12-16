import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IntegrationStatusPill } from "./IntegrationStatusPill";

/**
 * The pill's precedence, pinned: "Signed in" (browser Ente account session,
 * no server row) upgrades only the not-connected branch — an unconfigured
 * instance still reads "Not available", and a failed status request still
 * reads "Status unavailable".
 */
describe("IntegrationStatusPill", () => {
  it("reads Signed in for a browser account session with no server row", () => {
    render(<IntegrationStatusPill configured signedIn status={undefined} />);
    expect(screen.getByText("Signed in")).toBeTruthy();
  });

  it("reads Not connected without a browser session", () => {
    render(<IntegrationStatusPill configured status={undefined} />);
    expect(screen.getByText("Not connected")).toBeTruthy();
  });

  it("keeps Not available ahead of Signed in when unconfigured", () => {
    render(
      <IntegrationStatusPill configured={false} signedIn status={undefined} />,
    );
    expect(screen.getByText("Not available")).toBeTruthy();
  });

  it("keeps Status unavailable ahead of Signed in when the request failed", () => {
    render(
      <IntegrationStatusPill
        configured
        signedIn
        unavailable
        status={undefined}
      />,
    );
    expect(screen.getByText("Status unavailable")).toBeTruthy();
  });
});
