/**
 * `repo.overview` as the Forgejo/Gitea REST API can answer it. Counts that the API cannot
 * filter for (unlabelled or bug-labelled issues, review requests, since-windows) are left
 * out: a stat the plugin omits is one the caller hides, never one read as zero.
 */

import { z } from 'zod';
import { type ForgeRequest, type ForgeResponse, type RepoOverview } from '@archon/forge/operations';
import { forgejoPagesWithTotal, forgejoRequest, type Fetch } from './api';
import { authorField } from './actor';
import { issueSchema, itemRecord } from './workitems';

type OverviewRequest = Extract<ForgeRequest, { op: 'repo.overview' }>;

const repoSchema = z.object({
  name: z.string(),
  full_name: z.string().min(1),
  html_url: z.string().url(),
  description: z.string().nullable().optional(),
  stars_count: z.number().int().nonnegative().optional(),
  forks_count: z.number().int().nonnegative().optional(),
  default_branch: z.string().optional(),
});

const userSchema = z.object({ login: z.string().min(1) });

/** Count one stat from a list endpoint's `X-Total-Count`, reading only its first page. */
async function countOf(
  fetchImpl: Fetch,
  token: string,
  baseUrl: string,
  readPage: (value: unknown) => readonly unknown[]
): Promise<number | undefined> {
  const { totalCount } = await forgejoPagesWithTotal(
    fetchImpl,
    token,
    baseUrl,
    readPage,
    // One page answers the count; the header carries the total.
    1
  );
  return totalCount ?? undefined;
}

export async function handleForgejoRepoOverview(
  request: OverviewRequest,
  fetchImpl: Fetch,
  token: string
): Promise<ForgeResponse> {
  const { root, path } = (() => {
    const repoPath = request.repo.path;
    return { root: `https://${request.repo.host}/api/v1`, path: repoPath };
  })();
  const repo = repoSchema.parse(await forgejoRequest(fetchImpl, token, `${root}/repos/${path}`));

  // The account the token acts as; a token without a user account leaves the actor out.
  let actor: { login: string } | undefined;
  try {
    actor = userSchema.parse(await forgejoRequest(fetchImpl, token, `${root}/user`));
  } catch {
    actor = undefined;
  }

  const issuesUrl = `${root}/repos/${path}/issues?type=issues&state=open`;
  const pullsUrl = `${root}/repos/${path}/pulls?state=open`;
  const issuesOpen = await countOf(fetchImpl, token, issuesUrl, raw =>
    z.array(z.unknown()).parse(raw)
  );
  const prsOpen = await countOf(fetchImpl, token, pullsUrl, raw => z.array(z.unknown()).parse(raw));

  const limit = request.limit ?? 5;
  const readItems = async (baseUrl: string): Promise<RepoOverview['issues']> => {
    const { values } = await forgejoPagesWithTotal(fetchImpl, token, baseUrl, raw =>
      z.array(issueSchema).parse(raw)
    );
    const updated = (item: { updated_at?: string; created_at?: string }): string =>
      item.updated_at ?? item.created_at ?? '';
    const sorted = values
      .sort((left, right) => Date.parse(updated(right)) - Date.parse(updated(left)))
      .slice(0, limit);
    return sorted.map(item => {
      const record = itemRecord(request.repo, item, item.number);
      return {
        ...record,
        title: item.title,
        updatedAt: updated(item),
        ...authorField(request.repo.host, item.user),
        labels: item.labels.map(label => label.name),
        ...(item.pull_request == null ? {} : { is_draft: true }),
      };
    });
  };

  const stats: RepoOverview['stats'] = {};
  if (issuesOpen !== undefined)
    stats.issues_open = { count: issuesOpen, url: `${repo.html_url}/issues` };
  if (prsOpen !== undefined) stats.prs_open = { count: prsOpen, url: `${repo.html_url}/pulls` };

  return {
    operationId: request.operationId,
    ok: true,
    result: {
      op: 'repo.overview',
      value: {
        repo: request.repo,
        since: request.since,
        url: repo.html_url,
        name: repo.name,
        ...(repo.description === undefined ? {} : { description: repo.description }),
        ...(repo.stars_count === undefined ? {} : { stars: repo.stars_count }),
        ...(repo.forks_count === undefined ? {} : { forks: repo.forks_count }),
        ...(repo.default_branch === undefined ? {} : { default_branch: repo.default_branch }),
        ...(actor === undefined ? {} : { actor }),
        stats,
        pull_requests: await readItems(pullsUrl),
        issues: await readItems(issuesUrl),
      },
    },
  };
}
