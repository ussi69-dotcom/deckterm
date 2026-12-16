// Terminal output from bytes to text (audit 2026-12-11: characters split
// across output chunks became replacement characters).
//
// A program's output reaches the server as bytes, in reads of whatever size
// the terminal hands over. A character of two to four bytes (Czech letters,
// box drawing, symbols, emoji) can end one read and begin the next: the
// program wrote it in two pieces, or a read stopped inside it. Decoding every
// read on its own turned both halves into U+FFFD, so the page showed "�" now
// and then. The same happened where a reader cuts a log by a byte count.
//
// Two tools, one per kind of source:
// - a live stream (a terminal's output): one decoder per stream that keeps the
//   unfinished tail of the last character (at most 3 bytes) until the next
//   read, and is flushed when the stream ends;
// - a log read by offset (a tmux pipe log): the read stops before an
//   unfinished character, which stays in the file for the next read.
//
// Nothing else changes: a read that ends on a character boundary decodes
// exactly as before, and invalid bytes (programs print binary) still become
// U+FFFD, the same number of them as when the whole stream is decoded at once.

/** A decoder for one output stream; make a new one where a stream starts. */
export type TerminalOutputDecoder = {
  /** The text of one read; an unfinished last character waits for the next. */
  decode(data: string | Uint8Array): string;
  /**
   * The stream has ended: what was held back, decoded as it is (an
   * unfinished character becomes U+FFFD, as it did before). Usually "".
   */
  flush(): string;
};

export function createTerminalOutputDecoder(): TerminalOutputDecoder {
  // The WHATWG decoder in streaming mode holds back only an unfinished
  // sequence, so it never delays or reorders anything but those few bytes.
  // ignoreBOM: a U+FEFF the program printed is output like any other
  // character; the default decoder would drop one at the start of a stream.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return {
    decode: (data) =>
      typeof data === "string" ? data : decoder.decode(data, { stream: true }),
    flush: () => decoder.decode(),
  };
}

/** How many bytes a UTF-8 sequence starting with this byte has (1 when it
 *  is not the lead byte of a well-formed sequence). */
function sequenceLength(byte: number): number {
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return 1;
}

/**
 * The length of the longest start of `bytes` that does not end inside a
 * character: `bytes.length`, or up to 3 less when the last character is
 * unfinished. Looks at the last 3 bytes only. Cutting there is safe: the
 * cut is before a lead byte, where decoding the two parts one after the
 * other gives the same text as decoding them together.
 */
export function completeUtf8Length(bytes: Uint8Array): number {
  const n = bytes.length;
  for (let back = 1; back <= 3 && back <= n; back++) {
    const byte = bytes[n - back]!;
    // A continuation byte (10xxxxxx): the sequence started further back.
    if ((byte & 0xc0) === 0x80) continue;
    return back < sequenceLength(byte) ? n - back : n;
  }
  return n;
}

/**
 * Where text starts in bytes read from an arbitrary byte offset: past the
 * continuation bytes (at most 3) of a character that began before it. Those
 * are the end of a character the reader skipped, not output of their own.
 */
export function utf8TextStart(bytes: Uint8Array): number {
  let start = 0;
  while (start < 3 && start < bytes.length && (bytes[start]! & 0xc0) === 0x80) {
    start++;
  }
  return start;
}

// ignoreBOM: every read decodes on its own, and the default decoder drops a
// U+FEFF at the start of each one, so whether the character survived would
// depend on where a read happened to begin (review of the night's work,
// finding 8). The brokered reader's Buffer.toString kept it before.
const logTextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The text of bytes a reader took from a log at its offset, and how far the
 * offset moves (`consumed`): up to the last complete character, so an
 * unfinished one stays in the log for the next read. `fromArbitraryOffset`:
 * the read began at an offset counted in bytes (a reader that skipped
 * output), so the end of a character that began before it is not text.
 */
export function decodeLogBytes(
  bytes: Uint8Array,
  { fromArbitraryOffset = false }: { fromArbitraryOffset?: boolean } = {},
): { text: string; consumed: number } {
  const end = completeUtf8Length(bytes);
  const start = fromArbitraryOffset ? Math.min(utf8TextStart(bytes), end) : 0;
  return { text: logTextDecoder.decode(bytes.subarray(start, end)), consumed: end };
}

/**
 * Where a reader that starts at the end of a log begins: the log's size, or
 * the start of its last character when the writer has written only part of
 * it so far, so the first read takes that character whole.
 */
export async function logTextEndOffset(path: string, size: number): Promise<number> {
  if (size <= 0) return 0;
  const from = Math.max(0, size - 3);
  let tail: Uint8Array;
  try {
    tail = await Bun.file(path).slice(from, size).bytes();
  } catch {
    // The size is known but its last bytes could not be read: start at the
    // size, as the reader did before it looked at characters. The caller's
    // fallback is offset 0, which would read the whole log again (its old
    // markers, titles and notices) on the next read that works.
    return size;
  }
  return from + completeUtf8Length(tail);
}
