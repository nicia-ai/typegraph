import { chooseRelationNames } from "../../../utils/relation-names";
import { configuredRelationNames, type Tables } from "./shared";

/** {@link chooseRelationNames} for a statement over `tables`. */
export function statementRelationNames<const Name extends string>(
  tables: Tables,
  preferred: readonly Name[],
): Readonly<Record<Name, string>> {
  return chooseRelationNames(configuredRelationNames(tables), preferred);
}
