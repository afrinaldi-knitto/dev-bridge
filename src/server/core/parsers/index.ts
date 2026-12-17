import { parseTsc, type Diagnostic } from "./tsc.js";

export function parseDiagnostics(parser: string | undefined, output: string): Diagnostic[] {
  if (parser === "tsc") return parseTsc(output);
  return [];
}
export type { Diagnostic };
