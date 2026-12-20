import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Check,
  Expand,
  ImageOff,
  Loader2,
  Lock,
  Paperclip,
  TriangleAlert,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type {
  MomentMediaResponse,
  MomentResponse,
} from "../../api/generated/types.gen";
import { cx } from "../../lib/cx";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { EnteProxyClient } from "../../lib/ente/api";
import {
  openEnteFullFile,
  useEnteMediaPreview,
} from "../../lib/ente/useEnteMediaPreview";
import { mediaPath } from "../../lib/mediaUrl";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { WaveformPlayer } from "./media/WaveformPlayer";
import "./momentMedia.css";
import type { MomentMediaState } from "./useMomentMedia";

/**
 * A Moment's media gallery.
 *
 * Two treatments, one data source:
 *
 * - `variant="content"` (default, the Reader): full-bleed, uncropped, one
 *   column — this media *is* the entry's content. `alt_text` is alt text, never
 *   a caption. Media referenced inline by the prose is excluded so it does not
 *   appear twice.
 * - `variant="tray"` (the Editor): a labelled panel of small cropped
 *   thumbnails — media *attached to the Moment* that is not in the entry yet.
 *   `excludePaths` marks an item as already added rather than hiding it, so
 *   "Add to entry" has a visible before/after. See docs/features/editor.md.
 *
 * The component stays presentational and Quill-free; the Editor passes
 * `renderItemAction` for the per-item "Add to entry" control.
 */
type MomentMediaGalleryProps = {
  moment: MomentResponse;
  media: MomentMediaState;
  /**
   * Paths of media already rendered inline in the prose. Matched on path
   * because the signature query string differs between the copy hydrated into
   * the document and the copy returned by the media endpoint. In `content`
   * mode these items are hidden; in `tray` mode they are shown as "Added".
   */
  excludePaths?: ReadonlySet<string>;
  /** `"content"` (default) or `"tray"`. */
  variant?: "content" | "tray";
  /**
   * Optional per-item control. The Editor uses it for "Add to entry"; the
   * Reader passes nothing. Return a falsy value for an item the action does not
   * apply to (e.g. a `media_type` the editor cannot place inline) — that item
   * still renders as a plain attachment. Not called for items already added.
   */
  renderItemAction?: (item: MomentMediaResponse) => ReactNode;
  /**
   * Open a ready image or video full screen. `content` variant only. The image
   * becomes the button; a video keeps its native controls and gets a small
   * corner "expand" control instead, so play/seek/volume are untouched.
   */
  onOpenItem?: (id: string) => void;
};

/** What assistive tech calls one audio item: its alt text, else just "audio". */
const audioLabel = (item: MomentMediaResponse) =>
  item.alt_text?.trim() || "audio";

export function MomentMediaGallery(props: MomentMediaGalleryProps) {
  if ((props.moment.media_count ?? 0) === 0) return null;
  return props.variant === "tray" ? (
    <MediaTray {...props} />
  ) : (
    <ContentGallery {...props} />
  );
}

/* -------------------------------------------------------------------------
 * Reader: media as entry content.
 * ---------------------------------------------------------------------- */

function ContentGallery({
  media,
  excludePaths,
  renderItemAction,
  onOpenItem,
}: MomentMediaGalleryProps) {
  const { t } = useLingui();
  if (media.isLoading) {
    return (
      <div className="jv-media" role="status" aria-label={t`Loading media`}>
        <Skeleton className="jv-media__placeholder" />
      </div>
    );
  }

  // Known user content must not disappear without a word — but it must also not
  // block the writing, so this stays a quiet inline notice rather than a
  // pane-filling error.
  if (media.isError) {
    return (
      <div className="jv-media">
        <MediaError media={media} />
      </div>
    );
  }

  // An authoritative empty list beats a denormalised `media_count`: the count
  // lives on the Moment row and can drift. Nothing to retry, so stay silent.
  const items = (media.items ?? []).filter(
    (item) => !excludePaths?.has(mediaPath(item.signed_url ?? "")),
  );
  if (!items.length) return null;

  return (
    <div className="jv-media">
      {items.map((item) => (
        <MediaItem
          key={item.id}
          item={item}
          broken={Boolean(media.broken[item.id])}
          onLoadError={media.reportLoadFailure}
          action={renderItemAction?.(item)}
          onOpen={onOpenItem ? () => onOpenItem(item.id) : undefined}
        />
      ))}
    </div>
  );
}

function MediaItem({
  item,
  broken,
  onLoadError,
  action,
  onOpen,
}: {
  item: MomentMediaResponse;
  broken: boolean;
  onLoadError: (id: string) => void;
  action?: ReactNode;
  onOpen?: () => void;
}) {
  const { t } = useLingui();
  const status = item.upload_status ?? "completed";
  // The frame always reserves space. When the API reported dimensions it uses
  // the item's own ratio, so nothing is cropped and nothing shifts.
  const ratio =
    item.width && item.height ? `${item.width} / ${item.height}` : undefined;
  const frame = {
    className: "jv-media__frame",
    style: ratio ? { aspectRatio: ratio } : undefined,
  };
  const isPhoto = item.media_type === "image";

  // Ente rows carry no signed URL by design: the bytes are ciphertext, so the
  // tile decrypts the thumbnail locally (key lives in this browser tab).
  if (item.origin?.source === "ente") {
    return <EnteMediaItem item={item} frame={frame} action={action} />;
  }

  // The action attaches to a ready item only — there is nothing to add to the
  // prose while an item is still processing or is unavailable.
  const withAction = (body: ReactNode) =>
    action ? (
      <div className="jv-media__item">
        {body}
        <div className="jv-media__item-action">{action}</div>
      </div>
    ) : (
      body
    );

  if (status === "pending" || status === "processing") {
    return (
      <div {...frame} role="status">
        <span className="jv-media__note">
          <Loader2 className="jv-spin" aria-hidden="true" size={16} />
          <Trans>Processing</Trans>
        </span>
      </div>
    );
  }

  if (status === "failed" || broken || !item.signed_url) {
    return (
      <div {...frame}>
        <span className="jv-media__note">
          <ImageOff aria-hidden="true" size={16} />
          {isPhoto ? (
            <Trans>Photo unavailable</Trans>
          ) : (
            <Trans>Media unavailable</Trans>
          )}
        </span>
      </div>
    );
  }

  if (item.media_type === "video") {
    return withAction(
      <div {...frame}>
        {/* PROVISIONAL: verified against images only. See docs/known-gaps.md. */}
        {/* biome-ignore lint/a11y/useMediaCaption: Journiv has no caption or
            subtitle field on media, so there is nothing to attach a <track> to. */}
        <video
          className={cx("jv-media__element", "jv-media__element--contain")}
          src={item.signed_url}
          poster={item.signed_thumbnail_url ?? undefined}
          controls
          preload="metadata"
          onError={() => onLoadError(item.id)}
        />
        {onOpen && (
          <button
            type="button"
            className="jv-media__expand"
            onClick={onOpen}
            aria-label={t`Open video full screen`}
          >
            <Expand aria-hidden="true" size={16} />
          </button>
        )}
      </div>,
    );
  }

  if (item.media_type === "audio") {
    return withAction(
      <div className="jv-media__audio">
        <WaveformPlayer
          src={item.signed_url}
          peaks={item.waveform_peaks}
          durationHint={item.duration}
          label={audioLabel(item)}
          onLoadError={() => onLoadError(item.id)}
        />
      </div>,
    );
  }

  // A kind this build cannot preview (`media_type: "unknown"`). It stays a
  // visible Moment attachment — never dropped, never inserted — and the
  // consumer's action, if any, is expected to withhold itself for it.
  if (item.media_type !== "image") {
    return withAction(
      <div {...frame}>
        <span className="jv-media__note">
          <Paperclip aria-hidden="true" size={16} />
          <Trans>Attachment</Trans>
        </span>
      </div>,
    );
  }

  const picture = (
    <img
      className={cx("jv-media__element", "jv-media__element--contain")}
      src={item.signed_url}
      alt={item.alt_text ?? ""}
      width={item.width ?? undefined}
      height={item.height ?? undefined}
      loading="lazy"
      decoding="async"
      onError={() => onLoadError(item.id)}
    />
  );

  return withAction(
    <div {...frame}>
      {onOpen ? (
        <button
          type="button"
          className="jv-media__open"
          onClick={onOpen}
          aria-label={
            item.alt_text ? t`View photo: ${item.alt_text}` : t`View photo`
          }
        >
          {picture}
        </button>
      ) : (
        picture
      )}
    </div>,
  );
}

/**
 * One Ente-attached item. `origin.external_id` is the museum file id; the
 * thumbnail is fetched as ciphertext through the proxy and decrypted with
 * the per-file key (from the linked album's diff) in a worker. Until the
 * album is linked in this tab the tile shows a locked state — never a
 * broken-image glyph, because nothing is broken.
 */
function EnteMediaItem({
  item,
  frame,
  action,
}: {
  item: MomentMediaResponse;
  frame: { className: string; style?: { aspectRatio?: string } };
  action?: ReactNode;
}) {
  const { url, status, asset, mode } = useEnteMediaPreview(
    item.origin?.external_id,
  );
  const clientRef = useRef<EnteProxyClient | null>(null);
  const getClient = () => (clientRef.current ??= new EnteProxyClient());
  const noun = item.media_type === "image" ? "Photo" : "Media";
  // Phase 2b: clicking a ready image decrypts the ORIGINAL (on demand,
  // multi-megabyte) and opens it full screen in a self-contained overlay.
  const [full, setFull] = useState<{
    state: "closed" | "loading" | "open" | "error";
    url: string | null;
  }>({ state: "closed", url: null });

  const openFull = async () => {
    if (!asset) return;
    setFull({ state: "loading", url: null });
    try {
      const fullUrl = await openEnteFullFile(getClient(), asset, mode);
      setFull({ state: "open", url: fullUrl });
    } catch {
      setFull({ state: "error", url: null });
    }
  };

  const body = (
    <>
      {status === "locked" ? (
        <span className="jv-media__note">
          <Lock aria-hidden="true" size={16} />
          Ente {noun.toLowerCase()} — link the album in this browser tab to view
        </span>
      ) : status === "ready" && url ? (
        item.media_type === "image" ? (
          <button
            type="button"
            className="jv-media__open"
            onClick={() => {
              void openFull();
            }}
            aria-label={
              item.alt_text ? `View photo: ${item.alt_text}` : "View photo"
            }
            disabled={full.state === "loading"}
          >
            <img
              className={cx("jv-media__element", "jv-media__element--contain")}
              src={url}
              alt={item.alt_text ?? ""}
              width={item.width ?? undefined}
              height={item.height ?? undefined}
              loading="lazy"
              decoding="async"
            />
            {full.state === "loading" && (
              <span className="jv-media__note" role="status">
                <Loader2 className="jv-spin" aria-hidden="true" size={16} />
                Decrypting original…
              </span>
            )}
          </button>
        ) : (
          /* Video: the original decrypts the same way, but 2b keeps the
             phase-1 poster-only rendering (format support varies); the
             decrypted thumbnail still shows inline. */
          <img
            className={cx("jv-media__element", "jv-media__element--contain")}
            src={url}
            alt={item.alt_text ?? ""}
            width={item.width ?? undefined}
            height={item.height ?? undefined}
            loading="lazy"
            decoding="async"
          />
        )
      ) : status === "error" ? (
        <span className="jv-media__note">
          <ImageOff aria-hidden="true" size={16} />
          {noun} unavailable
        </span>
      ) : (
        <span className="jv-media__note" role="status">
          <Loader2 className="jv-spin" aria-hidden="true" size={16} />
          Decrypting…
        </span>
      )}
      {action && status === "ready" && (
        <div className="jv-media__item-action">{action}</div>
      )}
    </>
  );
  // Full screen for Ente rows is a self-contained overlay (phase 2b): the
  // shared lightbox is keyed on signed URLs, and Ente rows carry none —
  // its slides would need async on-demand decryption. Cross-slide
  // navigation between Ente and signed rows stays a future phase.
  const wrapped = (
    <div {...frame}>
      {body}
      {full.state === "open" && full.url && (
        <EnteImageViewer
          src={full.url}
          alt={item.alt_text ?? ""}
          onClose={() => setFull({ state: "closed", url: null })}
        />
      )}
      {full.state === "error" && (
        <span className="jv-media__note" role="alert">
          <ImageOff aria-hidden="true" size={16} />
          Original couldn’t be decrypted
        </span>
      )}
    </div>
  );
  return action && status !== "ready" ? (
    <div className="jv-media__item">{wrapped}</div>
  ) : (
    wrapped
  );
}

/**
 * Full-screen overlay for one decrypted Ente original, on the app's Radix
 * dialog primitive — focus trap, focus restore to the opener, and Esc come
 * from it. Self-contained on purpose (see the comment at its call site):
 * the shared lightbox is keyed on signed URLs, and an on-demand decrypt
 * cannot preload a slide list. A format the browser cannot render (HEIC,
 * for one) surfaces as an inline error.
 */
function EnteImageViewer({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const [broken, setBroken] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="flex h-screen max-h-none w-screen max-w-none items-center justify-center gap-0 border-0 bg-transparent p-0 ring-0"
        showCloseButton
      >
        <DialogTitle className="sr-only">{alt || "Ente photo"}</DialogTitle>
        {broken ? (
          <span className="jv-media__note">
            <ImageOff aria-hidden="true" size={16} />
            This format can’t be displayed in this browser
          </span>
        ) : (
          <img
            className="max-h-[96vh] max-w-[96vw] object-contain"
            src={src}
            alt={alt}
            onError={() => setBroken(true)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------
 * Editor: media as an attachment tray, distinct from the writing.
 * ---------------------------------------------------------------------- */

function MediaTray({
  media,
  excludePaths,
  renderItemAction,
}: MomentMediaGalleryProps) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);

  const shell = (body: ReactNode, extraHint?: ReactNode) => (
    <section
      className="jv-media jv-media--tray"
      aria-label={t`Attached to this moment`}
    >
      <div className="jv-media__tray-head">
        <span className="jv-media__tray-label">
          <Trans>On this moment</Trans>
        </span>
        {extraHint ?? (
          <p className="jv-media__tray-hint">
            <Trans>
              These attachments appear with this moment. Add any you also want
              in the entry.
            </Trans>
          </p>
        )}
      </div>
      {body}
    </section>
  );

  if (media.isLoading) {
    return shell(
      <div
        className="jv-media__tray-grid"
        role="status"
        aria-label={t`Loading media`}
      >
        <Skeleton className="jv-media__tile" />
        <Skeleton className="jv-media__tile" />
        <Skeleton className="jv-media__tile" />
      </div>,
    );
  }
  if (media.isError) {
    return shell(<MediaError media={media} />);
  }

  const items = media.items ?? [];
  if (!items.length) return null;

  const isAdded = (item: MomentMediaResponse) =>
    Boolean(excludePaths?.has(mediaPath(item.signed_url ?? "")));
  const addable = items.filter(
    (item) => (item.upload_status ?? "completed") !== "failed",
  );
  const addedCount = addable.filter(isAdded).length;
  const allAdded = addable.length > 0 && addedCount === addable.length;
  const collapsed = allAdded && !expanded;

  const toggle = allAdded ? (
    <Button
      variant="ghost"
      size="sm"
      className="jv-media__tray-toggle"
      onClick={() => setExpanded((value) => !value)}
    >
      {collapsed ? t`Show` : t`Hide`}
    </Button>
  ) : null;

  if (collapsed) {
    return shell(
      null,
      <div className="jv-media__tray-summary">
        <p className="jv-media__tray-hint">
          <Check aria-hidden="true" size={14} />
          {plural(addedCount, {
            one: "# attachment added to your entry",
            other: "# attachments added to your entry",
          })}
        </p>
        {toggle}
      </div>,
    );
  }

  return shell(
    <>
      {toggle && <div className="jv-media__tray-summary">{toggle}</div>}
      <ul className="jv-media__tray-grid">
        {items.map((item) => {
          const added = isAdded(item);
          return (
            <TrayTile
              key={item.id}
              item={item}
              added={added}
              broken={Boolean(media.broken[item.id])}
              onLoadError={media.reportLoadFailure}
              action={added ? null : renderItemAction?.(item)}
            />
          );
        })}
      </ul>
    </>,
  );
}

function TrayTile({
  item,
  added,
  broken,
  onLoadError,
  action,
}: {
  item: MomentMediaResponse;
  added: boolean;
  broken: boolean;
  onLoadError: (id: string) => void;
  action?: ReactNode;
}) {
  const { t } = useLingui();
  const status = item.upload_status ?? "completed";
  const unavailable = status === "failed" || broken || !item.signed_url;
  const busy = status === "pending" || status === "processing";
  const label = item.alt_text?.trim() || undefined;

  // Ente rows carry no signed URL by design; the tile decrypts locally.
  if (item.origin?.source === "ente") {
    return <EnteTrayTile item={item} added={added} action={action} />;
  }

  // A recording is playable, not a thumbnail: it takes a full-width row so its
  // waveform has room, in every state, so a recording that finishes processing
  // does not jump from a square tile into a row.
  if (item.media_type === "audio") {
    return (
      <li
        className={cx(
          "jv-media__tile",
          "jv-media__tile--audio",
          added && "jv-media__tile--added",
        )}
        title={label}
      >
        {busy ? (
          <span className="jv-media__tile-note" role="status">
            <Loader2 className="jv-spin" aria-hidden="true" size={16} />
            <Trans>Processing recording</Trans>
          </span>
        ) : unavailable ? (
          <span className="jv-media__tile-note">
            <ImageOff aria-hidden="true" size={16} />
            <Trans>Recording unavailable</Trans>
          </span>
        ) : (
          <WaveformPlayer
            src={item.signed_url ?? ""}
            peaks={item.waveform_peaks}
            durationHint={item.duration}
            label={audioLabel(item)}
            onLoadError={() => onLoadError(item.id)}
          />
        )}
        {added ? (
          <span className="jv-media__tile-badge" title={t`Added to entry`}>
            <Check aria-hidden="true" size={14} />
          </span>
        ) : (
          action && <div className="jv-media__tile-action">{action}</div>
        )}
      </li>
    );
  }

  let body: ReactNode;
  if (busy) {
    body = (
      <span className="jv-media__tile-glyph" title={t`Processing`}>
        <Loader2 className="jv-spin" aria-hidden="true" size={18} />
      </span>
    );
  } else if (unavailable) {
    body = (
      <span className="jv-media__tile-glyph" title={t`Unavailable`}>
        <ImageOff aria-hidden="true" size={18} />
      </span>
    );
  } else if (item.media_type === "image") {
    body = (
      <img
        src={item.signed_url ?? ""}
        alt={item.alt_text ?? ""}
        loading="lazy"
        decoding="async"
        onError={() => onLoadError(item.id)}
      />
    );
  } else if (item.media_type === "video") {
    body = (
      <video
        src={item.signed_url ?? ""}
        poster={item.signed_thumbnail_url ?? undefined}
        muted
        preload="metadata"
        onError={() => onLoadError(item.id)}
      />
    );
  } else {
    body = (
      <span className="jv-media__tile-glyph" title={label ?? t`Attachment`}>
        <Paperclip aria-hidden="true" size={18} />
      </span>
    );
  }

  return (
    <li
      className={cx("jv-media__tile", added && "jv-media__tile--added")}
      title={label}
    >
      {body}
      {added ? (
        <span className="jv-media__tile-badge" title={t`Added to entry`}>
          <Check aria-hidden="true" size={14} />
        </span>
      ) : (
        action && <div className="jv-media__tile-action">{action}</div>
      )}
    </li>
  );
}

/** Tray tile for an Ente-attached item: decrypted thumbnail, or a locked note. */
function EnteTrayTile({
  item,
  added,
  action,
}: {
  item: MomentMediaResponse;
  added: boolean;
  action?: ReactNode;
}) {
  const { url, status } = useEnteMediaPreview(item.origin?.external_id);
  const label = item.alt_text?.trim() || undefined;
  let body: ReactNode;
  if (status === "locked") {
    body = (
      <span
        className="jv-media__tile-glyph"
        title="Link the Ente album in this tab"
      >
        <Lock aria-hidden="true" size={18} />
      </span>
    );
  } else if (status === "ready" && url) {
    body = (
      <img
        src={url}
        alt={item.alt_text ?? ""}
        loading="lazy"
        decoding="async"
      />
    );
  } else if (status === "error") {
    body = (
      <span className="jv-media__tile-glyph" title="Unavailable">
        <ImageOff aria-hidden="true" size={18} />
      </span>
    );
  } else {
    body = (
      <span className="jv-media__tile-glyph" title="Decrypting">
        <Loader2 className="jv-spin" aria-hidden="true" size={18} />
      </span>
    );
  }
  return (
    <li
      className={cx("jv-media__tile", added && "jv-media__tile--added")}
      title={label ?? "Ente photo"}
    >
      {body}
      {added ? (
        <span className="jv-media__tile-badge" title="Added to entry">
          <Check aria-hidden="true" size={14} />
        </span>
      ) : (
        action && <div className="jv-media__tile-action">{action}</div>
      )}
    </li>
  );
}

function MediaError({ media }: { media: MomentMediaState }) {
  const { t } = useLingui();
  return (
    <p className="jv-media__failure" role="status">
      <TriangleAlert aria-hidden="true" size={15} />
      <span>
        <Trans>Media couldn’t be loaded</Trans>
      </span>
      <Button
        variant="ghost"
        size="sm"
        onClick={media.retryAll}
        disabled={media.isFetching}
      >
        {media.isFetching ? t`Retrying…` : t`Retry`}
      </Button>
    </p>
  );
}
