import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { IntegrationStatusResponse } from "../../../api/generated/types.gen";
import {
  StatusPill,
  type StatusPillTone,
} from "../../../components/journiv/StatusPill";
import { immichConnectionState } from "./immichStatus";

/**
 * The at-a-glance connection state for a catalogue row. Derives from the same
 * pure `immichConnectionState` the detail form uses, and renders through the
 * shared `StatusPill` (docs/architecture/frontend.md).
 */
export function IntegrationStatusPill({
  configured,
  status,
  unavailable = false,
  signedIn = false,
}: {
  /** The instance exposes this provider at all (`immich_base_url` present). */
  configured: boolean;
  status: IntegrationStatusResponse | undefined;
  /** The status request itself failed — we cannot say connected or not. */
  unavailable?: boolean;
  /**
   * The browser holds a signed-in Ente account session. Account sign-in is
   * browser-side only and creates no server row, so the server status alone
   * reads "Not connected" for a user who is in fact signed in.
   */
  signedIn?: boolean;
}) {
  const { t } = useLingui();
  const { label, tone } = unavailable
    ? { label: t`Status unavailable`, tone: "muted" as StatusPillTone }
    : resolve(configured, status, signedIn);
  return <StatusPill tone={tone} label={label} />;
}

function resolve(
  configured: boolean,
  status: IntegrationStatusResponse | undefined,
  signedIn = false,
): { label: string; tone: StatusPillTone } {
  if (!configured) return { label: i18n._(msg`Not available`), tone: "muted" };
  const state = immichConnectionState(status);
  if (!state.connected) {
    return signedIn
      ? { label: i18n._(msg`Signed in`), tone: "ok" }
      : { label: i18n._(msg`Not connected`), tone: "muted" };
  }
  if (state.hasError)
    return { label: i18n._(msg`Attention needed`), tone: "warn" };
  if (!state.active) return { label: i18n._(msg`Paused`), tone: "muted" };
  return { label: i18n._(msg`Connected`), tone: "ok" };
}
