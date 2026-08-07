/**
 * @file Execution tests for the get_pr_diff tool.
 *
 * Verifies that the tool correctly forwards parameters — especially
 * `ignore_files` — to the platform provider and returns well-formed
 * results.
 */

import { describe, expect, test, vi } from 'vitest';
import type { DiffConfig } from '@alexanderfortin/pi-orchestrator';
import {
  buildTool,
  runTool,
  expectByteTruncated,
  expectDefaultSuccessDetails,
  mockCtx,
  BIG_DIFF,
  BIG_DIFF_CONFIG,
} from './get-pr-diff-execution.helpers';

function diffPageText(result: { content: { text?: string }[] }): string {
  return result.content[0]?.text?.match(/```diff\n([\s\S]*)\n```/)?.[1] ?? '';
}

describe('get_pr_diff tool - execution', () => {
  test('has correct tool name and label', () => {
    const { tool } = buildTool();
    expect(tool.name).toBe('get_pr_diff');
    expect(tool.label).toBe('Get PR Diff');
  });

  test('execute returns diff from provider', async () => {
    const { tool, getPRDiff } = buildTool();
    const result = await runTool(tool);

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    expect(result.content).toHaveLength(1);
    expect((result.content as { type: string }[])[0]!.type).toBe('text');
    expect((result.content as { text: string }[])[0]!.text).toContain('import { bar }');
    expectDefaultSuccessDetails(result);
  });

  test('execute forwards ignore_files to provider', async () => {
    const { tool, getPRDiff } = buildTool();
    await runTool(tool, {
      params: { ignore_files: ['dist/', 'package-lock.json'] },
    });

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    // Verify ignore_files array is passed as the 4th argument
    expect(getPRDiff.mock.calls[0]![3]).toEqual(['dist/', 'package-lock.json']);
  });

  test('execute passes undefined ignore_files when not provided', async () => {
    const { tool, getPRDiff } = buildTool();
    await runTool(tool);

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    expect(getPRDiff.mock.calls[0]![3]).toBeUndefined();
  });

  test('execute merges default ignore patterns with caller-provided ones', async () => {
    const { tool, getPRDiff } = buildTool({
      config: { diffIgnorePatterns: ['dist/', 'node_modules/'] } as DiffConfig,
    });
    await runTool(tool, {
      params: { ignore_files: ['package-lock.json', 'dist/'] },
    });

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    // Should be a deduped union of default + caller patterns
    const passedIgnore = getPRDiff.mock.calls[0]![3]!;
    expect(passedIgnore).toContain('dist/');
    expect(passedIgnore).toContain('node_modules/');
    expect(passedIgnore).toContain('package-lock.json');
    // No duplicates
    expect(passedIgnore.filter(p => p === 'dist/')).toHaveLength(1);
  });

  test('execute uses default ignore patterns when caller provides none', async () => {
    const { tool, getPRDiff } = buildTool({
      config: { diffIgnorePatterns: ['dist/', 'package-lock.json'] } as DiffConfig,
    });
    await runTool(tool);

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    expect(getPRDiff.mock.calls[0]![3]).toEqual(['dist/', 'package-lock.json']);
  });

  test('execute includes ignored_files in details when provided', async () => {
    const { tool } = buildTool();
    const result = await runTool(tool, { params: { ignore_files: ['dist/'] } });

    expect((result.details as { ignored_files?: string[] }).ignored_files).toEqual(['dist/']);
  });

  test('execute omits ignored_files from details when not provided', async () => {
    const { tool } = buildTool();
    const result = await runTool(tool);

    expect((result.details as { ignored_files?: string[] }).ignored_files).toBeUndefined();
  });

  test('execute returns no-diff message when provider returns empty', async () => {
    const { tool } = buildTool({ diff: '' });
    const result = await runTool(tool);

    expect((result.content as { text: string }[])[0]!.text).toContain('No diff available');
    expectDefaultSuccessDetails(result);
  });

  test('execute propagates provider errors (SDK sets isError)', async () => {
    const getPRDiffImpl = vi.fn(async () => {
      throw new Error('API rate limit exceeded');
    });
    const { tool } = buildTool({ getPRDiffImpl });

    await expect(runTool(tool)).rejects.toThrow('API rate limit exceeded');
  });

  test('execute rolls back the snapshot reservation after a provider failure', async () => {
    const getPRDiffImpl = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('temporary provider failure'))
      .mockResolvedValueOnce('line 1\nline 2');
    const { tool, getPRDiff } = buildTool({ getPRDiffImpl });

    await expect(runTool(tool)).rejects.toThrow('temporary provider failure');
    const retry = await runTool(tool);

    expect(retry.details).toMatchObject({ complete: true });
    expect((retry.details as { pagination_error?: string }).pagination_error).toBeUndefined();
    expect(getPRDiff).toHaveBeenCalledTimes(2);
  });

  test('execute truncates diff when max_lines is exceeded', async () => {
    const longDiff = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const { tool } = buildTool({ diff: longDiff });
    const result = await runTool(tool, { params: { max_lines: 10 } });

    expect((result.details as { truncated?: boolean }).truncated).toBe(true);
    expect((result.details as { lines?: number }).lines).toBe(10);
    expect((result.details as { truncated_reason?: string }).truncated_reason).toBe('lines');
    expect((result.details as { next_page_token?: string }).next_page_token).toBeTypeOf('string');
  });

  test('execute reconstructs a 5000-line snapshot through five bounded calls', async () => {
    const largeDiff = Array.from({ length: 5_000 }, (_, index) => `line ${index + 1}`).join('\n');
    const { tool, getPRDiff } = buildTool({ diff: largeDiff });
    let pageToken: string | null = null;
    const ranges: [number, number][] = [];
    const pageTexts: string[] = [];

    do {
      const result = await runTool(tool, {
        params: { max_lines: 1_000, page_token: pageToken },
      });
      const details = result.details as {
        start_line: number;
        end_line: number;
        next_page_token?: string;
        complete: boolean;
        content_bytes: number;
      };
      ranges.push([details.start_line, details.end_line]);
      pageTexts.push(diffPageText(result as { content: { text?: string }[] }));
      expect(details.content_bytes).toBeLessThanOrEqual(102_400);
      pageToken = details.next_page_token ?? null;
    } while (pageToken);

    expect(pageTexts.join('')).toBe(largeDiff);
    expect(ranges).toEqual([
      [1, 1_000],
      [1_001, 2_000],
      [2_001, 3_000],
      [3_001, 4_000],
      [4_001, 5_000],
    ]);
    expect(getPRDiff).toHaveBeenCalledTimes(1);
  });

  test('execute reconstructs a single line larger than 100KB without skipping its suffix', async () => {
    const hugeLine = `+${'security-sensitive-content'.repeat(10_000)}`;
    const { tool, getPRDiff } = buildTool({ diff: hugeLine });
    let pageToken: string | null = null;
    const pageTexts: string[] = [];

    do {
      const result = await runTool(tool, { params: { page_token: pageToken } });
      const details = result.details as {
        start_line: number;
        end_line: number;
        next_page_token?: string;
      };
      expect(details.start_line).toBe(1);
      expect(details.end_line).toBe(1);
      pageTexts.push(diffPageText(result));
      pageToken = details.next_page_token ?? null;
    } while (pageToken);

    expect(pageTexts.join('')).toBe(hugeLine);
    expect(pageTexts.every(page => !page.includes('\uFFFD'))).toBe(true);
    expect(getPRDiff).toHaveBeenCalledTimes(1);
  });

  test('execute rejects reused and mismatched continuation tokens', async () => {
    const largeDiff = Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`).join('\n');
    const { tool, getPRDiff } = buildTool({ diff: largeDiff });
    const first = await runTool(tool, { params: { max_lines: 500 } });
    const token = (first.details as { next_page_token: string }).next_page_token;

    const mismatch = await runTool(tool, {
      params: { pull_number: 43, max_lines: 500, page_token: token },
    });
    expect((mismatch.details as { pagination_error?: string }).pagination_error).toContain(
      'does not belong'
    );

    const reused = await runTool(tool, { params: { max_lines: 500, page_token: token } });
    expect((reused.details as { pagination_error?: string }).pagination_error).toContain(
      'already-used'
    );
    expect(getPRDiff).toHaveBeenCalledTimes(1);
  });

  test('execute rejects restarting a snapshot instead of refetching it', async () => {
    const { tool, getPRDiff } = buildTool({ diff: 'line 1\nline 2\nline 3' });
    await runTool(tool, { params: { max_lines: 1 } });
    const restarted = await runTool(tool, { params: { max_lines: 1, page_token: null } });

    expect((restarted.details as { pagination_error?: string }).pagination_error).toContain(
      'already started'
    );
    expect(getPRDiff).toHaveBeenCalledTimes(1);
  });

  test('execute atomically reserves a snapshot across concurrent first-page calls', async () => {
    const diff = Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`).join('\n');
    const { tool, getPRDiff } = buildTool({ diff });

    const [first, second] = await Promise.all([
      runTool(tool, { params: { max_lines: 500, page_token: null } }),
      runTool(tool, { params: { max_lines: 500, page_token: null } }),
    ]);
    const results = [first, second];

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    expect(
      results.filter(result =>
        Boolean((result.details as { next_page_token?: string }).next_page_token)
      )
    ).toHaveLength(1);
    expect(
      results.filter(result =>
        (result.details as { pagination_error?: string }).pagination_error?.includes(
          'already started'
        )
      )
    ).toHaveLength(1);
  });

  test('execute allows only one active snapshot and applies the byte cap globally', async () => {
    const largeDiff = 'x'.repeat(600_000);
    const { tool, getPRDiff } = buildTool({ diff: largeDiff });
    let pageToken: string | null = null;
    let emittedBytes = 0;

    const first = await runTool(tool, {
      params: { pull_number: 42, page_token: null },
    });
    pageToken = (first.details as { next_page_token: string }).next_page_token;
    emittedBytes += (first.details as { content_bytes: number }).content_bytes;

    const interleaved = await runTool(tool, {
      params: { pull_number: 43, page_token: null },
    });
    expect((interleaved.details as { pagination_error?: string }).pagination_error).toContain(
      'Another diff snapshot is active'
    );
    expect(getPRDiff).toHaveBeenCalledTimes(1);

    let result = first;
    while (pageToken) {
      result = await runTool(tool, { params: { pull_number: 42, page_token: pageToken } });
      emittedBytes += (result.details as { content_bytes: number }).content_bytes;
      pageToken = (result.details as { next_page_token?: string }).next_page_token ?? null;
    }
    expect((result.details as { complete: boolean }).complete).toBe(true);

    pageToken = null;
    do {
      result = await runTool(tool, { params: { pull_number: 43, page_token: pageToken } });
      emittedBytes += (result.details as { content_bytes?: number }).content_bytes ?? 0;
      pageToken = (result.details as { next_page_token?: string }).next_page_token ?? null;
    } while (pageToken);

    expect(emittedBytes).toBe(1_048_576);
    expect(result.details).toMatchObject({ complete: false, budget_exhausted: true });
    expect(getPRDiff).toHaveBeenCalledTimes(2);
  });

  test('execute stops at the total byte budget and reports incomplete coverage', async () => {
    const oversizedDiff = 'x'.repeat(1_100_000);
    const { tool, getPRDiff } = buildTool({ diff: oversizedDiff });
    let pageToken: string | null = null;
    let finalResult: Awaited<ReturnType<typeof runTool>> | undefined;

    do {
      finalResult = await runTool(tool, { params: { page_token: pageToken } });
      pageToken = (finalResult.details as { next_page_token?: string }).next_page_token ?? null;
    } while (pageToken);

    expect(finalResult?.details).toMatchObject({
      complete: false,
      budget_exhausted: true,
      truncated_reason: 'budget',
    });
    expect(finalResult?.content[0]?.text).toContain('Do not claim complete review coverage');
    expect(getPRDiff).toHaveBeenCalledTimes(1);
  });

  test('execute stops at the twentieth page even below the total byte budget', async () => {
    const diff = Array.from({ length: 25 }, (_, index) => `line ${index + 1}`).join('\n');
    const { tool, getPRDiff } = buildTool({ diff });
    let pageToken: string | null = null;
    let finalResult: Awaited<ReturnType<typeof runTool>> | undefined;

    for (let page = 1; page <= 20; page++) {
      finalResult = await runTool(tool, {
        params: { max_lines: 1, page_token: pageToken },
      });
      pageToken = (finalResult.details as { next_page_token?: string }).next_page_token ?? null;
    }

    expect(finalResult?.details).toMatchObject({
      page: 20,
      complete: false,
      budget_exhausted: true,
      truncated_reason: 'budget',
    });
    expect(pageToken).toBeNull();
    expect(finalResult?.content[0]?.text).toContain('Do not claim complete review coverage');
    expect(getPRDiff).toHaveBeenCalledTimes(1);
  });

  test('execute clamps action config above the per-page line and byte caps', async () => {
    const diff = Array.from(
      { length: 2_000 },
      (_, index) => `line ${index + 1} ${'content'.repeat(30)}`
    ).join('\n');
    const { tool } = buildTool({
      diff,
      config: { diffMaxLines: 5_000, diffMaxBytes: 1_000_000 } as DiffConfig,
    });
    const result = await runTool(tool);
    const details = result.details as { lines: number; content_bytes: number };

    expect(details.lines).toBeLessThanOrEqual(1_000);
    expect(details.content_bytes).toBeLessThanOrEqual(102_400);
    expect(Buffer.byteLength(diffPageText(result), 'utf8')).toBeLessThanOrEqual(102_400);
  });

  test('execute rejects an invalid continuation token without refetching', async () => {
    const { tool, getPRDiff } = buildTool({ diff: 'line 1\nline 2' });
    const result = await runTool(tool, { params: { page_token: 'not-a-real-token' } });

    expect((result.details as { complete?: boolean }).complete).toBe(false);
    expect((result.details as { pagination_error?: string }).pagination_error).toContain('Invalid');
    expect((result.content as { text: string }[])[0]!.text).toContain('Do not claim complete');
    expect(getPRDiff).not.toHaveBeenCalled();
  });

  test('execute truncates diff by bytes when maxBytes is exceeded', async () => {
    // Create a diff that is ~500 bytes
    const byteDiff = Array.from({ length: 50 }, (_, i) => `line ${i} with some content`).join('\n');
    const { tool } = buildTool({
      diff: byteDiff,
      config: { diffMaxBytes: 200 } as DiffConfig,
    });
    const result = await runTool(tool);

    expectByteTruncated(result);
    expect(Buffer.byteLength(diffPageText(result), 'utf8')).toBeLessThanOrEqual(200);
  });

  test('execute truncates by bytes before lines (bytes reason takes precedence)', async () => {
    const { tool } = buildTool({ diff: BIG_DIFF, config: BIG_DIFF_CONFIG });
    const result = await runTool(tool, { params: { max_lines: 50 } });

    expectByteTruncated(result);
  });

  test('execute reports correct line count after byte truncation', async () => {
    // Create a diff that will be byte-truncated to fewer lines than maxLines
    const byteDiff = Array.from({ length: 100 }, (_, i) => `line ${i} with content`).join('\n');
    const { tool } = buildTool({
      diff: byteDiff,
      config: { diffMaxBytes: 300 } as DiffConfig,
    });
    const result = await runTool(tool, { params: { max_lines: 1000 } });

    // details.lines should reflect the actual final content, not Math.min(original, maxLines)
    const reportedLines = (result.details as { lines?: number }).lines;
    const outputText = (result.content as { text: string }[])[0]!.text;
    const diffSection = outputText.match(/```diff\n([\s\S]*)\n```/)?.[1] ?? '';
    const actualLines = diffSection.split('\n').length;
    expect(reportedLines).toBe(actualLines);
    // Should be significantly less than the original 100 lines
    expect(reportedLines).toBeLessThan(100);
  });

  test('execute uses diffConfig maxLines when no max_lines param provided', async () => {
    const longDiff = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const { tool } = buildTool({
      diff: longDiff,
      config: { diffMaxLines: 5 } as DiffConfig,
    });
    const result = await runTool(tool);

    expect((result.details as { truncated?: boolean }).truncated).toBe(true);
    expect((result.details as { truncated_reason?: string }).truncated_reason).toBe('lines');
    expect((result.details as { lines?: number }).lines).toBe(5);
  });

  test('execute byte truncation handles multi-byte characters correctly', async () => {
    // Create a diff with multi-byte UTF-8 characters (emoji, CJK)
    const multiByteDiff = Array.from(
      { length: 10 },
      (_, i) => `line ${i}: 🎉🎉🎉 日本語テスト émoji`
    ).join('\n');
    const { tool } = buildTool({
      diff: multiByteDiff,
      config: { diffMaxBytes: 80 } as DiffConfig,
    });
    const result = await runTool(tool);

    expectByteTruncated(result);
    // The output should not contain garbled/incomplete characters
    const outputText = (result.content as { text: string }[])[0]!.text;
    expect(outputText).not.toContain('\ufffd'); // no replacement character
  });

  test('execute does not put truncation markers inside paginated diff content', async () => {
    const { tool } = buildTool({ diff: BIG_DIFF, config: BIG_DIFF_CONFIG });
    const result = await runTool(tool, { params: { max_lines: 5 } });

    const outputText = (result.content as { text: string }[])[0]!.text;
    // Pagination keeps the diff body byte-exact and reports status outside it.
    const markerCount = (outputText.match(/truncated at/g) ?? []).length;
    expect(markerCount).toBe(0);
    expect((result.details as { truncated_reason?: string }).truncated_reason).toBe('lines');
  });

  test('execute uses context defaults when owner/repo/pull_number not provided', async () => {
    const { tool, getPRDiff } = buildTool();
    await tool.execute('test-call', {}, undefined, undefined, mockCtx);

    expect(getPRDiff).toHaveBeenCalledTimes(1);
    // Should use context defaults: test-owner, test-repo, issue #42
    const [owner, repo, pr] = getPRDiff.mock.calls[0]!;
    expect(owner).toBe('test-owner');
    expect(repo).toBe('test-repo');
    expect(pr).toBe(42);
  });

  test('execute returns cancellation result when signal is aborted', async () => {
    const { tool, getPRDiff } = buildTool();
    const controller = new AbortController();
    controller.abort();

    const result = await runTool(tool, { signal: controller.signal });

    expect(getPRDiff).not.toHaveBeenCalled();
    expect((result.content as { text: string }[])[0]!.text).toContain('cancelled');
    expect((result.details as { cancelled?: boolean }).cancelled).toBe(true);
  });
});
