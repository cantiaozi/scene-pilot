import type { Digest } from '../state/types.js';
import { estimateTokens } from '../state/digest.js';
import type { ToolError } from '../errors.js';

export interface ToolImage {
  mimeType: 'image/png';
  /** base64 without data-url prefix */
  data: string;
  width: number;
  height: number;
}

export interface ToolResultMeta {
  revision: number;
  durationMs: number;
  tokensEstimate: number;
  cached?: boolean;
}

export interface ToolResult {
  ok: boolean;
  data?: unknown;
  digest?: Digest;
  image?: ToolImage;
  error?: ToolError;
  meta: ToolResultMeta;
}

export interface ResultMetaInput {
  revision: number;
  durationMs: number;
  cached?: boolean;
}

export function okResult(
  data: unknown,
  digest: Digest,
  meta: ResultMetaInput,
  image?: ToolImage,
): ToolResult {
  const result: ToolResult = {
    ok: true,
    data,
    digest,
    meta: {
      revision: meta.revision,
      durationMs: meta.durationMs,
      tokensEstimate: estimateTokens(data) + estimateTokens(digest) + (image ? 350 : 0),
      ...(meta.cached ? { cached: true } : {}),
    },
  };
  if (image) result.image = image;
  return result;
}

export function errorResult(error: ToolError, meta: ResultMetaInput, digest?: Digest): ToolResult {
  const result: ToolResult = {
    ok: false,
    error,
    meta: {
      revision: meta.revision,
      durationMs: meta.durationMs,
      tokensEstimate: estimateTokens(error),
      ...(meta.cached ? { cached: true } : {}),
    },
  };
  if (digest) result.digest = digest;
  return result;
}

/** Compact text block for MCP content[]; keeps image as a separate content block. */
export function toolResultToText(result: ToolResult): string {
  const payload = {
    ok: result.ok,
    data: result.data,
    digest: result.digest,
    error: result.error,
    meta: { ...result.meta, tokensEstimate: undefined },
  };
  return JSON.stringify(payload);
}
