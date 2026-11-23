import { jsonrepair } from 'jsonrepair';

/**
 * Append a strict JSON-only output instruction for best-effort structured output.
 */
export function augmentPromptForJsonSchema(
  prompt: string,
  schema: Record<string, unknown>
): string {
  return `${prompt}

---

CRITICAL: Respond with ONLY a JSON object matching the schema below. No prose before or after the JSON. No markdown code fences. Just the raw JSON object as your final message.

Schema:
${JSON.stringify(schema, null, 2)}`;
}

function tryJsonParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Three-tier object parser: exact JSON, preamble-stripped JSON, and jsonrepair fallback.
 * Returns `undefined` for non-objects or unparseable prose.
 */
export function tryParseStructuredOutput(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?\s*```\s*$/, '')
    .trim();

  const direct = tryJsonParseObject(cleaned);
  if (direct !== undefined) return direct;

  const firstBrace = cleaned.indexOf('{');
  if (firstBrace > 0) {
    const afterPreamble = tryJsonParseObject(cleaned.slice(firstBrace));
    if (afterPreamble !== undefined) return afterPreamble;
  }

  if (firstBrace >= 0) {
    const region = cleaned.slice(firstBrace);
    if (region.includes(':')) {
      try {
        return tryJsonParseObject(jsonrepair(region));
      } catch {
        return undefined;
      }
    }
  }

  return undefined;
}
