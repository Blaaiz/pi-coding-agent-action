/**
 * @file get_pr_diff tool definition.
 *
 * Structure:
 *   - Pure truncation and snapshot-page helpers — exported so they can be
 *     unit-tested directly. None of them touch the platform provider.
 *   - `resolvePRParams` — bridges tool params + platform context into
 *     the {owner, repo, pullNumber} triple. Already extracted (Step 2.3).
 *   - `getPRDiffToolFactory` — the entry point. Owns the per-session immutable
 *     snapshot/token store and delegates page selection to the helpers above.
 */

import { createHash, randomUUID } from 'node:crypto';
import { Type, Static } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import {
  GET_PR_DIFF_PROMPT_SNIPPET,
  GET_PR_DIFF_PROMPT_GUIDELINES,
  GET_PR_DIFF_DESCRIPTION,
  GET_PR_DIFF_PARAM_OWNER_DESCRIPTION,
  GET_PR_DIFF_PARAM_REPO_DESCRIPTION,
  GET_PR_DIFF_PARAM_PULL_NUMBER_DESCRIPTION,
  GET_PR_DIFF_PARAM_MAX_LINES_DESCRIPTION,
  GET_PR_DIFF_PARAM_PAGE_TOKEN_DESCRIPTION,
  GET_PR_DIFF_PARAM_IGNORE_FILES_DESCRIPTION,
} from '../prompt';
import { CANCELLATION_MESSAGE_GET_PR_DIFF } from './constants';
import { nullable, PREFER_STRICT_JSON_SCHEMA } from './schema';
import { withCancellation } from './tool-execution';
import type { PlatformProvider } from '../../platform';
import type { DiffConfig } from '../../types';

/**
 * Schema for the get_pr_diff tool.
 */
const getPRDiffSchema = Type.Object(
  {
    owner: nullable(
      Type.String({
        description: GET_PR_DIFF_PARAM_OWNER_DESCRIPTION,
      })
    ),
    repo: nullable(
      Type.String({
        description: GET_PR_DIFF_PARAM_REPO_DESCRIPTION,
      })
    ),
    pull_number: nullable(
      Type.Integer({
        description: GET_PR_DIFF_PARAM_PULL_NUMBER_DESCRIPTION,
      })
    ),
    max_lines: nullable(
      Type.Integer({
        description: GET_PR_DIFF_PARAM_MAX_LINES_DESCRIPTION,
        minimum: 1,
        maximum: 1000,
      })
    ),
    page_token: nullable(
      Type.String({
        description: GET_PR_DIFF_PARAM_PAGE_TOKEN_DESCRIPTION,
        minLength: 1,
        maxLength: 128,
      })
    ),
    ignore_files: nullable(
      Type.Array(
        Type.String({
          description: GET_PR_DIFF_PARAM_IGNORE_FILES_DESCRIPTION,
        }),
        {
          description: GET_PR_DIFF_PARAM_IGNORE_FILES_DESCRIPTION,
        }
      )
    ),
  },
  { additionalProperties: false }
);

type GetPRDiffToolParams = Static<typeof getPRDiffSchema>;

/** Backward-compatible executor params: callers may omit strict-schema fields. */
export interface GetPRDiffExecutionParams {
  owner?: string | null;
  repo?: string | null;
  pull_number?: number | null;
  max_lines?: number | null;
  page_token?: string | null;
  ignore_files?: string[] | null;
}

interface GetPRDiffDetails {
  pull_number: number;
  lines: number;
  truncated: boolean;
  truncated_reason?: 'bytes' | 'lines' | 'budget';
  complete?: boolean;
  page?: number;
  total_lines?: number;
  start_line?: number;
  end_line?: number;
  content_bytes?: number;
  total_bytes?: number;
  next_page_token?: string;
  snapshot_revision?: string;
  budget_exhausted?: boolean;
  pagination_error?: string;
  ignored_files?: string[];
  cancelled?: boolean;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit testing)
// ---------------------------------------------------------------------------

/**
 * Merge default + caller-provided ignore patterns into a single deduped
 * list. Returns `undefined` when both inputs are empty (so callers can
 * omit the field from their `details` payload).
 */
export function mergeIgnoreFiles(
  defaultIgnore: string[],
  callerIgnore: string[]
): string[] | undefined {
  const merged = [...new Set([...defaultIgnore, ...callerIgnore])];
  return merged.length > 0 ? merged : undefined;
}

/** Marker appended to byte-truncated diffs. */
const BYTE_TRUNCATION_MARKER = (maxBytes: number) => `\n... (truncated at ${maxBytes} bytes)`;

/**
 * Truncate a diff to fit within `maxBytes`, walking back to a UTF-8
 * character boundary and then snapping to the last newline so we never
 * cut mid-line. Returns `{ text, truncated }`; `truncated` is `false`
 * when no truncation was needed.
 */
// fallow-ignore-next-line complexity
export function truncateDiffByBytes(
  diff: string,
  maxBytes: number
): {
  text: string;
  truncated: boolean;
} {
  if (Buffer.byteLength(diff, 'utf8') <= maxBytes) {
    return { text: diff, truncated: false };
  }

  const marker = BYTE_TRUNCATION_MARKER(maxBytes);
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const budget = maxBytes - markerBytes;
  const buf = Buffer.from(diff, 'utf8');
  let cutAt = Math.min(budget, buf.length);

  // Walk back to a safe UTF-8 boundary (never split a continuation byte).
  while (cutAt > 0 && ((buf[cutAt] ?? 0) & 0xc0) === 0x80) {
    cutAt--;
  }

  let sliced = buf.subarray(0, cutAt).toString('utf8');
  // Snap to the last newline so we don't cut mid-line.
  const lastNewline = sliced.lastIndexOf('\n');
  if (lastNewline > 0) {
    sliced = sliced.slice(0, lastNewline);
  }

  return { text: sliced + marker, truncated: true };
}

/**
 * Truncate a diff to at most `maxLines` lines, replacing the tail with
 * a "... (truncated at N lines, M more)" marker. Returns
 * `{ text, truncated }`; `truncated` is `false` when no truncation was
 * needed.
 */
export function truncateDiffByLines(
  diff: string,
  maxLines: number
): {
  text: string;
  truncated: boolean;
} {
  const lines = diff.split('\n');
  if (lines.length <= maxLines) {
    return { text: diff, truncated: false };
  }
  const remaining = lines.length - maxLines;
  return {
    text:
      lines.slice(0, maxLines).join('\n') +
      `\n... (truncated at ${maxLines} lines, ${remaining} more)`,
    truncated: true,
  };
}

/**
 * Result of running the diff-truncation pipeline.
 */
export interface TruncateDiffResult {
  text: string;
  truncated: boolean;
  truncatedReason?: 'bytes' | 'lines';
}

/**
 * Run the diff-truncation pipeline.
 *
 * Strategy: byte-budget first (catches minified single-line blobs), then
 * line-budget. Line truncation is skipped when byte truncation already
 * fired because the byte limit is the tighter constraint and already
 * snapped to a newline boundary.
 */
export function truncateDiff(diff: string, maxLines: number, maxBytes: number): TruncateDiffResult {
  const byteResult = truncateDiffByBytes(diff, maxBytes);
  if (byteResult.truncated) {
    return { text: byteResult.text, truncated: true, truncatedReason: 'bytes' };
  }
  const lineResult = truncateDiffByLines(diff, maxLines);
  if (lineResult.truncated) {
    return { text: lineResult.text, truncated: true, truncatedReason: 'lines' };
  }
  return { text: diff, truncated: false };
}

/**
 * Result of selecting and truncating one page from a complete diff.
 */
export interface PaginatedDiffResult {
  text: string;
  truncated: boolean;
  truncatedReason?: 'bytes' | 'lines';
  totalLines: number;
  startLine: number;
  endLine: number;
  contentLines: number;
  contentBytes: number;
  nextByteOffset?: number;
  nextStartLine?: number;
  complete: boolean;
}

/**
 * Select a byte-exact page from an immutable diff snapshot. The byte cursor can
 * continue within one very long source line; nextStartLine advances only for
 * newline bytes actually emitted.
 */
export function paginateDiffSnapshot(
  diff: string,
  byteOffset: number,
  startLine: number,
  maxLines: number,
  maxBytes: number
): PaginatedDiffResult {
  const buffer = Buffer.from(diff, 'utf8');
  const safeOffset = Math.max(0, Math.min(Math.floor(byteOffset), buffer.length));
  const lineLimit = Math.max(1, Math.min(Math.floor(maxLines), MAX_DIFF_PAGE_LINES));
  const byteLimit = Math.max(1, Math.min(Math.floor(maxBytes), MAX_DIFF_PAGE_BYTES));
  const totalLines = countLogicalLines(buffer);

  let end = Math.min(buffer.length, safeOffset + byteLimit);
  while (end > safeOffset && end < buffer.length && ((buffer[end] ?? 0) & 0xc0) === 0x80) {
    end--;
  }

  let newlines = 0;
  let stoppedByLines = false;
  for (let index = safeOffset; index < end; index++) {
    if (buffer[index] === 0x0a) {
      newlines++;
      if (newlines === lineLimit) {
        end = index + 1;
        stoppedByLines = true;
        break;
      }
    }
  }

  const pageBuffer = buffer.subarray(safeOffset, end);
  const complete = end >= buffer.length;
  const endsWithNewline = pageBuffer.length > 0 && pageBuffer.at(-1) === 0x0a;
  const contentLines = pageBuffer.length === 0 ? 0 : newlines + (endsWithNewline ? 0 : 1);
  const endLine = contentLines > 0 ? startLine + contentLines - 1 : startLine - 1;

  return {
    text: pageBuffer.toString('utf8'),
    truncated: !complete,
    ...(!complete
      ? { truncatedReason: stoppedByLines ? ('lines' as const) : ('bytes' as const) }
      : {}),
    totalLines,
    startLine,
    endLine,
    contentLines,
    contentBytes: pageBuffer.length,
    complete,
    ...(!complete ? { nextByteOffset: end, nextStartLine: startLine + newlines } : {}),
  };
}

const MAX_DIFF_PAGE_LINES = 1000;
const MAX_DIFF_PAGE_BYTES = 102_400;
const MAX_DIFF_PAGINATION_PAGES = 20;
const MAX_DIFF_PAGINATION_BYTES = 1_048_576;

function countLogicalLines(buffer: Buffer): number {
  if (buffer.length === 0) {
    return 0;
  }
  let newlines = 0;
  for (const byte of buffer) {
    if (byte === 0x0a) {
      newlines++;
    }
  }
  return newlines + (buffer.at(-1) === 0x0a ? 0 : 1);
}

interface DiffSnapshot {
  identity: string;
  diff: string;
  revision: string;
  totalBytes: number;
  totalLines: number;
  sourceTruncated: boolean;
}

interface DiffContinuation {
  snapshot: DiffSnapshot;
  byteOffset: number;
  startLine: number;
  page: number;
  maxLines: number;
  maxBytes: number;
}

export interface DiffPaginationStore {
  started: Set<string>;
  continuations: Map<string, DiffContinuation>;
  calls: number;
  emittedBytes: number;
  activeIdentity: string | undefined;
}

export function createDiffPaginationStore(): DiffPaginationStore {
  return {
    started: new Set(),
    continuations: new Map(),
    calls: 0,
    emittedBytes: 0,
    activeIdentity: undefined,
  };
}

// ---------------------------------------------------------------------------
// Param resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the owner, repo, and pull number from params or platform context.
 */
// fallow-ignore-next-line complexity
export function resolvePRParams(
  params: GetPRDiffExecutionParams,
  provider: PlatformProvider
): { owner: string; repo: string; pullNumber: number } | undefined {
  const ctx = provider.getContext();

  const owner = params.owner ?? ctx.repo.owner;
  const repo = params.repo ?? ctx.repo.repo;
  const pullNumber = params.pull_number ?? ctx.issue.number;

  if (!owner || !repo || !pullNumber) {
    return undefined;
  }

  return { owner, repo, pullNumber };
}

// ---------------------------------------------------------------------------
// Result construction + execution (extracted for testability)
// ---------------------------------------------------------------------------

/** Result returned by the get_pr_diff tool handler. */
interface GetPRDiffResult {
  content: { type: 'text'; text: string }[];
  details: GetPRDiffDetails;
}

/**
 * Build a uniform tool result: a single text content block paired with
 * details. Collapses the three identical `{ content, details }` shapes the
 * handler emits across its resolve / no-diff / success branches.
 */
function diffToolResult(text: string, details: GetPRDiffDetails): GetPRDiffResult {
  return { content: [{ type: 'text', text }], details };
}

/**
 * Run the get_pr_diff handler logic: resolve → fetch → truncate → render.
 *
 * Extracted from {@link getPRDiffToolFactory} so the flow is a named,
 * directly-testable function (mirroring the file's other exported helpers).
 * The factory now only wires the tool definition and delegates here.
 *
 * @returns A text-content result; never throws for normal outcomes (missing
 *          params, empty diff) — only provider/network errors propagate.
 */
export async function executeGetPRDiff(
  params: GetPRDiffExecutionParams,
  provider: PlatformProvider,
  config?: DiffConfig,
  paginationStore: DiffPaginationStore = createDiffPaginationStore()
): Promise<GetPRDiffResult> {
  const resolved = resolvePRParams(params, provider);

  if (!resolved) {
    return diffToolResult(
      'Could not resolve PR: owner, repo, or pull_number missing and no PR context available.',
      { pull_number: 0, lines: 0, truncated: false }
    );
  }

  const { owner, repo, pullNumber } = resolved;

  if (paginationStore.calls >= MAX_DIFF_PAGINATION_PAGES) {
    return diffToolResult(
      'INCOMPLETE: the get_pr_diff tool-call safety budget was exhausted. Do not claim complete review coverage.',
      {
        pull_number: pullNumber,
        lines: 0,
        truncated: true,
        truncated_reason: 'budget',
        complete: false,
        budget_exhausted: true,
      }
    );
  }
  paginationStore.calls++;

  if (paginationStore.emittedBytes >= MAX_DIFF_PAGINATION_BYTES) {
    return diffToolResult(
      'INCOMPLETE: the get_pr_diff session byte budget was exhausted. Do not claim complete review coverage.',
      {
        pull_number: pullNumber,
        lines: 0,
        truncated: true,
        truncated_reason: 'budget',
        complete: false,
        budget_exhausted: true,
      }
    );
  }

  const ignoreFiles = mergeIgnoreFiles(config?.diffIgnorePatterns ?? [], params.ignore_files ?? []);

  const normalizedIgnoreFiles = [...(ignoreFiles ?? [])].sort();
  const headSha = getContextHeadSha(provider.getContext().payload) ?? 'unknown-head';
  const identity = JSON.stringify([owner, repo, pullNumber, normalizedIgnoreFiles, headSha]);
  const requestedMaxLines = Math.max(
    1,
    Math.min(params.max_lines ?? config?.diffMaxLines ?? MAX_DIFF_PAGE_LINES, MAX_DIFF_PAGE_LINES)
  );
  const requestedMaxBytes = Math.max(
    1,
    Math.min(config?.diffMaxBytes ?? MAX_DIFF_PAGE_BYTES, MAX_DIFF_PAGE_BYTES)
  );

  let continuation: DiffContinuation;
  if (params.page_token) {
    const stored = paginationStore.continuations.get(params.page_token);
    paginationStore.continuations.delete(params.page_token);
    if (!stored) {
      return paginationErrorResult(pullNumber, 'Invalid or already-used page_token.');
    }
    if (stored.snapshot.identity !== identity) {
      paginationStore.activeIdentity = undefined;
      return paginationErrorResult(
        pullNumber,
        'The page_token does not belong to this repository, pull request, revision, or ignore_files set.'
      );
    }
    if (stored.maxLines !== requestedMaxLines || stored.maxBytes !== requestedMaxBytes) {
      paginationStore.activeIdentity = undefined;
      return paginationErrorResult(
        pullNumber,
        'Pagination limits changed. Reuse the same max_lines and action diff byte limit for every page.'
      );
    }
    continuation = stored;
  } else {
    if (paginationStore.activeIdentity && paginationStore.activeIdentity !== identity) {
      return paginationErrorResult(
        pullNumber,
        'Another diff snapshot is active. Finish it with its next_page_token before starting a different pull request.'
      );
    }
    if (paginationStore.started.has(identity)) {
      return paginationErrorResult(
        pullNumber,
        'This diff snapshot was already started. Continue with its most recent next_page_token.'
      );
    }

    paginationStore.started.add(identity);
    paginationStore.activeIdentity = identity;
    let diff: string;
    try {
      diff = await provider.getPRDiff(owner, repo, pullNumber, ignoreFiles);
    } catch (error) {
      paginationStore.started.delete(identity);
      paginationStore.activeIdentity = undefined;
      throw error;
    }
    if (!diff) {
      paginationStore.activeIdentity = undefined;
      return diffToolResult(
        `No diff available for PR #${pullNumber}. This may not be a pull request, or the diff is empty.`,
        { pull_number: pullNumber, lines: 0, truncated: false, complete: true }
      );
    }

    const sourceBuffer = Buffer.from(diff, 'utf8');
    const totalBytes = sourceBuffer.length;
    const remainingSessionBytes = MAX_DIFF_PAGINATION_BYTES - paginationStore.emittedBytes;
    let cachedEnd = Math.min(totalBytes, remainingSessionBytes);
    while (
      cachedEnd > 0 &&
      cachedEnd < totalBytes &&
      ((sourceBuffer[cachedEnd] ?? 0) & 0xc0) === 0x80
    ) {
      cachedEnd--;
    }
    const cachedDiff = sourceBuffer.subarray(0, cachedEnd).toString('utf8');
    const snapshot: DiffSnapshot = {
      identity,
      diff: cachedDiff,
      revision: createHash('sha256')
        .update(`${headSha}\0${totalBytes}\0${cachedDiff}`)
        .digest('hex')
        .slice(0, 16),
      totalBytes,
      totalLines: countLogicalLines(sourceBuffer),
      sourceTruncated: cachedEnd < totalBytes,
    };
    continuation = {
      snapshot,
      byteOffset: 0,
      startLine: 1,
      page: 1,
      maxLines: requestedMaxLines,
      maxBytes: requestedMaxBytes,
    };
  }

  const remainingBudget = MAX_DIFF_PAGINATION_BYTES - paginationStore.emittedBytes;
  if (remainingBudget <= 0 || continuation.page > MAX_DIFF_PAGINATION_PAGES) {
    return paginationBudgetResult(pullNumber, continuation);
  }

  const page = paginateDiffSnapshot(
    continuation.snapshot.diff,
    continuation.byteOffset,
    continuation.startLine,
    continuation.maxLines,
    Math.min(continuation.maxBytes, remainingBudget)
  );
  paginationStore.emittedBytes += page.contentBytes;
  const complete = page.complete && !continuation.snapshot.sourceTruncated;
  const budgetExhausted =
    !complete &&
    (page.contentBytes === 0 ||
      (page.complete && continuation.snapshot.sourceTruncated) ||
      continuation.page >= MAX_DIFF_PAGINATION_PAGES ||
      paginationStore.emittedBytes >= MAX_DIFF_PAGINATION_BYTES);

  let nextPageToken: string | undefined;
  if (!complete && !budgetExhausted) {
    nextPageToken = randomUUID();
    paginationStore.continuations.set(nextPageToken, {
      ...continuation,
      byteOffset: page.nextByteOffset!,
      startLine: page.nextStartLine!,
      page: continuation.page + 1,
    });
  } else {
    paginationStore.activeIdentity = undefined;
  }

  const details: GetPRDiffDetails = {
    pull_number: pullNumber,
    lines: page.contentLines,
    truncated: !complete,
    ...(budgetExhausted
      ? { truncated_reason: 'budget' as const }
      : page.truncatedReason
        ? { truncated_reason: page.truncatedReason }
        : {}),
    complete,
    page: continuation.page,
    total_lines: continuation.snapshot.totalLines,
    start_line: page.startLine,
    end_line: page.endLine,
    content_bytes: page.contentBytes,
    total_bytes: continuation.snapshot.totalBytes,
    snapshot_revision: continuation.snapshot.revision,
    ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    ...(budgetExhausted ? { budget_exhausted: true } : {}),
  };
  if (ignoreFiles) {
    details.ignored_files = ignoreFiles;
  }

  const paginationMessage = budgetExhausted
    ? `Page ${continuation.page}; diff lines ${page.startLine}-${page.endLine} of ${continuation.snapshot.totalLines}. ` +
      'INCOMPLETE: the pagination safety budget was exhausted. Do not claim complete review coverage.'
    : nextPageToken
      ? `Page ${continuation.page}; diff lines ${page.startLine}-${page.endLine} of ${continuation.snapshot.totalLines}. ` +
        `More remains: call get_pr_diff again with next_page_token ${nextPageToken} as page_token and otherwise identical arguments.`
      : `Page ${continuation.page}; diff lines ${page.startLine}-${page.endLine} of ${continuation.snapshot.totalLines}. ` +
        'Complete diff retrieved (complete: true); no next_page_token remains.';

  return diffToolResult(
    `PR #${pullNumber} Diff:\n\`\`\`diff\n${page.text}\n\`\`\`\n${paginationMessage}`,
    details
  );
}

function paginationErrorResult(pullNumber: number, message: string): GetPRDiffResult {
  return diffToolResult(`INCOMPLETE: ${message} Do not claim complete review coverage.`, {
    pull_number: pullNumber,
    lines: 0,
    truncated: true,
    complete: false,
    pagination_error: message,
  });
}

function paginationBudgetResult(
  pullNumber: number,
  continuation: DiffContinuation
): GetPRDiffResult {
  return diffToolResult(
    'INCOMPLETE: the pagination safety budget was exhausted. Do not claim complete review coverage.',
    {
      pull_number: pullNumber,
      lines: 0,
      truncated: true,
      truncated_reason: 'budget',
      complete: false,
      page: continuation.page,
      budget_exhausted: true,
      snapshot_revision: continuation.snapshot.revision,
    }
  );
}

function getContextHeadSha(payload: Record<string, unknown>): string | undefined {
  const pullRequest = payload.pull_request;
  if (!pullRequest || typeof pullRequest !== 'object') {
    return undefined;
  }
  const head = (pullRequest as Record<string, unknown>).head;
  if (!head || typeof head !== 'object') {
    return undefined;
  }
  const sha = (head as Record<string, unknown>).sha;
  return typeof sha === 'string' && sha.length > 0 ? sha : undefined;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Create the get_pr_diff tool definition bound to a platform provider.
 *
 * @param provider - The platform provider for PR diff operations.
 * @param config - Optional diff configuration (max lines, max bytes, default ignore patterns).
 * @returns The tool definition.
 */
export function getPRDiffToolFactory(provider: PlatformProvider, config?: DiffConfig) {
  const paginationStore = createDiffPaginationStore();
  return defineTool({
    name: 'get_pr_diff',
    label: 'Get PR Diff',
    description: GET_PR_DIFF_DESCRIPTION(provider.type),
    promptSnippet: GET_PR_DIFF_PROMPT_SNIPPET,
    promptGuidelines: GET_PR_DIFF_PROMPT_GUIDELINES(provider.type),
    parameters: getPRDiffSchema,
    constrainedSampling: PREFER_STRICT_JSON_SCHEMA,
    execute: withCancellation<GetPRDiffToolParams, GetPRDiffDetails, GetPRDiffToolParams>({
      cancellationMessage: CANCELLATION_MESSAGE_GET_PR_DIFF,
      cancellationDetails: {
        pull_number: 0,
        lines: 0,
        truncated: false,
      },
      prepareParams: params => params,
      execute: params => executeGetPRDiff(params, provider, config, paginationStore),
    }),
  });
}
