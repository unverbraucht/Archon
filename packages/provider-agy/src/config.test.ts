import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { InvalidProviderRunConfigError } from '@archon/provider-contract';
import pkg from '../package.json';
import { parseAgyConfig, parseAgyConfigStrict } from './config';
import { descriptor } from './descriptor';

describe('agy config schemas', () => {
  const valid = {
    model: '  gemini-3.8-flash-medium  ',
    effort: 'high',
    mode: 'accept-edits',
    sandbox: true,
    skipPermissions: true,
    agyBinaryPath: '/usr/local/bin/agy',
    agent: 'reviewer',
    additionalDirectories: ['/extra/dir'],
    includeDefaultCustomizations: false,
  };

  const invalidCases: Record<string, unknown>[] = [
    { model: '   ' },
    { model: 123 },
    { effort: 'ultra' },
    { mode: 'turbo' },
    { sandbox: 'yes' },
    { skipPermissions: 'yes' },
    { agyBinaryPath: '' },
    { additionalDirectories: [42] },
    { unknownKey: true },
  ];

  test('descriptor JSON schemas match parseAgyConfigStrict across all scopes', () => {
    for (const scope of ['install', 'run', 'snapshot'] as const) {
      const schema = z.fromJSONSchema(descriptor.config![scope]);
      for (const fixture of [{}, valid, ...invalidCases]) {
        let accepted = true;
        try {
          parseAgyConfigStrict(fixture, scope);
        } catch (error) {
          expect(error).toBeInstanceOf(InvalidProviderRunConfigError);
          accepted = false;
        }
        expect({ scope, fixture, accepted: schema.safeParse(fixture).success }).toEqual({
          scope,
          fixture,
          accepted,
        });
      }
    }
  });

  test('snapshot scope preserves portable fields and strips local-only fields', () => {
    const snapshot = parseAgyConfigStrict(valid, 'snapshot');
    expect(snapshot).toEqual({
      model: 'gemini-3.8-flash-medium',
      effort: 'high',
      mode: 'accept-edits',
      sandbox: true,
      skipPermissions: true,
    });
    expect(snapshot).not.toHaveProperty('agyBinaryPath');
    expect(snapshot).not.toHaveProperty('agent');
    expect(snapshot).not.toHaveProperty('additionalDirectories');
    expect(snapshot).not.toHaveProperty('includeDefaultCustomizations');
  });

  test('lenient parser drops invalid fields while keeping valid ones', () => {
    const parsed = parseAgyConfig({
      model: ' gemini-3.8-flash ',
      effort: 'invalid-rung',
      sandbox: true,
      unknownKey: 'drop-me',
    });
    expect(parsed).toEqual({ model: 'gemini-3.8-flash', sandbox: true });
  });

  test('descriptor version stays derived from package.json', () => {
    expect(descriptor.version).toBe(pkg.version);
  });
});
