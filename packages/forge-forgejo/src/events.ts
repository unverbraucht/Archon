/**
 * The forge's own observations that are not about one item: which account the credential
 * acts as, which issues appeared, and when a label was added.
 *
 * Reads only. Forgejo answers all three from a listing or the issue timeline, so nothing
 * here writes and nothing needs the submit/read-back discipline of a mutation.
 */

import { z } from 'zod';
import type { ForgeRequest, ForgeResponse, SourceActor } from '@archon/forge';
import { actor, userSchema } from './actor';
import { type Fetch, ForgejoError, forgejoPages, forgejoRequest, location } from './api';
import { issueSchema, itemRecord } from './workitems';

/** An issue as the listing serves it: the record plus when it was opened, for `workitem.opened`. */
const openedIssueSchema = issueSchema.extend({
  created_at: z.iso.datetime({ offset: true }),
});

/** A timeline event that names a label; `removed` marks the removal of one. */
const timelineLabelEventSchema = z.object({
  id: z.number().int().optional(),
  type: z.string().optional(),
  label: z
    .object({ name: z.string().min(1) })
    .nullable()
    .optional(),
  removed: z.boolean().optional(),
  created_at: z.iso.datetime({ offset: true }),
  user: userSchema.optional(),
});

/** The account the plugin's credential acts as, which an assignment needs to be addressed to. */
export async function handleForgejoActorSelf(
  request: Extract<ForgeRequest, { op: 'actor.self' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { root } = location(request.repo);
  const user = userSchema.parse(await forgejoRequest(fetchImpl, token, `${root}/api/v1/user`));
  if (!user?.login) {
    throw new ForgejoError(
      {
        kind: 'invalid_response',
        message: 'Forgejo did not name the account its token acts as',
      },
      true
    );
  }
  const self: SourceActor & { login: string } = {
    host: request.repo.host,
    id: String(user.id),
    login: user.login,
    type: null,
  };
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: 'actor.self', value: { repo: request.repo, actor: self } },
  };
}

/**
 * The open issues created at or after `since`, never pull requests — what an observing
 * source starts work from when the install has no webhook.
 *
 * Forgejo filters `since` by *updated* time, which is a superset of what was created in
 * the window (an issue created after `since` was also updated after it), so the listing is
 * narrowed by the forge and then filtered here on `created_at`.
 */
export async function handleForgejoWorkItemOpened(
  request: Extract<ForgeRequest, { op: 'workitem.opened' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { root, path } = location(request.repo);
  const query = new URLSearchParams({
    state: 'open',
    type: 'issues',
    sort: 'created',
    direction: 'desc',
    since: request.since,
  });
  const since = Date.parse(request.since);
  const listed = await forgejoPages(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues?${query.toString()}`,
    raw => z.array(openedIssueSchema).parse(raw)
  );
  const items: {
    ref: { repo: typeof request.repo; number: number };
    kind: 'issue';
    url: string;
    state: 'open' | 'closed';
    createdAt: string;
    author?: SourceActor | null;
  }[] = [];
  for (const issue of listed) {
    if (issue.pull_request != null) continue;
    if (Date.parse(issue.created_at) < since) continue;
    const record = itemRecord(request.repo, issue);
    items.push({
      ref: { repo: request.repo, number: issue.number },
      kind: 'issue',
      url: record.url,
      state: record.state,
      createdAt: issue.created_at,
      ...(issue.user === undefined ? {} : { author: actor(request.repo.host, issue.user) }),
    });
  }
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'workitem.opened',
      value: { repo: request.repo, since: request.since, items },
    },
  };
}

/**
 * When `name` was last added to the subject, by the forge's own timeline. The event id
 * tells two adds apart, so a remove and re-add is a new add even when the label is on the
 * item both times it is read.
 */
export async function handleForgejoWorkItemLabelAdded(
  request: Extract<ForgeRequest, { op: 'workitem.label.added' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const ref = request.subject.ref;
  const { root, path } = location(ref.repo);
  const events = await forgejoPages(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues/${String(ref.number)}/timeline`,
    raw => z.array(timelineLabelEventSchema).parse(raw)
  );
  const adds = events.filter(
    event =>
      event.type === 'label' &&
      event.removed !== true &&
      event.label?.name === request.name &&
      event.id !== undefined
  );
  const last = adds.reduce<(typeof adds)[number] | undefined>(
    (newest, event) =>
      newest === undefined || Date.parse(event.created_at) >= Date.parse(newest.created_at)
        ? event
        : newest,
    undefined
  );
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'workitem.label.added',
      value: {
        subject: request.subject,
        name: request.name,
        added:
          last === undefined
            ? null
            : {
                id: String(last.id),
                at: last.created_at,
                actor: actor(ref.repo.host, last.user ?? null),
              },
      },
    },
  };
}
