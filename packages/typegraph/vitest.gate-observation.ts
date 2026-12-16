import type { Plugin } from "vitest/config";

const GATE_MODULE = "/src/backend/transaction-gate.ts";
const TRUST_MODULE = "/src/backend/bundled-member-trust.ts";
const GATE_MARKER = /\/\* @testGateCall ([^,]+), ([^,]+), ([^*]+) \*\//g;
const TRUST_FUNCTIONS = [
  "isTrustedBundledMember",
  "recordBundledMemberFunction",
  "recordBundledMemberValue",
  "recordBundledBackendSnapshot",
] as const;
const TRUST_REGISTRIES = [
  { name: "BUNDLED_MEMBER_KEYS", field: "bundledMemberKeys" },
  { name: "BUNDLED_SAVEPOINT_CONTROLS", field: "bundledSavepointControls" },
  { name: "COMMAND_PORT_DELEGATES", field: "commandPortDelegates" },
] as const;

type MappedEdit = Readonly<{ start: number; end: number; replacement: string }>;
const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value: number): string {
  let remaining = value < 0 ? -value * 2 + 1 : value * 2;
  let encoded = "";
  do {
    const digit = remaining % 32;
    remaining = Math.floor(remaining / 32);
    encoded += BASE64.charAt(digit + (remaining > 0 ? 32 : 0));
  } while (remaining > 0);
  return encoded;
}

/** Preserve source positions across the import and observation calls. */
function applyMappedEdits(
  source: string,
  id: string,
  edits: readonly MappedEdit[],
) {
  const ordered = edits.toSorted((left, right) => left.start - right.start);
  const output: string[] = [];
  const lines: string[] = [];
  let segments: string[] = [];
  let originalOffset = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let generatedColumn = 0;
  let previousGeneratedColumn = 0;
  let previousOriginalLine = 0;
  let previousOriginalColumn = 0;
  let needsMapping = true;

  function mapCharacter(): void {
    segments.push(
      encodeVlq(generatedColumn - previousGeneratedColumn) +
        "A" +
        encodeVlq(originalLine - previousOriginalLine) +
        encodeVlq(originalColumn - previousOriginalColumn),
    );
    previousGeneratedColumn = generatedColumn;
    previousOriginalLine = originalLine;
    previousOriginalColumn = originalColumn;
    needsMapping = false;
  }

  function append(value: string, original: boolean): void {
    output.push(value);
    for (const character of value) {
      if (character === "\n") {
        lines.push(segments.join(","));
        segments = [];
        generatedColumn = 0;
        previousGeneratedColumn = 0;
        needsMapping = true;
        if (original) {
          originalLine += 1;
          originalColumn = 0;
        }
      } else {
        if (needsMapping) mapCharacter();
        generatedColumn += 1;
        if (original) originalColumn += 1;
      }
    }
  }

  for (const edit of ordered) {
    if (edit.start < originalOffset)
      throw new Error("Overlapping gate observation edits");
    append(source.slice(originalOffset, edit.start), true);
    append(edit.replacement, false);
    for (const character of source.slice(edit.start, edit.end)) {
      if (character === "\n") {
        originalLine += 1;
        originalColumn = 0;
      } else {
        originalColumn += 1;
      }
    }
    originalOffset = edit.end;
    needsMapping = true;
  }
  append(source.slice(originalOffset), true);
  lines.push(segments.join(","));
  return {
    code: output.join(""),
    map: {
      version: 3 as const,
      sources: [id],
      sourcesContent: [source],
      names: [],
      mappings: lines.join(";"),
    },
  };
}

/** Instruments source only in the dedicated Vitest project's Vite pipeline. */
export function gateObservationPlugin(): Plugin {
  return {
    name: "typegraph-test-gate-observation",
    enforce: "pre",
    transform(source, id) {
      const file = id.split("?")[0] ?? id;
      if (file.endsWith(GATE_MODULE)) {
        const markers = [...source.matchAll(GATE_MARKER)];
        if (markers.length !== 12) {
          throw new Error(
            `Expected twelve transaction gate observation sites; found ${markers.length}`,
          );
        }
        const edits: MappedEdit[] = [
          {
            start: 0,
            end: 0,
            replacement:
              'import { markGateObservationInstalled, observeGateCall } from "../../tests/helpers/gate-observation";\nmarkGateObservationInstalled("gate");\n',
          },
          ...markers.map((marker) => ({
            start: marker.index,
            end: marker.index + marker[0].length,
            replacement: `observeGateCall(${marker[1]}.raw, ${marker[2]}, ${marker[3]?.trim()});`,
          })),
        ];
        return applyMappedEdits(source, id, edits);
      }
      if (file.endsWith(TRUST_MODULE)) {
        const edits: MappedEdit[] = [
          {
            start: 0,
            end: 0,
            replacement:
              'import { markGateObservationInstalled, observeNamedTrustFunction, observeTrustRegistry } from "../../tests/helpers/gate-observation";\nmarkGateObservationInstalled("trust");\n',
          },
        ];
        for (const name of TRUST_FUNCTIONS) {
          const pattern = new RegExp(
            String.raw`(export function ${name}\([\s\S]*?\): (?:boolean|void) \{)`,
            "g",
          );
          const matches = [...source.matchAll(pattern)];
          const match = matches.at(0);
          if (matches.length !== 1 || match === undefined) {
            throw new Error(
              `Expected one ${name} definition; found ${matches.length}`,
            );
          }
          edits.push({
            start: match.index + match[0].length,
            end: match.index + match[0].length,
            replacement: `\n  observeNamedTrustFunction("${name}");`,
          });
        }
        for (const { name, field } of TRUST_REGISTRIES) {
          const pattern = new RegExp(
            String.raw`(const ${name} =\s*)(nativeTransactionRegistry\.${field});`,
            "g",
          );
          const matches = [...source.matchAll(pattern)];
          const match = matches.at(0);
          if (matches.length !== 1 || match === undefined) {
            throw new Error(
              `Expected one ${name} registry; found ${matches.length}`,
            );
          }
          const head = match[1] ?? "";
          const registry = match[2] ?? "";
          edits.push({
            start: match.index,
            end: match.index + match[0].length,
            replacement: `${head}observeTrustRegistry("${name}", ${registry});`,
          });
        }
        return applyMappedEdits(source, id, edits);
      }
      return;
    },
  };
}
