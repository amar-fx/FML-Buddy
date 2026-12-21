/**
 * FML Buddy - Hardened Cross-Platform OTA Updater Utilities
 *
 * Compatible with Adobe CEP 9+ (Chromium 61 / Node 8.6+) through latest CC.
 * Avoids optional chaining/nullish coalescing on Node runtime dependencies,
 * avoids shell-quoting bugs on Windows/macOS, stages extractions atomically,
 * verifies package identity/version before & after install, and removes stale
 * hashed bundles and duplicate extension installs.
 */

export const EXTENSION_BUNDLE_ID = "com.fmlbuddy.com";
export const MIN_ARCHIVE_BYTES = 65536;
/** Root-level files a user may add locally that are never part of a release package. */
const PRESERVED_ROOT_FILES = [".debug"];

export interface ReleaseAssetSelection {
  downloadUrl: string | null;
  assetName: string | null;
}

export interface ManifestInfo {
  bundleId: string | null;
  version: string | null;
}

export interface ElevatedInstallSpec {
  stageDir: string;
  extDir: string;
  duplicateDirs: string[];
  /** Files (relative to extDir) left over from the old version and absent in the new package. */
  extraneousFiles: string[];
}

/**
 * Strips leading 'v'/'V', whitespace, and build metadata (+...).
 */
function parseSemver(raw: string): { core: number[]; pre: string[] } {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^[vV]/, "")
    .split("+")[0];
  const dashIdx = cleaned.indexOf("-");
  const coreStr = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? "" : cleaned.slice(dashIdx + 1);
  const core = coreStr
    .split(".")
    .map((part) => (/^\d+$/.test(part) ? parseInt(part, 10) : 0));
  const pre = preStr ? preStr.split(".").filter(Boolean) : [];
  return { core, pre };
}

/**
 * SemVer 2.0.0 comparison: returns true if `remote` is strictly newer than `current`.
 */
export function isNewerVersion(current: string, remote: string): boolean {
  if (!remote || !String(remote).trim()) return false;
  const c = parseSemver(current);
  const r = parseSemver(remote);
  const maxLen = Math.max(c.core.length, r.core.length);
  for (let i = 0; i < maxLen; i++) {
    const ci = c.core[i] || 0;
    const ri = r.core[i] || 0;
    if (ri > ci) return true;
    if (ri < ci) return false;
  }
  // Equal core versions: stable release > pre-release
  if (c.pre.length > 0 && r.pre.length === 0) return true;
  if (c.pre.length === 0 && r.pre.length > 0) return false;
  const maxPre = Math.max(c.pre.length, r.pre.length);
  for (let i = 0; i < maxPre; i++) {
    const cp = c.pre[i];
    const rp = r.pre[i];
    if (cp === undefined && rp !== undefined) return true;
    if (cp !== undefined && rp === undefined) return false;
    if (cp === rp) continue;
    const cNum = /^\d+$/.test(cp);
    const rNum = /^\d+$/.test(rp);
    if (cNum && rNum) return parseInt(rp, 10) > parseInt(cp, 10);
    if (cNum && !rNum) return true;
    if (!cNum && rNum) return false;
    return rp > cp;
  }
  return false;
}

/**
 * Extracts concise changelog highlights from GitHub release notes markdown.
 */
export function parseReleaseNotes(body: string | undefined): string[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const highlights: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("• ")) {
      const clean = trimmed
        .replace(/^[-*•]\s+/, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[`*_]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (clean && clean.length > 3) {
        highlights.push(clean);
      }
    }
  }
  return highlights.slice(0, 4);
}

/**
 * Accepts only HTTPS release download URLs.
 */
export function isAllowedUpdateUrl(url: string | null | undefined): url is string {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(trimmed);
}

/**
 * Selects a downloadable `.zxp` (preferred) or `.zip` asset from a GitHub release payload.
 * Never returns an HTML webpage URL.
 */
export function selectReleaseAsset(assets: any): ReleaseAssetSelection {
  if (!Array.isArray(assets) || assets.length === 0) {
    return { downloadUrl: null, assetName: null };
  }
  const zxp = assets.find(
    (a: any) =>
      a &&
      typeof a.name === "string" &&
      a.name.toLowerCase().endsWith(".zxp") &&
      isAllowedUpdateUrl(a.browser_download_url)
  );
  if (zxp) {
    return { downloadUrl: zxp.browser_download_url, assetName: zxp.name };
  }
  const zip = assets.find(
    (a: any) =>
      a &&
      typeof a.name === "string" &&
      a.name.toLowerCase().endsWith(".zip") &&
      isAllowedUpdateUrl(a.browser_download_url)
  );
  if (zip) {
    return { downloadUrl: zip.browser_download_url, assetName: zip.name };
  }
  return { downloadUrl: null, assetName: null };
}

/**
 * Detects real Adobe CEP host runtime (ignores bolt-cep's browser `window.require` XHR shim).
 */
export function isCepRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as any;
  return Boolean(w.__adobe_cep__ || w.cep || w.cep_node);
}

/**
 * Decodes `file://` URIs returned by raw `__adobe_cep__.getSystemPath("extension")`.
 */
export function normalizeCepPath(rawPath: string, platform: string): string {
  if (!rawPath) return "";
  let p = rawPath;
  // CSInterface.getSystemPath() already returns a decoded plain path; only raw
  // `file://` URIs from __adobe_cep__ are URI-encoded. Decoding twice would corrupt
  // paths that legitimately contain '%' (e.g. a Windows username like "50%Off").
  if (/^file:/i.test(p)) {
    try {
      p = decodeURI(p);
    } catch (e) {}
  }
  if (platform === "win32") {
    p = p.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "");
    p = p.replace(/\//g, "\\");
    if (!/^[a-zA-Z]:\\$/.test(p)) {
      p = p.replace(/\\+$/, "");
    }
  } else {
    p = p.replace(/^file:\/\//i, "");
    if (p.length > 1) {
      p = p.replace(/\/+$/, "");
    }
  }
  return p;
}

/**
 * Node 8-safe recursive mkdir (CEP 9 ships Node 8.6 without `{ recursive: true }`).
 */
export function ensureDirRecursive(fs: any, pathMod: any, directory: string): void {
  if (!directory || fs.existsSync(directory)) return;
  const parent = pathMod.dirname(directory);
  if (parent && parent !== directory && !fs.existsSync(parent)) {
    ensureDirRecursive(fs, pathMod, parent);
  }
  try {
    fs.mkdirSync(directory);
  } catch (err: any) {
    if (!fs.existsSync(directory)) throw err;
  }
}

/**
 * Node 8-safe recursive delete (handles symlinks without traversing into target).
 */
export function removePathRecursive(fs: any, pathMod: any, target: string): void {
  if (!target) return;
  let stat: any = null;
  try {
    stat = fs.lstatSync(target);
  } catch (e) {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.unlinkSync(target);
    return;
  }
  const entries = fs.readdirSync(target);
  for (let i = 0; i < entries.length; i++) {
    removePathRecursive(fs, pathMod, pathMod.join(target, entries[i]));
  }
  fs.rmdirSync(target);
}

/**
 * Returns true if `rawExtDir` is a symlink pointing to a local dev build inside a source repo
 * (e.g. `<repo>/dist/cep`), so OTA never overwrites the developer's source build output.
 */
export function isDevSymlinkInstall(fs: any, pathMod: any, rawExtDir: string): boolean {
  if (!rawExtDir) return false;
  try {
    const stat = fs.lstatSync(rawExtDir);
    if (!stat.isSymbolicLink()) return false;
    const resolved = fs.realpathSync(rawExtDir);
    const repoCandidate = pathMod.resolve(resolved, "..", "..");
    if (
      fs.existsSync(pathMod.join(repoCandidate, "package.json")) &&
      fs.existsSync(pathMod.join(repoCandidate, "src"))
    ) {
      return true;
    }
  } catch (e) {}
  return false;
}

/**
 * Reads ExtensionBundleId and ExtensionBundleVersion from a CEP CSXS/manifest.xml file.
 */
export function readManifestInfo(fs: any, manifestPath: string): ManifestInfo {
  try {
    if (!fs.existsSync(manifestPath)) return { bundleId: null, version: null };
    const xml = String(fs.readFileSync(manifestPath, "utf8"));
    const idMatch = xml.match(/ExtensionBundleId\s*=\s*"([^"]+)"/);
    const verMatch = xml.match(/ExtensionBundleVersion\s*=\s*"([^"]+)"/);
    return {
      bundleId: idMatch ? idMatch[1].trim() : null,
      version: verMatch ? verMatch[1].trim() : null,
    };
  } catch (e) {
    return { bundleId: null, version: null };
  }
}

/**
 * Verifies the downloaded file is large enough and starts with the ZIP local file header magic (`PK\x03\x04`).
 */
export function isValidZipArchive(fs: any, filePath: string, NodeBuffer: any): boolean {
  if (!filePath || !fs.existsSync(filePath)) return false;
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat || stat.size < MIN_ARCHIVE_BYTES) return false;
    const header = NodeBuffer.alloc(4);
    fd = fs.openSync(filePath, "r");
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead !== 4) return false;
    return (
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      header[2] === 0x03 &&
      header[3] === 0x04
    );
  } catch (e) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
}

/**
 * Extracts a ZIP/ZXP safely into an empty staging directory with Zip Slip protection.
 * Writes files directly without `adm-zip`'s `chmodSync(0o666)`.
 */
export function extractZipSafely(
  AdmZipClass: any,
  zipPath: string,
  stageDir: string,
  fs: any,
  pathMod: any
): void {
  const zip = new AdmZipClass(zipPath);
  const entries = zip.getEntries();
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("Update archive is empty.");
  }
  const resolvedStage = pathMod.resolve(stageDir);
  const stagePrefix = resolvedStage.endsWith(pathMod.sep)
    ? resolvedStage
    : resolvedStage + pathMod.sep;

  ensureDirRecursive(fs, pathMod, resolvedStage);

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const rawName = String(entry.entryName || "").replace(/\\/g, "/");
    if (!rawName || rawName.indexOf("\0") !== -1) {
      throw new Error("Update archive contains an invalid entry path.");
    }
    if (rawName.startsWith("/") || /^[a-zA-Z]:/.test(rawName)) {
      throw new Error("Update archive contains an unsafe absolute path.");
    }
    const normalizedParts = rawName.split("/").filter(Boolean);
    if (normalizedParts.some((seg) => seg === "..")) {
      throw new Error("Update archive contains an unsafe parent traversal path.");
    }
    if (normalizedParts.length === 0) continue;

    const targetPath = pathMod.resolve(resolvedStage, normalizedParts.join(pathMod.sep));
    if (targetPath !== resolvedStage && !targetPath.startsWith(stagePrefix)) {
      throw new Error("Update archive entry escapes staging directory.");
    }

    if (entry.isDirectory) {
      ensureDirRecursive(fs, pathMod, targetPath);
    } else {
      ensureDirRecursive(fs, pathMod, pathMod.dirname(targetPath));
      const data = entry.getData();
      fs.writeFileSync(targetPath, data);
    }
  }
}

/**
 * Verifies the staged extension directory contains valid FML Buddy files
 * and isn't an older version masquerading under a newer release tag.
 */
export function verifyStagedExtension(
  fs: any,
  pathMod: any,
  stageDir: string,
  expectedBundleId: string,
  expectedVersion: string | null
): ManifestInfo {
  const manifestPath = pathMod.join(stageDir, "CSXS", "manifest.xml");
  const indexHtmlPath = pathMod.join(stageDir, "main", "index.html");
  if (!fs.existsSync(manifestPath)) {
    throw new Error("Update package is missing CSXS/manifest.xml.");
  }
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error("Update package is missing main/index.html.");
  }
  const info = readManifestInfo(fs, manifestPath);
  if (info.bundleId !== expectedBundleId) {
    throw new Error(
      `Update package bundle ID mismatch (expected ${expectedBundleId}, found ${info.bundleId || "none"}).`
    );
  }
  if (expectedVersion && info.version && isNewerVersion(info.version, expectedVersion)) {
    throw new Error(
      `Update package version mismatch: release is v${expectedVersion}, but package manifest is v${info.version}. Refusing install to prevent an update loop.`
    );
  }
  return info;
}

/**
 * Lists every regular file under `rootDir` as a path relative to it (never follows symlinks).
 */
export function listRelativeFiles(fs: any, pathMod: any, rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      const name = entries[i];
      const full = pathMod.join(dir, name);
      const relPath = rel ? pathMod.join(rel, name) : name;
      let stat: any = null;
      try {
        stat = fs.lstatSync(full);
      } catch (e) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full, relPath);
      } else {
        out.push(relPath);
      }
    }
  };
  walk(rootDir, "");
  return out;
}

/**
 * Files present in the installed `extDir` that are not part of the new package in `stageDir`.
 *
 * Adobe CEP verifies a signed extension against META-INF/signatures.xml on load (Windows and
 * macOS). Files left behind from the previous version (renamed Vite bundles, removed assets)
 * can make the updated extension fail that check, so the installed folder must mirror the
 * new package exactly. Comparison is case-insensitive because NTFS and default APFS are
 * case-insensitive: a case-only rename must not delete the freshly copied file.
 */
export function getExtraneousFiles(
  fs: any,
  pathMod: any,
  stageDir: string,
  extDir: string
): string[] {
  if (!fs.existsSync(extDir) || !fs.existsSync(stageDir)) return [];
  const keep = new Set<string>(
    listRelativeFiles(fs, pathMod, stageDir).map((p) => p.toLowerCase())
  );
  const preserved = PRESERVED_ROOT_FILES.map((p) => p.toLowerCase());
  return listRelativeFiles(fs, pathMod, extDir).filter((rel) => {
    const lower = rel.toLowerCase();
    return !keep.has(lower) && preserved.indexOf(lower) === -1;
  });
}

/**
 * Removes extraneous files from `extDir` (unprivileged path). Throws on permission errors so
 * the caller can retry the whole install with OS elevation.
 */
export function removeExtraneousFiles(
  fs: any,
  pathMod: any,
  extDir: string,
  relPaths: string[]
): void {
  for (let i = 0; i < relPaths.length; i++) {
    const full = pathMod.join(extDir, relPaths[i]);
    try {
      fs.unlinkSync(full);
    } catch (err: any) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
  }
}

/**
 * Recursively copies all files/folders from `srcDir` into `dstDir` without calling `chmodSync(0o666)`.
 */
export function copyDirRecursive(fs: any, pathMod: any, srcDir: string, dstDir: string): void {
  ensureDirRecursive(fs, pathMod, dstDir);
  const entries = fs.readdirSync(srcDir);
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    const srcPath = pathMod.join(srcDir, name);
    const dstPath = pathMod.join(dstDir, name);
    const stat = fs.lstatSync(srcPath);
    if (stat.isDirectory()) {
      copyDirRecursive(fs, pathMod, srcPath, dstPath);
    } else if (stat.isFile()) {
      fs.writeFileSync(dstPath, fs.readFileSync(srcPath));
    }
  }
}

/**
 * Finds other Adobe CEP extension directories containing `ExtensionBundleId === bundleId`
 * (catches `FML Buddy` vs `com.fmlbuddy.com` duplicates on both Windows and macOS).
 */
export function findDuplicateExtensions(
  fs: any,
  pathMod: any,
  osMod: any,
  nodeProcess: any,
  platform: string,
  activeExtDir: string,
  bundleId: string = EXTENSION_BUNDLE_ID
): string[] {
  const roots: string[] = [];
  if (platform === "darwin") {
    roots.push(pathMod.join(osMod.homedir(), "Library", "Application Support", "Adobe", "CEP", "extensions"));
    roots.push("/Library/Application Support/Adobe/CEP/extensions");
  } else {
    const env = (nodeProcess && nodeProcess.env) || {};
    const appData = env.APPDATA || pathMod.join(osMod.homedir(), "AppData", "Roaming");
    const commonX86 = env["CommonProgramFiles(x86)"] || "C:\\Program Files (x86)\\Common Files";
    const common = env.CommonProgramFiles || "C:\\Program Files\\Common Files";
    roots.push(pathMod.join(appData, "Adobe", "CEP", "extensions"));
    roots.push(pathMod.join(commonX86, "Adobe", "CEP", "extensions"));
    roots.push(pathMod.join(common, "Adobe", "CEP", "extensions"));
  }

  const normalizeForCmp = (p: string) => {
    const resolved = pathMod.resolve(p);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  const activeCmp = normalizeForCmp(activeExtDir);
  const seen = new Set<string>([activeCmp]);
  const duplicates: string[] = [];

  for (let r = 0; r < roots.length; r++) {
    const root = roots[r];
    if (!fs.existsSync(root)) continue;
    let children: string[] = [];
    try {
      children = fs.readdirSync(root);
    } catch (e) {
      continue;
    }
    for (let c = 0; c < children.length; c++) {
      const candidate = pathMod.join(root, children[c]);
      const cmp = normalizeForCmp(candidate);
      if (seen.has(cmp)) continue;
      if (isDevSymlinkInstall(fs, pathMod, candidate)) continue;
      const manifestPath = pathMod.join(candidate, "CSXS", "manifest.xml");
      const info = readManifestInfo(fs, manifestPath);
      if (info.bundleId === bundleId) {
        seen.add(cmp);
        duplicates.push(candidate);
      }
    }
  }

  return duplicates;
}

/**
 * Checks whether an error object indicates insufficient filesystem permissions / locked files.
 */
export function isPermissionError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "");
  return (
    code === "EPERM" ||
    code === "EACCES" ||
    code === "EROFS" ||
    msg.indexOf("EPERM") !== -1 ||
    msg.indexOf("EACCES") !== -1 ||
    msg.indexOf("EROFS") !== -1 ||
    (code === "ENOENT" && msg.indexOf("chmod") !== -1)
  );
}

/**
 * Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand` (immune to quoting/spaces/Unicode).
 */
export function encodePowerShellCommand(command: string, NodeBuffer: any): string {
  if (NodeBuffer) {
    return NodeBuffer.from(command, "utf16le").toString("base64");
  }
  let binary = "";
  for (let i = 0; i < command.length; i++) {
    const code = command.charCodeAt(i);
    binary += String.fromCharCode(code & 0xff, (code >> 8) & 0xff);
  }
  return btoa(binary);
}

/**
 * Builds an elevated PowerShell install script written to a temp `.ps1` file (constant ~1.2 KB outer
 * `-EncodedCommand`, immune to Windows' 32 KB command-line limit, `cmd.exe` quoting, spaces,
 * apostrophes, Unicode paths, and silent `xcopy` failures).
 */
export function buildWindowsElevatedCommands(
  spec: ElevatedInstallSpec,
  NodeBuffer: any,
  elevateScriptPath: string
): { scriptContent: string; outerEncoded: string } {
  const payloadJson = JSON.stringify({
    src: spec.stageDir,
    dst: spec.extDir,
    dups: spec.duplicateDirs,
    extra: spec.extraneousFiles,
  });
  const payloadB64 = NodeBuffer.from(payloadJson, "utf8").toString("base64");

  const scriptContent = [
    "$ErrorActionPreference='Stop'",
    `$d=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')))`,
    "if(-not (Test-Path -LiteralPath (Join-Path $d.src 'CSXS\\manifest.xml'))){exit 3}",
    "if(-not (Test-Path -LiteralPath $d.dst)){New-Item -ItemType Directory -Path $d.dst -Force | Out-Null}",
    "& robocopy.exe $d.src $d.dst /E /IS /IT /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS | Out-Null",
    "if($LASTEXITCODE -ge 8){exit $LASTEXITCODE}",
    "foreach($f in @($d.extra)){if($f){$p=Join-Path $d.dst $f; if(Test-Path -LiteralPath $p -PathType Leaf){Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue}}}",
    "foreach($dup in @($d.dups)){if((Test-Path -LiteralPath $dup) -and ($dup.ToLower() -ne $d.dst.ToLower())){$it=Get-Item -LiteralPath $dup -Force; if(-not ($it.Attributes -band [IO.FileAttributes]::ReparsePoint)){Remove-Item -LiteralPath $dup -Recurse -Force -ErrorAction SilentlyContinue}}}",
    "if(-not (Test-Path -LiteralPath (Join-Path $d.dst 'CSXS\\manifest.xml'))){exit 4}",
    "if(-not (Test-Path -LiteralPath (Join-Path $d.dst 'main\\index.html'))){exit 5}",
    "exit 0",
  ].join("\r\n");

  const scriptPathB64 = NodeBuffer.from(elevateScriptPath, "utf8").toString("base64");
  const outerScript = [
    "$ErrorActionPreference='Stop'",
    `$sp=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${scriptPathB64}'))`,
    "try { $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',('\"' + $sp + '\"')) -Verb RunAs -Wait -PassThru; if($null -eq $p){exit 1}; $p.WaitForExit(); if($null -eq $p.ExitCode){exit 0}; exit $p.ExitCode } catch { Write-Error $_.Exception.Message; exit 1 }",
  ].join("; ");

  const outerEncoded = encodePowerShellCommand(outerScript, NodeBuffer);
  return { scriptContent, outerEncoded };
}

/**
 * POSIX single-quote escaping for macOS shell commands.
 */
export function shellQuotePosix(arg: string): string {
  return "'" + String(arg).replace(/'/g, "'\\''") + "'";
}

/**
 * AppleScript double-quoted string escaping.
 */
function escapeAppleScriptString(str: string): string {
  return String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Builds an AppleScript command that copies dotfiles (`/.`), prunes stale hashed assets,
 * cleans up duplicate `com.fmlbuddy.com` folders, and restores user ownership.
 */
export function buildMacElevatedAppleScript(
  spec: ElevatedInstallSpec,
  uid: number | null,
  gid: number | null
): string {
  const srcDot = shellQuotePosix(spec.stageDir.replace(/\/+$/, "") + "/.");
  const dstDir = shellQuotePosix(spec.extDir.replace(/\/+$/, ""));
  const commands: string[] = [
    `mkdir -p ${dstDir}`,
    `cp -Rf ${srcDot} ${dstDir}/`,
  ];
  for (let i = 0; i < spec.extraneousFiles.length; i++) {
    const rel = String(spec.extraneousFiles[i] || "").replace(/^\/+/, "");
    if (!rel || rel.split("/").indexOf("..") !== -1) continue;
    const extraPath = spec.extDir.replace(/\/+$/, "") + "/" + rel;
    commands.push(`rm -f ${shellQuotePosix(extraPath)}`);
  }
  for (let i = 0; i < spec.duplicateDirs.length; i++) {
    const dup = spec.duplicateDirs[i];
    if (dup && dup !== spec.extDir) {
      commands.push(`rm -rf ${shellQuotePosix(dup)}`);
    }
  }
  if (
    typeof uid === "number" &&
    uid >= 0 &&
    typeof gid === "number" &&
    gid >= 0
  ) {
    commands.push(`chown -R ${Math.floor(uid)}:${Math.floor(gid)} ${dstDir}`);
  }
  const fullShellCmd = commands.join(" && ");
  return `do shell script "${escapeAppleScriptString(fullShellCmd)}" with administrator privileges`;
}

/**
 * Builds a cache-busting reload URL pointing to the current extension HTML page.
 */
export function buildReloadUrl(currentHref: string, version: string | null): string {
  const base = String(currentHref || "").split("#")[0].split("?")[0];
  const ver = encodeURIComponent(version || "updated");
  return `${base}?fml_updated=${ver}&t=${Date.now()}`;
}

/**
 * Chrome 61-safe promise timeout helper (AbortController arrived in Chrome 66).
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);
    promise.then(
      (val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    );
  });
}

/**
 * Builds an `-EncodedCommand` script for Windows PowerShell fallback file download.
 * Avoids any URL or path single-quote injection.
 */
export function buildWindowsDownloadCommand(
  url: string,
  destPath: string,
  NodeBuffer: any
): string {
  const urlB64 = NodeBuffer.from(url, "utf8").toString("base64");
  const dstB64 = NodeBuffer.from(destPath, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12",
    `$u=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${urlB64}'))`,
    `$d=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${dstB64}'))`,
    "$wc=New-Object Net.WebClient",
    "$wc.Headers.Add('User-Agent','FML-Buddy-OTA')",
    "$wc.DownloadFile($u,$d)",
  ].join("; ");
  return encodePowerShellCommand(script, NodeBuffer);
}

/**
 * Downloads `url` to `destPath` with Node's `https` module (follows HTTPS-only redirects).
 *
 * Primary engine inside CEP: GitHub release downloads redirect from github.com to a
 * storage host without CORS headers, which Chromium `fetch` from a `file://` panel can
 * reject. Node's `https` is not subject to CORS and needs no external binary on either
 * Windows or macOS. Uses only Node 8-compatible APIs (CEP 9+).
 */
export function downloadWithNodeHttps(
  httpsMod: any,
  urlMod: any,
  fs: any,
  url: string,
  destPath: string,
  onProgress: (received: number, total: number) => void,
  idleTimeoutMs: number = 30000,
  maxRedirects: number = 6
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let finished = false;
    const fail = (err: any) => {
      if (finished) return;
      finished = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const request = (currentUrl: string, redirectsLeft: number) => {
      if (!isAllowedUpdateUrl(currentUrl)) {
        fail(new Error("Refusing to download update over a non-HTTPS URL."));
        return;
      }
      let parsed: any = null;
      if (typeof URL === "function") {
        const u = new URL(currentUrl);
        parsed = { protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search };
      } else {
        parsed = urlMod.parse(currentUrl);
      }
      const opts = Object.assign({}, parsed, {
        method: "GET",
        headers: { "User-Agent": "FML-Buddy-OTA", Accept: "application/octet-stream" },
      });
      let req: any = null;
      try {
        req = httpsMod.get(opts, (res: any) => {
          const status = res.statusCode || 0;
          const location = res.headers && res.headers.location;
          if (status >= 300 && status < 400 && location) {
            res.resume();
            if (redirectsLeft <= 0) {
              fail(new Error("Update download failed: too many redirects."));
              return;
            }
            const nextUrl = typeof URL === "function"
              ? new URL(String(location), currentUrl).toString()
              : urlMod.resolve(currentUrl, location);
            request(nextUrl, redirectsLeft - 1);
            return;
          }
          if (status !== 200) {
            res.resume();
            fail(new Error(`HTTP ${status}: Download failed`));
            return;
          }
          const contentType = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
          if (contentType.indexOf("text/html") !== -1) {
            res.resume();
            fail(new Error("Release URL returned an HTML webpage instead of a ZXP package."));
            return;
          }
          const total = parseInt(String((res.headers && res.headers["content-length"]) || "0"), 10) || 0;
          let received = 0;
          const out = fs.createWriteStream(destPath);
          res.on("data", (chunk: any) => {
            received += chunk.length;
            try { onProgress(received, total); } catch (e) {}
          });
          res.on("error", (e: any) => {
            try { out.destroy(); } catch (x) {}
            fail(e);
          });
          res.on("aborted", () => {
            try { out.destroy(); } catch (x) {}
            fail(new Error("Update download was interrupted."));
          });
          out.on("error", (e: any) => {
            try { res.destroy(); } catch (x) {}
            fail(e);
          });
          // 'close' fires after the file descriptor is released (important on Windows).
          out.on("close", () => {
            if (finished) return;
            if (total > 0 && received !== total) {
              fail(new Error(`Update download incomplete (${received} of ${total} bytes).`));
              return;
            }
            finished = true;
            resolve();
          });
          res.pipe(out);
        });
      } catch (e) {
        fail(e);
        return;
      }
      req.on("error", fail);
      req.setTimeout(idleTimeoutMs, () => {
        try { req.abort(); } catch (e) {}
        fail(new Error(`Update download stalled for ${Math.round(idleTimeoutMs / 1000)}s.`));
      });
    };

    request(url, maxRedirects);
  });
}
