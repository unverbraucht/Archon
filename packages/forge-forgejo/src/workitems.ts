/** Forgejo work items: reads, listing, creation, labels, and body edits. */

import { z } from 'zod';
import {
  contentDigest,
  type ForgeWorkItemRecord,
  type ForgeSubjectRecord,
  type ForgeLabelRecord,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
} from '@archon/forge/operations';
import type { ForgeSubjectRef, PrRef, RepoRef } from '@archon/forge';
import {
  ForgejoError,
  forgejoErrorDetail,
  forgejoPages,
  forgejoRequest,
  location,
  type Fetch,
} from './api';
import { authorField, userSchema } from './actor';
import { applied, failure, refused, unverified, type Submit } from './mutation-outcome';

/**
 * A list field Forgejo answers as a nil Go slice: `null`, not `[]`. Measured 2026-11-29 on
 * `nas.kevin-read.com:3864` (Forgejo 1.22): every issue without an assignee answers
 * `"assignees": null`, while `labels` comes back `[]`. `z.array(...).default([])` only covers a
 * *missing* key, so declaring `assignees` made `workitem.view` fail with "expected array,
 * received null" for most of the board the moment the field was read. A nil slice is the
 * empty list, and another instance may answer `null` for either field.
 */
const listOrNull = <T extends z.ZodTypeAny>(item: T) =>
  z.preprocess(value => (value === null || value === undefined ? [] : value), z.array(item));

const labelSchema = z.object({
  id: z.number().int(),
  name: z.string().min(1),
  color: z.string(),
  description: z.string().nullable().optional(),
});
type Label = z.infer<typeof labelSchema>;

export const issueSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.url(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed']),
  labels: listOrNull(z.object({ id: z.number().int(), name: z.string().min(1) })),
  pull_request: z.unknown().nullable().optional(),
  assignees: listOrNull(userSchema),
  repository: z
    .object({ full_name: z.string().min(1) })
    .nullable()
    .optional(),
  user: userSchema.optional(),
});
type Issue = z.infer<typeof issueSchema>;

/** Forgejo's issues endpoint serves pull requests too; non-null `pull_request` marks a PR. */
export function itemRecord(
  repo: RepoRef,
  item: Pick<Issue, 'number' | 'html_url' | 'state' | 'pull_request' | 'repository'>,
  number = item.number
): ForgeSubjectRecord {
  if (
    item.number !== number ||
    (item.repository && item.repository.full_name.toLowerCase() !== repo.path.toLowerCase())
  ) {
    throw new ForgejoError(
      {
        kind: 'invalid_response',
        message: 'Forgejo item read-back did not match the requested identity',
      },
      true
    );
  }
  return {
    ref: { repo, number: item.number },
    kind: item.pull_request == null ? 'issue' : 'pr',
    url: item.html_url,
    state: item.state,
  };
}

function issueRecord(repo: RepoRef, item: Issue, number = item.number): ForgeWorkItemRecord {
  const record = itemRecord(repo, item, number);
  if (record.kind !== 'issue') {
    throw new ForgejoError(
      { kind: 'invalid_response', message: `Forgejo item ${String(number)} is not an issue` },
      true
    );
  }
  return { ...record, kind: 'issue' };
}

export function subjectRecord(subject: ForgeSubjectRef, item: Issue): ForgeSubjectRecord {
  const record = itemRecord(subject.ref.repo, item, subject.ref.number);
  if (record.kind !== subject.kind) {
    throw new ForgejoError(
      {
        kind: 'invalid_request',
        message: `Forgejo item ${String(subject.ref.number)} is ${record.kind === 'pr' ? 'a pull request' : 'an issue'}, not ${subject.kind === 'pr' ? 'a pull request' : 'an issue'}`,
      },
      true
    );
  }
  return record;
}

function labelNames(item: Issue): string[] {
  return item.labels.map(label => label.name);
}

export async function readIssue(fetchImpl: Fetch, token: string, ref: PrRef): Promise<Issue> {
  const { root, path } = location(ref.repo);
  return issueSchema.parse(
    await forgejoRequest(fetchImpl, token, `${root}/repos/${path}/issues/${String(ref.number)}`)
  );
}

function firstLine(body: string | null): string {
  return (body ?? '').split(/\r?\n/, 1)[0];
}

async function markedCandidates(
  fetchImpl: Fetch,
  token: string,
  root: string,
  path: string,
  marker: string
): Promise<Issue[]> {
  const words = marker
    .replace(/<!--|-->|"/g, ' ')
    .split(/\s+/)
    .filter(word => word !== '')
    .join(' ');
  const [searched, newest] = await Promise.all([
    words
      ? forgejoPages(
          fetchImpl,
          token,
          `${root}/repos/${path}/issues?type=issues&state=all&q=${encodeURIComponent(words)}`,
          raw => z.array(issueSchema).parse(raw)
        )
      : Promise.resolve([]),
    forgejoRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/issues?type=issues&state=all&sort=latest&limit=50&page=1`
    ).then(raw => z.array(issueSchema).parse(raw)),
  ]);
  return [...searched, ...newest];
}

export async function createWorkItem(
  request: Extract<ForgeMutationRequest, { op: 'workitem.create' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const { root, path } = location(request.repo);
  const issues = await markedCandidates(fetchImpl, token, root, path, request.marker);
  const matches = [
    ...new Map(
      issues
        .filter(item => item.pull_request == null && firstLine(item.body) === request.marker)
        .map(item => [item.number, item])
    ).values(),
  ];
  if (matches.length > 1) {
    return refused(request, {
      kind: 'conflict',
      message: 'Multiple issues carry the canonical marker',
    });
  }
  const changed = matches.length === 0;
  const wanted = request.labels ?? [];
  let number: number;
  if (changed) {
    // The labels go in the create request itself. Set afterwards, one call each, the issue is
    // visible without them in between and a create interrupted in that window leaves it
    // unlabelled for good. Every name is checked first, so a name the repository lacks refuses
    // before anything is written rather than after.
    const labelIds = await labelIdsFor(fetchImpl, token, request.repo, wanted);
    if (labelIds === null) {
      return refused(request, {
        kind: 'not_found',
        message: `No such repository label: ${wanted.join(', ')}`,
      });
    }
    submit('submitted');
    const raw = await forgejoRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/issues`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: request.title,
          body: request.body,
          ...(labelIds.length > 0 ? { labels: labelIds } : {}),
        }),
      },
      () => {
        submit('acknowledged');
      }
    );
    number = issueSchema.parse(raw).number;
  } else {
    number = matches[0].number;
  }
  const after = await readIssue(fetchImpl, token, { repo: request.repo, number });
  const workitem = issueRecord(request.repo, after, number);
  const matchesWritten =
    firstLine(after.body) === request.marker &&
    (!changed ||
      (after.title === request.title &&
        after.body === request.body &&
        after.state === 'open' &&
        wanted.every(name => labelNames(after).includes(name))));
  if (!matchesWritten) {
    return changed
      ? unverified(
          request,
          'Created issue read-back did not match',
          `issue ${String(number)} may exist`,
          { workitem }
        )
      : refused(request, {
          kind: 'conflict',
          message: 'Recovered issue no longer carries the marker',
        });
  }
  return applied(request, {
    changed,
    workitem,
    labels: labelNames(after),
    markerDigest: contentDigest(firstLine(after.body)),
    titleDigest: contentDigest(after.title),
    bodyDigest: contentDigest(after.body ?? ''),
  });
}

/**
 * The ids of the labels named in `wanted`, or null when the repository has no label by one of
 * those names. Forgejo creates an issue with the ids it is given and ignores no name, so a
 * missing one has to be refused here, before the write.
 */
async function labelIdsFor(
  fetchImpl: Fetch,
  token: string,
  repo: RepoRef,
  wanted: readonly string[]
): Promise<number[] | null> {
  if (wanted.length === 0) return [];
  const byName = new Map(
    (await repositoryLabels(fetchImpl, token, repo)).map(label => [label.name, label.id])
  );
  const ids = wanted.map(name => byName.get(name));
  return ids.some(id => id === undefined) ? null : (ids as number[]);
}

async function repositoryLabels(fetchImpl: Fetch, token: string, repo: RepoRef): Promise<Label[]> {
  const { root, path } = location(repo);
  return forgejoPages(fetchImpl, token, `${root}/repos/${path}/labels`, raw =>
    z.array(labelSchema).parse(raw)
  );
}

export async function handleForgejoRepoLabelsList(
  request: Extract<ForgeRequest, { op: 'repo.labels.list' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const labels = await repositoryLabels(fetchImpl, token, request.repo);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: { repo: request.repo, labels: labels.map(({ name }) => ({ name })) },
    },
  };
}

function labelRecord(label: Label): ForgeLabelRecord {
  return {
    name: label.name,
    color: label.color.replace(/^#/, '').toLowerCase(),
    descriptionDigest: contentDigest(label.description ?? ''),
  };
}

export async function ensureLabel(
  request: Extract<ForgeMutationRequest, { op: 'repo.label.ensure' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const existing = (await repositoryLabels(fetchImpl, token, request.repo)).find(
    label => label.name === request.name
  );
  if (existing) return applied(request, { changed: false, label: labelRecord(existing) });
  const { root, path } = location(request.repo);
  submit('submitted');
  const created = labelSchema.parse(
    await forgejoRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/labels`,
      {
        method: 'POST',
        body: JSON.stringify({
          name: request.name,
          color: `#${request.color}`,
          description: request.description,
        }),
      },
      () => {
        submit('acknowledged');
      }
    )
  );
  const label = labelRecord(
    labelSchema.parse(
      await forgejoRequest(fetchImpl, token, `${root}/repos/${path}/labels/${String(created.id)}`)
    )
  );
  const expectedColor = request.color.toLowerCase();
  if (
    label.name !== request.name ||
    label.color !== expectedColor ||
    label.descriptionDigest !== contentDigest(request.description)
  ) {
    return unverified(
      request,
      'Repository label read-back did not match',
      'a repository label may exist',
      { label }
    );
  }
  return applied(request, { changed: true, label });
}

export async function setLabels(
  request: Extract<ForgeMutationRequest, { op: 'workitem.labels.set' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const before = await readIssue(fetchImpl, token, request.ref);
  const workitem = issueRecord(request.ref.repo, before, request.ref.number);
  const present = await repositoryLabels(fetchImpl, token, request.ref.repo);
  const byName = new Map(present.map(label => [label.name, label]));
  const ids = request.labels.map(name => byName.get(name)?.id);
  if (ids.some(id => id === undefined)) {
    return refused(request, {
      kind: 'not_found',
      message: 'A requested repository label does not exist',
    });
  }
  const equal = (labels: string[]): boolean =>
    labels.length === request.labels.length && request.labels.every(name => labels.includes(name));
  if (equal(labelNames(before))) {
    return applied(request, { changed: false, workitem, labels: labelNames(before) });
  }
  const { root, path } = location(request.ref.repo);
  submit('submitted');
  await forgejoRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues/${String(request.ref.number)}/labels`,
    { method: 'PUT', body: JSON.stringify({ labels: ids }) },
    () => {
      submit('acknowledged');
    }
  );
  const after = await readIssue(fetchImpl, token, request.ref);
  const observed = issueRecord(request.ref.repo, after, request.ref.number);
  const labels = labelNames(after);
  return equal(labels)
    ? applied(request, { changed: true, workitem: observed, labels })
    : unverified(request, 'Issue label read-back did not match', 'issue labels may have changed', {
        workitem: observed,
      });
}

export async function addLabel(
  request: Extract<ForgeMutationRequest, { op: 'workitem.label.add' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const { subject, name } = request;
  const before = await readIssue(fetchImpl, token, subject.ref);
  const workitem = subjectRecord(subject, before);
  if (labelNames(before).includes(name)) {
    return applied(request, { changed: false, workitem, labels: labelNames(before) });
  }
  const label = (await repositoryLabels(fetchImpl, token, subject.ref.repo)).find(
    candidate => candidate.name === name
  );
  if (!label) {
    return refused(request, {
      kind: 'not_found',
      message: 'The requested repository label does not exist',
    });
  }
  const { root, path } = location(subject.ref.repo);
  submit('submitted');
  await forgejoRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues/${String(subject.ref.number)}/labels`,
    { method: 'POST', body: JSON.stringify({ labels: [label.id] }) },
    () => {
      submit('acknowledged');
    }
  );
  const after = await readIssue(fetchImpl, token, subject.ref);
  const observed = subjectRecord(subject, after);
  return labelNames(after).includes(name)
    ? applied(request, { changed: true, workitem: observed, labels: labelNames(after) })
    : unverified(
        request,
        'Label read-back did not include the added label',
        'the label may be on the item',
        { workitem: observed }
      );
}

export async function removeLabel(
  request: Extract<ForgeMutationRequest, { op: 'workitem.label.remove' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const { subject, name } = request;
  const before = await readIssue(fetchImpl, token, subject.ref);
  const workitem = subjectRecord(subject, before);
  const existing = before.labels.find(label => label.name === name);
  if (!existing) {
    return applied(request, { changed: false, workitem, labels: labelNames(before) });
  }
  const { root, path } = location(subject.ref.repo);
  submit('submitted');
  let changed = true;
  try {
    await forgejoRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/issues/${String(subject.ref.number)}/labels/${String(existing.id)}`,
      { method: 'DELETE' },
      () => {
        submit('acknowledged');
      },
      'empty'
    );
  } catch (cause) {
    if (!(cause instanceof ForgejoError && cause.detail.status === 404)) throw cause;
    changed = false;
  }
  const after = await readIssue(fetchImpl, token, subject.ref);
  const observed = subjectRecord(subject, after);
  return labelNames(after).includes(name)
    ? unverified(
        request,
        'Label read-back still included the removed label',
        'the label may have been removed',
        { workitem: observed }
      )
    : applied(request, { changed, workitem: observed, labels: labelNames(after) });
}

/** The logins on an issue, which Forgejo answers as user objects without one. */
function assigneeLogins(item: Issue): string[] {
  return item.assignees
    .map(user => user?.login)
    .filter((login): login is string => typeof login === 'string' && login.length > 0);
}

/**
 * Assign an issue to a login, or remove it. `actor.self` names the account a token acts
 * as, so an operator can assign the run's own credential without knowing whose it is.
 */
export async function setAssignee(
  request: Extract<
    ForgeMutationRequest,
    { op: 'workitem.assignee.add' | 'workitem.assignee.remove' }
  >,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const adding = request.op === 'workitem.assignee.add';
  const { ref, login } = request;
  const before = await readIssue(fetchImpl, token, ref);
  const workitem = issueRecord(ref.repo, before, ref.number);
  if (assigneeLogins(before).includes(login) === adding) {
    return applied(request, { changed: false, workitem, assignees: assigneeLogins(before) });
  }
  const { root, path } = location(ref.repo);
  submit('submitted');
  await forgejoRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues/${String(ref.number)}/assignees`,
    { method: adding ? 'POST' : 'DELETE', body: JSON.stringify({ assignees: [login] }) },
    () => {
      submit('acknowledged');
    },
    'empty'
  );
  const after = await readIssue(fetchImpl, token, ref);
  const observed = issueRecord(ref.repo, after, ref.number);
  const assignees = assigneeLogins(after);
  if (assignees.includes(login) !== adding) {
    return unverified(
      request,
      `Assignee read-back did not ${adding ? 'include' : 'drop'} ${login}`,
      `the assignee may ${adding ? 'be' : 'no longer be'} on the issue`,
      { workitem: observed }
    );
  }
  return applied(request, { changed: true, workitem: observed, assignees });
}

export async function editWorkItemBody(
  request: Extract<ForgeMutationRequest, { op: 'workitem.edit-body' }>,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const issue = { kind: 'issue', ref: request.ref } as const;
  const before = await readIssue(fetchImpl, token, request.ref);
  const workitem = { ...subjectRecord(issue, before), kind: 'issue' as const };
  const bodyDigest = contentDigest(request.body);
  if ((before.body ?? '') === request.body) {
    return applied(request, { changed: false, workitem, bodyDigest });
  }
  const { root, path } = location(request.ref.repo);
  submit('submitted');
  await forgejoRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues/${String(request.ref.number)}`,
    { method: 'PATCH', body: JSON.stringify({ body: request.body }) },
    () => {
      submit('acknowledged');
    }
  );
  const leaveBehind = 'the issue body may have changed';
  let after: Issue;
  try {
    after = await readIssue(fetchImpl, token, request.ref);
  } catch {
    return unverified(request, 'Edited issue could not be read back', leaveBehind);
  }
  const observed = issueRecord(request.ref.repo, after, request.ref.number);
  return (after.body ?? '') === request.body
    ? applied(request, { changed: true, workitem: observed, bodyDigest })
    : unverified(request, 'Issue body read-back did not match', leaveBehind, {
        workitem: observed,
      });
}

type CloseRequest = Extract<ForgeMutationRequest, { op: 'workitem.close' }>;
type CloseReason = CloseRequest['reason'];

/**
 * Forgejo records no reason for a close: its `EditIssueOption` carries `state` and nothing else.
 * So `not_planned` and `duplicate` are recorded as the labels `closed/not_planned` and
 * `closed/duplicate`, and an issue carrying neither reads as `completed` — which is also how an
 * issue closed by hand reads. Both labels must exist in the repository first; `repo.label.ensure`
 * creates them, and a close whose label is missing is refused rather than recorded as something
 * the labels do not say.
 */
const closeReasonLabels = {
  not_planned: 'closed/not_planned',
  duplicate: 'closed/duplicate',
} as const;

/**
 * Write the reason label a close needs, before the close itself. Null when the label is already
 * on the issue, which is what a retry after an interrupted close finds.
 */
async function writeReasonLabel(
  request: CloseRequest,
  label: string,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse | null> {
  const { ref } = request;
  const existing = (await repositoryLabels(fetchImpl, token, ref.repo)).find(
    candidate => candidate.name === label
  );
  if (!existing) {
    return refused(request, {
      kind: 'not_found',
      message: `Repository label ${label} does not exist; create it with repo.label.ensure first`,
    });
  }
  const { root, path } = location(ref.repo);
  submit('submitted');
  await forgejoRequest(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues/${String(ref.number)}/labels`,
    { method: 'POST', body: JSON.stringify({ labels: [existing.id] }) },
    () => {
      submit('acknowledged');
    }
  );
  return null;
}

/**
 * Close the issue. A refusal after the label was written is not a clean one: the label stays, so
 * the issue is left carrying a reason it was never closed as.
 */
async function submitClose(
  request: CloseRequest,
  labelled: boolean,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse | null> {
  const { root, path } = location(request.ref.repo);
  submit('submitted');
  try {
    await forgejoRequest(
      fetchImpl,
      token,
      `${root}/repos/${path}/issues/${String(request.ref.number)}`,
      { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) },
      () => {
        submit('acknowledged');
      }
    );
    return null;
  } catch (cause) {
    if (labelled && cause instanceof ForgejoError && cause.definitiveRefusal) {
      const label = request.reason === 'completed' ? '' : closeReasonLabels[request.reason];
      return unverified(
        request,
        forgejoErrorDetail(cause).message,
        `issue ${String(request.ref.number)} carries ${label} and is still open`
      );
    }
    throw cause;
  }
}

/** The close reason an issue's labels name, or undefined when they name more than one. */
function labelledReason(item: Issue): CloseReason | undefined {
  const names = labelNames(item);
  const named = (['not_planned', 'duplicate'] as const).filter(reason =>
    names.includes(closeReasonLabels[reason])
  );
  if (named.length > 1) return undefined;
  return named[0] ?? 'completed';
}

function reasonText(reason: CloseReason | undefined): string {
  return reason ?? 'more than one reason';
}

/**
 * Close an issue and record why.
 *
 * The reason label is written before the close, so an interrupted close can be completed by
 * repeating it: the retry finds the label already there and only closes. A close never rewrites
 * an earlier reason — closing an issue that is already closed for another reason is a conflict,
 * and so is closing an open issue that still carries the label of a reason it is not being closed
 * for, which an earlier close or a reopened and relabelled issue leaves behind.
 */
export async function closeWorkItem(
  request: CloseRequest,
  fetchImpl: Fetch,
  token: string,
  submit: Submit
): Promise<ForgeResponse> {
  const { ref, reason } = request;
  const before = await readIssue(fetchImpl, token, ref);
  const workitem = issueRecord(ref.repo, before, ref.number);
  const current = labelledReason(before);
  if (before.state === 'closed') {
    return current === reason
      ? applied(request, { changed: false, workitem, reason })
      : refused(request, {
          kind: 'conflict',
          message: `Issue ${String(ref.number)} is already closed as ${reasonText(current)}`,
        });
  }
  if (current !== 'completed' && current !== reason) {
    return refused(request, {
      kind: 'conflict',
      message: `Open issue ${String(ref.number)} is labelled as closed for ${reasonText(current)}`,
    });
  }

  const label = reason === 'completed' ? undefined : closeReasonLabels[reason];
  const addsLabel = label !== undefined && !labelNames(before).includes(label);
  if (addsLabel) {
    const labelRefusal = await writeReasonLabel(request, label, fetchImpl, token, submit);
    if (labelRefusal) return labelRefusal;
  }
  const closeRefusal = await submitClose(request, addsLabel, fetchImpl, token, submit);
  if (closeRefusal) return closeRefusal;

  const leaveBehind = `issue ${String(ref.number)} may be closed`;
  let after: Issue;
  try {
    after = await readIssue(fetchImpl, token, ref);
  } catch {
    return unverified(request, 'Closed issue could not be read back', leaveBehind);
  }
  const observed = issueRecord(ref.repo, after, ref.number);
  return after.state === 'closed' && labelledReason(after) === reason
    ? applied(request, { changed: true, workitem: observed, reason })
    : unverified(request, 'Issue close read-back did not match', leaveBehind, {
        workitem: observed,
      });
}

export async function handleForgejoWorkItemView(
  request: Extract<ForgeRequest, { op: 'workitem.view' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const item = await readIssue(fetchImpl, token, request.ref);
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'workitem.view',
      value: {
        ...itemRecord(request.ref.repo, item, request.ref.number),
        title: item.title,
        body: item.body ?? '',
        labels: labelNames(item),
        ...authorField(request.ref.repo.host, item.user),
      },
    },
  };
}

export async function handleForgejoWorkItemList(
  request: Extract<ForgeRequest, { op: 'workitem.list' }>,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  if (request.label.includes(',')) {
    return failure(request.operationId, {
      kind: 'invalid_request',
      message: 'Forgejo cannot list items by a label name that contains a comma',
    });
  }
  const { root, path } = location(request.repo);
  const items = await forgejoPages(
    fetchImpl,
    token,
    `${root}/repos/${path}/issues?state=open&labels=${encodeURIComponent(request.label)}`,
    raw => z.array(issueSchema).parse(raw)
  );
  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: request.op,
      value: {
        repo: request.repo,
        label: request.label,
        items: items
          .filter(item => item.labels.some(label => label.name === request.label))
          .map(item => itemRecord(request.repo, item)),
      },
    },
  };
}
