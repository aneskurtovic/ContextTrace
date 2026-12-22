import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";

const counted = (count: number, what: string) => `${count} line${count === 1 ? "" : "s"} ${what}`;

/** "2 lines added, 1 line removed", from the same comparison the diff draws. */
export function describeChange(before: string, after: string): string {
  if (before === after) return "No changes";
  const a = Text.of(before.split("\n"));
  const b = Text.of(after.split("\n"));
  const lines = (doc: Text, from: number, to: number) =>
    (to <= from ? 0 : doc.lineAt(Math.min(to - 1, doc.length)).number - doc.lineAt(from).number + 1);
  let added = 0;
  let removed = 0;
  for (const chunk of Chunk.build(a, b)) {
    removed += before ? lines(a, chunk.fromA, chunk.toA) : 0;
    added += after ? lines(b, chunk.fromB, chunk.toB) : 0;
  }
  return [added && counted(added, "added"), removed && counted(removed, "removed")].filter(Boolean).join(", ") || "Whitespace changed";
}
