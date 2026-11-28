# @archon/forge-forgejo

Archon forge plugin for **Forgejo** (including [Codeberg](https://codeberg.org)) and **Gitea** (including [gitea.com](https://gitea.com) and self-hosted instances) speaking the `@archon/forge` protocol version 1.

The plugin talks directly to the Forgejo/Gitea v1 REST API (`/api/v1`) over HTTPS using the token Archon passes via `ARCHON_FORGE_TOKEN`.

## Configuration

By default the plugin claims `codeberg.org` and `gitea.com`. Credentials resolve in order:

1. `FORGEJO_TOKEN`, `CODEBERG_TOKEN`, or `GITEA_TOKEN` in `~/.archon/.env` (or `ARCHON_HOME/.env`)
2. Your local `tea` CLI login (`tea logins helper get`) for the target host

```sh
FORGEJO_TOKEN=<your-token>
```

If you are already logged in via `tea login add`, no environment variable is needed. To map an additional self-hosted Forgejo or Gitea instance in `~/.archon/config.yaml`:

```yaml
forge:
  hosts:
    forge.example.org:
      plugin: forgejo
      token_env: FORGE_EXAMPLE_TOKEN
```

## Build

```sh
bun run --cwd packages/forge-forgejo build
```

Copy `packages/forge-forgejo/dist/archon-forge-forgejo` into `~/.archon/plugins/` for release binaries. Source checkouts run the plugin directly from source.

## Capabilities

- `resolve`, `resolve:subject` (`/issues/<n>`, `/pulls/<n>`)
- `pr.view`, `pr.view:any-state`, `pr.create`, `pr.edit-body`, `pr.ready`, `pr.draft`, `pr.merge` (enforces `head` via `head_commit_id`), `pr.merge-state`, `pr.files`, `pr.reviews`, `pr.threads`, `pr.thread.reply`, `pr.review.submit`
- `workitem.view`, `workitem.create`, `workitem.edit-body`, `workitem.close`, `workitem.list`, `workitem.search`, `workitem.comments`, `workitem.comment.upsert`, `workitem.labels.set`, `workitem.label.add`, `workitem.label.remove`
- `comment.upsert`
- `repo.labels.list`, `repo.label.ensure`, `repo.file`
- `checks.state`, `checks.commit`, `checks.logs`, `checks.rerun` (supports both Forgejo Actions and Gitea Actions schemas, plus external commit statuses)
- `attachment.put`

`pr.thread.resolve` is intentionally omitted because Forgejo/Gitea's REST API has no way to resolve a
review conversation; only its web pages do.

Forgejo differs from GitHub in ways a caller can see:

- `workitem.close` records the reason with a label, because Forgejo stores none: `not_planned` is
  `closed/not_planned` and `duplicate` is `closed/duplicate`, and an issue carrying neither reads as
  `completed`, as one closed by hand does. Create both labels with `repo.label.ensure` first; a close
  whose label is missing is refused rather than recorded as something the labels do not say. The label
  goes on before the close, so a retry after an interrupted close only closes. A close never rewrites
  an earlier reason: closing an issue already closed as another reason is a `conflict`, and so is
  closing an open issue that still carries another reason's label.
- `pr.thread.reply` answers the review of the thread's newest comment. A thread here is the comments
  on one line of one file, which can span reviews, so the reply joins the newest one to stay beside
  the conversation as a reader sees it.
- `pr.merge-state` reports `clean` or `unknown`, never `conflict`. Forgejo reports a pull request as
  not mergeable while it is still computing the merge, and for a draft or a closed one too, so only
  `true` justifies `clean`. Only `POST /merge` can say a pull request conflicts — that is a 405 from
  `pr.merge` — and a read should not spend it. `unknown` is the state a merge queue re-reads instead
  of the state that sends a lane to rebase.
