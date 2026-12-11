export interface InlineDiffSegment {
  text: string;
  changed: boolean;
}

/**
 * Computes inline word/character-level diff segments between a removed and added line.
 * Handles Unicode, whitespace, insertions, and deletions without modifying source contents.
 */
export function computeInlineLineDiff(
  oldLine: string,
  newLine: string
): { oldSegments: InlineDiffSegment[]; newSegments: InlineDiffSegment[] } {
  const oldChars = Array.from(oldLine);
  const newChars = Array.from(newLine);
  let prefix = 0;
  while (prefix < oldChars.length && prefix < newChars.length && oldChars[prefix] === newChars[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldChars.length - prefix &&
    suffix < newChars.length - prefix &&
    oldChars[oldChars.length - 1 - suffix] === newChars[newChars.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const build = (chars: string[]): InlineDiffSegment[] => {
    const segs: InlineDiffSegment[] = [];
    if (prefix > 0) segs.push({ text: chars.slice(0, prefix).join(''), changed: false });
    const midEnd = chars.length - suffix;
    if (midEnd > prefix) segs.push({ text: chars.slice(prefix, midEnd).join(''), changed: true });
    if (suffix > 0) segs.push({ text: chars.slice(midEnd).join(''), changed: false });
    return segs;
  };

  return { oldSegments: build(oldChars), newSegments: build(newChars) };
}

/**
 * Validates that a Markdown link URL uses a safe protocol (blocks javascript:, data:, file://).
 */
export function isSafeLinkUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}
