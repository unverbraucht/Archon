import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { parseDiffPatches } from './files';
import { handleForgejoOperation } from './operations';
import type { Fetch } from './api';

const repo = { host: 'codeberg.org', path: 'alice/project' };
const ref = { repo, number: 7 };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const SAMPLE_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 111..222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,2 +1,3 @@',
  ' export const a = 1;',
  '+export const b = 2;',
  ' export const c = 3;',
  'diff --git a/assets/logo.png b/assets/logo.png',
  'Binary files /dev/null and b/assets/logo.png differ',
  '',
].join('\n');

describe('files, reviews, threads, and attachments', () => {
  test('parseDiffPatches extracts unified diff hunks and leaves binary files out', () => {
    const patches = parseDiffPatches(SAMPLE_DIFF);
    expect(patches.get('src/app.ts')).toBe(
      '@@ -1,2 +1,3 @@\n export const a = 1;\n+export const b = 2;\n export const c = 3;'
    );
    expect(patches.has('assets/logo.png')).toBe(false);
  });

  test('pr.files returns patches and rejects a head that moved mid-read', async () => {
    let pullReads = 0;
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.endsWith('/pulls/7')) {
        pullReads++;
        return json({ changed_files: 2, head: { sha: 'head-sha-1' } });
      }
      if (url.includes('/pulls/7/files')) {
        return json([
          { filename: 'src/app.ts', status: 'changed' },
          { filename: 'assets/logo.png', status: 'added' },
        ]);
      }
      if (url.endsWith('/pulls/7.diff')) return new Response(SAMPLE_DIFF, { status: 200 });
      return json({}, 404);
    };
    const response = await handleForgejoOperation(
      { operationId: 'pf-1', op: 'pr.files', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(pullReads).toBe(2);
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'pr.files',
        value: {
          head_revision: 'head-sha-1',
          files: [
            {
              path: 'src/app.ts',
              status: 'changed',
              patch: expect.stringContaining('@@ -1,2 +1,3 @@'),
            },
            { path: 'assets/logo.png', status: 'added', patch: null },
          ],
        },
      },
    });
  });

  test('repo.file decodes base64 UTF-8 and reports not_found for directories', async () => {
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.includes('/contents/src/app.ts')) {
        return json({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from('hello world\n', 'utf8').toString('base64'),
        });
      }
      if (url.includes('/contents/src')) return json([{ type: 'file', name: 'app.ts' }]);
      return json({}, 404);
    };

    const file = await handleForgejoOperation(
      { operationId: 'rf-1', op: 'repo.file', repo, path: 'src/app.ts', revision: 'abc' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(file).toMatchObject({
      ok: true,
      result: { op: 'repo.file', value: { text: 'hello world\n' } },
    });

    const dir = await handleForgejoOperation(
      { operationId: 'rf-2', op: 'repo.file', repo, path: 'src', revision: 'abc' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(dir).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  test('pr.review.submit places inline and summary comments, and pr.reviews / pr.threads read them back', async () => {
    const reviews: Record<string, unknown>[] = [];
    const reviewComments = new Map<number, Record<string, unknown>[]>();
    const pull = {
      number: 7,
      html_url: 'https://codeberg.org/alice/project/pulls/7',
      title: 'Feature',
      body: '',
      state: 'open',
      draft: false,
      merged: false,
      changed_files: 1,
      created_at: '2026-11-22T00:00:00Z',
      merged_at: null,
      closed_at: null,
      head: { ref: 'feat', sha: 'head-sha-1', repo: { full_name: 'alice/project' } },
      base: { ref: 'main', sha: 'base-sha-1' },
    };

    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/pulls/7')) return json(pull);
      if (url.includes('/pulls/7/files'))
        return json([{ filename: 'src/app.ts', status: 'modified' }]);
      if (url.endsWith('/pulls/7.diff')) return new Response(SAMPLE_DIFF, { status: 200 });
      if (init?.method === 'POST' && url.endsWith('/pulls/7/reviews')) {
        const body = JSON.parse(String(init.body)) as {
          commit_id: string;
          body: string;
          comments: { path: string; new_position: number; body: string }[];
        };
        const id = 801;
        const created = {
          id,
          html_url: 'https://codeberg.org/alice/project/pulls/7#issuecomment-801',
          body: body.body,
          commit_id: body.commit_id,
          state: 'COMMENT',
          comments_count: body.comments.length,
          submitted_at: '2026-11-22T01:00:00Z',
          user: { id: 1, login: 'archon' },
        };
        reviews.push(created);
        reviewComments.set(
          id,
          body.comments.map((comment, idx) => ({
            id: 900 + idx,
            html_url: `https://codeberg.org/alice/project/pulls/7#issuecomment-${String(900 + idx)}`,
            body: comment.body,
            commit_id: body.commit_id,
            original_commit_id: body.commit_id,
            path: comment.path,
            position: comment.new_position,
            original_position: 0,
            pull_request_review_id: id,
            resolver: null,
            created_at: '2026-11-22T01:00:00Z',
            user: { id: 1, login: 'archon' },
          }))
        );
        return json(created, 200);
      }
      if (url.endsWith('/pulls/7/reviews/801/comments')) return json(reviewComments.get(801) ?? []);
      if (url.endsWith('/pulls/7/reviews/801')) return json(reviews[0]);
      if (url.includes('/pulls/7/reviews')) return json(reviews);
      return json({}, 404);
    };

    const submit = await handleForgejoOperation(
      {
        operationId: 'rv-1',
        op: 'pr.review.submit',
        ref,
        commit: 'head-sha-1',
        key: 'run-42',
        summary: 'Looks mostly good',
        comments: [
          { path: 'src/app.ts', line: 2, body: 'Nice addition' },
          { path: 'src/other.ts', line: 10, body: 'Unchanged file note' },
        ],
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(submit).toMatchObject({
      ok: true,
      result: {
        op: 'pr.review.submit',
        value: {
          changed: true,
          review: { id: '801', key: 'run-42', commit: 'head-sha-1' },
          comments: [
            { path: 'src/app.ts', line: 2, placed: 'inline' },
            { path: 'src/other.ts', line: 10, placed: 'summary' },
          ],
        },
      },
    });

    const repeat = await handleForgejoOperation(
      {
        operationId: 'rv-2',
        op: 'pr.review.submit',
        ref,
        commit: 'head-sha-1',
        key: 'run-42',
        summary: 'Looks mostly good',
        comments: [
          { path: 'src/app.ts', line: 2, body: 'Nice addition' },
          { path: 'src/other.ts', line: 10, body: 'Unchanged file note' },
        ],
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(repeat).toMatchObject({
      ok: true,
      result: { op: 'pr.review.submit', value: { changed: false } },
    });

    const readReviews = await handleForgejoOperation(
      { operationId: 'rv-3', op: 'pr.reviews', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(readReviews).toMatchObject({
      ok: true,
      result: {
        op: 'pr.reviews',
        value: {
          items: [
            { kind: 'review', id: '801', submitKey: 'run-42' },
            { kind: 'review_comment', id: '900', submitKey: 'run-42' },
          ],
        },
      },
    });

    const threads = await handleForgejoOperation(
      { operationId: 'th-1', op: 'pr.threads', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(threads).toMatchObject({
      ok: true,
      result: {
        op: 'pr.threads',
        value: {
          threads: [
            {
              id: '900',
              resolved: false,
              outdated: false,
              path: 'src/app.ts',
              line: 2,
              comments: [{ id: '900', body: 'Nice addition' }],
            },
          ],
        },
      },
    });
  });

  test('attachment.put commits image on archon-attachments and returns existing on repeat', async () => {
    const rawBytes = Buffer.from('fake-png-bytes');
    const content = rawBytes.toString('base64');
    const digest = createHash('sha256').update(rawBytes).digest('hex');
    const filename = `${digest}.png`;
    let storedCommit: string | null = null;

    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/repos/alice/project')) {
        return json({
          html_url: 'https://codeberg.org/alice/project',
          default_branch: 'main',
          permissions: { push: true },
        });
      }
      if (url.endsWith('/branches/archon-attachments')) {
        return storedCommit
          ? json({ commit: { id: storedCommit } })
          : json({ message: 'not found' }, 404);
      }
      if (url.includes(`/contents/${filename}?ref=archon-attachments`)) {
        return storedCommit
          ? json({ type: 'file', last_commit_sha: storedCommit })
          : json({ message: 'not found' }, 404);
      }
      if (init?.method === 'POST' && url.endsWith(`/contents/${filename}`)) {
        storedCommit = 'deadbeef1234';
        return json({ commit: { sha: storedCommit }, content: { path: filename } }, 201);
      }
      return json({}, 404);
    };

    const first = await handleForgejoOperation(
      { operationId: 'att-1', op: 'attachment.put', repo, contentType: 'image/png', content },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(first).toMatchObject({
      ok: true,
      result: {
        op: 'attachment.put',
        value: {
          changed: true,
          attachment: {
            url: `https://codeberg.org/alice/project/raw/commit/deadbeef1234/${filename}`,
            digest,
            bytes: rawBytes.byteLength,
            contentType: 'image/png',
          },
        },
      },
    });

    const second = await handleForgejoOperation(
      { operationId: 'att-2', op: 'attachment.put', repo, contentType: 'image/png', content },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(second).toMatchObject({
      ok: true,
      result: { op: 'attachment.put', value: { changed: false } },
    });
  });

  test('pr.files trusts the files endpoint total over a stale changed_files', async () => {
    const pull = { changed_files: 0, head: { sha: 'head-sha-1' } };
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.endsWith('/pulls/7')) return json(pull);
      if (url.includes('/pulls/7/files')) {
        return new Response(
          JSON.stringify([
            { filename: 'src/app.ts', status: 'modified' },
            { filename: 'assets/logo.png', status: 'added' },
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-total-count': '2' },
          }
        );
      }
      if (url.endsWith('/pulls/7.diff')) return new Response(SAMPLE_DIFF, { status: 200 });
      return json({}, 404);
    };

    const response = await handleForgejoOperation(
      { operationId: 'pf-stale', op: 'pr.files', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'pr.files',
        value: {
          files: [{ path: 'src/app.ts' }, { path: 'assets/logo.png', patch: null }],
        },
      },
    });
  });

  test('pr.files refuses a list shorter than the files endpoint total', async () => {
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.endsWith('/pulls/7')) return json({ head: { sha: 'head-sha-1' } });
      if (url.includes('/pulls/7/files')) {
        const page = new URL(url).searchParams.get('page');
        return new Response(
          JSON.stringify(page === '1' ? [{ filename: 'src/app.ts', status: 'modified' }] : []),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-total-count': '3' },
          }
        );
      }
      if (url.endsWith('/pulls/7.diff')) return new Response(SAMPLE_DIFF, { status: 200 });
      return json({}, 404);
    };

    const response = await handleForgejoOperation(
      { operationId: 'pf-short', op: 'pr.files', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'forge_error', message: expect.stringContaining('listed 1 of the 3') },
    });
  });

  test('pr.reviews and pr.threads accept a review and comment without an html_url', async () => {
    const body = '<!-- archon-review-key: run-7 -->\nSummary';
    const review = {
      id: 801,
      html_url: '',
      pull_request_url: 'https://codeberg.org/alice/project/pulls/7',
      body,
      commit_id: 'head-sha-1',
      state: 'COMMENT',
      dismissed: false,
      comments_count: 1,
      submitted_at: '2026-11-22T01:00:00Z',
      user: { id: 1, login: 'archon' },
    };
    const comment = {
      id: 900,
      html_url: '',
      pull_request_url: 'https://codeberg.org/alice/project/pulls/7',
      body: 'Inline',
      commit_id: 'head-sha-1',
      original_commit_id: 'head-sha-1',
      path: 'src/app.ts',
      position: 2,
      original_position: 0,
      pull_request_review_id: 801,
      resolver: null,
      created_at: '2026-11-22T01:00:00Z',
      user: { id: 1, login: 'archon' },
    };
    const pull = {
      number: 7,
      html_url: 'https://codeberg.org/alice/project/pulls/7',
      title: 'Feature',
      body: '',
      state: 'open',
      draft: false,
      merged: false,
      merge_commit_sha: null,
      allow_maintainer_edit: true,
      created_at: '2026-11-22T00:00:00Z',
      merged_at: null,
      closed_at: null,
      head: { ref: 'feat', sha: 'head-sha-1', repo: { full_name: 'alice/project' } },
      base: { ref: 'main', sha: 'base-sha-1' },
    };
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.endsWith('/pulls/7')) return json(pull);
      if (url.endsWith('/pulls/7/reviews/801/comments')) return json([comment]);
      if (url.includes('/pulls/7/reviews')) return json([review]);
      return json({}, 404);
    };

    const reviews = await handleForgejoOperation(
      { operationId: 'rv-url', op: 'pr.reviews', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    const threads = await handleForgejoOperation(
      { operationId: 'th-url', op: 'pr.threads', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    const expected = 'https://codeberg.org/alice/project/pulls/7';
    expect(reviews).toMatchObject({
      ok: true,
      result: {
        op: 'pr.reviews',
        value: {
          items: [
            { id: '801', url: expected },
            { id: '900', url: expected },
          ],
        },
      },
    });
    expect(threads).toMatchObject({
      ok: true,
      result: {
        op: 'pr.threads',
        value: { threads: [{ id: '900', comments: [{ id: '900', url: expected }] }] },
      },
    });
  });
});

describe('pr.thread.reply', () => {
  function comment(overrides: Record<string, unknown>) {
    return {
      id: 900,
      html_url: 'https://codeberg.org/alice/project/pulls/7#issuecomment-900',
      body: 'first',
      path: 'src/app.ts',
      position: 2,
      original_position: 0,
      pull_request_review_id: 801,
      resolver: null,
      created_at: '2026-11-22T01:00:00Z',
      user: { id: 1, login: 'archon' },
      ...overrides,
    };
  }

  /**
   * Two reviews commented on the same line: 801 older, 802 newer. A reply must join 802, the
   * review of the newest comment, and still read back into the thread whose id is 900.
   */
  function harness(options: { reply?: Record<string, unknown>; missing?: boolean } = {}) {
    const threads = new Map<string, Record<string, unknown>[]>([
      ['801', [comment({})]],
      [
        '802',
        [comment({ id: 950, created_at: '2026-11-22T02:00:00Z', pull_request_review_id: 802 })],
      ],
    ]);
    const posted: { url: string; body: unknown }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/reviews/802/comments')) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push({ url, body });
        const reply = comment({
          id: 990,
          body: body.body,
          pull_request_review_id: 802,
          created_at: '2026-11-22T03:00:00Z',
          ...options.reply,
        });
        threads.get('802')?.push(reply);
        return json(reply, 201);
      }
      if (url.includes('/reviews/801/comments')) return json(threads.get('801') ?? []);
      if (url.includes('/reviews/802/comments')) return json(threads.get('802') ?? []);
      if (url.includes('/pulls/7/reviews'))
        return json(
          options.missing === true
            ? []
            : [
                { id: 801, state: 'COMMENT', comments_count: 1 },
                { id: 802, state: 'COMMENT', comments_count: 1 },
              ]
        );
      return json({}, 404);
    };
    return { fetchImpl, posted };
  }

  test('a reply joins the review of the thread newest comment, on the thread line', async () => {
    const { fetchImpl, posted } = harness();
    const response = await handleForgejoOperation(
      {
        operationId: 'tr-1',
        op: 'pr.thread.reply',
        ref,
        thread: '900',
        body: 'Fixed in the next push',
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(posted).toHaveLength(1);
    expect(posted[0].url).toContain('/pulls/7/reviews/802/comments');
    expect(posted[0].body).toEqual({
      body: 'Fixed in the next push',
      path: 'src/app.ts',
      new_position: 2,
      old_position: 0,
      extra_lines_count: 0,
    });
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'pr.thread.reply',
        value: {
          changed: true,
          outcome: 'applied',
          thread: '900',
          comment: { id: '990', bodyDigest: expect.any(String) as string },
        },
      },
    });
  });

  test('a thread the pull request does not have is refused before anything is written', async () => {
    const { fetchImpl, posted } = harness({ missing: true });
    const response = await handleForgejoOperation(
      { operationId: 'tr-2', op: 'pr.thread.reply', ref, thread: '900', body: 'hello' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(posted).toHaveLength(0);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
      mutation: { op: 'pr.thread.reply', outcome: 'refused' },
    });
  });

  test('a reply Forgejo stored on another line is unverified, not applied', async () => {
    const { fetchImpl } = harness({ reply: { position: 9 } });
    const response = await handleForgejoOperation(
      { operationId: 'tr-3', op: 'pr.thread.reply', ref, thread: '900', body: 'hello' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: false,
      mutation: {
        op: 'pr.thread.reply',
        outcome: 'verification_failed',
        leaveBehind: 'comment 990 exists on pull request 7',
      },
    });
  });
});
