import { z } from 'zod';
import { sourceReceiptAcceptanceSchema } from './schemas/resource-start';

export interface WebhookSourceRequest {
  body: string;
  headers: Record<string, string>;
  receivedAt: string;
}

/**
 * A source plugin's bindings carry no `runConfigOverride`: a run config names `env:` values and
 * provider settings for a start, so choosing one is the operator's decision about that start,
 * not something a webhook payload's handler may take. `trigger fire --start-config` is the only
 * producer, and a plugin that sends the field is refused rather than having it dropped.
 */
const sourcePluginAcceptanceSchema = sourceReceiptAcceptanceSchema.refine(
  acceptance => acceptance.bindings.every(binding => binding.runConfigOverride === undefined),
  {
    message:
      "a source plugin's binding cannot choose a run config; only `trigger fire --start-config` sets one",
    path: ['bindings'],
  }
);

export const webhookSourceResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('rejected'), reason: z.literal('unauthenticated') }).strict(),
  z.object({ status: z.literal('received'), acceptance: sourcePluginAcceptanceSchema }).strict(),
]);
export type WebhookSourceResult = z.infer<typeof webhookSourceResultSchema>;

export interface WebhookSourcePlugin {
  receive(request: WebhookSourceRequest): Promise<WebhookSourceResult>;
}

export type WebhookSourcePluginFactory = (input: {
  sourceInstanceId: string;
  config: unknown;
}) => WebhookSourcePlugin | Promise<WebhookSourcePlugin>;
