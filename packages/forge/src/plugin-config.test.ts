import { describe, expect, test } from 'bun:test';
import { forgeHostPluginSchema, plainHttpHosts } from './plugin-config';

describe('forge host configuration', () => {
  test('a host mapping may declare plain http and nothing else', () => {
    expect(
      forgeHostPluginSchema.safeParse({ plugin: 'forgejo', scheme: 'http', token_env: 'X' }).success
    ).toBe(true);
    expect(forgeHostPluginSchema.safeParse({ plugin: 'forgejo', scheme: 'https' }).success).toBe(
      true
    );
    expect(forgeHostPluginSchema.safeParse({ plugin: 'forgejo', scheme: 'ftp' }).success).toBe(
      false
    );
    // The string form names a plugin and no host properties, so it carries no scheme.
    expect(forgeHostPluginSchema.safeParse('forgejo').success).toBe(true);
  });

  test('only hosts mapped to plain http are listed, once each and sorted', () => {
    const hosts = plainHttpHosts(
      new Map([
        ['nas.example:3864', { scheme: 'http' as const }],
        ['secure.example', { scheme: 'https' as const }],
        ['bare.example', {}],
        ['other.example', { scheme: 'http' as const }],
      ])
    );
    expect(hosts).toEqual(['nas.example:3864', 'other.example']);
    expect(plainHttpHosts(new Map())).toEqual([]);
  });
});
