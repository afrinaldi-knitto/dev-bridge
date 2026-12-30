import { addSkill, libraryDir, readAssignments, setAssignment } from "./core/skillLibrary.js";

// Hanya untuk pemilik mesin: sengaja tidak diekspos sebagai tool MCP.
const [cmd, arg, flag, id] = process.argv.slice(2);
const target = flag === "--global" ? "*" : flag === "--project" ? id : undefined;
if (cmd === "add" && arg) console.log("ditambahkan:", await addSkill(arg, flag === "--force"));
else if ((cmd === "attach" || cmd === "detach") && arg && target) {
  await setAssignment(arg, target, cmd === "attach");
  console.log(cmd, arg, target);
} else if (cmd === "list") console.log(libraryDir(), readAssignments());
else console.log("pakai: add <folder> [--force] | attach|detach <nama> --global|--project <id> | list");
