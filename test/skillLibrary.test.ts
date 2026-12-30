import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getSkill, listSkills, readSkillFile } from "../src/server/core/projectRules.js";
import { addSkill, setAssignment } from "../src/server/core/skillLibrary.js";

describe("pustaka skill", () => {
  it("pasang, baca file pendukung, lepas", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "skills-"));
    process.env.DEVBRIDGE_SKILLS_DIR = path.join(tmp, "lib");
    const src = path.join(tmp, "demo");
    await mkdir(path.join(src, "references"), { recursive: true });
    await writeFile(path.join(src, "SKILL.md"), "---\nname: demo\ndescription: >\n  baris satu\n  baris dua\n---\nisi");
    await writeFile(path.join(src, "references", "a.md"), "rujukan");
    await writeFile(path.join(tmp, "luar.txt"), "x");
    await addSkill(src);
    const names = async (id: string) => (await listSkills(tmp, id)).map((s) => s.name);
    expect(await names("p1")).not.toContain("demo");
    await setAssignment("demo", "p1", true);
    expect(await names("p2")).not.toContain("demo");
    const skill = await getSkill(tmp, "demo", "p1");
    expect(skill.description).toBe("baris satu baris dua");
    expect(skill.files).toContain("references/a.md");
    expect((await readSkillFile(tmp, "demo", "references/a.md", 0, "p1")).content).toBe("rujukan");
    await expect(readSkillFile(tmp, "demo", "../../luar.txt", 0, "p1")).rejects.toThrow();
    await setAssignment("demo", "p1", false);
    expect(await names("p1")).not.toContain("demo");
    await setAssignment("demo", "*", true);
    expect(await names("p2")).toContain("demo");
    delete process.env.DEVBRIDGE_SKILLS_DIR;
  });
});
