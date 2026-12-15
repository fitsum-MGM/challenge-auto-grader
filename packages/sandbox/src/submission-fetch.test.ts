import {
  mkdtempSync,
  readFileSync,
  existsSync,
  rmSync,
  statSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ARCHIVE_LIMITS,
  SandboxInputError,
  SubmissionArchiveError,
  SubmissionFetchError,
  extractTarGzSafely,
  fetchAndExtractSubmission,
  withSubmissionWorkspace,
  type SubmissionTokenProvider,
} from './index.js';

interface TarEntrySpec {
  name: string;
  typeflag?: '0' | '1' | '2' | '3' | '4' | '5' | 'g' | 'x';
  content?: string | Buffer;
  linkname?: string;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, '0');
  buf.write(octal, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildTarGz(entries: TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const contentBuf =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === 'string'
          ? Buffer.from(entry.content, 'utf8')
          : entry.content;

    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name, 'utf8')), 'utf8');
    writeOctal(header, 100, 8, entry.typeflag === '5' ? 0o755 : 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, contentBuf.length);
    writeOctal(header, 136, 12, 1_700_000_000);
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? '0', 156, 1, 'ascii');
    if (entry.linkname !== undefined) {
      header.write(
        entry.linkname,
        157,
        Math.min(100, Buffer.byteLength(entry.linkname, 'utf8')),
        'utf8',
      );
    }
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i] ?? 0;
    }
    const checksumStr = checksum.toString(8).padStart(6, '0');
    header.write(checksumStr, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);
    if (contentBuf.length > 0) {
      blocks.push(contentBuf);
      const remainder = contentBuf.length % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeMockTokenProvider(token = 'ghs_test_secret_token_12345'): {
  provider: SubmissionTokenProvider;
  getInstallationToken: ReturnType<typeof vi.fn>;
} {
  const getInstallationToken = vi.fn(() =>
    Promise.resolve({
      token,
      expiresAt: new Date(Date.now() + 3_600_000),
    }),
  );
  return {
    provider: { getInstallationToken },
    getInstallationToken,
  };
}

describe('fetchAndExtractSubmission and extractTarGzSafely', () => {
  let sandboxRoot: string;

  beforeEach(() => {
    sandboxRoot = mkdtempSync(join(tmpdir(), 'grader-sandbox-fetch-test-'));
  });

  afterEach(() => {
    rmSync(sandboxRoot, { recursive: true, force: true });
  });

  it('downloads and extracts a valid tarball with stripped top-level dir and cleans up', async () => {
    const archive = buildTarGz([
      { name: 'pax_global_header', typeflag: 'g', content: '52 comment=abc\n' },
      { name: 'acme-challenge-1234567/', typeflag: '5' },
      { name: 'acme-challenge-1234567/src/', typeflag: '5' },
      {
        name: 'acme-challenge-1234567/src/index.js',
        typeflag: '0',
        content: 'export const x = 1;\n',
      },
      { name: 'acme-challenge-1234567/README.md', typeflag: '0', content: '# Hi\n' },
    ]);

    const { provider, getInstallationToken } = makeMockTokenProvider();
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(new Uint8Array(archive), { status: 200 })),
    );
    const validSha = 'a'.repeat(40);

    const workspace = await fetchAndExtractSubmission({
      repo: 'acme/challenge-repo',
      commitSha: validSha,
      installationId: 42,
      sandboxRoot,
      tokenProvider: provider,
      fetch: fetchMock,
    });

    expect(getInstallationToken).toHaveBeenCalledTimes(1);
    expect(getInstallationToken).toHaveBeenCalledWith(42, {
      repositories: ['challenge-repo'],
      permissions: { contents: 'read' },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(requestUrl).toBe(`https://api.github.com/repos/acme/challenge-repo/tarball/${validSha}`);
    const headers = requestInit.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer ghs_test_secret_token_12345');

    expect(workspace.workspaceDir.startsWith(sandboxRoot)).toBe(true);
    expect(existsSync(workspace.workspaceDir)).toBe(true);
    expect(readFileSync(join(workspace.workspaceDir, 'src/index.js'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    expect(readFileSync(join(workspace.workspaceDir, 'README.md'), 'utf8')).toBe('# Hi\n');
    expect(workspace.entryCount).toBeGreaterThanOrEqual(2);
    expect(workspace.totalBytes).toBe('export const x = 1;\n'.length + '# Hi\n'.length);

    workspace.cleanup();
    expect(existsSync(workspace.workspaceDir)).toBe(false);
  });

  it('withSubmissionWorkspace removes the workspace even when the callback throws', async () => {
    const archive = buildTarGz([
      { name: 'acme-repo-sha/', typeflag: '5' },
      { name: 'acme-repo-sha/app.txt', typeflag: '0', content: 'hello' },
    ]);
    const { provider } = makeMockTokenProvider();
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(new Uint8Array(archive), { status: 200 })),
    );
    let capturedDir = '';

    await expect(
      withSubmissionWorkspace(
        {
          repo: 'acme/repo',
          commitSha: 'b'.repeat(40),
          installationId: 7,
          sandboxRoot,
          tokenProvider: provider,
          fetch: fetchMock,
        },
        (ws) => {
          capturedDir = ws.workspaceDir;
          expect(existsSync(capturedDir)).toBe(true);
          return Promise.reject(new Error('boom'));
        },
      ),
    ).rejects.toThrow('boom');

    expect(capturedDir).not.toBe('');
    expect(existsSync(capturedDir)).toBe(false);
    expect(readdirSync(sandboxRoot)).toEqual([]);
  });

  it('validates repo, commitSha, installationId, and sandboxRoot before calling tokenProvider or fetch', async () => {
    const validSha = 'c'.repeat(40);
    const nonDirFile = join(sandboxRoot, 'not-a-dir');
    writeFileSync(nonDirFile, 'x');

    const invalidCases = [
      { repo: '../evil', commitSha: validSha, installationId: 1, sandboxRoot },
      { repo: 'no-slash', commitSha: validSha, installationId: 1, sandboxRoot },
      { repo: 'acme/bad repo', commitSha: validSha, installationId: 1, sandboxRoot },
      { repo: '', commitSha: validSha, installationId: 1, sandboxRoot },
      { repo: 'acme/repo', commitSha: 'abc123', installationId: 1, sandboxRoot },
      { repo: 'acme/repo', commitSha: 'A'.repeat(40), installationId: 1, sandboxRoot },
      { repo: 'acme/repo', commitSha: 'g'.repeat(40), installationId: 1, sandboxRoot },
      { repo: 'acme/repo', commitSha: validSha, installationId: 0, sandboxRoot },
      { repo: 'acme/repo', commitSha: validSha, installationId: -5, sandboxRoot },
      { repo: 'acme/repo', commitSha: validSha, installationId: 1.5, sandboxRoot },
      { repo: 'acme/repo', commitSha: validSha, installationId: 1, sandboxRoot: nonDirFile },
      {
        repo: 'acme/repo',
        commitSha: validSha,
        installationId: 1,
        sandboxRoot: join(sandboxRoot, 'missing'),
      },
    ];

    for (const c of invalidCases) {
      const { provider, getInstallationToken } = makeMockTokenProvider();
      const fetchMock = vi.fn<typeof globalThis.fetch>();

      await expect(
        fetchAndExtractSubmission({
          ...c,
          tokenProvider: provider,
          fetch: fetchMock,
        }),
      ).rejects.toThrow(SandboxInputError);

      expect(getInstallationToken).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it('rejects absolute paths, .. traversal, symlinks, hard links, and device nodes', () => {
    const dangerousEntries: Array<{ label: string; entry: TarEntrySpec }> = [
      { label: 'absolute path', entry: { name: '/etc/passwd', typeflag: '0', content: 'x' } },
      {
        label: 'parent traversal',
        entry: { name: 'sub/../../escape.txt', typeflag: '0', content: 'x' },
      },
      { label: 'symlink', entry: { name: 'link', typeflag: '2', linkname: '/etc/passwd' } },
      { label: 'hard link', entry: { name: 'hard', typeflag: '1', linkname: 'other' } },
      { label: 'char device', entry: { name: 'chr', typeflag: '3' } },
      { label: 'block device', entry: { name: 'blk', typeflag: '4' } },
    ];

    for (const { label, entry } of dangerousEntries) {
      const dest = mkdtempSync(join(sandboxRoot, 'case-'));
      const archive = buildTarGz([entry]);
      expect(() => extractTarGzSafely(archive, dest), label).toThrow(SubmissionArchiveError);
    }
  });

  it('rejects archives exceeding maxEntries, maxDepth, and maxTotalBytes', () => {
    const tooManyEntries = buildTarGz([
      { name: 'a.txt', typeflag: '0', content: '1' },
      { name: 'b.txt', typeflag: '0', content: '2' },
      { name: 'c.txt', typeflag: '0', content: '3' },
    ]);
    const dest1 = mkdtempSync(join(sandboxRoot, 'entries-'));
    expect(() => extractTarGzSafely(tooManyEntries, dest1, { limits: { maxEntries: 2 } })).toThrow(
      SubmissionArchiveError,
    );

    const tooDeep = buildTarGz([{ name: 'a/b/c/d/file.txt', typeflag: '0', content: '1' }]);
    const dest2 = mkdtempSync(join(sandboxRoot, 'depth-'));
    expect(() => extractTarGzSafely(tooDeep, dest2, { limits: { maxDepth: 3 } })).toThrow(
      SubmissionArchiveError,
    );

    const tooLarge = buildTarGz([{ name: 'big.txt', typeflag: '0', content: 'x'.repeat(200) }]);
    const dest3 = mkdtempSync(join(sandboxRoot, 'size-'));
    expect(() => extractTarGzSafely(tooLarge, dest3, { limits: { maxTotalBytes: 100 } })).toThrow(
      SubmissionArchiveError,
    );

    expect(DEFAULT_ARCHIVE_LIMITS.maxCompressedBytes).toBeGreaterThan(0);
  });

  it('rejects oversized compressed streams during download and cleans up workspace', async () => {
    const chunk = new Uint8Array(600).fill(0x41);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const { provider } = makeMockTokenProvider();
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(stream, { status: 200 })),
    );

    await expect(
      fetchAndExtractSubmission({
        repo: 'acme/repo',
        commitSha: 'd'.repeat(40),
        installationId: 9,
        sandboxRoot,
        tokenProvider: provider,
        fetch: fetchMock,
        limits: { maxCompressedBytes: 1000 },
      }),
    ).rejects.toThrow(SubmissionArchiveError);

    expect(readdirSync(sandboxRoot)).toEqual([]);
  });

  it('throws SubmissionFetchError on HTTP failure without leaking the token and cleans up', async () => {
    const secretToken = 'ghs_super_secret_do_not_leak';
    const { provider } = makeMockTokenProvider(secretToken);
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    const warnSpy = vi.fn();

    let caughtError: unknown;
    try {
      await fetchAndExtractSubmission({
        repo: 'acme/repo',
        commitSha: 'e'.repeat(40),
        installationId: 11,
        sandboxRoot,
        tokenProvider: provider,
        fetch: fetchMock,
        logger: {
          info: vi.fn(),
          warn: warnSpy,
          error: vi.fn(),
        },
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(SubmissionFetchError);
    expect((caughtError as Error).message).not.toContain(secretToken);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretToken);
    expect(readdirSync(sandboxRoot)).toEqual([]);
  });

  it('sets 0755 permissions on the extracted workspace directory for non-root sandbox users', async () => {
    const { provider } = makeMockTokenProvider('ghs_token');
    const tarBuffer = buildTarGz([
      { name: 'acme-repo-123/index.js', content: 'console.log(1);\n' },
    ]);
    const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response(new Uint8Array(tarBuffer), { status: 200 })),
    );

    const extracted = await fetchAndExtractSubmission({
      repo: 'acme/repo',
      commitSha: 'f'.repeat(40),
      installationId: 11,
      sandboxRoot,
      tokenProvider: provider,
      fetch: fetchMock,
    });

    try {
      expect(statSync(extracted.workspaceDir).mode & 0o777).toBe(0o755);
    } finally {
      extracted.cleanup();
    }
  });
});
