#!/usr/bin/env bun
// Standalone reviewer decision signer.
//
// Reads the unsigned `benchmark-review.json` written by `benchmark finalize`,
// completes it with the reviewer identity, signs the exact canonical-JSON
// manifest with an Ed25519 private key, and writes the attestation. The private
// key is read from the operator-supplied path and is never printed or stored
// in the output.
//
//   bun tools/insights-review/scripts/reviewer-attest.ts \
//     --review <benchmark-review.json> --key <private.pem> \
//     --reviewer-id <id> --out <reviewer-attestation.json>

import { createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256Hex } from '../src/paths';
import { canonicalJson } from '../src/publisher';
import {
  completeReviewerAttestationManifest,
  signReviewerAttestation,
  verifyReviewerAttestation,
} from '../src/reviewer-attestation';

function argumentValue(args: readonly string[], name: string): string {
  for (let index = 0; index < args.length; index++) {
    if (args[index] === name) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${name} requires a value`);
      }
      return value;
    }
  }
  throw new Error(`${name} is required`);
}

function main(args: readonly string[]): void {
  const reviewPath = argumentValue(args, '--review');
  const keyPath = argumentValue(args, '--key');
  const reviewerId = argumentValue(args, '--reviewer-id');
  const outPath = argumentValue(args, '--out');

  const privateKeyPem = readFileSync(resolve(keyPath), 'utf8');
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('--key must be an Ed25519 private key');
  }
  const publicKeyPem = createPublicKey(privateKey)
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const publicKeySha256 = sha256Hex(publicKeyPem);

  let review: unknown;
  try {
    review = JSON.parse(readFileSync(resolve(reviewPath), 'utf8'));
  } catch (error) {
    throw new Error(
      `--review cannot be read as JSON: ${(error as Error).message}`,
    );
  }
  const manifest = completeReviewerAttestationManifest(review, {
    reviewerId,
    reviewerPublicKeySha256: publicKeySha256,
    signedAtIso: new Date().toISOString(),
  });
  const attestation = signReviewerAttestation(manifest, privateKeyPem);
  const verification = verifyReviewerAttestation(attestation, publicKeyPem);
  if (!verification.ok) {
    throw new Error(
      `self-verification failed: ${verification.reasons.join('; ')}`,
    );
  }
  const bytes = canonicalJson(attestation);
  writeFileSync(resolve(outPath), bytes, { mode: 0o600 });
  // writeFileSync applies mode only on creation; enforce it on overwrite.
  chmodSync(resolve(outPath), 0o600);
  console.log(
    JSON.stringify(
      {
        reviewerId,
        publicKeySha256,
        attestationSha256: sha256Hex(bytes),
        out: resolve(outPath),
      },
      null,
      2,
    ),
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`reviewer-attest: ${(error as Error).message}`);
  process.exit(1);
}
