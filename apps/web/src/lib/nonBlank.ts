/** Строки списка без пустых: пустой пункт `<li>` на экране выглядит как сломанная вёрстка. */
export function nonBlank(items: readonly (string | null | undefined)[] | null | undefined): string[] {
  return (items ?? []).filter((e): e is string => typeof e === "string" && e.trim() !== "");
}
