// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
export type EditOperation = {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
};

export function applyTextEdits(
  original: string,
  edits: readonly EditOperation[],
) {
  let content = original;
  let replacements = 0;
  for (const edit of edits) {
    const { old_string: oldText, new_string: newText, replace_all: all } = edit;
    if (!oldText) return { error: "old_string cannot be empty" };
    if (oldText === newText)
      return { error: "old_string and new_string are identical" };
    const first = content.indexOf(oldText);
    if (first < 0)
      return {
        error: `old_string not found: ${JSON.stringify(oldText.slice(0, 80))}`,
      };
    if (all) {
      const parts = content.split(oldText);
      replacements += parts.length - 1;
      content = parts.join(newText);
    } else {
      if (content.indexOf(oldText, first + 1) >= 0) {
        return {
          error:
            "old_string is not unique. Provide more surrounding context, or set replace_all=true.",
        };
      }
      content =
        content.slice(0, first) +
        newText +
        content.slice(first + oldText.length);
      replacements++;
    }
  }
  return { content, replacements };
}

export type ReadCacheEntry = { size: number; hash: number; complete: boolean };
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function describeRead(
  content: string,
  complete: boolean,
): ReadCacheEntry {
  let hash = 5381;
  for (let i = 0; i < content.length; i++)
    hash = ((hash << 5) + hash + content.charCodeAt(i)) | 0;
  return {
    hash: hash >>> 0,
    size: encoder.encode(content).byteLength,
    complete,
  };
}

export function clipUtf8(content: string, bytes: number): string {
  const encoded = encoder.encode(content);
  if (encoded.length <= bytes) return content;
  let end = bytes;
  while ((encoded[end] & 0xc0) === 0x80) end--;
  return decoder.decode(encoded.subarray(0, end));
}

export function readWindow(content: string, offset?: number, limit?: number) {
  const lines = content.split("\n");
  const start = Math.min(offset ?? 0, lines.length);
  const end = Math.min(start + (limit ?? 2000), lines.length);
  const selected = lines.slice(start, end).join("\n");
  const clipped = clipUtf8(selected, 25 * 1024);
  const endLine = start + (end === start ? 0 : clipped.split("\n").length);
  return {
    content: clipped,
    total_lines: lines.length,
    start_line: start,
    end_line: endLine,
    truncated: end < lines.length || clipped !== selected,
    complete:
      offset === undefined &&
      limit === undefined &&
      end === lines.length &&
      clipped === selected,
  };
}
