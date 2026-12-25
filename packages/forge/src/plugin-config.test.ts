import { describe, expect, test } from 'bun:test';
import { validateCommand } from '@archon/paths/plugin-process';
import { forgeHostPluginSchema, forgePluginConfigSchema, plainHttpHosts } from './plugin-config';

test('config refuses a plugin or host command with the rule the spawn path applies', () => {
  for (const command of ['relative/archon-forge-x', '/opt/archon-forge-x.cmd']) {
    for (const config of [
      { plugins: [{ plugin: 'x', command }] },
      { hosts: { 'forge.example': { plugin: 'x', command } } },
    ]) {
      const parsed = forgePluginConfigSchema.safeParse(config);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe(validateCommand(command));
    }
  }
});

test('config refuses a host key no remote can match, and keeps every form one can', () => {
  const parse = (key: string) => forgePluginConfigSchema.safeParse({ hosts: { [key]: 'x' } });
  for (const key of ['forge.example/git', 'forge.example/', 'https://forge.example']) {
    const { error } = parse(key);
    expect(error?.issues.map(issue => issue.path)).toEqual([['hosts', key]]);
  }
  for (const key of [
    'forge.example',
    'Forge.Example:8443',
    'forge.example:443',
    '[::1]:3000',
    'work_alias',
    '*.example.com',
  ])
    expect([key, parse(key).success]).toEqual([key, true]);
});

test('config checks a plugin name with the plugin name rule in every entry', () => {
  // An absolute `.exe` command passes the command rule on every platform, so a refusal below
  // can only come from the name.
  const entries = (plugin: string): object[] => [
    { plugins: [{ plugin, command: '/opt/archon-forge-x.exe' }] },
    { hosts: { 'forge.example': plugin } },
    { hosts: { 'forge.example': { plugin } } },
  ];
  for (const config of entries('x-1'))
    expect([config, forgePluginConfigSchema.safeParse(config).success]).toEqual([config, true]);
  for (const plugin of ['bad_name', 'Test', 'gl-', '-x', 'a--b'])
    for (const config of entries(plugin))
      expect([config, forgePluginConfigSchema.safeParse(config).success]).toEqual([config, false]);
});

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
