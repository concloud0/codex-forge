import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";

// Compile in memory so the test also runs on Node 20.
const source = await readFile(new URL("../src/ui/dropdown.ts", import.meta.url), "utf8");
const { code } = await transform(source, {
  sourcefile: "codex-forge/src/ui/dropdown.ts", loader: "ts", format: "esm",
});
const { nextDropdownIndex } = await import("data:text/javascript," + encodeURIComponent(code));

test("dropdown keyboard navigation skips disabled entries and wraps", () => {
  const options = [{ disabled: true }, {}, { disabled: true }, {}, {}];
  assert.equal(nextDropdownIndex(1, "ArrowDown", options), 3);
  assert.equal(nextDropdownIndex(3, "ArrowDown", options), 4);
  assert.equal(nextDropdownIndex(4, "ArrowDown", options), 1);
  assert.equal(nextDropdownIndex(1, "ArrowUp", options), 4);
  assert.equal(nextDropdownIndex(4, "ArrowUp", options), 3);
});

test("Home and End select first and last enabled options", () => {
  const options = [{ disabled: true }, {}, { disabled: true }, {}];
  assert.equal(nextDropdownIndex(3, "Home", options), 1);
  assert.equal(nextDropdownIndex(1, "End", options), 3);
});

test("empty and all-disabled options return -1", () => {
  assert.equal(nextDropdownIndex(-1, "ArrowDown", []), -1);
  assert.equal(nextDropdownIndex(0, "Home", [{ disabled: true }, { disabled: true }]), -1);
});

test("unknown keys preserve the current index", () => {
  assert.equal(nextDropdownIndex(2, "PageDown", [{}, {}, {}]), 2);
});
