import { escapeHtml } from "./html.ts";

export const LIVE_DIFF_HEADER = "[当前工作区实时 Diff]";
export const DIFF_TRUNCATION_PREFIX = "... [diff 已截断";

const FILE_HEADER = /^(?:index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |(?:rename|copy) (?:from|to) |(?:dis)?similarity index |Binary files |GIT binary patch$)/;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const STAT_LINE = /^(.*\|[ \t]+\d+[ \t]+)([+-]+)([ \t]*)$/;

export function renderDiff(text: string): string {
  const lines = text.split(/\r?\n/);
  const files: Array<{ index: number; path: string }> = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("diff --git ")) continue;
    const path = fileLabel(line.slice("diff --git ".length));
    if (!path) return renderLines(lines, true);
    files.push({ index, path });
  }
  // Preserve stat bars and the original line-by-line rendering for fragments.
  if (files.length < 2) return renderLines(lines, !!files.length || lines.some(line => line.startsWith("@@ ")));

  const end = lines.findIndex(line => line.startsWith(DIFF_TRUNCATION_PREFIX));
  const limit = end > files.at(-1)!.index ? end : lines.length;
  const parts = [renderLines(lines.slice(0, files[0].index), true)];
  for (const [i, file] of files.entries()) {
    const counts = { added: 0, removed: 0 };
    const body = renderLines(lines.slice(file.index + 1, files[i + 1]?.index ?? limit), true, counts);
    const summary = `<summary title="${escapeHtml(lines[file.index])}">${escapeHtml(file.path)}` +
      `<span class="diff-counts"><span class="diff-stat-add">+${counts.added}</span> / ` +
      `<span class="diff-stat-del">-${counts.removed}</span></span></summary>`;
    parts.push(`<details open class="diff-file">${summary}${body}</details>`);
  }
  // The truncation marker stays visible even when the last file is collapsed.
  parts.push(renderLines(lines.slice(limit), true));
  return parts.join("");
}

function fileLabel(pair: string): string | undefined {
  // Git can leave spaces unquoted, including a literal " b/" inside a filename.
  // Prefer equal halves for ordinary edits and retain both paths for renames.
  const half = (pair.length - 1) / 2;
  if (Number.isInteger(half) && pair.startsWith("a/") && pair.startsWith(" b/", half) &&
      pair.slice(2, half) === pair.slice(half + 3)) return pair.slice(2, half);
  const paths = /^(?:"a\/((?:[^"\\]|\\.)+)"|a\/(.+?)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/(.+))$/.exec(pair);
  if (!paths) return;
  const from = paths[1] ?? paths[2];
  const to = paths[3] ?? paths[4];
  return from === to ? to : `${from} → ${to}`;
}

function renderLines(lines: string[], isUnified: boolean, counts?: { added: number; removed: number }): string {
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  return lines.map((line) => {
    let style = "diff-ctx";
    let content = escapeHtml(line);
    if (line === LIVE_DIFF_HEADER || line.startsWith(DIFF_TRUNCATION_PREFIX) ||
        line === "\\ No newline at end of file") {
      style = "diff-meta";
    } else if (isUnified) {
      if (line.startsWith("diff --git ")) {
        inHunk = false;
        style = "diff-file";
      } else if (line.startsWith("@@ ")) {
        const hunk = HUNK_HEADER.exec(line);
        // Keep coloring unrecognized hunks until the next hunk or git file header.
        oldRemaining = hunk ? Number(hunk[1] ?? 1) : Infinity;
        newRemaining = hunk ? Number(hunk[2] ?? 1) : Infinity;
        inHunk = oldRemaining > 0 || newRemaining > 0;
        style = "diff-hunk";
      } else if (inHunk) {
        if (line.startsWith("+")) {
          style = "diff-add";
          newRemaining = Math.max(0, newRemaining - 1);
        } else if (line.startsWith("-")) {
          style = "diff-del";
          oldRemaining = Math.max(0, oldRemaining - 1);
        } else if (line === "" || line.startsWith(" ")) {
          oldRemaining = Math.max(0, oldRemaining - 1);
          newRemaining = Math.max(0, newRemaining - 1);
        }
        inHunk = oldRemaining > 0 || newRemaining > 0;
      } else if (FILE_HEADER.test(line)) {
        style = "diff-header";
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        style = "diff-add";
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        style = "diff-del";
      }
    } else {
      const stat = STAT_LINE.exec(line);
      if (stat) {
        const [, label, bars, trailingSpace] = stat;
        content = escapeHtml(label) + bars.replace(/\++|-+/g, (bar) =>
          `<span class="diff-stat-${bar[0] === "+" ? "add" : "del"}">${bar}</span>`) + trailingSpace;
      }
    }
    // Count with the same hunk state as the highlighter. A changed source line
    // may itself begin with +++ or --- and must not be mistaken for a header.
    if (counts && style === "diff-add") counts.added++;
    if (counts && style === "diff-del") counts.removed++;
    return `<div class="diff-line ${style}">${content}</div>`;
  }).join("");
}

export function fileStatusClass(status: string): string {
  if (/[RC]/.test(status)) return "file-renamed";
  if (status.includes("D")) return "file-deleted";
  if (status === "??" || status.includes("A")) return "file-added";
  return "";
}
