/**
 * `values` as the text of one PostgreSQL array, for a parameter cast to
 * `text[]`. A statement then has one text for any number of values, and every
 * driver binds it the same way.
 */
export function postgresTextArray(values: readonly string[]): string {
  const elements = values.map((value) => {
    const escaped =
      /["\\]/u.test(value) ?
        value.replaceAll(/["\\]/gu, String.raw`\$&`)
      : value;
    return `"${escaped}"`;
  });
  return `{${elements.join(",")}}`;
}
