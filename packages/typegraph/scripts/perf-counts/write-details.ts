import fs from "node:fs";

import { serializePrettierJson } from "../../tests/guards/prettier-json";

export function writePerfDetails(
  measurements: Readonly<Record<string, unknown>>,
  detailPath: string,
): void {
  fs.writeFileSync(detailPath, serializePrettierJson(measurements), "utf8");
}
