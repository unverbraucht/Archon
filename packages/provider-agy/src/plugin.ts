import { serveProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';
import { runHookEvalFromArgs } from './hook-eval';
import { AgyProvider } from './provider';

export { descriptor };

export function createProvider(): AgyProvider {
  return new AgyProvider();
}

if (import.meta.main) {
  if (process.argv.includes('--hook-eval')) {
    process.exitCode = await runHookEvalFromArgs(process.argv);
  } else {
    await serveProvider({
      descriptor,
      create: () => createProvider(),
    });
  }
}
