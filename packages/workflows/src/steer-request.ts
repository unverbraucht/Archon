/**
 * The operator's steer requests for a running run, recorded on the run row's metadata and
 * drained by the run's live owner into the addressed node's live provider session, the way
 * `end-turn-request.ts` records an end-turn request. The command records a request and
 * delivers nothing itself: the owner pushes a request's text into the node attempt's
 * turn-message channel only while that node's turn is live, so delivery stays the engine's.
 *
 * Each request lives under its own metadata key (`operator_steer.<id>`). A metadata merge
 * adds keys atomically under the row lock, so two operators steering at the same moment
 * cannot lose one another's request, and a null-valued key removes it on both database
 * dialects — which is how the owner clears a request it has delivered or refused. A request
 * whose node never runs stays pending on the row, visible to any reader of the metadata.
 */
import { z } from 'zod';

export const STEER_REQUEST_METADATA_PREFIX = 'operator_steer.';

export const steerRequestSchema = z.object({
  id: z.string().min(1),
  /** The persisted step name of the node the message is for. */
  node: z.string().min(1),
  text: z.string().min(1),
  /** The operator the request names, for the record and the delivered message's framing. */
  actor: z.string().min(1),
  requestedAt: z.string(),
});
export type SteerRequest = z.infer<typeof steerRequestSchema>;

/** The metadata patch that records one request; the merge adds its key atomically. */
export function steerRequestMetadata(request: SteerRequest): Record<string, unknown> {
  return { [`${STEER_REQUEST_METADATA_PREFIX}${request.id}`]: request };
}

/** The pending requests a run's metadata carries, oldest first; unreadable entries are dropped. */
export function readSteerRequests(metadata: Record<string, unknown> | undefined): SteerRequest[] {
  if (metadata === undefined) return [];
  return Object.entries(metadata)
    .filter(([key]) => key.startsWith(STEER_REQUEST_METADATA_PREFIX))
    .flatMap(([, value]) => {
      const parsed = steerRequestSchema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    })
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/**
 * The metadata patch that clears requests the owner has delivered or refused: a null-valued
 * key is removed by the merge on both dialects.
 */
export function clearSteerRequestsMetadata(ids: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(ids.map(id => [`${STEER_REQUEST_METADATA_PREFIX}${id}`, null]));
}
