import { afterEach, describe, expect, test } from 'bun:test';
import { location, parseRemote } from './api';

const KEY = 'ARCHON_FORGE_PLAIN_HTTP_HOSTS';

afterEach(() => {
  delete process.env[KEY];
});

describe('forge host scheme', () => {
  test('an unlisted host is reached over https', () => {
    expect(location({ host: 'codeberg.org', path: 'alice/project' })).toMatchObject({
      root: 'https://codeberg.org/api/v1',
      webRoot: 'https://codeberg.org',
    });
  });

  test('a host the host process listed is reached over plain http, port included', () => {
    process.env[KEY] = 'nas.example:3864';
    expect(location({ host: 'nas.example:3864', path: 'alice/project' })).toMatchObject({
      root: 'http://nas.example:3864/api/v1',
      webRoot: 'http://nas.example:3864',
    });
    // A host the list does not name stays on https.
    process.env[KEY] = 'nas.example:3864';
    expect(location({ host: 'secure.example', path: 'alice/project' })).toMatchObject({
      root: 'https://secure.example/api/v1',
    });
  });

  test('the list is read again when the host process changes it', () => {
    expect(location({ host: 'nas.example', path: 'a/b' }).root).toBe('https://nas.example/api/v1');
    process.env[KEY] = 'nas.example';
    expect(location({ host: 'nas.example', path: 'a/b' }).root).toBe('http://nas.example/api/v1');
  });

  test('an ssh remote keeps its api host and drops the ssh port', () => {
    expect(parseRemote('ssh://git@forge.example:2222/alice/project.git')).toEqual({
      host: 'forge.example',
      path: 'alice/project',
    });
  });
});
