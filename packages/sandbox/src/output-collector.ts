/**
 * Trim any incomplete trailing multi-byte UTF-8 sequence when truncating a buffer.
 */
export function sliceValidUtf8Prefix(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) {
    return buf;
  }

  let end = maxBytes;
  // Walk back at most 3 continuation bytes (10xxxxxx) to find the start of the last character.
  let i = end - 1;
  while (i >= 0 && i >= end - 4 && (buf[i] & 0b1100_0000) === 0b1000_0000) {
    i -= 1;
  }

  if (i >= 0 && (buf[i] & 0b1000_0000) !== 0) {
    const lead = buf[i];
    let expectedLen = 1;
    if ((lead & 0b1110_0000) === 0b1100_0000) expectedLen = 2;
    else if ((lead & 0b1111_0000) === 0b1110_0000) expectedLen = 3;
    else if ((lead & 0b1111_1000) === 0b1111_0000) expectedLen = 4;

    if (i + expectedLen > end) {
      end = i;
    }
  }

  return buf.subarray(0, end);
}

/**
 * Collects combined stdout and stderr up to maxOutputBytes without splitting UTF-8 characters.
 */
export class OutputCollector {
  private readonly stdoutChunks: Buffer[] = [];
  private readonly stderrChunks: Buffer[] = [];
  private totalBytes = 0;
  private truncated = false;

  constructor(
    private readonly maxOutputBytes: number,
    private readonly onTruncated: () => void,
  ) {}

  appendStdout(chunk: Buffer): void {
    this.append(this.stdoutChunks, chunk);
  }

  appendStderr(chunk: Buffer): void {
    this.append(this.stderrChunks, chunk);
  }

  private append(target: Buffer[], chunk: Buffer): void {
    if (this.truncated || chunk.length === 0) {
      return;
    }

    const remaining = this.maxOutputBytes - this.totalBytes;
    if (chunk.length <= remaining) {
      target.push(chunk);
      this.totalBytes += chunk.length;
      return;
    }

    if (remaining > 0) {
      const sliced = sliceValidUtf8Prefix(chunk, remaining);
      if (sliced.length > 0) {
        target.push(sliced);
        this.totalBytes += sliced.length;
      }
    }

    this.truncated = true;
    this.onTruncated();
  }

  get outputTruncated(): boolean {
    return this.truncated;
  }

  get stdout(): string {
    return Buffer.concat(this.stdoutChunks).toString('utf8');
  }

  get stderr(): string {
    return Buffer.concat(this.stderrChunks).toString('utf8');
  }
}
