import type { DiffStats } from "./types.ts";

interface EditOp {
  type: "equal" | "add" | "del";
  line: string;
  oldLineNo: number | null;
  newLineNo: number | null;
}

export interface UnifiedDiffResult {
  diff: string;
  stats: DiffStats;
}

/**
 * Computes a clean git-style unified diff using trimmed LCS dynamic programming
 * with zero external dependencies.
 */
export function createUnifiedDiff(
  beforeText: string,
  afterText: string,
  filename = "service.py",
  contextLines = 3,
): UnifiedDiffResult {
  const oldLines = splitLines(beforeText);
  const newLines = splitLines(afterText);

  const ops = computeEditOps(oldLines, newLines);
  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.type === "add") additions += 1;
    else if (op.type === "del") deletions += 1;
  }

  if (additions === 0 && deletions === 0) {
    return {
      diff: `--- a/${filename}\n+++ b/${filename}\n(no changes)\n`,
      stats: { additions: 0, deletions: 0, hunks: 0 },
    };
  }

  const changedIndexes: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== "equal") changedIndexes.push(i);
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const output: string[] = [`--- a/${filename}`, `+++ b/${filename}`];

  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    const firstOld = slice.find((op) => op.oldLineNo !== null)?.oldLineNo ?? 1;
    const firstNew = slice.find((op) => op.newLineNo !== null)?.newLineNo ?? 1;
    const oldCount = slice.filter((op) => op.type !== "add").length;
    const newCount = slice.filter((op) => op.type !== "del").length;

    output.push(`@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
      output.push(`${prefix}${op.line}`);
    }
  }

  return {
    diff: `${output.join("\n")}\n`,
    stats: { additions, deletions, hunks: ranges.length },
  };
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length === 0) return [];
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function computeEditOps(oldLines: string[], newLines: string[]): EditOp[] {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const ops: EditOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", line: oldLines[i], oldLineNo: i + 1, newLineNo: i + 1 });
  }

  const midOld = oldLines.slice(prefix, oldEnd + 1);
  const midNew = newLines.slice(prefix, newEnd + 1);
  const m = midOld.length;
  const n = midNew.length;

  if (m * n > 2_000_000) {
    for (let i = 0; i < m; i += 1) {
      ops.push({ type: "del", line: midOld[i], oldLineNo: prefix + i + 1, newLineNo: null });
    }
    for (let j = 0; j < n; j += 1) {
      ops.push({ type: "add", line: midNew[j], oldLineNo: null, newLineNo: prefix + j + 1 });
    }
  } else {
    const dp = new Int32Array((m + 1) * (n + 1));
    const width = n + 1;

    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * width;
      const nextRow = (i + 1) * width;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: "equal",
          line: midOld[i],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({
          type: "del",
          line: midOld[i],
          oldLineNo: prefix + i + 1,
          newLineNo: null,
        });
        i += 1;
      } else {
        ops.push({
          type: "add",
          line: midNew[j],
          oldLineNo: null,
          newLineNo: prefix + j + 1,
        });
        j += 1;
      }
    }

    while (i < m) {
      ops.push({ type: "del", line: midOld[i], oldLineNo: prefix + i + 1, newLineNo: null });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: "add", line: midNew[j], oldLineNo: null, newLineNo: prefix + j + 1 });
      j += 1;
    }
  }

  for (let k = oldEnd + 1, l = newEnd + 1; k < oldLines.length && l < newLines.length; k += 1, l += 1) {
    ops.push({ type: "equal", line: oldLines[k], oldLineNo: k + 1, newLineNo: l + 1 });
  }

  return ops;
}
