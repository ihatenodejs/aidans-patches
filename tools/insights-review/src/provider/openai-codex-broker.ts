// OpenAI Codex ChatGPT-OAuth broker wrapper.
//
// The server is the shared attended broker; this wrapper supplies the fixed
// Codex policy, the broker-only OAuth access token/account id and the pinned
// client version. The worker never receives any of them.

import {
  codexBrokerPolicy,
  isCodexModelId,
  type BrokerCredential,
} from './broker-provider-policy';
import {
  startBroker,
  type BrokerFetch,
  type BrokerServer,
} from './broker-server';
import { applyCodexClientVersionPin } from './codex-client-version';

export type CodexBrokerFetch = BrokerFetch;

export interface CodexBrokerOptions {
  model: string;
  /** ChatGPT OAuth access token. Broker trust domain only. */
  accessToken: string;
  /** ChatGPT account id for the `chatgpt-account-id` header. */
  accountId: string;
  /** Fixed client version; defaults to the offline cache pin. */
  codexClientVersion?: string;
  /** Trusted in-process transport. Never accept this from the worker. */
  fetch: CodexBrokerFetch;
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

export interface CodexBroker {
  socketPath: string;
  close(): Promise<void>;
}

export async function startCodexBroker(
  options: CodexBrokerOptions,
): Promise<CodexBroker> {
  if (!isCodexModelId(options.model)) {
    throw new Error('Invalid broker configuration');
  }
  const clientVersion = applyCodexClientVersionPin(options.codexClientVersion);
  const credential: BrokerCredential = {
    provider: 'openai-codex',
    accessToken: options.accessToken,
    accountId: options.accountId,
  };
  const broker: BrokerServer = await startBroker({
    policy: codexBrokerPolicy(clientVersion),
    credential,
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
