import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import {
  Image as ImageIcon,
  Images as ImagesIcon,
  type LucideIcon,
} from "lucide-react";

/**
 * The integration catalogue as data — one entry per provider Journiv can talk
 * to. There is no list-providers endpoint (see docs/features/settings.md), so the frontend
 * owns this registry. Adding one is:
 * a detail route under `/settings/integrations/`, an entry here, a page.
 *
 * `configured` is answered at render time from `GET /instance/config`
 * (`immich_base_url` / `ente_base_url`), not stored here.
 */
export type IntegrationProviderId = "immich" | "ente";

export type IntegrationProviderMeta = {
  id: IntegrationProviderId;
  name: string;
  /** One line under the name in the catalogue row. Translate where shown. */
  blurb: MessageDescriptor;
  /** Public setup guide, opened in a new tab from the row's info control. */
  docsUrl: string;
  Icon: LucideIcon;
};

/** The detail route every provider row links to; the `id` fills `$provider`. */
export const INTEGRATION_DETAIL_ROUTE =
  "/settings/integrations/$provider" as const;

export const INTEGRATION_PROVIDERS: IntegrationProviderMeta[] = [
  {
    id: "immich",
    name: "Immich",
    blurb: msg`Attach photos and videos from your Immich library while writing.`,
    docsUrl: "https://www.journiv.com/docs/guides/immich-integration",
    Icon: ImageIcon,
  },
  {
    id: "ente",
    name: "Ente",
    blurb: msg`Attach photos from a public Ente album. End-to-end encrypted: the album key stays in your browser.`,
    docsUrl: "https://ente.io/help/",
    Icon: ImagesIcon,
  },
];
