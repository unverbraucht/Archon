import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { AgyClassifiedError } from './errors';

export interface ResolvedAgyBinary {
  path: string;
  source: 'config' | 'PATH' | 'local-bin';
}

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function binaryNames(): readonly string[] {
  return process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
}

function findInPath(pathValue: string | undefined): string | undefined {
  if (!pathValue) return undefined;
  const names = binaryNames();
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const full = join(dir, name);
      if (isExecutable(full)) return full;
    }
  }
  return undefined;
}

function findInLocalBin(home: string | undefined): string | undefined {
  if (!home) return undefined;
  for (const name of binaryNames()) {
    const candidate = join(home, '.local', 'bin', name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve the `agy` CLI executable: explicit config path, `PATH`, then `~/.local/bin/agy`.
 * Throws a `misconfigured` error when no executable is found.
 */
export function resolveAgyBinary(
  configuredPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): ResolvedAgyBinary {
  if (configuredPath) {
    if (!isExecutable(configuredPath)) {
      throw new AgyClassifiedError(
        'misconfigured',
        `Configured agyBinaryPath is not executable: ${configuredPath}`,
        'agy_binary_missing'
      );
    }
    return { path: configuredPath, source: 'config' };
  }

  const fromPath = findInPath(env.PATH ?? env.Path);
  if (fromPath) return { path: fromPath, source: 'PATH' };

  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const fromLocalBin = findInLocalBin(home);
  if (fromLocalBin) return { path: fromLocalBin, source: 'local-bin' };

  throw new AgyClassifiedError(
    'misconfigured',
    'Antigravity CLI (`agy`) not found on PATH or in ~/.local/bin. Install it or set assistants.agy.agyBinaryPath.',
    'agy_binary_missing'
  );
}
