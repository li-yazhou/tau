export interface SSEEvent {
  event?: string;
  data: string;
}

/**
 * Parses a standard text/event-stream ReadableStream into SSE events.
 * Handles arbitrary UTF-8 chunk boundaries, CRLF/LF newlines, and AbortSignal.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SSEEvent, void, void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  let completedNormally = false;
  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }

      const { done, value } = await reader.read();
      if (done) {
        completedNormally = true;
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      // Normalize CRLF to LF for uniform event splitting
      buffer = buffer.replace(/\r\n/g, "\n");

      let sepIndex = buffer.indexOf("\n\n");
      while (sepIndex !== -1) {
        const rawBlock = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);

        const parsed = parseSSEBlock(rawBlock);
        if (parsed !== null) {
          yield parsed;
        }
        sepIndex = buffer.indexOf("\n\n");
      }
    }

    // Flush any remaining decoder bytes + trailing event without final blank line
    buffer += decoder.decode();
    const trailing = parseSSEBlock(buffer.replace(/\r\n/g, "\n"));
    if (trailing !== null) {
      yield trailing;
    }
  } finally {
    if (!completedNormally) {
      void reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

function parseSSEBlock(block: string): SSEEvent | null {
  const trimmed = block.trim();
  if (!trimmed) {
    return null;
  }

  let eventName: string | undefined;
  const dataLines: string[] = [];

  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  const result: SSEEvent = { data: dataLines.join("\n") };
  if (eventName !== undefined) {
    result.event = eventName;
  }
  return result;
}
