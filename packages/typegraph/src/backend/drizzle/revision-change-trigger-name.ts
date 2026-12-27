/** The row trigger that journals an entity's changes on its relation. */
export function revisionChangeTriggerName(
  entity: string,
  table: string,
): string {
  return `tg_rc_${entity}_${table.slice(0, 32)}`;
}
