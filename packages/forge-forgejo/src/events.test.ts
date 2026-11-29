/**
 * The ops the forge contract gained after the plugin's first release: who the credential is,
 * which issues appeared, when a label was added, assigning, and closing a pull request.
 * Each test stubs the endpoints the handler reads so the request shape is the assertion.
 */
import { describe, expect, test } from 'bun:test';
import type { Fetch } from './api';
import { handleForgejoOperation } from './operations';

const repo = { host: 'codeberg.org', path: 'alice/project' };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Answers by method and path, whatever the query string, and records every call. */
function stub(routes: Record<string, () => Response>): { fetchImpl: Fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const method = init?.method ?? 'GET';
    const url = String(input);
    calls.push(`${method} ${url}`);
    const path = new URL(url).pathname;
    for (const [key, answer] of Object.entries(routes)) {
      const [keyMethod, keyPath] = key.includes(' ')
        ? (key.split(' ') as [string, string])
        : ['GET', key];
      if (keyMethod === method && keyPath === path) return answer();
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

function operation(request: Record<string, unknown>) {
  return { operationId: 'op', ...request } as never;
}

const pageHeaders = { 'content-type': 'application/json' };

describe('the ops the contract gained', () => {
  test('actor.self names the account the token acts as', async () => {
    const { fetchImpl } = stub({
      '/api/v1/user': () => json({ id: 12, login: 'archon-bot' }),
    });
    const response = await handleForgejoOperation(operation({ op: 'actor.self', repo }), {
      token: 't',
      fetch: fetchImpl,
    });
    expect(response).toMatchObject({
      ok: true,
      result: {
        op: 'actor.self',
        value: { repo, actor: { host: 'codeberg.org', id: '12', login: 'archon-bot' } },
      },
    });
  });

  test('actor.self refuses an answer that does not name the account', async () => {
    const { fetchImpl } = stub({ '/api/v1/user': () => json({ id: 12 }) });
    const response = await handleForgejoOperation(operation({ op: 'actor.self', repo }), {
      token: 't',
      fetch: fetchImpl,
    });
    expect(response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
  });

  test('workitem.opened keeps only issues created inside the window, never pull requests', async () => {
    const { fetchImpl } = stub({
      '/api/v1/repos/alice/project/issues': () =>
        json(
          [
            {
              number: 41,
              html_url: 'https://codeberg.org/alice/project/issues/41',
              title: 'Opened in the window',
              body: '',
              state: 'open',
              labels: [],
              pull_request: null,
              repository: { full_name: 'alice/project' },
              user: { id: 9, login: 'bob' },
              created_at: '2026-11-27T10:00:00Z',
            },
            {
              number: 40,
              html_url: 'https://codeberg.org/alice/project/issues/40',
              title: 'Opened before it',
              body: '',
              state: 'open',
              labels: [],
              pull_request: null,
              repository: { full_name: 'alice/project' },
              user: { id: 9, login: 'bob' },
              created_at: '2026-11-20T10:00:00Z',
            },
            {
              number: 42,
              html_url: 'https://codeberg.org/alice/project/pulls/42',
              title: 'A pull request',
              body: '',
              state: 'open',
              labels: [],
              pull_request: { merged: false },
              repository: { full_name: 'alice/project' },
              created_at: '2026-11-27T11:00:00Z',
            },
          ],
          200,
          pageHeaders
        ),
    });
    const response = await handleForgejoOperation(
      operation({ op: 'workitem.opened', repo, since: '2026-11-27T00:00:00Z' }),
      { token: 't', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(response.result).toMatchObject({ op: 'workitem.opened' });
    const value = response.result as { value: { items: { ref: { number: number } }[] } };
    expect(value.value.items.map(item => item.ref.number)).toEqual([41]);
  });

  test('workitem.label.added reads the newest add from the timeline, ignoring removals', async () => {
    const { fetchImpl } = stub({
      '/api/v1/repos/alice/project/issues/31/timeline': () =>
        json([
          {
            id: 7,
            type: 'label',
            label: { name: 'review' },
            created_at: '2026-11-27T09:00:00Z',
            user: { id: 9, login: 'bob' },
          },
          {
            id: 8,
            type: 'label',
            label: { name: 'review' },
            removed: true,
            created_at: '2026-11-27T10:00:00Z',
            user: { id: 9, login: 'bob' },
          },
          {
            id: 9,
            type: 'label',
            label: { name: 'review' },
            created_at: '2026-11-27T11:00:00Z',
            user: { id: 9, login: 'bob' },
          },
        ]),
    });
    const response = await handleForgejoOperation(
      operation({
        op: 'workitem.label.added',
        subject: { kind: 'issue', ref: { repo, number: 31 } },
        name: 'review',
      }),
      { token: 't', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(response.result).toMatchObject({
      op: 'workitem.label.added',
      value: { name: 'review', added: { id: '9', at: '2026-11-27T11:00:00Z' } },
    });
  });

  test('workitem.label.added answers null when the timeline records no add', async () => {
    const { fetchImpl } = stub({
      '/api/v1/repos/alice/project/issues/31/timeline': () =>
        json([{ id: 1, type: 'comment', created_at: '2026-11-27T09:00:00Z' }]),
    });
    const response = await handleForgejoOperation(
      operation({
        op: 'workitem.label.added',
        subject: { kind: 'issue', ref: { repo, number: 31 } },
        name: 'review',
      }),
      { token: 't', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(response.result).toMatchObject({ value: { added: null } });
  });

  test('workitem.assignee.add posts the login and verifies it on the read', async () => {
    const issue = (assignees: { id: number; login: string }[]) => () =>
      json({
        number: 31,
        html_url: 'https://codeberg.org/alice/project/issues/31',
        title: 'Bug report',
        body: '',
        state: 'open',
        labels: [],
        pull_request: null,
        repository: { full_name: 'alice/project' },
        assignees,
      });
    let added = false;
    const { fetchImpl, calls } = stub({
      '/api/v1/repos/alice/project/issues/31': () =>
        issue(added ? [{ id: 12, login: 'archon-bot' }] : [])(),
      'POST /api/v1/repos/alice/project/issues/31/assignees': () => {
        added = true;
        return new Response(null, { status: 204 });
      },
    });
    const response = await handleForgejoOperation(
      operation({ op: 'workitem.assignee.add', ref: { repo, number: 31 }, login: 'archon-bot' }),
      { token: 't', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(
      calls.some(
        call =>
          call.startsWith('POST ') &&
          call.includes('/api/v1/repos/alice/project/issues/31/assignees')
      )
    ).toBe(true);
    expect(response.result).toMatchObject({ value: { changed: true, assignees: ['archon-bot'] } });
  });

  test('workitem.assignee.remove answers changed: false when the login is not on the issue', async () => {
    const { fetchImpl, calls } = stub({
      '/api/v1/repos/alice/project/issues/31': () =>
        json({
          number: 31,
          html_url: 'https://codeberg.org/alice/project/issues/31',
          title: 'Bug report',
          body: '',
          state: 'open',
          labels: [],
          pull_request: null,
          repository: { full_name: 'alice/project' },
          assignees: [],
        }),
    });
    const response = await handleForgejoOperation(
      operation({ op: 'workitem.assignee.remove', ref: { repo, number: 31 }, login: 'archon-bot' }),
      { token: 't', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(response.result).toMatchObject({ value: { changed: false, assignees: [] } });
    expect(calls.some(call => call.startsWith('DELETE'))).toBe(false);
  });

  test('pr.close patches the state and verifies it on the read', async () => {
    const pull = (state: 'open' | 'closed') => () =>
      json({
        number: 12,
        html_url: 'https://codeberg.org/alice/project/pulls/12',
        title: 'Change',
        body: '',
        state,
        draft: false,
        head: { ref: 'feature', sha: 'a'.repeat(40), repo: null },
        base: { ref: 'main', sha: 'b'.repeat(40) },
        created_at: '2026-11-27T09:00:00Z',
      });
    let closed = false;
    const { fetchImpl, calls } = stub({
      '/api/v1/repos/alice/project/pulls/12': () => pull(closed ? 'closed' : 'open')(),
      'PATCH /api/v1/repos/alice/project/pulls/12': () => {
        closed = true;
        return json({ ok: true });
      },
    });
    const response = await handleForgejoOperation(
      operation({ op: 'pr.close', ref: { repo, number: 12 } }),
      { token: 't', fetch: fetchImpl }
    );
    if (!response.ok) throw new Error(JSON.stringify(response.error));
    expect(
      calls.some(
        call => call.startsWith('PATCH ') && call.includes('/api/v1/repos/alice/project/pulls/12')
      )
    ).toBe(true);
    expect(response.result).toMatchObject({ value: { changed: true, pr: { state: 'closed' } } });
  });
});
