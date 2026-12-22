const PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  // Google/Gemini API key (AIza + 35 char), GitHub tokens, OpenAI sk-, AWS access key id, Cloudflare cfat-
  /\b(?:AIza[0-9A-Za-z\-_]{35}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|ghs_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|cfat-[A-Za-z0-9_-]{16,})\b/g,
  /((?:api[_-]?key|access[_-]?token|secret|password|passwd|pwd|cf[_-]?api[_-]?token|cloudflare[_-]?token)\s*[:=]\s*)\S+/gi,
  // Nilai JSON untuk kunci sensitif: {"oauthClientSecret": "..."}
  /("[\w-]*(?:secret|token|password|api[_-]?key)[\w-]*"\s*:\s*")([^"]*)(")/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const p of PATTERNS) {
    out = out.replace(p, (...args) => {
      // args: [match, ...captureGroups, offset(number), input(string)]
      const caps = args.slice(1, -2);
      if (caps.length >= 3 && typeof caps[0] === "string" && typeof caps[2] === "string") {
        return `${caps[0]}[REDACTED]${caps[2]}`;
      }
      if (caps.length >= 1 && typeof caps[0] === "string") {
        return `${caps[0]}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}
