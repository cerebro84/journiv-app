import { useId } from "react";

/**
 * The account-mode album switcher for the Ente picker grid.
 *
 * Shared by the standalone Ente dialog and the Immich picker's Ente tab —
 * the tab previously rendered the grid without it, silently pinning the
 * user to whatever album the source resolved first. Renders nothing when
 * the account has no albums (the grid's own empty/error state speaks).
 * Selection clearing on change stays with the callers, which own it.
 */
export function EnteAlbumSelect({
  albums,
  selectedAlbumId,
  onAlbumChange,
}: {
  albums: Array<{ id: string; name: string }>;
  selectedAlbumId: string | null;
  onAlbumChange: (id: string) => void;
}) {
  const selectId = useId();
  if (albums.length === 0) return null;
  // No row wrapper: callers lay this out beside the photo-sort select in
  // the shared .jv-picker__album-row.
  return (
    <>
      <label className="jv-caption" htmlFor={selectId}>
        Album
      </label>
      <select
        id={selectId}
        className="jv-picker__album-select"
        value={selectedAlbumId ?? ""}
        onChange={(event) => onAlbumChange(event.target.value)}
      >
        {albums.map((album) => (
          <option key={album.id} value={album.id}>
            {album.name}
          </option>
        ))}
      </select>
    </>
  );
}
