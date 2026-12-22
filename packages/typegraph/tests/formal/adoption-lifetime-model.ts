import { readFileSync } from "node:fs";
import path from "node:path";

const root = "AdoptionLifetime";
const specs = path.resolve(import.meta.dirname, "../../specs");
const modules = {
  AdoptionLifetime: readFileSync(
    path.join(specs, "AdoptionLifetime.tla"),
    "utf8",
  ),
};
const config = readFileSync(path.join(specs, "AdoptionLifetime.cfg"), "utf8");
export const adoptionLifetimeModel = { root, modules, config } as const;
