import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Pustaka skill pemilik tidak boleh memengaruhi test (skill terpasang menahan tool mutasi).
    env: { DEVBRIDGE_SKILLS_DIR: path.join(tmpdir(), "devbridge-test-no-skills") },
  },
});
