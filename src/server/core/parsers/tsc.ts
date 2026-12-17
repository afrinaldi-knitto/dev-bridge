const TSC = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.+)$/;

export interface Diagnostic {
  file: string;
  line: number;
  col: number;
  severity: string;
  code: string;
  message: string;
}

export function parseTsc(out: string): Diagnostic[] {
  return out.split("\n").flatMap((l) => {
    const m = TSC.exec(l.trim());
    return m ? [{ file: m[1]!, line: +m[2]!, col: +m[3]!, severity: m[4]!, code: m[5]!, message: m[6]! }] : [];
  });
}
