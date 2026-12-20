import { copyFileSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
try {
  copyFileSync(new URL(".env.example", root), new URL(".env", root), constants.COPYFILE_EXCL);
  console.log("Installed Avatar public client defaults.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Preserved existing configuration in", fileURLToPath(root));
}
