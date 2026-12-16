import { useId } from "react";
import type { EntePhotoSort } from "./enteAssetSource";

/**
 * Photo ordering for the Ente picker grid, beside the album selector.
 * Newest capture first is the default (see useEnteAssetSource).
 */
export function EntePhotoSortSelect({
  sort,
  onSortChange,
}: {
  sort: EntePhotoSort;
  onSortChange: (sort: EntePhotoSort) => void;
}) {
  const selectId = useId();
  return (
    <>
      <label className="jv-caption" htmlFor={selectId}>
        Sort
      </label>
      <select
        id={selectId}
        className="jv-picker__album-select jv-picker__sort-select"
        value={sort}
        onChange={(event) => onSortChange(event.target.value as EntePhotoSort)}
      >
        <option value="newest">Newest first</option>
        <option value="oldest">Oldest first</option>
        <option value="name">Name A–Z</option>
      </select>
    </>
  );
}
