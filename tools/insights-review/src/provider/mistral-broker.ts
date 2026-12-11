// Backwards-compatible Mistral Vibe broker wrapper.
//
// The server implementation now lives in `broker-server.ts` and the fixed
// Mistral policy in `broker-provider-policy.ts`. `startMistralBroker` keeps
// its original options and behavior so existing callers and tests are
// byte-compatible.

import { MISTRAL_BROKER_POLICY } from './broker-provider-policy';
import {
  startBroker,
  type BrokerFetch,
  type BrokerServer,
} from './broker-server';

export type MistralBrokerFetch = BrokerFetch;

export interface MistralBrokerOptions {
  model: string;
  apiKey: string;
  /** Trusted in-process transport. Never accept this from the worker. */
  fetch: MistralBrokerFetch;
  /** Existing, service-owned, non-writable-by-others directory. */
  parentDirectory: string;
  /** Optional shorter body admission deadline. */
  bodyTimeoutMs?: number;
  /** Hard cap on validated requests for this broker. */
  maxRequests?: number;
  /** Hard cap on concurrently active worker requests. */
  maxConcurrent?: number;
  /** Explicitly null for no upstream idle deadline, or a positive duration. */
  upstreamIdleTimeoutMs: number | null;
  /** Trusted controller cancellation for this broker and all its requests. */
  signal?: AbortSignal;
  /** Dedicated worker group. */
  workerGroup?: { gid: number };
}

export interface MistralBroker {
  socketPath: string;
  close(): Promise<void>;
}

export async function startMistralBroker(
  options: MistralBrokerOptions,
): Promise<MistralBroker> {
  const broker: BrokerServer = await startBroker({
    policy: MISTRAL_BROKER_POLICY,
    credential: {
      provider: 'mistral',
      apiKey: options.apiKey,
    },
    model: options.model,
    fetch: options.fetch,
    parentDirectory: options.parentDirectory,
    ...(options.bodyTimeoutMs === undefined
      ? {}
      : { bodyTimeoutMs: options.bodyTimeoutMs }),
    ...(options.maxRequests === undefined
      ? {}
      : { maxRequests: options.maxRequests }),
    ...(options.maxConcurrent === undefined
      ? {}
      : { maxConcurrent: options.maxConcurrent }),
    upstreamIdleTimeoutMs: options.upstreamIdleTimeoutMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.workerGroup === undefined
      ? {}
      : { workerGroup: options.workerGroup }),
  });
  return broker;
}
