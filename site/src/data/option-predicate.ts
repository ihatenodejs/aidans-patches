import type { OptionType } from './types';

export type OptionValue = string | number | boolean;

/**
 * The declared part of a patch that option predicates depend on. Deliberately
 * structural so the same evaluator powers build-time views and the interactive
 * simulation without shipping the full patch metadata.
 */
export interface PredicateOption {
  readonly key: string;
  readonly type: OptionType;
  readonly default: OptionValue;
  readonly values: readonly string[] | null;
}

export interface PredicatePatch {
  readonly name: string;
  readonly options: readonly PredicateOption[];
}

export interface OptionSelection {
  /** Patch name -> declared option values. Missing keys use declared defaults. */
  readonly patchOptions?: Readonly<
    Record<string, Readonly<Record<string, OptionValue>>>
  >;
}

const utf8Encoder = new TextEncoder();

function compareUtf8(a: string, b: string): number {
  const left = utf8Encoder.encode(a);
  const right = utf8Encoder.encode(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return left.length - right.length;
}

/**
 * Resolves a finding's declared option predicate against a patch's declared
 * options and the caller's selection.
 *
 * - `null` predicate means the compiled default: a match by definition.
 * - `null` patch means the reference could not be resolved: unknown, not absent.
 * - A predicate key the patch does not declare, an untyped value, or a value
 *   outside a declared enum is unknown rather than a measured mismatch.
 */
export function matchesOptionPredicate(
  predicate: Readonly<Record<string, OptionValue>> | null,
  patch: PredicatePatch | null,
  selection: OptionSelection,
): boolean | 'unknown' | null {
  if (predicate === null) return true;
  if (patch === null) return 'unknown';
  const overrides = selection.patchOptions?.[patch.name];
  let result: boolean | 'unknown' = true;
  for (const key of Object.keys(predicate).sort(compareUtf8)) {
    const declared = patch.options.find((option) => option.key === key);
    if (declared === undefined) return 'unknown';
    const expected = predicate[key]!;
    const selected =
      overrides !== undefined &&
      Object.prototype.hasOwnProperty.call(overrides, key)
        ? overrides[key]!
        : declared.default;
    const declaredValue =
      declared.type === 'boolean'
        ? typeof selected === 'boolean'
        : typeof selected === 'string';
    const expectedValue =
      declared.type === 'boolean'
        ? typeof expected === 'boolean'
        : typeof expected === 'string';
    // An undeclared value type or out-of-enum string is unknown, not a
    // measured mismatch.
    if (!declaredValue || !expectedValue) return 'unknown';
    if (
      typeof selected === 'string' &&
      declared.values !== null &&
      (!declared.values.includes(selected) ||
        typeof expected !== 'string' ||
        !declared.values.includes(expected))
    )
      return 'unknown';
    if (selected !== expected) result = false;
  }
  return result;
}
