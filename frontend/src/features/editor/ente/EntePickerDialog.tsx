import { useEffect, useMemo, useRef, useState } from "react";
import type { EnteAlbumAsset } from "../../../lib/ente/album";
import { AppAdaptiveDialog } from "../../../components/journiv/AppAdaptiveDialog";
import { StatusView } from "../../../components/journiv/StatusView";
import {
  AssetGridPicker,
  AssetGridPickerFooter,
} from "../../media/AssetGridPicker";
import { useEnteAssetSource } from "./enteAssetSource";
import { EnteAlbumSelect } from "./EnteAlbumSelect";
import { EntePhotoSortSelect } from "./EntePhotoSortSelect";

/**
 * Picker for the linked Ente public album. Thumbnails are decrypted in the
 * browser from ciphertext fetched through journiv's proxy — the album key
 * never leaves this tab (docs/ente-integration.md).
 */
export function EntePickerDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (assets: EnteAlbumAsset[]) => void;
}) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const {
    source,
    resolve,
    hasKey,
    albums,
    selectedAlbumId,
    onAlbumChange,
    photoSort,
    onPhotoSortChange,
  } = useEnteAssetSource(open);

  useEffect(() => {
    if (open) setSelectedIds([]);
  }, [open]);

  const confirmLabel = useMemo(() => {
    const n = selectedIds.length;
    if (n === 0) return "Add";
    return `Add ${n} ${n === 1 ? "item" : "items"}`;
  }, [selectedIds.length]);

  const confirm = () => {
    const assets = resolve(selectedIds);
    onOpenChange(false);
    setSelectedIds([]);
    if (assets.length) onPick(assets);
  };

  const footer = (
    <AssetGridPickerFooter
      selectedCount={selectedIds.length}
      confirmLabel={confirmLabel}
      onClear={() => setSelectedIds([])}
      onConfirm={confirm}
    />
  );

  return (
    <AppAdaptiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add from Ente"
      description="Photos stay encrypted in Ente; Journiv links to them and decrypts thumbnails in your browser only."
      footer={footer}
      size="lg"
      bodyRef={bodyRef}
    >
      {!hasKey ? (
        <StatusView
          title="No Ente account in this tab"
          description="Sign in with your Ente account (Settings → Providers → Ente), or link an album share link. Keys never leave your browser."
        />
      ) : (
        <>
          <div className="jv-picker__album-row">
            <EnteAlbumSelect
              albums={albums}
              selectedAlbumId={selectedAlbumId}
              onAlbumChange={(id) => {
                setSelectedIds([]);
                onAlbumChange(id);
              }}
            />
            <EntePhotoSortSelect
              sort={photoSort}
              onSortChange={onPhotoSortChange}
            />
          </div>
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
            onConfirm={confirm}
            confirmLabel={confirmLabel}
            scrollRef={bodyRef}
            hideFooter
          />
        </>
      )}
    </AppAdaptiveDialog>
  );
}
