/** The rows a PostgreSQL batch insert sends in its one JSON parameter. */
export function givenRows(
  params: readonly unknown[],
): readonly Record<string, unknown>[] {
  const rows = params.find(
    (parameter) => typeof parameter === "string" && parameter.startsWith("[{"),
  );
  return rows === undefined ?
      []
    : (JSON.parse(rows as string) as Record<string, unknown>[]);
}
