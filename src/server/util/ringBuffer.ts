export class RingBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  constructor(private maxBytes = 1_048_576) {}
  push(s: string) {
    this.chunks.push(s);
    this.bytes += Buffer.byteLength(s);
    while (this.bytes > this.maxBytes && this.chunks.length > 1) {
      const c = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(c);
    }
  }
  text() {
    return this.chunks.join("");
  }
  clear() {
    this.chunks = [];
    this.bytes = 0;
  }
}
