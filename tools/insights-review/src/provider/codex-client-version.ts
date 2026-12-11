// Offline OpenAI Codex client-version pin.
//
// The pinned SDK derives the Codex model-cache namespace and the wire
// `version` header from `getCodexClientVersion()`. With no explicit pin it
// reads a disk record and, when stale, fetches `registry.npmjs.org` in the
// background. The attended broker must not perform that egress, and the
// operator's cache row for `openai-codex/gpt-6.1-terra` was materialized under
// this exact version, so this module supplies one fixed, validated pin before
// any SDK version read.
//
// This file intentionally imports nothing: the worker entry sets the pin
// before dynamically importing the SDK.

/** Env var read by `pi-catalog`'s `getCodexClientVersion()`. */
export const CODEX_CLIENT_VERSION_ENV = 'PI_AI_CODEX_CLIENT_VERSION';

/** Cache namespace / wire version proven for `openai-codex/gpt-6.1-terra`. */
export const CODEX_CLIENT_VERSION_PIN = '0.172.0';

const SEMVER = /^\d+\.\d+\.\d+$/;

export function isCodexClientVersion(value: unknown): value is string {
  return typeof value === 'string' && SEMVER.test(value);
}

/**
 * Applies the fixed pin before any version read. A caller-supplied or ambient
 * value must match exactly; silently running one process under two Codex
 * versions would key the model cache and the wire header differently.
 */
export function applyCodexClientVersionPin(
  requested?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (requested !== undefined && requested !== CODEX_CLIENT_VERSION_PIN) {
    throw new Error('OpenAI Codex client version is not the pinned version');
  }
  const ambient = env[CODEX_CLIENT_VERSION_ENV];
  if (
    ambient !== undefined &&
    ambient !== '' &&
    ambient !== CODEX_CLIENT_VERSION_PIN
  ) {
    throw new Error('OpenAI Codex client version is not the pinned version');
  }
  env[CODEX_CLIENT_VERSION_ENV] = CODEX_CLIENT_VERSION_PIN;
  return CODEX_CLIENT_VERSION_PIN;
}
