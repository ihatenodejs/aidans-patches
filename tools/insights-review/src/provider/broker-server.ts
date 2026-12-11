// Generic attended broker server.
//
// The server lifecycle, socket permissions, byte bounds, cancellation and
// backpressure handling are provider-agnostic. A {@link BrokerPolicy} fixes the
// destination, worker header/body contract, upstream credential headers and
// response header allowlist. There is no worker-supplied URL and no redirect
// following, so this is not a general proxy.
//
// This is not a sandbox: the OS and filesystem must enforce Unix permissions,
// the parent and ancestors must remain trustworthy, and the service must be
// permitted to chgrp both entries. The worker must use a distinct UID, have
// only the intended dedicated group, and lack access to the broker process and
// credentials. Same-UID processes are not isolated. The caller owns lifecycle,
// network isolation and production authorization.

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { chmod, chown, lstat, mkdtemp, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { BrokerCredential, BrokerPolicy } from './broker-provider-policy';

const MAX_CONNECTIONS = 8;
const MAX_BODY_TIMEOUT_MS = 10_000;

export type BrokerFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface BrokerServerOptions {
  policy: BrokerPolicy;
  credential: BrokerCredential;
  /** Exact wire model id every request body must name. */
  model: string;
  /** Trusted in-process transport. Never accept this from the worker. */
  fetch: BrokerFetch;
  /** Existing, service-owned, non-writable-by-others directory. */
  parentDirectory: string;
  /** Optional shorter body admission deadline. */
  bodyTimeoutMs?: number;
  /** Hard cap on validated requests for this broker. Omitted means unbounded. */
  maxRequests?: number;
  /** Hard cap on concurrently active worker requests. Defaults to the socket cap. */
  maxConcurrent?: number;
  /** Explicitly null for no upstream idle deadline, or a positive duration. */
  upstreamIdleTimeoutMs: number | null;
  /** Trusted controller cancellation for this broker and all its requests. */
  signal?: AbortSignal;
  /** Dedicated worker group. */
  workerGroup?: { gid: number };
}

export interface BrokerServer {
  socketPath: string;
  close(): Promise<void>;
}

function reply(
  response: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  if (!response.headersSent && !response.destroyed && !response.writableEnded) {
    response.writeHead(status, {
      ...headers,
      'content-type': 'application/json',
      connection: 'close',
    });
    response.end(JSON.stringify({ error: message }));
  } else if (!response.destroyed && !response.writableEnded) {
    response.destroy();
  }
}

async function readBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const buffer = Buffer.allocUnsafe(maxBytes);
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length > maxBytes - size) return null;
    bytes.copy(buffer, size);
    size += bytes.length;
  }
  return buffer.subarray(0, size);
}

function validCredential(
  policy: BrokerPolicy,
  credential: BrokerCredential,
): boolean {
  if (credential.provider !== policy.provider) return false;
  if (policy.provider === 'mistral') {
    return (
      typeof credential.apiKey === 'string' && credential.apiKey.length > 0
    );
  }
  return (
    typeof credential.accessToken === 'string' &&
    credential.accessToken.length > 0 &&
    !/\s|\p{Cc}/u.test(credential.accessToken) &&
    typeof credential.accountId === 'string' &&
    /^[A-Za-z0-9._-]+$/.test(credential.accountId)
  );
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: BrokerServerOptions,
  state: { validatedRequests: number },
): Promise<void> {
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    if (options.upstreamIdleTimeoutMs !== null) {
      idleTimer = setTimeout(() => {
        abort.abort();
        if (reader !== undefined) void reader.cancel().catch(() => {});
        reply(response, 504, 'Upstream request timed out');
      }, options.upstreamIdleTimeoutMs);
    }
  };
  const onClose = () => {
    if (!response.writableFinished) {
      abort.abort();
      if (reader !== undefined) void reader.cancel().catch(() => {});
    }
  };
  response.once('close', onClose);
  try {
    if (
      request.method !== 'POST' ||
      request.url !== options.policy.requestPath
    ) {
      request.resume();
      reply(response, 404, 'Request refused');
      return;
    }
    if (
      !options.policy.validateWorkerHeaders({
        rawHeaders: request.rawHeaders,
        headers: request.headers,
      })
    ) {
      request.resume();
      reply(response, 400, 'Request refused');
      return;
    }
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      response.once('finish', () => request.destroy());
      reply(response, 408, 'Request body timed out');
    }, options.bodyTimeoutMs ?? MAX_BODY_TIMEOUT_MS);
    let bytes: Uint8Array | null;
    try {
      bytes = await readBody(request, options.policy.maxRequestBytes);
    } finally {
      clearTimeout(timeout);
    }
    if (timedOut || response.destroyed) return;
    if (bytes === null) {
      request.resume();
      reply(response, 413, 'Request too large');
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      );
    } catch {
      reply(response, 400, 'Invalid JSON');
      return;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      reply(response, 400, 'Request refused');
      return;
    }
    const payload = body as Record<string, unknown>;
    try {
      options.policy.validateBrokerBody(payload, options.model);
    } catch {
      reply(response, 400, 'Request refused');
      return;
    }
    options.policy.augmentBrokerBody?.(payload);
    if (
      options.maxRequests !== undefined &&
      state.validatedRequests >= options.maxRequests
    ) {
      reply(response, 429, 'Broker request budget exhausted');
      return;
    }
    state.validatedRequests += 1;
    if (abort.signal.aborted) return;
    resetIdleTimer();
    let upstreamHeaders: Record<string, string>;
    try {
      upstreamHeaders = options.policy.upstreamHeaders({
        workerHeaders: request.headers,
        body: payload,
        credential: options.credential,
      });
    } catch {
      reply(response, 502, 'Upstream request failed');
      return;
    }
    const upstreamOptions = {
      method: 'POST',
      headers: upstreamHeaders,
      body: JSON.stringify(payload),
      redirect: 'manual' as const,
      signal: abort.signal,
      timeout: false as const,
    };
    const upstream = await options.fetch(
      options.policy.upstreamUrl,
      upstreamOptions,
    );
    if (upstream.status >= 300 && upstream.status < 400) {
      void upstream.body?.cancel().catch(() => {});
      reply(response, 502, 'Upstream request failed');
      return;
    }
    if (upstream.status >= 400) {
      void upstream.body?.cancel().catch(() => {});
      const headers = options.policy.responseHeaders(upstream.headers, {
        error: true,
        credential: options.credential,
      });
      reply(response, upstream.status, 'Upstream request failed', headers);
      return;
    }
    if (response.destroyed || response.writableEnded || abort.signal.aborted) {
      void upstream.body?.cancel().catch(() => {});
      return;
    }
    const headers = options.policy.responseHeaders(upstream.headers, {
      error: false,
      credential: options.credential,
    });
    response.writeHead(upstream.status, headers);
    if (upstream.body !== null) {
      reader = upstream.body.getReader();
      for (;;) {
        resetIdleTimer();
        const { done, value } = await reader.read();
        clearTimeout(idleTimer);
        if (done || response.destroyed) break;
        if (!response.write(value)) {
          const { promise, resolve, reject } = Promise.withResolvers<void>();
          const cleanup = () => {
            response.off('drain', drained);
            response.off('close', closed);
            response.off('error', closed);
          };
          const drained = () => {
            cleanup();
            resolve();
          };
          const closed = () => {
            cleanup();
            reject(new Error('disconnected'));
          };
          response.once('drain', drained);
          response.once('close', closed);
          response.once('error', closed);
          await promise;
        }
      }
    }
    if (!response.destroyed) response.end();
  } catch {
    reply(response, 502, 'Upstream request failed');
  } finally {
    clearTimeout(idleTimer);
    if (reader !== undefined) {
      if (abort.signal.aborted || response.destroyed)
        void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    response.off('close', onClose);
  }
}

async function requireSecureParent(path: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(path) || resolve(path) !== path) {
    throw new Error('Invalid broker parent');
  }
  let current = path;
  let first = true;
  for (;;) {
    const info = await lstat(current);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (first ? info.uid !== uid : info.uid !== uid && info.uid !== 0) ||
      ((info.mode & 0o022) !== 0 && (first || (info.mode & 0o1000) === 0))
    ) {
      throw new Error('Invalid broker parent');
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
    first = false;
  }
}

async function verifySocketEntry(
  path: string,
  mode: number,
  gid: number | undefined,
  socket: boolean,
): Promise<void> {
  const info = await lstat(path);
  if (
    (socket ? !info.isSocket() : !info.isDirectory()) ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== mode ||
    (gid !== undefined && info.gid !== gid)
  ) {
    throw new Error('Invalid broker socket permissions');
  }
}

/**
 * Starts one policy-fixed broker. The default is a new 0700 directory with a
 * 0600 socket. Group mode uses a service-owned 0710 directory and a 0620
 * socket assigned to the dedicated worker GID; the configured parent must
 * already exist and be service-owned.
 * Successful upstream bodies are streamed verbatim and must be trusted not to
 * contain broker secrets; upstream error bodies are never exposed.
 * A null upstream idle deadline or prolonged downstream backpressure can
 * occupy slots indefinitely. The trusted controller must monitor the broker
 * and cancel it when necessary, even with a finite upstream idle deadline.
 */
export async function startBroker(
  options: BrokerServerOptions,
): Promise<BrokerServer> {
  if (
    !options.model ||
    !validCredential(options.policy, options.credential) ||
    typeof options.fetch !== 'function' ||
    typeof options.parentDirectory !== 'string' ||
    (options.bodyTimeoutMs !== undefined &&
      (!Number.isSafeInteger(options.bodyTimeoutMs) ||
        options.bodyTimeoutMs < 1 ||
        options.bodyTimeoutMs > MAX_BODY_TIMEOUT_MS)) ||
    (options.maxRequests !== undefined &&
      (!Number.isSafeInteger(options.maxRequests) ||
        options.maxRequests < 0)) ||
    (options.maxConcurrent !== undefined &&
      (!Number.isSafeInteger(options.maxConcurrent) ||
        options.maxConcurrent < 1 ||
        options.maxConcurrent > MAX_CONNECTIONS)) ||
    (options.upstreamIdleTimeoutMs !== null &&
      (!Number.isSafeInteger(options.upstreamIdleTimeoutMs) ||
        options.upstreamIdleTimeoutMs < 1 ||
        options.upstreamIdleTimeoutMs > 2_147_483_647)) ||
    options.signal?.aborted
  ) {
    throw new Error('Invalid broker configuration');
  }
  const group =
    options.workerGroup === undefined ? undefined : { ...options.workerGroup };
  let directory: string;
  try {
    if (
      group !== undefined &&
      (!Number.isSafeInteger(group.gid) || group.gid < 0)
    )
      throw new Error('Invalid group');
    await requireSecureParent(options.parentDirectory);
    directory = await mkdtemp(join(options.parentDirectory, 'broker-'));
  } catch {
    throw new Error('Could not start broker');
  }
  const socketPath = join(directory, 'broker.sock');
  const {
    policy,
    credential,
    model,
    fetch,
    bodyTimeoutMs,
    parentDirectory,
    maxRequests,
    maxConcurrent,
    upstreamIdleTimeoutMs,
    signal,
  } = options;
  const trustedOptions: BrokerServerOptions = {
    policy,
    credential,
    model,
    fetch,
    bodyTimeoutMs,
    ...(maxRequests === undefined ? {} : { maxRequests }),
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    parentDirectory,
    upstreamIdleTimeoutMs,
  };
  const maxConnections = maxConcurrent ?? MAX_CONNECTIONS;
  const state = { validatedRequests: 0 };
  let activeRequests = 0;
  const server = createServer((request, response) => {
    if (signal?.aborted) {
      request.resume();
      reply(response, 503, 'Broker cancelled');
      return;
    }
    if (activeRequests >= maxConnections) {
      request.resume();
      reply(response, 503, 'Broker busy');
      return;
    }
    activeRequests++;
    response.once('close', () => {
      activeRequests--;
    });
    void handleRequest(request, response, trustedOptions, state);
  });
  server.maxConnections = maxConnections;
  server.headersTimeout = MAX_BODY_TIMEOUT_MS;
  server.requestTimeout = MAX_BODY_TIMEOUT_MS;
  server.keepAliveTimeout = 1_000;
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });
  const cancel = () => server.closeAllConnections();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    await chmod(directory, 0o700);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
    await promise;
    await chmod(socketPath, 0o600);
    if (group !== undefined) {
      await chown(socketPath, -1, group.gid);
      await chmod(socketPath, 0o620);
      await chown(directory, -1, group.gid);
      await chmod(directory, 0o710);
    }
    await verifySocketEntry(
      directory,
      group ? 0o710 : 0o700,
      group?.gid,
      false,
    );
    await verifySocketEntry(
      socketPath,
      group ? 0o620 : 0o600,
      group?.gid,
      true,
    );
    if (signal?.aborted) throw new Error('Broker cancelled');
  } catch {
    signal?.removeEventListener('abort', cancel);
    if (server.listening) {
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      server.closeAllConnections();
      await promise;
    }
    await rm(directory, { recursive: true, force: true });
    throw new Error('Could not start broker');
  }
  return {
    socketPath,
    async close() {
      signal?.removeEventListener('abort', cancel);
      server.closeAllConnections();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close((error) =>
        error ? reject(new Error('Could not close broker')) : resolve(),
      );
      await promise;
      await rm(directory, { recursive: true, force: true });
    },
  };
}
