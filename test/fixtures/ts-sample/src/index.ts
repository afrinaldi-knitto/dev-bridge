// Fixture dengan error disengaja untuk uji alur "perbaiki sampai hijau".
export function greet(name: string): string {
  return `Halo, ${name}!`;
}

// ERROR 1 (TS2322): string tidak bisa dimasukkan ke number
export const answer: number = "empat puluh dua";

// ERROR 2 (TS2345): greet menerima string, bukan number
export const message = greet(42);
