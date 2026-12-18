export class RingBuffer {
  private chunks: string[] = [];
  private bytes = 0;
  /** Total karakter yang sudah dibuang dari awal karena melebihi batas (untuk koreksi offset `since`). */
  droppedChars = 0;
  constructor(private maxBytes = 1_048_576) {}
  push(s: string) {
    this.chunks.push(s);
    this.bytes += Buffer.byteLength(s);
    while (this.bytes > this.maxBytes && this.chunks.length > 1) {
      const c = this.chunks.shift()!;
      this.bytes -= Buffer.byteLength(c);
      this.droppedChars += c.length;
    }
  }
  text() {
    return this.chunks.join("");
  }
  clear() {
    this.chunks = [];
    this.bytes = 0;
    this.droppedChars = 0;
  }
}
