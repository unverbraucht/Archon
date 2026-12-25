import { describe, expect, test } from 'bun:test';
import {
  STEER_REQUEST_METADATA_PREFIX,
  clearSteerRequestsMetadata,
  readSteerRequests,
  steerRequestMetadata,
  type SteerRequest,
} from './steer-request';

const request = (overrides: Partial<SteerRequest> = {}): SteerRequest => ({
  id: 'req-1',
  node: 'implement',
  text: 'use the helper',
  actor: 'kread',
  requestedAt: '2026-12-23T10:00:00.000Z',
  ...overrides,
});

describe('steer requests', () => {
  test('a request is recorded under its own metadata key', () => {
    expect(steerRequestMetadata(request())).toEqual({
      [`${STEER_REQUEST_METADATA_PREFIX}req-1`]: request(),
    });
  });

  test('pending requests read oldest first, and unreadable entries are dropped', () => {
    const metadata = {
      ...steerRequestMetadata(request({ id: 'b', requestedAt: '2026-12-23T10:05:00.000Z' })),
      ...steerRequestMetadata(request({ id: 'a', requestedAt: '2026-12-23T10:00:00.000Z' })),
      [`${STEER_REQUEST_METADATA_PREFIX}broken`]: { nope: true },
      unrelated: 'kept out',
    };
    expect(readSteerRequests(metadata).map(r => r.id)).toEqual(['a', 'b']);
    expect(readSteerRequests(undefined)).toEqual([]);
  });

  test('clearing names each request key with null, which the merge removes on both dialects', () => {
    expect(clearSteerRequestsMetadata(['a', 'b'])).toEqual({
      [`${STEER_REQUEST_METADATA_PREFIX}a`]: null,
      [`${STEER_REQUEST_METADATA_PREFIX}b`]: null,
    });
  });
});
