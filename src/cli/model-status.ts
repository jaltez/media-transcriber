import type { ModelResolution } from "../models/resolve.js";
import { formatBytes } from "../tui/pure/queue.js";

const STATUS_TEXT: Record<string, string> = {
  verified: "SHA-256 verified",
  "size-match": "size matches the official file",
  unverified: "size is not an official one",
};

/** How a model resolves on this machine, as one line without the model's name. */
export function describeModelResolution(status: ModelResolution): string {
  if ("path" in status) {
    return `${status.quant} at ${status.path} (${status.source}, ${STATUS_TEXT[status.status]})`;
  }
  if (status.status === "error") return status.error ?? "cannot be resolved";
  return `not on this machine; downloads on first use (${formatBytes(status.bytes)})`;
}
