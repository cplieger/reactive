const WATCHED = [
  "tabindex",
  "role",
  "hidden",
  "inert",
  "aria-busy",
  "aria-current",
  "aria-disabled",
  "aria-expanded",
  "aria-hidden",
  "aria-label",
  "aria-pressed",
  "aria-selected",
];

/** Each tab order, role, `hidden`, `inert` or `aria-*` attribute record a
 *  `MutationObserver` on `root` queues while `run` runs, as
 *  `<tag> <name>: <old value>`, in order. */
export async function attributeWrites(root: Node, run: () => unknown): Promise<string[]> {
  const records: MutationRecord[] = [];
  const watch = new MutationObserver((taken) => records.push(...taken));
  watch.observe(root, { subtree: true, attributeFilter: WATCHED, attributeOldValue: true });
  try {
    await run();
  } finally {
    records.push(...watch.takeRecords());
    watch.disconnect();
  }
  return records.map(
    (r) =>
      `${(r.target as Element).localName} ${r.attributeName ?? ""}: ${JSON.stringify(r.oldValue)}`,
  );
}
