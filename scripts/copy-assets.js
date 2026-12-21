import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");
const cepDir = path.join(projectRoot, "dist", "cep");

function removeDsStore(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    try {
      const stat = fs.lstatSync(full);
      if (entry === ".DS_Store") {
        fs.unlinkSync(full);
      } else if (stat.isDirectory()) {
        removeDsStore(full);
      }
    } catch {}
  }
}

const srcAssets = path.join(projectRoot, "Assets");
const destAssets = path.join(cepDir, "Assets");

try {
  if (fs.existsSync(srcAssets)) {
    fs.mkdirSync(path.dirname(destAssets), { recursive: true });
    fs.cpSync(srcAssets, destAssets, {
      recursive: true,
      filter: (src) => path.basename(src) !== ".DS_Store",
    });
    console.log("[FML Buddy] Copied Assets to dist/cep/Assets successfully.");
  }
} catch (err) {
  console.warn("[FML Buddy] Failed copying Assets to dist/cep/Assets:", err.message);
}

// Copy manifest panel icons referenced by cep.config.ts (./src/assets/*.png)
const iconFiles = ["dark-icon.png", "light-icon.png"];
for (const icon of iconFiles) {
  const srcIcon = path.join(projectRoot, "src", "assets", icon);
  const destIcon = path.join(cepDir, "src", "assets", icon);
  try {
    if (fs.existsSync(srcIcon)) {
      fs.mkdirSync(path.dirname(destIcon), { recursive: true });
      fs.copyFileSync(srcIcon, destIcon);
    }
  } catch (err) {
    console.warn(`[FML Buddy] Failed copying icon ${icon}:`, err.message);
  }
}
console.log("[FML Buddy] Copied manifest panel icons to dist/cep/src/assets successfully.");

// Copy adm-zip to dist/cep/node_modules/adm-zip so CEP runtime can require it
const srcAdmZip = path.join(projectRoot, "node_modules", "adm-zip");
const destAdmZip = path.join(cepDir, "node_modules", "adm-zip");
try {
  if (fs.existsSync(srcAdmZip)) {
    fs.rmSync(destAdmZip, { recursive: true, force: true });
    fs.mkdirSync(destAdmZip, { recursive: true });
    fs.cpSync(srcAdmZip, destAdmZip, {
      recursive: true,
      filter: (src) => path.basename(src) !== ".DS_Store",
    });
    console.log("[FML Buddy] Copied adm-zip to dist/cep/node_modules/adm-zip successfully.");
  }
} catch (err) {
  console.warn("[FML Buddy] Failed copying adm-zip to dist/cep/node_modules:", err.message);
}

removeDsStore(cepDir);

