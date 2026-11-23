import {
  PROVIDER_PLUGIN_PROTOCOL,
  providerPluginDescriptorSchema,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import pkg from '../package.json';
import { AGY_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';

export const AGY_PROVIDER_VERSION: string = pkg.version;

export const descriptor: ProviderPluginDescriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'agy',
  displayName: 'Antigravity (agy)',
  version: AGY_PROVIDER_VERSION,
  capabilities: AGY_CAPABILITIES,
  credentials: { kind: 'static', specs: [] },
  configSchema: z.toJSONSchema(configSchemas.install, { io: 'input' }),
  config: {
    install: z.toJSONSchema(configSchemas.install, { io: 'input' }),
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});
