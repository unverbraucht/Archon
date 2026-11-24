import type { ProviderFailure } from '@archon/provider-contract';

/**
 * The CLI answers an exhausted subscription window with an ordinary assistant message, not an
 * ACP error: the prompt completes with `stopReason: 'end_turn'` and the text below is the only
 * signal. A node that declared `output_format` then fails as `schema_unmet`, which the engine
 * treats as a content problem, so the run ends instead of waiting for the window to reopen.
 *
 * This is the adapter translating its own vendor's wire format — the boundary that owns it —
 * not the engine guessing at prose. The match is deliberately narrow, because a false positive
 * parks a run that should have ended: a noticed turn is *only* the notice (the CLI sends it as
 * the whole reply), each paragraph of it starts with one of the sentences below followed by a
 * sentence break, and nothing else. An answer that happens to mention a quota keeps its turn,
 * and a notice that does not match exactly stays unclassified with its evidence intact.
 */
const NOTICE_ANCHORS = [
  'individual quota reached',
  'allocated quota exceeded',
  'quota exceeded',
] as const;

/** The glyph the CLI prefixes its own notices with: `⚠` and the emoji-presentation variant. */
const NOTICE_PREFIX = /^(?:\s|\u26A0|\uFE0F)+/u;

/** A notice that names when the window reopens: `Resets in 2m31s`, `resets in 1h`. */
const RESET_LINE = /^resets?\s+in\b/iu;

/** `Resets in 2m31s`, `resets in 1h`, `Resets in 45s`; the last one wins. */
const RESET_CLAUSE = /resets?\s+in\s+([0-9][0-9hms.\s]*)/giu;

const DURATION_PART = /(\d+(?:\.\d+)?)\s*([hms])/giu;

/** A sanity bound: the CLI repeats the notice on a countdown, so a turn can carry several. */
const MAX_NOTICE_CHARS = 2_000;

const MAX_RESET_SECONDS = 30 * 24 * 60 * 60;

/**
 * The reset the notice names, as an ISO instant. Absent when the text carries no readable
 * duration, so a notice that only says the window is closed leaves the run to fail with resume
 * advice rather than wait on a deadline the vendor never gave.
 */
function readResetAt(text: string, now: Date): string | undefined {
  const clauses = [...text.matchAll(RESET_CLAUSE)];
  // The CLI repeats the notice as the window counts down (`2m34s`, then `2m29s`), so the last
  // clause is the latest remaining time, not the first.
  const clause = clauses[clauses.length - 1]?.[1];
  if (clause === undefined) return undefined;
  let seconds = 0;
  let matched = false;
  for (const part of clause.matchAll(DURATION_PART)) {
    const amount = Number(part[1]);
    const unit = part[2]?.toLowerCase();
    if (!Number.isFinite(amount) || unit === undefined) continue;
    matched = true;
    seconds += amount * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
  }
  if (!matched || !Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_RESET_SECONDS) {
    return undefined;
  }
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

/** Whether a paragraph opens with one of the CLI's sentences, ending where a sentence ends. */
function opensNotice(paragraph: string): boolean {
  const body = paragraph.replace(NOTICE_PREFIX, '').toLowerCase();
  return NOTICE_ANCHORS.some(anchor => {
    if (!body.startsWith(anchor)) return false;
    const rest = body.slice(anchor.length);
    return rest.length === 0 || /^[.!:\n]/u.test(rest);
  });
}

/**
 * The quota failure this reply is, or `undefined` when it is an answer rather than a notice.
 *
 * `evidence` keeps the vendor's words for the operator; `resetAt` is the only field the engine
 * reads, and it decides whether the run parks until the window reopens or ends with advice.
 */
export function readQuotaNotice(reply: string, now: Date): ProviderFailure | undefined {
  const trimmed = reply.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NOTICE_CHARS) return undefined;
  const paragraphs = trimmed
    .split(/\n{2,}/u)
    .map(paragraph => paragraph.trim())
    .filter(paragraph => paragraph.length > 0);
  const notices = paragraphs.filter(opensNotice);
  if (notices.length === 0) return undefined;
  // Anything the CLI did not write means the turn carried an answer as well; failing it would
  // throw that answer away.
  const foreign = paragraphs.filter(
    paragraph => !opensNotice(paragraph) && !RESET_LINE.test(paragraph)
  );
  if (foreign.length > 0) return undefined;

  const notice = notices.join('\n');
  const resetAt = readResetAt(notice, now) ?? readResetAt(trimmed, now);
  return {
    class: 'quota_exhausted',
    evidence: notice,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}
