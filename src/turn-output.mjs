export const MAX_MODEL_RESPONSE_CHARS = 16_000;
const HEAD_CHARS = 10_000;
const TAIL_CHARS = 5_000;
export const DEFAULT_PAGE_CHARS = HEAD_CHARS + TAIL_CHARS;

export function createTurnOutputCollector() {
  return { messages: new Map(), anonymousCount: 0 };
}

export function recordAgentMessageItem(collector, item) {
  if (item?.type !== "agentMessage") return false;
  // Numeric positions cannot collide with protocol string IDs.
  const key = item.id == null || item.id === "" ? collector.anonymousCount++ : String(item.id);
  if (typeof item.text !== "string" || !item.text.trim()) return false;
  const phase = item.phase ?? collector.messages.get(key)?.phase;
  collector.messages.set(key, { phase, text: item.text });
  return true;
}

export function finalizeTurnOutput(collector, items = [], streamText = "") {
  // Replay anonymous items from position zero, just like the live event sequence.
  if (Array.isArray(items) && items.length) {
    const replay = { messages: collector.messages, anonymousCount: 0 };
    for (const item of items) recordAgentMessageItem(replay, item);
  }

  const groups = { final_answer: [], unphased: [], partial: [] };
  for (const { phase, text } of collector.messages.values()) {
    if (phase === "final_answer") groups.final_answer.push(text);
    else if (phase == null) groups.unphased.push(text);
    else if (phase === "commentary" || phase === "partial_answer") groups.partial.push(text);
  }
  for (const [responseKind, texts] of Object.entries(groups)) {
    if (texts.length) return { text: texts.join("\n\n"), responseKind };
  }
  return { text: streamText, responseKind: streamText ? "partial" : "empty" };
}

function splitsPair(text, index) {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
}

export function sliceResponseText(text, end) {
  return text.slice(0, splitsPair(text, end) ? end - 1 : end);
}

export function sliceTailSurrogateSafe(text, maxChars) {
  if (text.length <= maxChars) return text;
  const start = text.length - maxChars;
  return text.slice(splitsPair(text, start) ? start + 1 : start);
}

export function formatModelResponseSlice(text, { offset, limit, tail = false } = {}) {
  const storedLength = text.length;
  const paged = tail || offset !== undefined || limit !== undefined;
  if (!paged && storedLength > MAX_MODEL_RESPONSE_CHARS) {
    const head = sliceResponseText(text, HEAD_CHARS);
    const end = sliceTailSurrogateSafe(text, TAIL_CHARS);
    const returnedLength = head.length + end.length;
    const omittedChars = storedLength - returnedLength;
    return {
      text: `${head}\n\n…（中间省略 ${omittedChars} 个字符）…\n\n${end}`,
      storedLength, offset: 0, returnedLength, truncated: true, nextOffset: HEAD_CHARS, omittedChars, paged,
    };
  }

  const size = paged
    ? Math.max(100, Math.min(MAX_MODEL_RESPONSE_CHARS, limit ?? DEFAULT_PAGE_CHARS))
    : MAX_MODEL_RESPONSE_CHARS;
  let start = tail ? Math.max(0, storedLength - size) : Math.min(storedLength, Math.max(0, offset ?? 0));
  // A forward read includes the whole character at the cursor. A tail read stays within budget.
  if (splitsPair(text, start)) start += tail ? 1 : -1;
  let end = Math.min(start + size, storedLength);
  if (splitsPair(text, end)) end--;
  return {
    text: text.slice(start, end), storedLength, offset: start, returnedLength: end - start,
    truncated: start > 0 || end < storedLength, nextOffset: end < storedLength ? end : null, paged,
  };
}
