import {
  RECEIVER_WAIT_METADATA_KEY,
  REQUIRED_CAPABILITIES_METADATA_KEY,
} from "openrtc-file-transfer";
import type { ZodType } from "zod";

/** Keys exported by the installed `openrtc-file-transfer` package. */
const publishedTransferMetadataKeys = new Set<string>([
  RECEIVER_WAIT_METADATA_KEY,
  REQUIRED_CAPABILITIES_METADATA_KEY,
]);

/**
 * OpenRTC owns these offer fields. Assistant does not interpret them; it only
 * keeps them from failing the product schema. Any other key stays strict.
 */
function isOpenRtcTransferMetadataKey(key: string): boolean {
  return publishedTransferMetadataKeys.has(key)
    || (key.startsWith("openrtc.") && key.length > "openrtc.".length);
}

/** Product metadata only. Transport keys are removed before the strict schema runs. */
export function parseAssistantTransferMetadata<Output>(
  schema: ZodType<Output>,
  metadata: Record<string, string> | undefined,
): Output {
  if (!metadata) return schema.parse(metadata);
  const product: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (isOpenRtcTransferMetadataKey(key)) continue;
    product[key] = value;
  }
  return schema.parse(product);
}
