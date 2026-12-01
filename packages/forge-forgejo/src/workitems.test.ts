import { describe, expect, test } from 'bun:test';
import { contentDigest } from '@archon/forge/operations';
import { handleForgejoOperation } from './operations';
import type { Fetch } from './api';

const repo = { host: 'codeberg.org', path: 'alice/project' };
const ref = { repo, number: 31 };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sampleIssue(overrides: Record<string, unknown> = {}) {
  return {
    number: 31,
    html_url: 'https://codeberg.org/alice/project/issues/31',
    title: 'Bug report',
    body: 'Details here',
    state: 'open',
    labels: [{ id: 1, name: 'bug' }],
    pull_request: null,
    repository: { full_name: 'alice/project' },
    user: { id: 9, login: 'bob' },
    updated_at: '2026-11-22T09:00:00Z',
    ...overrides,
  };
}

describe('work items, labels, search, and comments', () => {
  test('workitem.comment.upsert accepts its own comment when the instance names another host', async () => {
    // Forgejo builds these web URLs from its own ROOT_URL, which can name a host the client no
    // longer reaches: the 2026-11-25 LAN switch made every write `unverified` for that reason.
    const lanRepo = { host: '192.168.33.240:3864', path: 'alice/project' };
    const lanRef = { repo: lanRepo, number: 31 };
    const marker = '<!-- archon-report -->';
    const served = {
      id: 601,
      html_url: 'http://nas.kevin-read.com:3864/alice/project/issues/31#issuecomment-601',
      issue_url: 'http://nas.kevin-read.com:3864/alice/project/issues/31',
      user: { id: 9, login: 'bob' },
    };
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      if (init?.method === 'POST' && url.endsWith('/issues/31/comments')) {
        const body = (JSON.parse(String(init.body)) as { body: string }).body;
        return json({ ...served, body }, 201);
      }
      if (url.endsWith('/issues/comments/601')) return json({ ...served, body: `${marker}\nv1` });
      if (url.includes('/issues/31/comments')) return json([]);
      return json({}, 404);
    };
    const response = await handleForgejoOperation(
      {
        operationId: 'cm-host',
        op: 'workitem.comment.upsert',
        subject: { kind: 'issue', ref: lanRef },
        marker,
        body: `${marker}\nv1`,
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: true,
      result: { value: { outcome: 'applied' } },
    });
    // The comment's own URL still names the public host, so the record keeps what the forge said.
    expect(response).toMatchObject({
      result: { value: { comment: { url: served.html_url } } },
    });
  });

  test('workitem.comment.upsert matches the repository segment without regard to case', async () => {
    // Forgejo echoes the repository as it stores it; a request for `alice/project` must accept the
    // comment it just wrote under `Alice/Project`.
    const marker = '<!-- archon-report -->';
    const served = {
      id: 604,
      html_url: 'https://codeberg.org/Alice/Project/issues/31#issuecomment-604',
      issue_url: 'https://codeberg.org/Alice/Project/issues/31',
      user: { id: 9, login: 'bob' },
    };
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      if (init?.method === 'POST' && url.endsWith('/issues/31/comments')) {
        const body = (JSON.parse(String(init.body)) as { body: string }).body;
        return json({ ...served, body }, 201);
      }
      if (url.endsWith('/issues/comments/604')) return json({ ...served, body: `${marker}\nv1` });
      if (url.includes('/issues/31/comments')) return json([]);
      return json({}, 404);
    };
    const response = await handleForgejoOperation(
      {
        operationId: 'cm-case',
        op: 'workitem.comment.upsert',
        subject: { kind: 'issue', ref },
        marker,
        body: `${marker}\nv1`,
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({ ok: true, result: { value: { outcome: 'applied' } } });
  });

  test('workitem.comment.upsert still refuses a comment on another item', async () => {
    const marker = '<!-- archon-report -->';
    const served = {
      id: 602,
      html_url: 'https://codeberg.org/alice/project/issues/99#issuecomment-602',
      issue_url: 'https://codeberg.org/alice/project/issues/99',
      user: { id: 9, login: 'bob' },
    };
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      if (init?.method === 'POST' && url.endsWith('/issues/31/comments')) {
        const body = (JSON.parse(String(init.body)) as { body: string }).body;
        return json({ ...served, body }, 201);
      }
      if (url.endsWith('/issues/comments/602')) return json({ ...served, body: `${marker}\nv1` });
      if (url.includes('/issues/31/comments')) return json([]);
      return json({}, 404);
    };
    const response = await handleForgejoOperation(
      {
        operationId: 'cm-other-item',
        op: 'workitem.comment.upsert',
        subject: { kind: 'issue', ref },
        marker,
        body: `${marker}\nv1`,
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response', message: expect.stringContaining('did not match') },
    });
  });

  test('workitem.comment.upsert refuses a comment on another repository with the same number', async () => {
    const marker = '<!-- archon-report -->';
    const served = {
      id: 603,
      html_url: 'https://codeberg.org/alice/other/issues/31#issuecomment-603',
      issue_url: 'https://codeberg.org/alice/other/issues/31',
      user: { id: 9, login: 'bob' },
    };
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      if (init?.method === 'POST' && url.endsWith('/issues/31/comments')) {
        const body = (JSON.parse(String(init.body)) as { body: string }).body;
        return json({ ...served, body }, 201);
      }
      if (url.endsWith('/issues/comments/603')) return json({ ...served, body: `${marker}\nv1` });
      if (url.includes('/issues/31/comments')) return json([]);
      return json({}, 404);
    };
    const response = await handleForgejoOperation(
      {
        operationId: 'cm-other-repo',
        op: 'workitem.comment.upsert',
        subject: { kind: 'issue', ref },
        marker,
        body: `${marker}\nv1`,
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response', message: expect.stringContaining('did not match') },
    });
  });

  test('workitem.view distinguishes issues from PRs using pull_request !== null', async () => {
    const fetchImpl: Fetch = async () => json(sampleIssue());
    const response = await handleForgejoOperation(
      { operationId: 'wv-1', op: 'workitem.view', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.view',
        value: {
          kind: 'issue',
          title: 'Bug report',
          labels: ['bug'],
          author: { host: 'codeberg.org', id: '9', login: 'bob', type: null },
        },
      },
    });
  });

  // Measured 2026-11-29 on `nas.kevin-read.com:3864` (Forgejo 1.22): every issue without an
  // assignee answers `"assignees": null` — a nil Go slice, not `[]` — so declaring the field made
  // `workitem.view` fail with "expected array, received null" for most of the board, which took
  // `tools/board.py` and the picker with it. `labels` comes back `[]` there; `null` is tolerated
  // for an instance that serializes either field as a nil slice.
  test('workitem.view reads a null assignee list as empty, the way Forgejo answers it', async () => {
    const fetchImpl: Fetch = async () => json(sampleIssue({ labels: null, assignees: null }));
    const response = await handleForgejoOperation(
      { operationId: 'wv-null', op: 'workitem.view', ref },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'workitem.view', value: { kind: 'issue', labels: [], title: 'Bug report' } },
    });
  });

  // The preprocess must not flatten a real list: a removal reads the assignees it is about.
  test('a real assignee list survives the null tolerance, so a removal acts on it', async () => {
    let removed = false;
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'DELETE' && url.endsWith('/issues/31/assignees')) {
        removed = true;
        return new Response(null, { status: 204 });
      }
      return json(
        sampleIssue({
          assignees: removed ? [] : [{ id: 12, login: 'archon-bot' }],
        })
      );
    };
    const response = await handleForgejoOperation(
      { operationId: 'rm', op: 'workitem.assignee.remove', ref, login: 'archon-bot' },
      { token: 'tok', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(removed).toBe(true);
    expect(response.result).toMatchObject({ value: { changed: true, assignees: [] } });
  });

  test('workitem.create creates once and recovers an existing marked issue idempotently', async () => {
    const marker = '<!-- archon-discovery abc -->';
    const body = `${marker}\nFound a defect`;
    const issues: ReturnType<typeof sampleIssue>[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/issues')) {
        const created = sampleIssue({ number: 40, title: 'Defect', body });
        issues.push(created);
        return json(created, 201);
      }
      if (url.includes('/issues/40')) return json(issues[0]);
      if (url.includes('/issues?')) return json(issues);
      return json({}, 404);
    };

    const first = await handleForgejoOperation(
      { operationId: 'wc-1', op: 'workitem.create', repo, title: 'Defect', body, marker },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(first).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.create',
        value: { changed: true, workitem: { ref: { repo, number: 40 }, kind: 'issue' } },
      },
    });

    const second = await handleForgejoOperation(
      { operationId: 'wc-2', op: 'workitem.create', repo, title: 'Defect', body, marker },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(second).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.create',
        value: { changed: false, workitem: { ref: { repo, number: 40 }, kind: 'issue' } },
      },
    });
  });

  test('workitem.create sends its labels in the create request, never after it', async () => {
    const marker = '<!-- archon-discovery labelled -->';
    const body = `${marker}\nLabelled from birth`;
    const repoLabels = [
      { id: 1, name: 'engine', color: '000000' },
      { id: 2, name: 'status/ready', color: '000000' },
    ];
    const posts: { labels?: number[] }[] = [];
    const issues: ReturnType<typeof sampleIssue>[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/issues')) {
        const sent = JSON.parse(String(init.body)) as { labels?: number[] };
        posts.push(sent);
        const created = sampleIssue({
          number: 41,
          title: 'Labelled',
          body,
          labels: repoLabels.filter(label => (sent.labels ?? []).includes(label.id)),
        });
        issues.push(created);
        return json(created, 201);
      }
      if (init?.method === 'POST') return json({}, 500);
      if (url.includes('/repos/alice/project/labels')) return json(repoLabels);
      if (url.includes('/issues/41')) return json(issues[0]);
      if (url.includes('/issues?')) return json(issues);
      return json({}, 404);
    };

    const created = await handleForgejoOperation(
      {
        operationId: 'wcl-1',
        op: 'workitem.create',
        repo,
        title: 'Labelled',
        body,
        marker,
        labels: ['engine', 'status/ready'],
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(created).toMatchObject({
      ok: true,
      result: { value: { changed: true, labels: ['engine', 'status/ready'] } },
    });
    expect(posts).toEqual([{ title: 'Labelled', body, labels: [1, 2] }]);

    const unknown = await handleForgejoOperation(
      {
        operationId: 'wcl-2',
        op: 'workitem.create',
        repo,
        title: 'Other',
        body: '<!-- other -->\nx',
        marker: '<!-- other -->',
        labels: ['engine', 'no-such-label'],
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(unknown).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(posts).toHaveLength(1);
  });

  test('workitem.edit-body edits an issue and refuses a pull request', async () => {
    let body = 'Before';
    const fetchImpl: Fetch = async (_input, init) => {
      if (init?.method === 'PATCH') {
        body = (JSON.parse(String(init.body)) as { body: string }).body;
        return json(sampleIssue({ body }), 201);
      }
      return json(sampleIssue({ body }));
    };
    const edited = await handleForgejoOperation(
      { operationId: 'web-1', op: 'workitem.edit-body', ref, body: 'After' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(edited).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.edit-body',
        value: { changed: true, bodyDigest: contentDigest('After') },
      },
    });

    const onPr = await handleForgejoOperation(
      { operationId: 'web-pr', op: 'workitem.edit-body', ref, body: 'After' },
      { token: 'tok', fetch: async () => json(sampleIssue({ pull_request: { merged: false } })) }
    );
    expect(onPr).toMatchObject({
      ok: false,
      error: { kind: 'invalid_request' },
      mutation: { op: 'workitem.edit-body', outcome: 'refused' },
    });
  });

  test('repo.label.ensure, workitem.labels.set, add, and remove resolve exact label IDs', async () => {
    const repoLabels = [
      { id: 1, name: 'bug', color: 'd73a4a', description: 'Something is broken' },
    ];
    let issueLabels = [{ id: 1, name: 'bug' }];
    const handleIssueLabelWrite = (method: string | undefined, url: string, rawBody?: string) => {
      if (method === 'POST') {
        const ids = (JSON.parse(rawBody ?? '{}') as { labels: number[] }).labels;
        for (const id of ids) {
          const found = repoLabels.find(label => label.id === id);
          if (found && !issueLabels.some(label => label.id === id)) {
            issueLabels.push({ id: found.id, name: found.name });
          }
        }
        return json(issueLabels);
      }
      if (method === 'PUT') {
        const ids = (JSON.parse(rawBody ?? '{}') as { labels: number[] }).labels;
        issueLabels = repoLabels
          .filter(label => ids.includes(label.id))
          .map(label => ({ id: label.id, name: label.name }));
        return json(issueLabels);
      }
      if (method === 'DELETE' && url.endsWith('/issues/31/labels/1')) {
        issueLabels = issueLabels.filter(label => label.id !== 1);
        return new Response(null, { status: 204 });
      }
      return json({}, 404);
    };
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/issues/31/labels')) {
        return handleIssueLabelWrite(init?.method, url, init?.body ? String(init.body) : undefined);
      }
      if (init?.method === 'POST' && url.endsWith('/labels')) {
        const body = JSON.parse(String(init.body)) as {
          name: string;
          color: string;
          description: string;
        };
        const created = {
          id: 2,
          name: body.name,
          color: body.color.replace(/^#/, ''),
          description: body.description,
        };
        repoLabels.push(created);
        return json(created, 201);
      }
      if (url.endsWith('/labels/2')) return json(repoLabels[1]);
      if (url.includes('/repos/alice/project/labels?')) return json(repoLabels);
      if (url.endsWith('/issues/31')) return json(sampleIssue({ labels: issueLabels }));
      return json({}, 404);
    };

    const ensured = await handleForgejoOperation(
      {
        operationId: 'lbl-ensure',
        op: 'repo.label.ensure',
        repo,
        name: 'queued',
        color: '00aaFF',
        description: 'Ready',
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(ensured).toMatchObject({
      ok: true,
      result: {
        op: 'repo.label.ensure',
        value: { changed: true, label: { name: 'queued', color: '00aaff' } },
      },
    });

    const added = await handleForgejoOperation(
      {
        operationId: 'lbl-add',
        op: 'workitem.label.add',
        subject: { kind: 'issue', ref },
        name: 'queued',
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(added).toMatchObject({
      ok: true,
      result: { op: 'workitem.label.add', value: { changed: true, labels: ['bug', 'queued'] } },
    });

    const removed = await handleForgejoOperation(
      {
        operationId: 'lbl-rm',
        op: 'workitem.label.remove',
        subject: { kind: 'issue', ref },
        name: 'bug',
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(removed).toMatchObject({
      ok: true,
      result: { op: 'workitem.label.remove', value: { changed: true, labels: ['queued'] } },
    });

    const setRes = await handleForgejoOperation(
      { operationId: 'lbl-set', op: 'workitem.labels.set', ref, labels: ['bug'] },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(setRes).toMatchObject({
      ok: true,
      result: { op: 'workitem.labels.set', value: { changed: true, labels: ['bug'] } },
    });
  });

  test('workitem.list filters exact label case and workitem.search reports truncated from x-total-count', async () => {
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      if (url.includes('labels=Queued')) {
        return json([
          sampleIssue({ number: 1, labels: [{ id: 1, name: 'Queued' }] }),
          sampleIssue({ number: 2, labels: [{ id: 2, name: 'queued' }] }),
        ]);
      }
      if (url.includes('q=backoff')) {
        return json(
          [sampleIssue({ number: 5, title: 'Retry backoff', updated_at: '2026-11-22T10:00:00Z' })],
          200,
          { 'x-total-count': '3' }
        );
      }
      return json([]);
    };

    const listed = await handleForgejoOperation(
      { operationId: 'wl-1', op: 'workitem.list', repo, label: 'Queued' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(listed).toMatchObject({
      ok: true,
      result: { op: 'workitem.list', value: { items: [{ ref: { repo, number: 1 } }] } },
    });

    const searched = await handleForgejoOperation(
      { operationId: 'ws-1', op: 'workitem.search', repo, text: 'backoff', limit: 1 },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(searched).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.search',
        value: {
          truncated: true,
          items: [{ ref: { repo, number: 5 }, title: 'Retry backoff' }],
        },
      },
    });
  });

  test('workitem.comment.upsert creates, updates in place, and workitem.comments reads back', async () => {
    const marker = '<!-- archon-report -->';
    const comments: {
      id: number;
      html_url: string;
      issue_url: string;
      body: string;
      user: { id: number; login: string };
    }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      if (init?.method === 'POST' && url.endsWith('/issues/31/comments')) {
        const body = (JSON.parse(String(init.body)) as { body: string }).body;
        const created = {
          id: 501,
          html_url: 'https://codeberg.org/alice/project/issues/31#issuecomment-501',
          issue_url: 'https://codeberg.org/alice/project/issues/31',
          body,
          user: { id: 9, login: 'bob' },
        };
        comments.push(created);
        return json(created, 201);
      }
      if (init?.method === 'PATCH' && url.endsWith('/issues/comments/501')) {
        comments[0].body = (JSON.parse(String(init.body)) as { body: string }).body;
        return json(comments[0]);
      }
      if (url.endsWith('/issues/comments/501')) return json(comments[0]);
      if (url.includes('/issues/31/comments')) return json(comments);
      return json({}, 404);
    };

    const created = await handleForgejoOperation(
      {
        operationId: 'cm-1',
        op: 'workitem.comment.upsert',
        subject: { kind: 'issue', ref },
        marker,
        body: `${marker}\nv1`,
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(created).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.comment.upsert',
        value: {
          changed: true,
          comment: { id: '501', bodyDigest: contentDigest(`${marker}\nv1`) },
        },
      },
    });

    const updated = await handleForgejoOperation(
      {
        operationId: 'cm-2',
        op: 'comment.upsert',
        ref,
        marker,
        body: `${marker}\nv2`,
      },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(updated).toMatchObject({
      ok: true,
      result: {
        op: 'comment.upsert',
        value: {
          changed: true,
          comment: { id: '501', bodyDigest: contentDigest(`${marker}\nv2`) },
        },
      },
    });

    const read = await handleForgejoOperation(
      { operationId: 'cm-3', op: 'workitem.comments', subject: { kind: 'issue', ref } },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(read).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.comments',
        value: { comments: [{ id: '501', body: `${marker}\nv2` }] },
      },
    });
  });

  test('workitem.comments reads the whole thread in one request', async () => {
    const comments = Array.from({ length: 60 }, (_, index) => ({
      id: 1_000 + index,
      html_url: `https://codeberg.org/alice/project/issues/31#issuecomment-${String(1_000 + index)}`,
      issue_url: 'https://codeberg.org/alice/project/issues/31',
      body: `comment ${String(index + 1)}`,
      user: { id: 9, login: 'bob' },
    }));
    const urls: string[] = [];
    const fetchImpl: Fetch = async input => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      if (url.includes('/issues/31/comments')) return json(comments);
      return json({}, 404);
    };

    const response = await handleForgejoOperation(
      { operationId: 'cm-long', op: 'workitem.comments', subject: { kind: 'issue', ref } },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({ ok: true, result: { op: 'workitem.comments' } });
    if (!response.ok || response.result.op !== 'workitem.comments') {
      throw new Error('workitem.comments did not answer');
    }
    expect(response.result.value.comments).toHaveLength(60);
    expect(urls.filter(url => url.includes('/comments'))).toHaveLength(1);
  });
});

describe('workitem.close', () => {
  const labels = [
    { id: 1, name: 'bug', color: '#ededed' },
    { id: 8, name: 'closed/not_planned', color: '#ededed' },
    { id: 9, name: 'closed/duplicate', color: '#ededed' },
  ];

  /** A close request against an issue whose state and labels the fetcher decides. */
  function harness(options: {
    state?: 'open' | 'closed';
    carried?: string[];
    repoLabels?: { id: number; name: string; color: string }[];
    closeStatus?: number;
  }) {
    const carried = new Set(options.carried ?? ['bug']);
    let state: 'open' | 'closed' = options.state ?? 'open';
    const writes: { method: string; url: string; body: string }[] = [];
    const issue = () =>
      json(sampleIssue({ state, labels: labels.filter(label => carried.has(label.name)) }));
    const write = (method: string, url: string, body: string): Response => {
      writes.push({ method, url, body });
      if (method === 'POST') {
        const ids = (JSON.parse(body) as { labels: number[] }).labels;
        for (const label of labels) if (ids.includes(label.id)) carried.add(label.name);
        return json([]);
      }
      const refusedWith = options.closeStatus ?? 200;
      if (refusedWith >= 400) return json({ message: 'refused' }, refusedWith);
      state = 'closed';
      return json(sampleIssue({ state }));
    };
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') return write(method, url, String(init?.body ?? ''));
      if (url.includes('/repos/alice/project/labels')) return json(options.repoLabels ?? labels);
      if (url.endsWith('/issues/31')) return issue();
      return json({}, 404);
    };
    return { fetchImpl, writes };
  }

  test('records a reason as its label before closing, and reads both back', async () => {
    const { fetchImpl, writes } = harness({});
    const response = await handleForgejoOperation(
      { operationId: 'close-1', op: 'workitem.close', ref, reason: 'not_planned' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(writes.map(write => write.method)).toEqual(['POST', 'PATCH']);
    expect(JSON.parse(writes[0].body)).toEqual({ labels: [8] });
    expect(JSON.parse(writes[1].body)).toEqual({ state: 'closed' });
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'workitem.close',
        value: { changed: true, outcome: 'applied', reason: 'not_planned' },
      },
    });
  });

  test('closing as completed writes no reason label', async () => {
    const { fetchImpl, writes } = harness({});
    const response = await handleForgejoOperation(
      { operationId: 'close-2', op: 'workitem.close', ref, reason: 'completed' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(writes.map(write => write.method)).toEqual(['PATCH']);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'workitem.close', value: { changed: true, reason: 'completed' } },
    });
  });

  test('an issue already closed for the same reason is left alone', async () => {
    const { fetchImpl, writes } = harness({
      state: 'closed',
      carried: ['bug', 'closed/duplicate'],
    });
    const response = await handleForgejoOperation(
      { operationId: 'close-3', op: 'workitem.close', ref, reason: 'duplicate' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(writes).toHaveLength(0);
    expect(response).toMatchObject({
      ok: true,
      result: { op: 'workitem.close', value: { changed: false, reason: 'duplicate' } },
    });
  });

  test('a close never rewrites an earlier reason', async () => {
    const { fetchImpl, writes } = harness({
      state: 'closed',
      carried: ['bug', 'closed/not_planned'],
    });
    const response = await handleForgejoOperation(
      { operationId: 'close-4', op: 'workitem.close', ref, reason: 'duplicate' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(writes).toHaveLength(0);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
      mutation: { op: 'workitem.close', outcome: 'refused' },
    });
  });

  test('an open issue labelled for another reason is refused rather than mislabelled', async () => {
    const { fetchImpl, writes } = harness({ carried: ['bug', 'closed/duplicate'] });
    const response = await handleForgejoOperation(
      { operationId: 'close-5', op: 'workitem.close', ref, reason: 'not_planned' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(writes).toHaveLength(0);
    expect(response).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  });

  test('a reason label that does not exist is refused before anything is written', async () => {
    const { fetchImpl, writes } = harness({ repoLabels: [] });
    const response = await handleForgejoOperation(
      { operationId: 'close-6', op: 'workitem.close', ref, reason: 'duplicate' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(writes).toHaveLength(0);
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
      mutation: { op: 'workitem.close', outcome: 'refused' },
    });
  });

  test('a refused close that already wrote the label is not a clean refusal', async () => {
    const { fetchImpl } = harness({ closeStatus: 422 });
    const response = await handleForgejoOperation(
      { operationId: 'close-7', op: 'workitem.close', ref, reason: 'not_planned' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: false,
      error: { kind: 'invalid_response' },
      mutation: {
        op: 'workitem.close',
        outcome: 'verification_failed',
        leaveBehind: 'issue 31 carries closed/not_planned and is still open',
      },
    });
  });

  test('a close whose read-back disagrees is unverified, not applied', async () => {
    // The close is acknowledged but the issue still reads as open: the write may or may not
    // have landed, and claiming it did would hide a lost close.
    const fetchImpl: Fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/repos/alice/project/labels')) return json(labels);
      if (init?.method === 'POST' && url.endsWith('/issues/31/labels')) return json([]);
      if (init?.method === 'PATCH' && url.endsWith('/issues/31'))
        return json(sampleIssue({ state: 'closed' }));
      if (url.endsWith('/issues/31')) return json(sampleIssue());
      return json({}, 404);
    };
    const response = await handleForgejoOperation(
      { operationId: 'close-8', op: 'workitem.close', ref, reason: 'completed' },
      { token: 'tok', fetch: fetchImpl }
    );
    expect(response).toMatchObject({
      ok: false,
      mutation: {
        op: 'workitem.close',
        outcome: 'verification_failed',
        leaveBehind: 'issue 31 may be closed',
      },
    });
  });
});
