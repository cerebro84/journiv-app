import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../api/client/api";
import { ApiError } from "../../../api/client/errors";
import type {
  EnteAttachRequest,
  EnteAttachResponse,
} from "../../../api/generated/types.gen";
import { queryKeys } from "../../../api/query/keys";
import type { EnteAlbumAsset } from "../../../lib/ente/album";

/** Map an attach failure to the message the editor shows. */
export function mapEnteAttachError(error: unknown): string {
  if (error instanceof ApiError && error.status === 400) {
    return "Ente isn’t configured on this server — an administrator must set ENTE_BASE_URL (see Settings → Providers → Ente).";
  }
  return "Couldn’t add from Ente. Retry, or sign in again in Settings → Providers → Ente.";
}

/**
 * Attaching Ente album assets to the moment.
 *
 * Unlike the device-upload pipeline there is no byte upload and no inline
 * embed: the browser sends only the museum file ids plus the metadata it
 * decrypted itself, and the server stores external reference rows
 * (external_provider="ente"). The photos render in the moment's media
 * gallery (MomentMediaGallery), decrypted client-side.
 */
export function useEnteAttachments() {
  const queryClient = useQueryClient();

  const attach = useMutation({
    mutationFn: async ({
      momentId,
      assets,
    }: {
      momentId: string;
      assets: EnteAlbumAsset[];
    }): Promise<EnteAttachResponse> => {
      const body: EnteAttachRequest = {
        moment_id: momentId,
        assets: assets.map((asset) => ({
          asset_id: String(asset.id),
          title: asset.title,
          file_type: asset.fileType,
          file_size: asset.size,
          created_at: asset.createdAtMs
            ? new Date(asset.createdAtMs).toISOString()
            : null,
        })),
      };
      return api.attachEnte(body);
    },
    onSuccess: (_data, { momentId }) => {
      // momentMedia for the gallery, moment for media_count (the gallery
      // renders nothing while the cached count is 0 — attaching the first
      // item to an existing Moment must bump it).
      void queryClient.invalidateQueries({
        queryKey: queryKeys.momentMedia(momentId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.moment(momentId),
      });
    },
  });

  return {
    attach: attach.mutateAsync,
    isPending: attach.isPending,
    error: attach.error ? mapEnteAttachError(attach.error) : null,
  };
}
