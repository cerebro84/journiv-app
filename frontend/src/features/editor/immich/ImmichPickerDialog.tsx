import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ImportMode,
  IntegrationAssetResponse,
} from "../../../api/generated/types.gen";
import { formatLocale } from "../../../app/i18n/i18n";
import type { EnteAlbumAsset } from "../../../lib/ente/album";
import { AppAdaptiveDialog } from "../../../components/journiv/AppAdaptiveDialog";
import { StatusView } from "../../../components/journiv/StatusView";
import { Button } from "../../../components/ui/button";
import { Spinner } from "../../../components/ui/spinner";
import {
  browserTimeZone,
  isIsoDay,
  zonedDayRangeUtc,
} from "../../../lib/datetime";
import {
  AssetGridPicker,
  AssetGridPickerFooter,
} from "../../media/AssetGridPicker";
import { useEnteAssetSource } from "../ente/enteAssetSource";
import { EnteAlbumSelect } from "../ente/EnteAlbumSelect";
import { EntePhotoSortSelect } from "../ente/EntePhotoSortSelect";
import { useImmichAssetSource } from "./immichAssetSource";
import "./immichPicker.css";

export type ImmichConnectionState =
  | "connected"
  | "disconnected"
  | "error"
  | "loading";

type Tab = "device" | "immich" | "ente";

function formatShortDay(isoDate: string): string {
  return new Intl.DateTimeFormat(formatLocale(), {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T12:00:00Z`));
}

export function ImmichPickerDialog({
  open,
  onOpenChange,
  connection,
  importMode,
  date,
  dateTimezone,
  defaultToDate = true,
  onPickDevice,
  onPickImmich,
  ente,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connection: ImmichConnectionState;
  importMode: ImportMode;
  /** Entry's local calendar day (`YYYY-MM-DD`). When set, offers a filter for
   *  photos from that day alongside the full library. */
  date?: string;
  /** IANA timezone for interpreting `date` into a UTC search window. */
  dateTimezone?: string;
  /** Whether the picker opens filtered to `date` (default `true`). Pass `false`
   *  for a brand-new entry dated today so the full library remains default. */
  defaultToDate?: boolean;
  onPickDevice: () => void;
  onPickImmich: (assets: IntegrationAssetResponse[]) => void;
  /** Present only when an Ente album is linked; adds an "Ente" tab. */
  ente?: { onPick: (assets: EnteAlbumAsset[]) => void };
}) {
  const { t } = useLingui();
  const usable = connection === "connected";
  const loading = connection === "loading";
  const enteAvailable = Boolean(ente);
  const validDate = isIsoDay(date) ? date : undefined;
  const availableDateRange = useMemo(() => {
    if (!validDate) return undefined;
    const range = zonedDayRangeUtc(
      validDate,
      dateTimezone || browserTimeZone(),
    );
    if (!range) return undefined;
    return { taken_after: range.takenAfter, taken_before: range.takenBefore };
  }, [validDate, dateTimezone]);
  const canFilterByDate = Boolean(availableDateRange);
  const [tab, setTab] = useState<Tab>(usable || loading ? "immich" : "device");
  const [filterByDate, setFilterByDate] = useState<boolean>(
    canFilterByDate && defaultToDate,
  );
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const bodyRef = useRef<HTMLDivElement>(null);

  const dateRange = filterByDate ? availableDateRange : undefined;

  const dateLabel = useMemo(
    () =>
      canFilterByDate && validDate ? formatShortDay(validDate) : undefined,
    [canFilterByDate, validDate],
  );

  const emptyForDate = useMemo(
    () =>
      canFilterByDate && filterByDate
        ? {
            title: t`No Immich photos from this day`,
            description: t`Nothing was found in Immich for ${dateLabel}.`,
            action: (
              <Button
                variant="secondary"
                onClick={() => {
                  setSelectedIds([]);
                  setFilterByDate(false);
                }}
              >
                <Trans>Browse all photos</Trans>
              </Button>
            ),
          }
        : undefined,
    [canFilterByDate, filterByDate, dateLabel, t],
  );

  // Only reach for the library once it can actually be shown.
  const { source, resolve } = useImmichAssetSource(
    open && usable && tab === "immich",
    { range: dateRange, empty: emptyForDate },
  );
  const enteSource = useEnteAssetSource(
    open && enteAvailable && tab === "ente",
  );

  // Re-seed the tab and date filter each time the dialog opens; drop stale selection.
  useEffect(() => {
    if (open) {
      setTab(usable || loading ? "immich" : "device");
      setFilterByDate(canFilterByDate && defaultToDate);
      setSelectedIds([]);
    }
  }, [open, usable, loading, canFilterByDate, defaultToDate]);

  const setDateFilter = (next: boolean) => {
    if (next === filterByDate) return;
    setFilterByDate(next);
    setSelectedIds([]);
  };

  const confirmLabel = plural(selectedIds.length, {
    0: "Add",
    one: "Add # item",
    other: "Add # items",
  });

  const chooseDevice = () => {
    onOpenChange(false);
    onPickDevice();
  };

  const confirmImmich = () => {
    const assets = resolve(selectedIds);
    onOpenChange(false);
    setSelectedIds([]);
    if (assets.length) onPickImmich(assets);
  };

  const confirmEnte = () => {
    const assets = enteSource.resolve(selectedIds);
    onOpenChange(false);
    setSelectedIds([]);
    if (assets.length) ente?.onPick(assets);
  };

  const description =
    tab === "immich"
      ? importMode === "copy"
        ? t`Files you add are copied into Journiv.`
        : t`Files stay in Immich; Journiv links to them.`
      : tab === "ente"
        ? t`Files stay end-to-end encrypted in Ente; Journiv links to them and decrypts thumbnails in your browser only.`
        : t`Choose photos, videos or audio from this device.`;

  const headerExtra = (
    <div className="jv-immich-picker__controls">
      <div
        className="jv-immich-picker__tabs"
        role="tablist"
        aria-label={t`Media source`}
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "device"}
          className="jv-immich-picker__tab"
          onClick={() => {
            setTab("device");
            setSelectedIds([]);
          }}
        >
          <Trans>This device</Trans>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "immich"}
          className="jv-immich-picker__tab"
          onClick={() => {
            setTab("immich");
            setSelectedIds([]);
          }}
        >
          <Trans>Immich</Trans>
        </button>
        {enteAvailable && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "ente"}
            className="jv-immich-picker__tab"
            onClick={() => {
              setTab("ente");
              setSelectedIds([]);
            }}
          >
            <Trans>Ente</Trans>
          </button>
        )}
      </div>
      {tab === "immich" && usable && canFilterByDate && (
        // biome-ignore lint/a11y/useSemanticElements: grouped segmented toggle buttons expose aria-pressed.
        <div
          className="jv-immich-picker__tabs"
          role="group"
          aria-label={t`Filter Immich photos`}
        >
          <button
            type="button"
            aria-pressed={filterByDate}
            className="jv-immich-picker__tab"
            onClick={() => setDateFilter(true)}
          >
            <Trans>From {dateLabel}</Trans>
          </button>
          <button
            type="button"
            aria-pressed={!filterByDate}
            className="jv-immich-picker__tab"
            onClick={() => setDateFilter(false)}
          >
            <Trans>All photos</Trans>
          </button>
        </div>
      )}
    </div>
  );

  const footer =
    tab === "device" ? (
      <Button variant="default" onClick={chooseDevice}>
        <Trans>Choose files</Trans>
      </Button>
    ) : tab === "ente" ? (
      <AssetGridPickerFooter
        selectedCount={selectedIds.length}
        confirmLabel={confirmLabel}
        onClear={() => setSelectedIds([])}
        onConfirm={confirmEnte}
      />
    ) : usable ? (
      <AssetGridPickerFooter
        selectedCount={selectedIds.length}
        confirmLabel={confirmLabel}
        onClear={() => setSelectedIds([])}
        onConfirm={confirmImmich}
      />
    ) : undefined;

  return (
    <AppAdaptiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t`Add media`}
      description={description}
      headerExtra={headerExtra}
      footer={footer}
      size="lg"
      bodyRef={bodyRef}
    >
      {tab === "device" ? (
        <p className="jv-body">
          <Trans>
            Photos, videos and audio on this device attach directly.
          </Trans>
        </p>
      ) : tab === "ente" ? (
        !enteSource.hasKey ? (
          <StatusView
            title={t`No Ente album linked in this tab`}
            description={t`Link the album in Settings → Providers → Ente, then reopen this picker. The album key never leaves your browser.`}
          />
        ) : (
          <>
            <div className="jv-picker__album-row">
              <EnteAlbumSelect
                albums={enteSource.albums}
                selectedAlbumId={enteSource.selectedAlbumId}
                onAlbumChange={(id) => {
                  setSelectedIds([]);
                  enteSource.onAlbumChange(id);
                }}
              />
              <EntePhotoSortSelect
                sort={enteSource.photoSort}
                onSortChange={enteSource.onPhotoSortChange}
              />
            </div>
            <AssetGridPicker
              source={enteSource.source}
              selectedIds={selectedIds}
              onToggle={(id) =>
                setSelectedIds((current) =>
                  current.includes(id)
                    ? current.filter((existing) => existing !== id)
                    : [...current, id],
                )
              }
              onClear={() => setSelectedIds([])}
              onConfirm={confirmEnte}
              confirmLabel={confirmLabel}
              scrollRef={bodyRef}
              hideFooter
            />
          </>
        )
      ) : usable ? (
        <AssetGridPicker
          source={source}
          selectedIds={selectedIds}
          onToggle={(id) =>
            setSelectedIds((current) =>
              current.includes(id)
                ? current.filter((existing) => existing !== id)
                : [...current, id],
            )
          }
          onClear={() => setSelectedIds([])}
          onConfirm={confirmImmich}
          confirmLabel={confirmLabel}
          scrollRef={bodyRef}
          hideFooter
        />
      ) : loading ? (
        <StatusView
          role="status"
          icon={<Spinner />}
          title={t`Loading Immich connection…`}
        />
      ) : (
        <StatusView
          title={
            connection === "error"
              ? t`Immich needs reconnecting`
              : t`Immich isn’t connected`
          }
          description={t`Connect it in Settings → Integrations, then reopen this picker.`}
        />
      )}
    </AppAdaptiveDialog>
  );
}
