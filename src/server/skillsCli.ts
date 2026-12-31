import { addSkill, libraryDir, readAssignments, setAssignment } from "./core/skillLibrary.js";
import { addRole, readRoleAssignments, rolesDir, setRoleAssignment } from "./core/roleLibrary.js";

// Hanya untuk pemilik mesin: sengaja tidak diekspos sebagai tool MCP.
const [cmd, arg, flag, id] = process.argv.slice(2);
const target = flag === "--global" ? "*" : flag === "--project" ? id : undefined;
if (cmd === "add" && arg) console.log("ditambahkan:", await addSkill(arg, flag === "--force"));
else if ((cmd === "attach" || cmd === "detach") && arg && target) {
  await setAssignment(arg, target, cmd === "attach");
  console.log(cmd, arg, target);
} else if (cmd === "list") console.log(libraryDir(), readAssignments());
else if (cmd === "role-add" && arg) console.log("ditambahkan:", await addRole(arg, flag === "--force"));
else if ((cmd === "role-attach" || cmd === "role-detach") && arg && target) {
  await setRoleAssignment(arg, target, cmd === "role-attach");
  console.log(cmd, arg, target);
} else if (cmd === "role-list") console.log(rolesDir(), readRoleAssignments());
else console.log("pakai: [role-]add <folder> [--force] | [role-]attach|detach <nama> --global|--project <id> | [role-]list");
