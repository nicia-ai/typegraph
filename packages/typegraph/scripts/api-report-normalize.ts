const ZOD_ENUM_LISTING = /\bz\.ZodEnum<\{\n([\s\S]*?)^([ \t]*)\}>/gm;
const MEMBER_LINE =
  /^[ \t]*([A-Za-z_$][\w$]*|"(?:\\.|[^"\\])*"): "((?:\\.|[^"\\])*)";$/;

function selfMappedMemberKey(line: string): string | undefined {
  const match = MEMBER_LINE.exec(line);
  if (match === null) return undefined;
  const key = match[1];
  const value = match[2];
  if (key === undefined || value === undefined) return undefined;
  const unquotedKey = key.startsWith('"') ? key.slice(1, -1) : key;
  return unquotedKey === value ? unquotedKey : undefined;
}

/** Sort only self-mapped ZodEnum object members in an API Extractor report. */
export function normalizeZodEnumMemberOrder(source: string): string {
  return source.replaceAll(
    ZOD_ENUM_LISTING,
    (listing, memberBody: string, closingIndent: string) => {
      const lines = memberBody.slice(0, -1).split("\n");
      const members = lines.flatMap((line) => {
        const key = selfMappedMemberKey(line);
        return key === undefined ? [] : [{ key, line }];
      });
      if (members.length !== lines.length) return listing;
      const sorted = members.toSorted((left, right) =>
        left.key < right.key ? -1
        : left.key > right.key ? 1
        : 0,
      );
      return `z.ZodEnum<{\n${sorted.map((member) => member.line).join("\n")}\n${closingIndent}}>`;
    },
  );
}
