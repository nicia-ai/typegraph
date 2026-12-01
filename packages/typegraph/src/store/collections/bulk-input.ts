/**
 * The one read of a bulk write's input list.
 *
 * A bulk collection write reads its input list for several things: the
 * refusals it checks before its call, the rows it maps and writes, and the
 * count its transaction receipt records. Each of those reads the list again
 * if it is handed the caller's array, and a caller's array can change between
 * them: an accessor on an item (or on an index) that the mapping reads can
 * append to the list, and the receipt then counts an item the write never
 * wrote, or writes one it never counted.
 *
 * {@link captureBulkInput} reads the list once, at the call's start: its
 * length first, then each element by index, into a frozen copy. The write's
 * refusals, its rows and its receipt count are all taken from that copy.
 * The receipt's intent counters accept only a captured list
 * ({@link CapturedBulkInput}), so a bulk write cannot hand its count the
 * caller's array.
 */

declare const CAPTURED_BULK_INPUT: unique symbol;

/** A bulk write's input list as {@link captureBulkInput} read it, once. */
export type CapturedBulkInput<T> = readonly T[] &
  Readonly<{ [CAPTURED_BULK_INPUT]: true }>;

/**
 * `input` read once: its length, then each element by index up to that
 * length, into a frozen copy. Nothing the copy's elements do when read later
 * can change it.
 */
export function captureBulkInput<T>(input: readonly T[]): CapturedBulkInput<T> {
  const length = input.length;
  const captured: T[] = [];
  for (let index = 0; index < length; index += 1) {
    captured.push(input[index] as T);
  }
  // The brand marks a list this function read; nothing else can mint it.
  return Object.freeze(captured) as unknown as CapturedBulkInput<T>;
}
