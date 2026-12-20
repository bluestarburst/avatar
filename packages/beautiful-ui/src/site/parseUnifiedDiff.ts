import type { DiffRow } from "../primitives/CodeBlock.js";

export type ParsedDiffFile = { filename: string; rows: DiffRow[] };

/** Convert an agent-authored unified diff to inert rows for Beautiful UI. */
export function parseUnifiedDiff(input: string): ParsedDiffFile[] | null {
  const files: ParsedDiffFile[] = [];
  let file: ParsedDiffFile | undefined;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  let rowCount = 0;

  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const gitHeader = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (gitHeader) {
      file = { filename: safeLabel(gitHeader[2]), rows: [] };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const label = line.slice(4).replace(/^b\//, "");
      if (!file) {
        file = { filename: safeLabel(label), rows: [] };
        files.push(file);
      } else {
        file.filename = safeLabel(label);
      }
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      if (!file) {
        file = { filename: "Diff", rows: [] };
        files.push(file);
      }
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      if (!Number.isSafeInteger(oldLine) || !Number.isSafeInteger(newLine)) return null;
      inHunk = true;
      continue;
    }
    if (!inHunk || !file || line.startsWith("\\ No newline at end of file")) continue;
    const marker = line[0];
    if (marker !== " " && marker !== "+" && marker !== "-") {
      // A malformed hunk must stay plain text rather than show a misleading diff.
      return null;
    }
    if (++rowCount > 400) return null;
    file.rows.push({
      old: marker === "+" ? null : oldLine,
      cur: marker === "-" ? null : newLine,
      type: marker === "+" ? "add" : marker === "-" ? "del" : "ctx",
      pieces: [{ text: line.slice(1) }],
    });
    if (marker !== "+") oldLine += 1;
    if (marker !== "-") newLine += 1;
  }
  const visible = files.filter((candidate) => candidate.rows.length > 0);
  return visible.length > 0 ? visible : null;
}

function safeLabel(label: string | undefined): string {
  if (!label || label === "/dev/null") return "Diff";
  return label.slice(0, 200);
}
