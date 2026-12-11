import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "../../../api/client/api";
import type { IntegrationStatusResponse } from "../../../api/generated/types.gen";
import { queryKeys } from "../../../api/query/keys";
import {
  parseAlbumLink,
  toServerSideLink,
  type ParsedAlbumLink,
} from "../../../lib/ente/link";
import { clearAllAlbumKeys, saveAlbumKey } from "../../../lib/ente/sessionKey";
import { AppConfirmDialog } from "../../../components/journiv/AppConfirmDialog";
import { Button } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { useSettingsDirty } from "../SettingsModal";
import { SettingsRow, SettingsSection } from "../SettingsSection";
import "./integrations.css";

/**
 * Connect a public Ente album by pasting its share link.
 *
 * The link is split in the browser: only the fragment-free URL and its `?t=`
 * token go to the server (`share_link` + `access_token` credentials); the
 * `#key` fragment is kept here and in `sessionStorage` for this tab only.
 * The server can list ciphertext but can never decrypt it — that is the
 * custody boundary (docs/ente-integration.md).
 */
export function EnteConnectForm({
  museumUrl,
  status,
}: {
  /** Museum API origin from instance config (ENTE_BASE_URL), not user input. */
  museumUrl: string;
  status: IntegrationStatusResponse;
}) {
  const qc = useQueryClient();
  const connected = status.status === "connected";
  const hasError = Boolean(status.last_error);
  const [link, setLink] = useState("");
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  const trimmed = link.trim();
  const parsed = useMemo((): {
    link: string | null;
    error: string | null;
    parsed?: ParsedAlbumLink;
  } => {
    if (!trimmed) {
      return { link: null, error: null };
    }
    try {
      const p = parseAlbumLink(trimmed);
      return { link: toServerSideLink(p), error: null, parsed: p };
    } catch (error) {
      return {
        link: null,
        error:
          error instanceof Error ? error.message : "not a valid album link",
      };
    }
  }, [trimmed]);

  const dirty = connected ? hasError && trimmed.length > 0 : trimmed.length > 0;
  useSettingsDirty(dirty);

  const refreshStatus = () =>
    qc.invalidateQueries({ queryKey: queryKeys.integrationStatus("ente") });

  const save = useMutation({
    mutationFn: async () => {
      if (!parsed.parsed) {
        throw new Error(parsed.error ?? "not a valid album link");
      }
      // Only the fragment-free link and the token cross the wire.
      await api.connectEnte({
        access_token: parsed.parsed.accessToken,
        share_link: parsed.link,
      });
      // Server accepted: swap the tab's album key set — a re-link to a
      // different album must not leave the old key around (the picker reads
      // the first stored key).
      clearAllAlbumKeys();
      saveAlbumKey(parsed.parsed.accessToken, parsed.parsed.collectionKey);
    },
    onSuccess: async () => {
      setLink("");
      await refreshStatus();
    },
  });

  const disconnect = useMutation({
    mutationFn: async () => {
      await api.disconnectEnte();
      clearAllAlbumKeys();
    },
    onSuccess: async () => {
      setDisconnectOpen(false);
      await refreshStatus();
    },
  });

  // The link field stays visible while connected: pasting a (different) album
  // link is the re-link path, so the "Re-link album" button is never dead.
  const showLinkField = true;

  return (
    <div className="jv-settings__body">
      <SettingsSection
        title="Ente"
        intro="Link a public Ente album. Ente is end-to-end encrypted: the album key in the link’s #fragment never leaves your browser — Journiv stores only the link without the fragment, and the server can list encrypted photos but never decrypt them."
        footer={
          <>
            {connected && (
              <Button variant="ghost" onClick={() => setDisconnectOpen(true)}>
                Disconnect
              </Button>
            )}
            <Button
              variant="default"
              disabled={save.isPending || !parsed.link}
              onClick={() => save.mutate()}
            >
              {save.isPending
                ? connected
                  ? "Saving…"
                  : "Linking…"
                : connected
                  ? "Re-link album"
                  : "Link album"}
            </Button>
          </>
        }
      >
        <SettingsRow label="Server">
          <p className="jv-settings-row__readonly">{museumUrl}</p>
        </SettingsRow>

        <SettingsRow label="Status">
          <p className="jv-settings-row__readonly">
            {connected
              ? status.is_active
                ? "Connected"
                : "Connected (paused)"
              : "Not connected"}
          </p>
          {connected && status.external_user_id && (
            <p className="jv-caption">
              Album collection {status.external_user_id} — key kept in this tab
              only
            </p>
          )}
        </SettingsRow>

        {showLinkField && (
          <SettingsRow
            label="Album link"
            htmlFor="ente-link"
            description={
              hasError
                ? "Re-paste the album link to restore the connection."
                : connected
                  ? "Paste another album's share link to re-link. The #key part stays in this browser."
                  : "Create a public album in Ente and copy its share link. The #key part stays in this browser."
            }
          >
            <Input
              id="ente-link"
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://…/?t=…#…"
              value={link}
              onChange={(event) => setLink(event.target.value)}
            />
            {parsed.error && (
              <p
                className="jv-caption jv-immich-mode__album-error"
                role="alert"
              >
                {parsed.error}
              </p>
            )}
          </SettingsRow>
        )}
      </SettingsSection>

      {hasError && (
        <p className="jv-settings__alert" role="alert">
          Ente reported a connection problem: {status.last_error}
        </p>
      )}
      {save.isError && (
        <p className="jv-settings__alert" role="alert">
          The album link couldn’t be saved. Your entered link is still here.
        </p>
      )}

      <AppConfirmDialog
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        title="Disconnect Ente?"
        description="Journiv will stop listing this album and the album key stored in this tab is removed. Entries that already attach Ente photos keep their references."
        confirmLabel="Disconnect"
        destructive
        pending={disconnect.isPending}
        onConfirm={() => disconnect.mutateAsync()}
      >
        {disconnect.isError && (
          <p className="jv-settings__alert" role="alert">
            Ente couldn’t be disconnected. Try again.
          </p>
        )}
      </AppConfirmDialog>
    </div>
  );
}
