// Fixed broker policies: the only two provider/API pairs an attended worker
// may name. Everything security-critical (server lifecycle, socket
// permissions, cancellation, byte bounds) lives in `broker-server.ts`; this
// module owns the provider-specific destination, header, body and model rules.
//
// The Mistral policy reproduces the existing Vibe contract byte-for-byte. The
// OpenAI Codex policy is the ChatGPT-OAuth Responses contract: fixed upstream,
// no worker credentials or identity headers, and only response metadata the
// SDK consumes.

import type { IncomingHttpHeaders } from 'node:http';
import type { Model } from '@oh-my-pi/pi-ai';
import {
  applyCodexResidencyHeader,
  CODEX_BASE_URL,
  codexRoutingHint,
} from '@oh-my-pi/pi-catalog/wire/codex';
import { USER_AGENT } from '@oh-my-pi/pi-utils';
import {
  MISTRAL_CALL_SOURCE,
  MISTRAL_PROVIDER_ID,
  MISTRAL_REQUIRED_API,
  MISTRAL_VIBE_USER_AGENT,
} from './omp-mistral';
import {
  CODEX_CLIENT_VERSION_PIN,
  isCodexClientVersion,
} from './codex-client-version';

/** Reserved origin the SDK names in its request; never dialed directly. */
export const BROKER_ORIGIN = 'http://broker.invalid';

export type BrokerProvider = 'mistral' | 'openai-codex';
export type BrokerApi = 'openai-completions' | 'openai-codex-responses';
export type BrokerUsageTrackerKind = 'chat-completions' | 'responses';

export const MISTRAL_BROKER_PATH = '/v1/chat/completions';
export const MISTRAL_BROKER_BASE_URL = `${BROKER_ORIGIN}/v1`;
export const CODEX_BROKER_PATH = '/codex/responses';
export const CODEX_BROKER_BASE_URL = BROKER_ORIGIN;
export const CODEX_UPSTREAM_URL = `${CODEX_BASE_URL}/codex/responses`;

export const MAX_BROKER_REQUEST_BYTES = 8 * 1024 * 1024;

/** The only provider/API identities the attended broker accepts. */
export const BROKER_IDENTITIES: Readonly<Record<BrokerProvider, BrokerApi>> =
  Object.freeze({
    mistral: 'openai-completions',
    'openai-codex': 'openai-codex-responses',
  });

export function isBrokerIdentity(
  provider: unknown,
  api: unknown,
): provider is BrokerProvider {
  return (
    typeof provider === 'string' &&
    Object.hasOwn(BROKER_IDENTITIES, provider) &&
    BROKER_IDENTITIES[provider as BrokerProvider] === api
  );
}

export interface BrokerCredential {
  readonly provider: BrokerProvider;
  readonly apiKey?: string;
  readonly accessToken?: string;
  readonly accountId?: string;
}

export interface BrokerWorkerHeaderView {
  readonly rawHeaders: readonly string[];
  readonly headers: IncomingHttpHeaders;
}

export interface BrokerUpstreamHeaderInput {
  readonly workerHeaders: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
  readonly credential: BrokerCredential;
}

export interface BrokerPolicy {
  readonly provider: BrokerProvider;
  readonly api: BrokerApi;
  readonly upstreamUrl: string;
  readonly requestPath: string;
  readonly sentinelBaseUrl: string;
  readonly maxRequestBytes: number;
  readonly usageTracker: BrokerUsageTrackerKind;
  validateWorkerHeaders(view: BrokerWorkerHeaderView): boolean;
  validateTransportHeaders(headers: Headers): void;
  validateBrokerBody(
    body: Record<string, unknown>,
    expectedModelId: string,
  ): void;
  validateTransportBody(
    body: Record<string, unknown>,
    expectedModelId: string,
  ): void;
  augmentBrokerBody?(body: Record<string, unknown>): void;
  upstreamHeaders(input: BrokerUpstreamHeaderInput): Record<string, string>;
  responseHeaders(
    headers: Headers,
    options: { readonly error: boolean; readonly credential: BrokerCredential },
  ): Record<string, string>;
  socketHeaders(headers: Headers): Record<string, string>;
  prepareModel(base: Model): Model;
}

function definePolicy(policy: BrokerPolicy): BrokerPolicy {
  return Object.freeze(policy);
}

const FORBIDDEN_HEADERS: Readonly<Record<string, true>> = Object.freeze({
  authorization: true,
  'proxy-authorization': true,
  'x-api-key': true,
  'api-key': true,
  'x-mistral-api-key': true,
  'x-goog-api-key': true,
  cookie: true,
  'set-cookie': true,
});

function hasHeader(
  table: Readonly<Record<string, true>>,
  name: string,
): boolean {
  return Object.hasOwn(table, name);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Removes every `extraBody` key from a compat tree. `compat.extraBody` and
 * `compat.whenThinking.extraBody` are arbitrary request-body bags; neither may
 * cross into the worker or survive model preparation.
 */
export function stripNestedExtraBody(
  value: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > 4) return {};
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'extraBody') continue;
    if (isPlainRecord(child)) {
      out[key] = stripNestedExtraBody(child, depth + 1);
    } else if (Array.isArray(child)) {
      out[key] = child.map((entry) =>
        isPlainRecord(entry) ? stripNestedExtraBody(entry, depth + 1) : entry,
      );
    } else {
      out[key] = child;
    }
  }
  return out;
}

/** Bounded nested `extraBody` detector for untrusted job models. */
export function hasNestedExtraBody(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (Array.isArray(value)) {
    return value.some((entry) => hasNestedExtraBody(entry, depth + 1));
  }
  if (!isPlainRecord(value)) return false;
  if (Object.hasOwn(value, 'extraBody')) return true;
  return Object.values(value).some((entry) =>
    hasNestedExtraBody(entry, depth + 1),
  );
}

function stripForbiddenHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!hasHeader(FORBIDDEN_HEADERS, name.toLowerCase())) out[name] = value;
  }
  return out;
}

function vibeExtraBody(): Record<string, unknown> {
  return Object.freeze({
    metadata: Object.freeze({ call_source: MISTRAL_CALL_SOURCE }),
  });
}

function hasControlCharacter(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

function safeHeaderValue(
  value: string | null,
  credential: BrokerCredential,
  maxLength = 4_096,
): string | null {
  if (value === null || value.length === 0 || value.length > maxLength)
    return null;
  if (hasControlCharacter(value)) return null;
  for (const secret of [
    credential.apiKey,
    credential.accessToken,
    credential.accountId,
  ]) {
    if (
      typeof secret === 'string' &&
      secret.length > 0 &&
      value.includes(secret)
    )
      return null;
  }
  return value;
}

function singleHeader(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function validJsonType(type: unknown): boolean {
  return (
    typeof type === 'string' &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)
  );
}

function responseContentType(headers: Headers): string | null {
  const contentType = headers.get('content-type');
  if (
    contentType !== null &&
    /^(application\/json|text\/event-stream)(?:\s*;\s*charset=utf-8)?$/i.test(
      contentType,
    )
  ) {
    return contentType;
  }
  return null;
}

function retryAfterValue(
  headers: Headers,
  credential: BrokerCredential,
): string | null {
  const retryAfter = safeHeaderValue(
    headers.get('retry-after'),
    credential,
    128,
  );
  if (retryAfter === null) return null;
  return /^\d{1,10}$/.test(retryAfter) ||
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      retryAfter,
    )
    ? retryAfter
    : null;
}

const MISTRAL_ALLOWED_HEADERS: Readonly<Record<string, true>> = Object.freeze({
  host: true,
  'content-type': true,
  'content-length': true,
  'transfer-encoding': true,
  connection: true,
  accept: true,
  'accept-encoding': true,
  'user-agent': true,
});

/**
 * Mistral Vibe policy. Values are the existing broker contract; changing any
 * of them changes the measured Vibe request identity.
 */
export const MISTRAL_BROKER_POLICY: BrokerPolicy = definePolicy({
  provider: MISTRAL_PROVIDER_ID,
  api: MISTRAL_REQUIRED_API,
  upstreamUrl: 'https://api.mistral.ai/v1/chat/completions',
  requestPath: MISTRAL_BROKER_PATH,
  sentinelBaseUrl: MISTRAL_BROKER_BASE_URL,
  maxRequestBytes: MAX_BROKER_REQUEST_BYTES,
  usageTracker: 'chat-completions',
  validateWorkerHeaders(view) {
    const seen = new Set<string>();
    for (let i = 0; i < view.rawHeaders.length; i += 2) {
      const name = view.rawHeaders[i]!.toLowerCase();
      if (!hasHeader(MISTRAL_ALLOWED_HEADERS, name) || seen.has(name))
        return false;
      seen.add(name);
    }
    const type = view.headers['content-type'];
    const agent = view.headers['user-agent'];
    return (
      validJsonType(type) &&
      (agent === undefined || agent === MISTRAL_VIBE_USER_AGENT)
    );
  },
  validateTransportHeaders(headers) {
    for (const name of headers.keys()) {
      if (hasHeader(FORBIDDEN_HEADERS, name.toLowerCase())) {
        throw new Error(`broker transport refused credential header ${name}`);
      }
    }
    const contentType = headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      throw new Error('broker transport requires a JSON request body');
    }
    if (headers.get('accept') !== 'text/event-stream') {
      throw new Error('broker transport requires SSE accept');
    }
    if (headers.get('user-agent') !== MISTRAL_VIBE_USER_AGENT) {
      throw new Error('broker transport requires the exact Vibe User-Agent');
    }
  },
  validateBrokerBody(body, expectedModelId) {
    if (
      body.model !== expectedModelId ||
      Object.hasOwn(body, 'max_tokens') ||
      Object.hasOwn(body, 'max_completion_tokens') ||
      (body.metadata !== undefined &&
        (typeof body.metadata !== 'object' ||
          body.metadata === null ||
          Array.isArray(body.metadata)))
    ) {
      throw new Error('broker request refused');
    }
  },
  validateTransportBody(body, expectedModelId) {
    if (body.model !== expectedModelId) {
      throw new Error(
        'broker transport refused a request for a different model',
      );
    }
    if (body.stream !== true) {
      throw new Error('broker transport requires a streamed request');
    }
    if (
      Object.hasOwn(body, 'max_tokens') ||
      Object.hasOwn(body, 'max_completion_tokens')
    ) {
      throw new Error('broker transport refused an output-token cap');
    }
    const metadata = body.metadata;
    if (
      !isPlainRecord(metadata) ||
      Object.keys(metadata).length !== 1 ||
      metadata.call_source !== MISTRAL_CALL_SOURCE
    ) {
      throw new Error(
        'broker transport requires the Vibe call_source metadata',
      );
    }
  },
  augmentBrokerBody(body) {
    body.metadata = {
      ...(body.metadata as Record<string, unknown> | undefined),
      call_source: MISTRAL_CALL_SOURCE,
    };
  },
  upstreamHeaders({ credential }) {
    if (
      typeof credential.apiKey !== 'string' ||
      credential.apiKey.length === 0
    ) {
      throw new Error('broker credential is unavailable');
    }
    return {
      authorization: `Bearer ${credential.apiKey}`,
      'content-type': 'application/json',
      'user-agent': MISTRAL_VIBE_USER_AGENT,
    };
  },
  responseHeaders(headers, { error, credential }) {
    const out: Record<string, string> = {};
    if (error) {
      const retryAfter = retryAfterValue(headers, credential);
      if (retryAfter !== null) out['retry-after'] = retryAfter;
      const rateLimit = safeHeaderValue(
        headers.get('x-ratelimit-limit-req-minute'),
        credential,
        32,
      );
      if (rateLimit !== null && /^\d{1,12}$/.test(rateLimit)) {
        out['x-ratelimit-limit-req-minute'] = rateLimit;
      }
      return out;
    }
    const contentType = responseContentType(headers);
    if (contentType !== null) out['content-type'] = contentType;
    return out;
  },
  socketHeaders() {
    return {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': MISTRAL_VIBE_USER_AGENT,
    };
  },
  prepareModel: prepareMistralBrokerModel,
});

const CODEX_ALLOWED_HEADERS: Readonly<Record<string, true>> = Object.freeze({
  host: true,
  'content-type': true,
  'content-length': true,
  'transfer-encoding': true,
  connection: true,
  accept: true,
  'accept-encoding': true,
  'user-agent': true,
  authorization: true,
  originator: true,
  version: true,
  'session-id': true,
  'x-client-request-id': true,
  'thread-id': true,
  'x-codex-window-id': true,
  'x-codex-turn-metadata': true,
  'x-codex-turn-state': true,
  'x-models-etag': true,
  'x-codex-routing-hint': true,
});

const CODEX_FORBIDDEN_WORKER_HEADERS: Readonly<Record<string, true>> =
  Object.freeze({
    'chatgpt-account-id': true,
    'x-oai-attestation': true,
    'x-openai-internal-codex-residency': true,
    'openai-beta': true,
    cookie: true,
    'set-cookie': true,
    'x-api-key': true,
    'api-key': true,
    'proxy-authorization': true,
  });

const CODEX_PASSTHROUGH_HEADERS: Readonly<Record<string, true>> = Object.freeze(
  {
    'content-type': true,
    accept: true,
    'session-id': true,
    'x-client-request-id': true,
    'thread-id': true,
    'x-codex-window-id': true,
    'x-codex-turn-metadata': true,
    'x-codex-turn-state': true,
    'x-models-etag': true,
  },
);

const CODE_SAMPLING_KEYS = [
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'presence_penalty',
  'repetition_penalty',
  'frequency_penalty',
  'stop',
] as const;

const ROUTING_HINT = /^model=[^;\s]+(?:;tier=[^;\s]+)?$/;
const CODEX_USER_AGENT = /^omp\/\d+\.\d+\.\d+$/;
const CODEX_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isCodexModelId(value: unknown): value is string {
  return typeof value === 'string' && CODEX_MODEL_ID.test(value);
}

function validateCodexBody(
  body: Record<string, unknown>,
  expectedModelId: string,
): void {
  if (body.model !== expectedModelId) {
    throw new Error('broker transport refused a request for a different model');
  }
  if (body.stream !== true) {
    throw new Error('broker transport requires a streamed request');
  }
  if (!Array.isArray(body.input)) {
    throw new Error('broker transport requires a Responses input array');
  }
  if (
    Object.hasOwn(body, 'max_output_tokens') ||
    Object.hasOwn(body, 'max_completion_tokens') ||
    Object.hasOwn(body, 'max_tokens')
  ) {
    throw new Error('broker transport refused an output-token cap');
  }
  for (const key of CODE_SAMPLING_KEYS) {
    if (Object.hasOwn(body, key)) {
      throw new Error(`broker transport refused sampling control ${key}`);
    }
  }
  if (Object.hasOwn(body, 'metadata')) {
    throw new Error('broker transport refused chat-completions metadata');
  }
  const clientMetadata = body.client_metadata;
  if (
    clientMetadata !== undefined &&
    (!isPlainRecord(clientMetadata) ||
      Object.values(clientMetadata).some((value) => typeof value !== 'string'))
  ) {
    throw new Error('broker transport refused invalid client metadata');
  }
  if (
    body.prompt_cache_key !== undefined &&
    typeof body.prompt_cache_key !== 'string'
  ) {
    throw new Error('broker transport refused an invalid prompt cache key');
  }
  if (
    body.service_tier !== undefined &&
    (typeof body.service_tier !== 'string' ||
      !/^[A-Za-z0-9._-]{1,32}$/.test(body.service_tier))
  ) {
    throw new Error('broker transport refused an invalid service tier');
  }
  if (body.store !== undefined && body.store !== false) {
    throw new Error('broker transport refused response persistence');
  }
  if (body.background !== undefined && body.background !== false) {
    throw new Error('broker transport refused background execution');
  }
  if (
    Object.hasOwn(body, 'conversation') ||
    Object.hasOwn(body, 'previous_response_id')
  ) {
    throw new Error('broker transport refused conversation continuation');
  }
  const tools = body.tools;
  if (tools !== undefined) {
    if (!Array.isArray(tools)) {
      throw new Error('broker transport refused invalid tools');
    }
    for (const tool of tools) {
      if (
        !isPlainRecord(tool) ||
        (tool.type !== 'function' && tool.type !== 'custom')
      ) {
        throw new Error('broker transport refused a provider-side tool');
      }
    }
  }
  if (
    isPlainRecord(body.tool_choice) &&
    body.tool_choice.type !== 'function' &&
    body.tool_choice.type !== 'custom'
  ) {
    throw new Error('broker transport refused a provider-side tool choice');
  }
  for (const item of body.input) {
    if (
      isPlainRecord(item) &&
      (item.type === 'additional_tools' ||
        item.type === 'mcp' ||
        item.type === 'mcp_server')
    ) {
      throw new Error('broker transport refused a provider-side tool');
    }
  }
}

function validateCodexHeaders(
  headers: Headers,
  codexClientVersion: string,
): void {
  for (const name of headers.keys()) {
    const lower = name.toLowerCase();
    if (!hasHeader(CODEX_ALLOWED_HEADERS, lower)) {
      throw new Error(`broker transport refused header ${name}`);
    }
    const value = headers.get(name) ?? '';
    if (hasControlCharacter(value)) {
      throw new Error(`broker transport refused header ${name}`);
    }
  }
  const authorization = headers.get('authorization');
  if (authorization !== 'Bearer N/A') {
    throw new Error('broker transport requires the no-auth sentinel');
  }
  if (!validJsonType(headers.get('content-type'))) {
    throw new Error('broker transport requires a JSON request body');
  }
  if (headers.get('accept') !== 'text/event-stream') {
    throw new Error('broker transport requires SSE accept');
  }
  if (headers.get('originator') !== 'omp') {
    throw new Error('broker transport requires the Codex originator');
  }
  const version = headers.get('version');
  if (version !== codexClientVersion) {
    throw new Error(
      'broker transport requires the pinned Codex client version',
    );
  }
  const agent = headers.get('user-agent');
  if (agent === null || !CODEX_USER_AGENT.test(agent)) {
    throw new Error('broker transport requires the OMP User-Agent');
  }
  const routing = headers.get('x-codex-routing-hint');
  if (routing !== null && !ROUTING_HINT.test(routing)) {
    throw new Error('broker transport refused the Codex routing hint');
  }
}

/**
 * OpenAI Codex (ChatGPT OAuth) policy. The access token and account id are
 * injected only here, in the broker trust domain; the worker can send exactly
 * `Authorization: Bearer N/A` and no other credential or account header.
 */
export function codexBrokerPolicy(
  codexClientVersion: string = CODEX_CLIENT_VERSION_PIN,
): BrokerPolicy {
  if (!isCodexClientVersion(codexClientVersion)) {
    throw new Error('OpenAI Codex client version is invalid');
  }
  return definePolicy({
    provider: 'openai-codex',
    api: 'openai-codex-responses',
    upstreamUrl: CODEX_UPSTREAM_URL,
    requestPath: CODEX_BROKER_PATH,
    sentinelBaseUrl: CODEX_BROKER_BASE_URL,
    maxRequestBytes: MAX_BROKER_REQUEST_BYTES,
    usageTracker: 'responses',
    validateWorkerHeaders(view) {
      const seen = new Set<string>();
      for (let i = 0; i < view.rawHeaders.length; i += 2) {
        const name = view.rawHeaders[i]!.toLowerCase();
        if (
          !hasHeader(CODEX_ALLOWED_HEADERS, name) ||
          hasHeader(CODEX_FORBIDDEN_WORKER_HEADERS, name) ||
          seen.has(name)
        ) {
          return false;
        }
        seen.add(name);
      }
      const authorization = singleHeader(view.headers, 'authorization');
      if (authorization !== undefined && authorization !== 'Bearer N/A') {
        return false;
      }
      const contentType = view.headers['content-type'];
      if (!validJsonType(contentType)) return false;
      if (singleHeader(view.headers, 'accept') !== 'text/event-stream')
        return false;
      if (singleHeader(view.headers, 'originator') !== 'omp') return false;
      if (singleHeader(view.headers, 'version') !== codexClientVersion)
        return false;
      const agent = singleHeader(view.headers, 'user-agent');
      if (agent === undefined || !CODEX_USER_AGENT.test(agent)) return false;
      const routing = singleHeader(view.headers, 'x-codex-routing-hint');
      if (routing !== undefined && !ROUTING_HINT.test(routing)) return false;
      return true;
    },
    validateTransportHeaders: (headers) =>
      validateCodexHeaders(headers, codexClientVersion),
    validateBrokerBody: validateCodexBody,
    validateTransportBody: validateCodexBody,
    upstreamHeaders({ workerHeaders, body, credential }) {
      if (
        typeof credential.accessToken !== 'string' ||
        credential.accessToken.length === 0
      ) {
        throw new Error('broker credential is unavailable');
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(workerHeaders)) {
        const lower = name.toLowerCase();
        if (!hasHeader(CODEX_PASSTHROUGH_HEADERS, lower)) continue;
        if (typeof value !== 'string' || hasControlCharacter(value)) continue;
        headers[lower] = value;
      }
      headers.authorization = `Bearer ${credential.accessToken}`;
      if (typeof credential.accountId === 'string' && credential.accountId) {
        headers['chatgpt-account-id'] = credential.accountId;
      }
      headers.originator = 'omp';
      headers.version = codexClientVersion;
      headers['user-agent'] = USER_AGENT;
      const tier =
        typeof body.service_tier === 'string' ? body.service_tier : undefined;
      headers['x-codex-routing-hint'] = codexRoutingHint(
        String(body.model),
        tier,
      );
      applyCodexResidencyHeader(headers, credential.accessToken);
      return headers;
    },
    responseHeaders(headers, { error, credential }) {
      const out: Record<string, string> = {};
      if (error) {
        const retryAfter = retryAfterValue(headers, credential);
        if (retryAfter !== null) out['retry-after'] = retryAfter;
        return out;
      }
      const contentType = responseContentType(headers);
      if (contentType !== null) out['content-type'] = contentType;
      for (const name of ['x-codex-turn-state', 'x-models-etag'] as const) {
        const value = safeHeaderValue(headers.get(name), credential, 8_192);
        if (value !== null) out[name] = value;
      }
      return out;
    },
    socketHeaders(headers) {
      const out: Record<string, string> = {};
      for (const name of headers.keys()) {
        const lower = name.toLowerCase();
        if (!hasHeader(CODEX_ALLOWED_HEADERS, lower)) continue;
        if (lower === 'host' || lower === 'content-length') continue;
        if (lower === 'transfer-encoding' || lower === 'connection') continue;
        if (lower === 'accept-encoding') continue;
        const value = headers.get(name);
        if (value !== null) out[lower] = value;
      }
      // The SDK always emits `Bearer N/A`; drop it before the socket. The
      // broker would also reject any other value if one appeared.
      delete out.authorization;
      out['content-type'] = 'application/json';
      out.accept = 'text/event-stream';
      out['user-agent'] = headers.get('user-agent') ?? USER_AGENT;
      return out;
    },
    prepareModel(base) {
      return prepareCodexBrokerModel(base, codexClientVersion);
    },
  });
}

export function brokerPolicyFor(provider: unknown, api: unknown): BrokerPolicy {
  if (!isBrokerIdentity(provider, api)) {
    throw new Error('broker provider identity is not authorized');
  }
  return provider === MISTRAL_PROVIDER_ID
    ? MISTRAL_BROKER_POLICY
    : codexBrokerPolicy();
}

/**
 * Clones an explicit Mistral model onto the broker sentinel. Behavior is the
 * original attended-broker contract; see the module comment in
 * `omp-broker-session.ts` for the SDK traps it encodes.
 */
export function prepareMistralBrokerModel(base: Model): Model {
  if (base.provider !== MISTRAL_PROVIDER_ID) {
    throw new Error(
      `broker model provider must be exactly ${MISTRAL_PROVIDER_ID}`,
    );
  }
  if (base.api !== MISTRAL_REQUIRED_API) {
    throw new Error(`broker model api must be exactly ${MISTRAL_REQUIRED_API}`);
  }
  if (typeof base.id !== 'string' || base.id.length === 0) {
    throw new Error('broker model id is missing');
  }
  if (base.transport !== undefined) {
    throw new Error('broker model may not select a streaming transport');
  }
  if (base.remoteCompaction !== undefined) {
    throw new Error('broker model may not configure remote compaction');
  }
  const thinking = base.thinking as unknown;
  if (isPlainRecord(thinking) && thinking.unverified === true) {
    throw new Error(
      'broker model thinking metadata is unverified; offline capability verification is required',
    );
  }

  const headers = {
    ...stripForbiddenHeaders(base.headers),
    'User-Agent': MISTRAL_VIBE_USER_AGENT,
  };
  const compat = base.compat as unknown;
  if (isPlainRecord(compat) && compat.whenThinking !== undefined) {
    throw new Error(
      'broker model may not vary Mistral controls by thinking state',
    );
  }
  const sanitized = { ...base } as Model & {
    apiKey?: unknown;
    authHeader?: unknown;
    accountAccess?: unknown;
    compatConfig?: unknown;
    requestMetadata?: unknown;
  };
  delete sanitized.apiKey;
  delete sanitized.authHeader;
  delete sanitized.accountAccess;
  delete sanitized.compatConfig;
  delete sanitized.requestMetadata;
  return {
    ...sanitized,
    baseUrl: MISTRAL_BROKER_BASE_URL,
    headers,
    resolveHeaders: async () => ({ ...headers }),
    omitMaxOutputTokens: true,
    compat: Object.freeze({
      ...base.compat,
      extraBody: vibeExtraBody(),
    }) as Model['compat'],
  };
}

/**
 * Clones an explicit Codex model onto the broker sentinel and removes every
 * path that could leave the broker: WebSocket preference, remote compaction,
 * caller headers and `compat.extraBody`. No I/O or discovery is performed.
 */
export function prepareCodexBrokerModel(
  base: Model,
  codexClientVersion: string = CODEX_CLIENT_VERSION_PIN,
): Model {
  if (base.provider !== 'openai-codex') {
    throw new Error('broker model provider must be exactly openai-codex');
  }
  if (base.api !== 'openai-codex-responses') {
    throw new Error('broker model api must be exactly openai-codex-responses');
  }
  if (!isCodexModelId(base.id)) {
    throw new Error('broker model id is missing');
  }
  if (base.requestModelId !== undefined && base.requestModelId !== base.id) {
    throw new Error('broker model aliases a different wire model id');
  }
  if (base.transport !== undefined) {
    throw new Error('broker model may not select a streaming transport');
  }
  const thinking = base.thinking as unknown;
  if (isPlainRecord(thinking) && thinking.unverified === true) {
    throw new Error(
      'broker model thinking metadata is unverified; offline capability verification is required',
    );
  }
  if (!isCodexClientVersion(codexClientVersion)) {
    throw new Error('OpenAI Codex client version is invalid');
  }

  const compat = stripNestedExtraBody(base.compat as Record<string, unknown>);
  delete compat.whenThinking;
  const { remoteCompaction: _remoteCompaction, ...rest } = base as Model & {
    remoteCompaction?: unknown;
  };
  const sanitized = { ...rest } as Model & {
    apiKey?: unknown;
    authHeader?: unknown;
    accountAccess?: unknown;
    compatConfig?: unknown;
    requestMetadata?: unknown;
  };
  delete sanitized.apiKey;
  delete sanitized.authHeader;
  delete sanitized.accountAccess;
  delete sanitized.compatConfig;
  delete sanitized.requestMetadata;
  const headers: Record<string, string> = {};
  return {
    ...sanitized,
    baseUrl: CODEX_BROKER_BASE_URL,
    headers,
    resolveHeaders: async () => ({ ...headers }),
    preferWebsockets: false,
    omitMaxOutputTokens: true,
    compat: Object.freeze(compat) as Model['compat'],
  };
}
