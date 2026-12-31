import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import AdmZip from "adm-zip";
import Seven from "node-7z";
import { path7za } from "7zip-bin";
import { createExtractorFromFile } from "node-unrar-js";
import { ModInfo, ModType, RegistryEntry, ModListComparison, ModFingerprint, VersionOrigin } from "./types";
import { readAssemblyModMetadata, readAssemblyReferences, readAssemblyVersionStrings } from "./peMetadata";
import { readModBuild, wrongSptFor } from "./localDependencies";
import { getRegistryApiBase, modPageUrl, parseModRef, readCategoryLabel } from "./registry";

/**
 * Reads the SPT version from SPT_Data/Server/configs/core.json — the same file SPT's own
 * pipeline uses to validate compatibility, so it is a trustworthy source.
 * Best-effort: if the file is missing or the format changes in a future version, returns
 * undefined rather than breaking the rest of the app.
 */
// SPT's folder layout varies between versions and installation methods — sometimes there
// is a "Server" folder in the path, sometimes not; sometimes there is an extra folder
// with the same name as SPT (depending on how the release was extracted). Rather than
// guessing a fixed path (and continuing to get it wrong for installs unlike our own),
// this searches for the real core.json inside the instance — skipping heavy folders
// (user/mods, BepInEx, database) that don't contain it and would only slow the search
// down. The "database" folder is also home to a DIFFERENT core.json (for bots), which is
// not the one we want.
function findCoreJson(sptPath: string): any | undefined {
  const IGNORED_DIRS = new Set(["user", "bepinex", "database", "node_modules", ".git"]);
  const MAX_DEPTH = 5;

  function tryReadCore(corePath: string): any | undefined {
    try {
      return JSON.parse(fs.readFileSync(corePath, "utf-8"));
    } catch {
      return undefined;
    }
  }

  function search(dir: string, depth: number): any | undefined {
    if (depth > MAX_DEPTH) return undefined;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }

    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase() === "core.json") {
        const result = tryReadCore(path.join(dir, entry.name));
        if (result) return result;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name.toLowerCase())) {
        const result = search(path.join(dir, entry.name), depth + 1);
        if (result) return result;
      }
    }
    return undefined;
  }

  return search(sptPath, 0);
}

export function detectSptVersion(sptPath: string): string | undefined {
  const core = findCoreJson(sptPath);
  if (!core) return undefined;
  if (typeof core.sptVersion === "string") return `SPT ${core.sptVersion}`;
  if (typeof core.akiVersion === "string") return `SPT ${core.akiVersion}`;
  // From SPT 4.0 on, core.json no longer stores the SPT version itself — only the Tarkov
  // version it is compatible with. That is not the same information, but it is the best
  // hint this file offers, so label it correctly rather than passing it off as the SPT
  // version.
  if (typeof core.compatibleTarkovVersion === "string") return `Tarkov ${core.compatibleTarkovVersion}`;
  return undefined;
}

// "Raw" version (no label, no fallback to the Tarkov version) — for functional use, such
// as sending to the Forge API, which expects a real semver (e.g. "3.11.5") and would not
// understand "Tarkov 0.16.9.40087". On SPT 4.0+ installs that no longer expose the field
// this deliberately returns undefined — better to ask the user than to send Forge
// something wrong.
/**
 * Which SPT this install IS.
 *
 * Read from `SPT.Server.exe` first, because SPT 4.x stopped putting it anywhere else. Its
 * `core.json` carries `compatibleTarkovVersion` and no `sptVersion` at all — so the previous
 * reader returned nothing on EVERY 4.x install, silently. That is not a small gap: this number
 * decides which builds an update check resolves, what browse filters to, and whether a mod is
 * called compatible, and with it missing the app fell back to whatever was last stored — which
 * is why switching from a 4.0 install to a 4.1 one appeared to change nothing.
 *
 * `AssemblyFileVersion` is preferred over `AssemblyInformationalVersion` because only the first
 * is a plain version: SPT ships informational as "4.0.13-RELEASE+2891fd4.20260302.…", and a
 * catalogue cannot be filtered by that. The qualifier is stripped from the fallback for the same
 * reason.
 *
 * core.json is still read last, so SPT 3.x installs keep working.
 */
export function detectSptSemver(sptPath: string): string | undefined {
  const exe = findServerExe(sptPath);
  if (exe) {
    try {
      /*
       * The managed assembly BESIDE the exe, not the exe itself.
       *
       * .NET publishes SPT.Server.exe as an apphost: a native launcher with Win32 version
       * resources but no CLI metadata at all, so a reader that walks metadata tables gets
       * nothing from it. The IL — and the assembly attributes — live in SPT.Server.dll.
       */
      const managed = exe.replace(/.exe$/i, ".dll");
      const source = fs.existsSync(managed) ? managed : exe;
      const versions = readAssemblyVersionStrings(fs.readFileSync(source));
      const fromFile = versions?.file?.trim();
      // Four-part file versions are normal here ("4.0.13" or "4.0.13.0"); both are fine, since
      // comparison pads trailing zeroes.
      if (fromFile && /^\d+(\.\d+)*$/.test(fromFile)) return fromFile;

      // Informational, with the build metadata and any "-RELEASE"/"-BETA" qualifier removed.
      const informational = versions?.informational?.split("+")[0].trim();
      if (informational) {
        const numeric = /^(\d+(?:\.\d+)*)/.exec(informational);
        if (numeric) return numeric[1];
      }
    } catch {
      /* unreadable exe — fall through to core.json rather than failing the whole scan */
    }
  }

  const core = findCoreJson(sptPath);
  if (!core) return undefined;
  if (typeof core.sptVersion === "string") return core.sptVersion;
  if (typeof core.akiVersion === "string") return core.akiVersion;
  return undefined;
}

/**
 * Finds SPT.Server.exe at or below a path.
 *
 * Bounded, and it searches DOWN because callers pass the client root while 4.1 keeps the server
 * in `SPT_Runtime/` beside it — the same rename that the layout detection already survives by
 * looking for markers rather than for a folder name.
 */
function findServerExe(root: string): string | undefined {
  const MAX_DEPTH = 3;
  const IGNORED = new Set(["user", "bepinex", "database", "node_modules", ".git", "cache", "logs"]);

  const search = (dir: string, depth: number): string | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const name of SERVER_EXE_CANDIDATES) {
      if (entries.some((e) => e.isFile() && e.name.toLowerCase() === name.toLowerCase())) {
        return path.join(dir, name);
      }
    }
    if (depth >= MAX_DEPTH) return undefined;
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED.has(entry.name.toLowerCase())) continue;
      const found = search(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
    return undefined;
  };

  return search(root, 0);
}

/**
 * Extracts a .zip, .7z, or .rar into a destination folder.
 * .zip uses adm-zip (pure JS, no external binary).
 * .7z uses the 7za binary bundled via 7zip-bin, driven by node-7z.
 * .rar uses node-unrar-js (WASM build of the official unrar library, no external binary).
 */
// Detects an archive entry trying to escape the destination folder ("zip slip") — e.g. an
// entry named "../../../Windows/System32/evil.dll", or an absolute path like
// "C:\Windows\evil.dll". Backslashes are normalised to forward slashes before checking so
// both path styles are caught regardless of which OS produced the archive.
function isDangerousEntryPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) return true;
  return normalized.split("/").some((segment) => segment === "..");
}

/**
 * What an archive ACTUALLY is, read from its first bytes.
 *
 * Dispatching on the file extension was wrong in a way that only shows up on somebody else's
 * mod. The catalogue's download URL for Couturier ends in `/2.0.4`, so there is no extension to
 * read; the code defaulted to `.zip`, and the file it redirects to is `Couturier2.0.4.7z`. AdmZip
 * was handed a 7-Zip archive and reported "No END header found" — a message about the reader's
 * confusion rather than about the file.
 *
 * Sniffing fixes the class rather than that one mod: a mislabelled download, a file renamed by
 * hand, an author shipping a .7z named .zip. The name is a hint; the bytes are the fact.
 */
export function detectArchiveFormat(archivePath: string): ".zip" | ".7z" | ".rar" | undefined {
  const head = Buffer.alloc(8);
  try {
    const fd = fs.openSync(archivePath, "r");
    try {
      fs.readSync(fd, head, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }

  // PK is a normal archive;  is an empty one and  a spanned one. All three
  // are zips, and rejecting the last two would refuse archives that open perfectly well.
  if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)) return ".zip";
  if (head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf && head[4] === 0x27 && head[5] === 0x1c) return ".7z";
  if (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) return ".rar"; // RAR4 and RAR5 share this
  return undefined;
}

/**
 * The format to treat an archive as: what the bytes say, falling back to the name.
 *
 * The fallback is for the honest failure. A truncated or corrupt download matches no signature
 * at all, and routing it by extension lets the real extractor produce a real error about that
 * file instead of this function inventing one.
 */
function archiveFormatFor(archivePath: string): string {
  return detectArchiveFormat(archivePath) ?? path.extname(archivePath).toLowerCase();
}

/**
 * Checks an archive's entry list BEFORE extracting anything — never after.
 * A malicious mod (or a corrupted/tampered archive) could in principle try to write
 * outside the temporary extraction folder. .zip is already protected by the library
 * itself (AdmZip normalises and clamps every path inside the destination). For .7z and
 * .rar, which have no such confirmed built-in guarantee, we list the entries without
 * extracting and reject the whole archive if any looks suspicious — better to refuse
 * outright than to extract partially or try to "fix" filenames ourselves.
 */
async function validateArchiveEntries(archivePath: string): Promise<void> {
  const ext = archiveFormatFor(archivePath);

  // A large .zip is extracted by 7za (see extractArchive), so it loses AdmZip's
  // sanitisation — it needs the same entry validation as a .7z.
  const zipHandledBySevenZip =
    ext === ".zip" && fs.existsSync(archivePath) && fs.statSync(archivePath).size >= LARGE_ARCHIVE_THRESHOLD_BYTES;

  if (ext === ".7z" || zipHandledBySevenZip) {
    const entries: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const stream = Seven.list(archivePath, { $bin: resolveUnpackedBinaryPath(path7za) });
      stream.on("data", (data: any) => {
        if (data?.file) entries.push(data.file);
      });
      stream.on("end", () => resolve());
      stream.on("error", (err: Error) => reject(err));
    });
    const dangerous = entries.find(isDangerousEntryPath);
    if (dangerous) {
      throw new Error(`File rejected for security reasons: suspicious entry in the ${ext} ("${dangerous}").`);
    }
    return;
  }

  if (ext === ".rar") {
    const extractor = await createExtractorFromFile({ filepath: archivePath });
    const { fileHeaders } = extractor.getFileList();
    for (const header of fileHeaders) {
      if (isDangerousEntryPath(header.name)) {
        throw new Error(`File rejected for security reasons: suspicious entry in the .rar ("${header.name}").`);
      }
    }
    return;
  }

  // .zip: AdmZip itself already sanitises every path against the destination before
  // writing (confirmed in the installed version) — no extra check needed here.
}

// Above this, AdmZip cannot cope (Node's 2 GiB buffer limit); the margin keeps us clear
// of the ceiling given internal overhead.
const LARGE_ARCHIVE_THRESHOLD_BYTES = 1_500_000_000;

function extractWithSevenZip(archivePath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = Seven.extractFull(archivePath, destDir, { $bin: resolveUnpackedBinaryPath(path7za) });
    stream.on("end", () => resolve());
    stream.on("error", (err: Error) => reject(err));
  });
}

async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  // What the file IS, not what it is called — see detectArchiveFormat.
  const ext = archiveFormatFor(archivePath);
  await validateArchiveEntries(archivePath);

  if (ext === ".zip") {
    // AdmZip loads the whole archive into memory (readFileSync), and Node refuses
    // buffers above 2 GiB — content mods exceed that comfortably. Above the threshold we
    // use 7za, which also opens .zip and works in streaming mode.
    if (fs.statSync(archivePath).size >= LARGE_ARCHIVE_THRESHOLD_BYTES) {
      return extractWithSevenZip(archivePath, destDir);
    }
    const zip = new AdmZip(archivePath);
    zip.extractAllTo(destDir, true);
    return;
  }

  if (ext === ".7z") {
    return extractWithSevenZip(archivePath, destDir);
  }

  if (ext === ".rar") {
    const extractor = await createExtractorFromFile({ filepath: archivePath, targetPath: destDir });
    // Extraction is lazy (a generator) — it must be iterated to actually write files to disk.
    const { files } = extractor.extract();
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for (const _file of files) {
      // iterating purely to force each entry to be extracted
    }
    return;
  }

  /*
   * No signature matched AND the name says nothing usable. That is almost always a download
   * that did not finish, or an error page saved under an archive name — so it says so, rather
   * than repeating a reader's complaint about a header it could not find.
   */
  throw new Error(
    `That file is not a .zip, .7z or .rar — its contents match none of them. ` +
      `It is most likely an incomplete download; try downloading it again.`
  );
}

/**
 * When packaged, the app runs from inside an .asar archive — but a binary (.exe) cannot
 * be executed from inside the asar, because it does not exist there as a real file on
 * disk (it is only a virtual entry inside the packaged archive). electron-builder is
 * configured (via "asarUnpack" in package.json) to copy 7za.exe outside the asar into a
 * sibling "app.asar.unpacked" folder — except the 7zip-bin package computes the binary's
 * path relative to its own __dirname, which still points inside the .asar. This function
 * corrects that at spawn time. In dev mode (no asar) the path contains no ".asar" and the
 * function is a no-op.
 */
function resolveUnpackedBinaryPath(binPath: string): string {
  const asarSegment = `.asar${path.sep}`;
  if (binPath.includes(asarSegment)) {
    return binPath.replace(asarSegment, `.asar.unpacked${path.sep}`);
  }
  return binPath;
}

// --- Folders of interest inside an SPT instance ---
// Exported for the preset payload store, which has to gather the SAME complete file set this
// module already knows how to move. Two copies of "what belongs to this mod" is how the
// version ledger ended up recording nothing on the merge path.
export const SERVER_MODS_DIR = ["user", "mods"];
export const SERVER_MODS_DISABLED_DIR = ["user", "mods.disabled"];
export const CLIENT_PLUGINS_DIR = ["BepInEx", "plugins"];
export const CLIENT_PLUGINS_DISABLED_DIR = ["BepInEx", "plugins.disabled"];
// Prepatchers run BEFORE the game loads and live outside plugins/. A mod can ship both
// parts (e.g. Wedge has Wedge.Client.dll in plugins/ and Wedge.Prepatch.dll in patchers/),
// and disabling only the plugin left the patcher active — worse than not disabling at
// all, because the mod ends up half-loaded.
export const CLIENT_PATCHERS_DIR = ["BepInEx", "patchers"];
export const CLIENT_PATCHERS_DISABLED_DIR = ["BepInEx", "patchers.disabled"];

/**
 * Files/folders that belong to SPT itself (not mods) but live inside BepInEx/plugins —
 * the same directory client mods use. The Manager's scanner must NEVER list, toggle, or
 * remove these entries, not even when the user selects "everything" and hits remove:
 * doing so breaks the entire SPT installation (which is exactly what happened when
 * "spt/spt-core.dll" was removed). If SPT ever renames these files, the right move is to
 * widen this list — err on the side of not touching things.
 */
// SPT 5.0 did rename them: its client now lives in plugins/sptushonka (ConfigurationManager
// included), which is why that folder read as "Configuration Manager 19.0", a removable mod.
const PROTECTED_CLIENT_PLUGIN_NAMES = new Set(["spt", "spt-core.dll", "sptushonka"]);

/**
 * Many client mods install as "plugins/Mod.dll" + "plugins/Mod/" (the folder holding
 * config, assets, and so on). That folder is not a mod — it is the plugin's data. Without
 * this, it showed up as a second entry with the same name and no metadata at all,
 * cluttering both the list and the exported modlist.
 */
export function listCompanionFolderNames(dir: string): Set<string> {
  if (!fs.existsSync(dir)) return new Set();
  const looseDllBases = new Set<string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".dll")) {
      looseDllBases.add(entry.name.slice(0, -4).toLowerCase());
    }
  }
  return looseDllBases;
}

/**
 * Files in BepInEx/patchers that belong to a client mod.
 *
 * Two sources, in this order:
 *  1. the manifest — when the app installed the mod, we know exactly which files came
 *     with it;
 *  2. the name — for mods installed outside the app, a patcher is usually called
 *     "<ModName>.Prepatch.dll", "<ModName>.Patcher.dll", or just "<ModName>.dll".
 *
 * The name rule requires a word boundary: "Wedge" matches "Wedge.Prepatch.dll" but NOT
 * "WedgeExtras.dll" — moving another mod's patcher would break that other mod.
 */
export function findRelatedPatcherFiles(dir: string, modId: string, manifestFiles: string[] = []): string[] {
  if (!fs.existsSync(dir)) return [];
  if (!modId.replace(/\.dll$/i, "")) return [];

  // The ENTRY each manifest file sits under, not the file's own name. A prepatcher shipped in a
  // folder is recorded as "BepInEx/patchers/MoreBotsPrepatch/MoreBotsPrepatch.dll", and what
  // sits in patchers/ is the folder "MoreBotsPrepatch" — comparing basenames matched a loose
  // file and never a folder, so every folder-shaped prepatcher fell through to the name rule.
  const fromManifest = new Set(
    manifestFiles.map(patcherEntryOfManifestPath).filter((e): e is string => !!e).map((e) => e.toLowerCase())
  );

  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => fromManifest.has(entry.name.toLowerCase()) || patcherNameMatchesMod(entry.name, modId))
    .map((entry) => path.join(dir, entry.name));
}

/**
 * The top-level entry in BepInEx/patchers that a manifest path belongs to — the loose file
 * itself, or the folder it sits in. Undefined for anything outside patchers/.
 */
export function patcherEntryOfManifestPath(relPath: string): string | undefined {
  const m = /^bepinex\/patchers(?:\.disabled)?\/([^/]+)/i.exec(relPath.replace(/\\/g, "/").replace(/^\/+/, ""));
  return m ? m[1] : undefined;
}

/**
 * The name rule: "Wedge" owns "Wedge.Prepatch.dll" and "Wedge/", but NOT "WedgeExtras.dll" —
 * the character right after the mod's name must not be alphanumeric, or another mod's patcher
 * would be moved, copied or deleted along with this one.
 */
export function patcherNameMatchesMod(entryName: string, modId: string): boolean {
  const modBase = modId.replace(/\.dll$/i, "").toLowerCase();
  if (!modBase) return false;
  const base = entryName.toLowerCase().replace(/\.dll$/i, "");
  if (base === modBase) return true;
  return base.startsWith(modBase) && !/[a-z0-9]/.test(base.charAt(modBase.length));
}

/**
 * The files this app recorded as arriving with a mod — its package's manifest, reached through
 * the registry entry's linkedModId. Empty for mods installed by hand, or before files were
 * recorded.
 *
 * Shared by everything that has to know which prepatchers are a mod's own. The sync used to
 * skip this and rely on the name rule alone, which cannot see that MoreBotsPlugin owns
 * MoreBotsPrepatch — so the plugin reached the headless client and its prepatcher never did.
 */
export function manifestFilesForMod(clientRoot: string, modId: string): string[] {
  const manifest = loadManifest(clientRoot);
  const keys = new Set<string>();
  for (const r of loadRegistry(clientRoot)) {
    // Both directions are recorded and neither is complete on its own: a mod points at the
    // manifest of its LATEST install, while each manifest's own row lists every mod that came
    // out of that archive — including older installs the mod no longer points at.
    if (r.id === modId && r.linkedModId) keys.add(r.linkedModId);
    if (r.linkedModIds?.includes(modId)) keys.add(r.id);
  }
  return [...keys].flatMap((key) => manifest[key] ?? []);
}

/** A file or folder in BepInEx/patchers, which is NOT a mod — see `scanPatchers`. */
export interface LocalPatcher {
  /** File or folder name as it sits on disk. Patchers can be either. */
  id: string;
  /** False for anything in patchers.disabled. */
  enabled: boolean;
  version?: string;
}

/**
 * Lists BepInEx/patchers, so prepatchers can be compared against another machine.
 *
 * Deliberately NOT part of `scanMods`. A prepatcher is not a mod: nobody installs one on
 * purpose, it arrives with the mod that ships it, and the scanner folds it into that parent so
 * it does not appear as a separate row people could enable, disable or remove independently —
 * doing any of those to a patcher breaks its parent.
 *
 * That folding is exactly why parity could not see them. The companion lists every patcher file
 * individually while the local side lists none of them, so comparing the two reported mods as
 * missing that were sitting on disk — five of them against the real server, four of which were
 * present the whole time. The answer is not to unfold them into mods but to compare LIKE with
 * LIKE: this folder against that folder, as files.
 */
export function scanPatchers(clientRoot: string): LocalPatcher[] {
  const out: LocalPatcher[] = [];
  for (const [dir, enabled] of [
    [p(clientRoot, CLIENT_PATCHERS_DIR), true],
    [p(clientRoot, CLIENT_PATCHERS_DISABLED_DIR), false]
  ] as [string, boolean][]) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        // A patcher is usually a loose .dll but is sometimes a folder — WTT-ContentBackportPatcher
        // and TarkovDLSS45 both are on the reference install.
        let version: string | undefined;
        if (entry.isDirectory()) {
          version = findFilesRecursive(full, ".dll")
            .map((dll) => readDllModMetadata(dll).version)
            .find(Boolean);
        } else if (entry.name.toLowerCase().endsWith(".dll")) {
          const meta = readDllModMetadata(full);
          version = meta.version ?? meta.assemblyVersion;
        } else {
          continue; // configs and readmes sit here too and are not patchers
        }
        out.push({ id: entry.name, enabled, version });
      }
    } catch {
      /* an unreadable patchers folder is not worth failing a whole scan over */
    }
  }
  return out;
}

/* --------------------------------------------------------------------------
 * Prepatchers as files: contents, ownership and dependencies
 *
 * Everything below exists because of one incident. A headless client had MoreBotsPlugin, synced
 * by this app, but not its prepatcher MoreBotsPrepatch — the name rule cannot connect the two.
 * BlackDiv's prepatcher references MoreBotsPrepatch, so BepInEx refused to run it at preload
 * ("Could not load file or assembly 'MoreBotsPrepatch'"), the game assembly was left without
 * BlackDiv's bot types, and the raid crashed at init on "Requested value 'blackDivAssault' was
 * not found". Parity reported the two installs as matching throughout, because it compared
 * plugins and the plugin WAS on both sides.
 * ----------------------------------------------------------------------- */

/**
 * Prepatchers SPT itself ships. Reported like any other, but never copied: each install gets
 * its own from its own SPT, and one taken from a different SPT build would be wrong for it.
 */
const SPT_OWN_PATCHERS = new Set(["spt-prepatch.dll", "sptushonka-prepatch.dll"]);

export function isSptOwnPatcher(entry: string): boolean {
  return SPT_OWN_PATCHERS.has(entry.toLowerCase());
}

/** One assembly inside BepInEx/patchers. */
export interface PatcherFile {
  /** The top-level file or folder in patchers/ it belongs to — what is copied as a unit. */
  entry: string;
  /** Path relative to BepInEx/patchers, forward slashes. */
  relPath: string;
  bytes: number;
  /**
   * SHA-256 of the contents. Size alone cannot tell two builds apart: compiled assemblies are
   * padded to 512-byte file alignment, so a rebuilt prepatcher routinely keeps its exact size —
   * eight of the nine on the reference install are exact multiples of 512. Prepatchers are a few
   * KB each, so hashing them all costs nothing worth saving.
   */
  hash?: string;
}

function walkDlls(dir: string, rel = ""): { full: string; rel: string }[] {
  let out: { full: string; rel: string }[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out = out.concat(walkDlls(full, r));
    else if (e.name.toLowerCase().endsWith(".dll")) out.push({ full, rel: r });
  }
  return out;
}

/**
 * Every .dll under BepInEx/patchers, recursively — the ACTIVE folder only, since
 * patchers.disabled is never loaded.
 *
 * File level, not entry level, on purpose. A folder-shaped prepatcher whose DLL is gone still
 * leaves its folder behind, and comparing top-level entries would call that folder present.
 * Only DLLs are compared: readmes and licence files sit in these folders too, and a missing
 * THIRD_PARTY_NOTICES.txt is not a reason to say a prepatcher is broken.
 */
export function scanPatcherFiles(clientRoot: string, which: "active" | "disabled" = "active"): PatcherFile[] {
  const dir = p(clientRoot, which === "active" ? CLIENT_PATCHERS_DIR : CLIENT_PATCHERS_DISABLED_DIR);
  if (!fs.existsSync(dir)) return [];
  return walkDlls(dir).map(({ full, rel }) => {
    let bytes = 0;
    let hash: string | undefined;
    try {
      const buf = fs.readFileSync(full);
      bytes = buf.length;
      hash = createHash("sha256").update(buf).digest("hex");
    } catch {
      /* raced with a delete or locked; reported with no hash rather than dropped */
    }
    return { entry: rel.split("/")[0], relPath: rel, bytes, hash };
  });
}

/** Who a prepatcher belongs to, and how that is known. */
export type PatcherOwnership =
  | { kind: "spt" }
  /**
   * "ledger": this app recorded it arriving in that mod's archive — a fact.
   * "name": its name matches an installed plugin by the word-boundary rule — an inference, and
   * labelled as one wherever it is shown.
   */
  | { kind: "mod"; via: "ledger" | "name"; mods: string[] }
  | { kind: "unknown" };

export interface PatcherAttribution {
  /** Keyed by the lowercased entry name. */
  byEntry: Record<string, PatcherOwnership>;
  /**
   * Installed mods the ledger says shipped a given assembly, keyed by its lowercased file name
   * without .dll — whether or not the file is on disk now. This is what lets a missing
   * dependency name the mod to reinstall instead of only saying it is missing.
   */
  byAssembly: Record<string, string[]>;
}

/**
 * Works out which installed mod each prepatcher belongs to.
 *
 * The ledger first, and only through links that are still live: a manifest key counts when a
 * registry entry ties it to a mod that is installed now. A manifest nothing points at any more
 * proves nothing about who owns the file today, so it is not used. Then the name rule. Then
 * nothing — and "unknown" is reported as unknown, never as a best guess.
 */
export function attributePatchers(clientRoot: string, installedClientModIds: string[], entries: string[]): PatcherAttribution {
  return attributePatchersFromLedgers(loadRegistry(clientRoot), loadManifest(clientRoot), installedClientModIds, entries);
}

/**
 * The same rule, applied to ledgers already in hand — another machine's, as its companion sent
 * them, so a plugin pulled from a server brings the prepatchers THAT machine recorded with it.
 * Entries the registry or manifest cannot be read for are skipped rather than trusted.
 */
export function attributePatchersFromLedgers(
  registryInput: unknown[],
  manifestInput: Record<string, string[]>,
  installedClientModIds: string[],
  entries: string[]
): PatcherAttribution {
  const installed = new Map(installedClientModIds.map((id) => [id.toLowerCase(), id]));
  const manifest = manifestInput;
  const registry = registryInput.filter(
    (r): r is RegistryEntry => !!r && typeof r === "object" && typeof (r as RegistryEntry).id === "string"
  );

  const ownersOfKey = new Map<string, Set<string>>();
  const link = (key: string, modId: string) => {
    const real = installed.get(modId.toLowerCase());
    if (!real || !manifest[key]) return;
    if (!ownersOfKey.has(key)) ownersOfKey.set(key, new Set());
    ownersOfKey.get(key)!.add(real);
  };
  for (const r of registry) {
    if (r.linkedModId) link(r.linkedModId, r.id);
    for (const id of r.linkedModIds ?? []) link(r.id, id);
  }

  const ledgerByEntry = new Map<string, Set<string>>();
  const byAssembly: Record<string, string[]> = {};
  for (const [key, owners] of ownersOfKey) {
    for (const file of manifest[key] ?? []) {
      const entry = patcherEntryOfManifestPath(file);
      if (!entry) continue;
      const e = entry.toLowerCase();
      if (!ledgerByEntry.has(e)) ledgerByEntry.set(e, new Set());
      owners.forEach((o) => ledgerByEntry.get(e)!.add(o));
      if (file.toLowerCase().endsWith(".dll")) {
        const asm = path.posix.basename(file.replace(/\\/g, "/")).slice(0, -4).toLowerCase();
        byAssembly[asm] = [...new Set([...(byAssembly[asm] ?? []), ...owners])];
      }
    }
  }

  const byEntry: Record<string, PatcherOwnership> = {};
  for (const entry of entries) {
    const e = entry.toLowerCase();
    if (byEntry[e]) continue;
    if (isSptOwnPatcher(entry)) {
      byEntry[e] = { kind: "spt" };
      continue;
    }
    const ledger = ledgerByEntry.get(e);
    if (ledger?.size) {
      byEntry[e] = { kind: "mod", via: "ledger", mods: [...ledger] };
      continue;
    }
    const named = installedClientModIds.filter((id) => patcherNameMatchesMod(entry, id));
    byEntry[e] = named.length ? { kind: "mod", via: "name", mods: named } : { kind: "unknown" };
  }
  return { byEntry, byAssembly };
}

/**
 * References no install is expected to supply from its own folders: the runtime provides them.
 * Kept narrow on purpose — "Microsoft.*" as a whole would also swallow libraries mods really do
 * depend on (FixPluginTypesSerialization references Microsoft.Deployment.Compression).
 */
const FRAMEWORK_ASSEMBLY = /^(mscorlib|netstandard|system|system\..+|microsoft\.csharp|microsoft\.visualbasic|microsoft\.win32\..+)$/i;

export function isFrameworkAssembly(name: string): boolean {
  return FRAMEWORK_ASSEMBLY.test(name);
}

export interface PatcherReferenceCheck {
  entry: string;
  relPath: string;
  assemblyName?: string;
  /** False for a native DLL, which has no assembly references to check. */
  managed: boolean;
  /** References that resolve nowhere. Undefined when the assembly could not be read. */
  unresolved?: string[];
}

export interface PatcherReferenceScan {
  files: PatcherReferenceCheck[];
  /** Lowercased assembly name -> the patchers/ file that provides it. */
  providers: Record<string, { entry: string; relPath: string }>;
  /** Every lowercased assembly name this install can resolve, wherever from. */
  available: string[];
}

function dllBaseNames(dir: string, recursive: boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  if (recursive) return walkDlls(dir).map((f) => path.basename(f.rel).slice(0, -4).toLowerCase());
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith(".dll"))
      .map((n) => n.slice(0, -4).toLowerCase());
  } catch {
    return [];
  }
}

/**
 * Checks that every prepatcher's assembly references resolve on this install.
 *
 * Resolved against BepInEx/patchers (recursively — folder-shaped prepatchers are the norm),
 * BepInEx/core, and the game's EscapeFromTarkov_Data/Managed, plus whatever the assembly embeds
 * in itself. Framework assemblies are skipped. patchers.disabled does NOT count: nothing in it
 * is loaded, so a dependency sitting there is as absent as one that was never installed.
 *
 * Prepatchers are matched by their declared assembly name as well as their file name, because
 * that is what a reference names. Core and Managed are matched by file name only — reading
 * every game assembly's metadata on each scan would cost more than it could find: on the
 * reference install all 170 Managed and 12 core assemblies are named exactly as their files.
 */
export function checkPatcherReferences(clientRoot: string): PatcherReferenceScan {
  const patchersDir = p(clientRoot, CLIENT_PATCHERS_DIR);
  const files = walkDlls(patchersDir);

  const read = files.map(({ full, rel }) => {
    let info: ReturnType<typeof readAssemblyReferences>;
    try {
      info = readAssemblyReferences(fs.readFileSync(full));
    } catch {
      info = { managed: true }; // could not even read the bytes: unreadable, not clean
    }
    return { rel, entry: rel.split("/")[0], info };
  });

  const providers: Record<string, { entry: string; relPath: string }> = {};
  const available = new Set<string>();
  for (const { rel, entry, info } of read) {
    const names = [path.posix.basename(rel).slice(0, -4).toLowerCase()];
    if (info.name) names.push(info.name.toLowerCase());
    for (const n of names) {
      available.add(n);
      providers[n] ??= { entry, relPath: rel };
    }
  }
  dllBaseNames(path.join(clientRoot, "BepInEx", "core"), true).forEach((n) => available.add(n));
  dllBaseNames(path.join(clientRoot, "EscapeFromTarkov_Data", "Managed"), false).forEach((n) => available.add(n));
  // SPT 5.0 is IL2CPP: the game's own assemblies are generated into BepInEx/interop on the first
  // launch. Until that has happened they exist nowhere, so an unresolved name proves nothing.
  const interop = dllBaseNames(path.join(clientRoot, "BepInEx", "interop"), false);
  interop.forEach((n) => available.add(n));
  const interopPending = interop.length === 0 && fs.existsSync(path.join(clientRoot, "GameAssembly.dll"));

  const checks: PatcherReferenceCheck[] = read.map(({ rel, entry, info }) => {
    if (!info.managed) return { entry, relPath: rel, managed: false, unresolved: [] };
    if (!info.references) return { entry, relPath: rel, assemblyName: info.name, managed: true };
    const embedded = (info.embeddedResources ?? []).map((r) => r.toLowerCase());
    const unresolved = info.references
      .map((r) => r.name)
      .filter((name) => {
        const n = name.toLowerCase();
        if (isFrameworkAssembly(name) || available.has(n)) return false;
        // Costura-style and plain embedding both put "<name>.dll" somewhere in the resource name.
        return !embedded.some((res) => res.includes(`${n}.dll`));
      });
    // Undefined is "could not check", which is the truth before the first launch.
    if (interopPending && unresolved.length) return { entry, relPath: rel, assemblyName: info.name, managed: true };
    return { entry, relPath: rel, assemblyName: info.name, managed: true, unresolved: [...new Set(unresolved)] };
  });

  return { files: checks, providers, available: [...available] };
}

/**
 * Copies one top-level prepatcher entry — a loose file or a whole folder — from the main
 * install's BepInEx/patchers to the headless client's. A folder is REPLACED rather than merged,
 * for the same reason plugin folders are: a stale DLL left underneath is its own bug.
 */
export function copyPatcherEntryToHeadless(
  mainClientRoot: string,
  headlessRoot: string,
  entry: string
): { success: boolean; message: string } {
  if (path.resolve(mainClientRoot) === path.resolve(headlessRoot)) {
    return { success: false, message: "The main install and the headless client are the same folder." };
  }
  if (isSptOwnPatcher(entry)) {
    return { success: false, message: `"${entry}" is SPT's own prepatcher; each install keeps its own.` };
  }
  if (!entry || entry.includes("/") || entry.includes("\\") || entry === "." || entry === "..") {
    return { success: false, message: `"${entry}" is not a prepatcher entry.` };
  }
  const source = path.join(p(mainClientRoot, CLIENT_PATCHERS_DIR), entry);
  if (!fs.existsSync(source)) return { success: false, message: `"${entry}" is not in the main install's BepInEx/patchers.` };
  const targetDir = p(headlessRoot, CLIENT_PATCHERS_DIR);
  const target = path.join(targetDir, entry);
  try {
    ensureDir(targetDir);
    if (fs.statSync(source).isDirectory()) {
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      copyRecursive(source, target);
    } else {
      fs.copyFileSync(source, target);
    }
  } catch (err: any) {
    return { success: false, message: `Couldn't copy prepatcher "${entry}": ${err?.message ?? err}` };
  }
  return { success: true, message: `Copied prepatcher "${entry}" to the headless client.` };
}

export interface ReferencedPatcherCopy {
  entry: string;
  /** The assembly that was missing. */
  reference: string;
  /** The headless prepatchers that needed it. */
  neededBy: string[];
}

/**
 * Brings across the prepatchers that the headless client's own prepatchers reference and do not
 * have, taking them from the main install's patchers/ — and repeats, since a copied prepatcher
 * can have dependencies of its own.
 *
 * Only a reference the main install can supply FROM patchers/ is acted on. One that is missing
 * on the main install too cannot be fixed by copying; that is left for the report, which names
 * the mod to reinstall where the ledger knows it.
 *
 * `startFrom` limits the walk to the dependencies of particular entries — a single-plugin sync
 * should not go and repair other mods' prepatchers on the side.
 */
export function copyReferencedPatchersToHeadless(
  mainClientRoot: string,
  headlessRoot: string,
  startFrom?: string[]
): { copied: ReferencedPatcherCopy[]; failed: string[] } {
  const main = checkPatcherReferences(mainClientRoot);
  const copied: ReferencedPatcherCopy[] = [];
  const failed: string[] = [];
  const scope = startFrom ? new Set(startFrom.map((e) => e.toLowerCase())) : undefined;
  const tried = new Set<string>();

  for (let round = 0; round < 10; round++) {
    const headless = checkPatcherReferences(headlessRoot);
    const wanted = new Map<string, { reference: string; neededBy: string[] }>();
    for (const file of headless.files) {
      if (scope && !scope.has(file.entry.toLowerCase())) continue;
      for (const ref of file.unresolved ?? []) {
        const provider = main.providers[ref.toLowerCase()];
        if (!provider || isSptOwnPatcher(provider.entry)) continue;
        const key = provider.entry.toLowerCase();
        if (tried.has(key)) continue;
        const w = wanted.get(key) ?? { reference: ref, neededBy: [] };
        w.neededBy.push(file.assemblyName ?? file.relPath);
        wanted.set(key, w);
      }
    }
    if (!wanted.size) break;
    for (const [key, w] of wanted) {
      tried.add(key);
      const provider = main.providers[w.reference.toLowerCase()];
      const result = copyPatcherEntryToHeadless(mainClientRoot, headlessRoot, provider.entry);
      if (result.success) {
        copied.push({ entry: provider.entry, reference: w.reference, neededBy: w.neededBy });
        // Its own dependencies are in scope from here on.
        scope?.add(key);
      } else {
        failed.push(result.message);
      }
    }
  }
  return { copied, failed };
}

export function isProtectedClientEntry(name: string): boolean {
  return PROTECTED_CLIENT_PLUGIN_NAMES.has(name.toLowerCase());
}

/**
 * A relative path (inside the mod's archive) that would land on top of SPT's client core
 * — "BepInEx/plugins/spt/..." or "BepInEx/plugins/spt-core.dll".
 *
 * Some mods package SPT's entire tree alongside their own files, including a (usually
 * older) copy of these. Without this check, installing such a mod overwrote the user's
 * core and the game started reporting
 * "spt-core.dll file version doesn't match what was expected".
 *
 * This is distinct from the protection that already existed: that one prevents LISTING
 * and REMOVING the core; this one prevents OVERWRITING it during installation.
 */
function isProtectedInstancePath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  const pluginsAt = parts.findIndex((seg, i) => seg === "plugins" && parts[i - 1] === "bepinex");
  if (pluginsAt === -1) return false;
  const next = parts[pluginsAt + 1];
  return next !== undefined && PROTECTED_CLIENT_PLUGIN_NAMES.has(next);
}

function p(sptPath: string, parts: string[]): string {
  return path.join(sptPath, ...parts);
}

function ensureDir(dirPath: string) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Reads version/author from the mod's package.json, when present. Best-effort: client
 * mods (BepInEx) rarely have one, so this returns empty without erroring in those cases.
 */
/* --------------------------------------------------------------------------
 * Reading mod metadata.
 *
 * SPT 3.x mods shipped a package.json with name/version/author. In SPT 4.0 mods became
 * .NET assemblies and that information moved INSIDE the DLL, into the mod's metadata
 * class (ModMetadata / BepInPlugin), stored as UTF-16 strings in the assembly:
 *
 *   "com.toha3673.unbreakablekeys"  <- GUID
 *   "Unbreakable Keys"              <- name
 *   "Toha3673"                      <- author
 *   "2.0.0"                         <- mod version
 *   "~4.0.0"                        <- supported SPT version
 *
 * Important: the PE's AssemblyVersion/FileVersion CANNOT be used here. In a real mod that
 * was checked, the assembly claimed 0.0.1.0 while the published version was 2.0.0 — the
 * author simply does not version the assembly. The value that counts is the one declared
 * in the metadata class.
 * ------------------------------------------------------------------------ */

/**
 * What the place a mod came FROM said about it. Named for Forge because that was the only
 * source when it was written; a GitHub release fills the same role and sets `origin`
 * accordingly, which is what keeps the recorded version honest about where it came from.
 */
export interface ForgeInstallInfo {
  name?: string;
  author?: string;
  version?: string;
  guid?: string;
  /** Defaults to "forge" when a version is supplied and this is not set. */
  origin?: VersionOrigin;
  /** The release or mod page, kept so the mod can be checked for updates later. */
  sourceUrl?: string;
}

export interface DllModMetadata {
  guid?: string;
  name?: string;
  author?: string;
  version?: string;
  sptVersion?: string;
  /** The assembly's own version — a last resort, never a substitute for a declared one. */
  assemblyVersion?: string;
}

const DLL_VERSION_RE = /^\d+\.\d+(\.\d+)?(\.\d+)?$/;
const DLL_CONSTRAINT_RE = /^[~^>=<]/;
const DLL_GUID_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_-]+){1,4}$/i;

// Extracts printable UTF-16LE strings — this is how .NET stores code literals in the #US
// heap, and where the mod's metadata ends up.
function extractUtf16Strings(buffer: Buffer, minLen = 3, maxLen = 120): string[] {
  const out: string[] = [];
  let current: number[] = [];
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    const lo = buffer[i];
    const printable = buffer[i + 1] === 0 && lo >= 0x20 && lo <= 0x7e;
    if (printable) {
      current.push(lo);
      if (current.length > maxLen) current = [];
    } else {
      if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
      current = [];
    }
  }
  if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
  return out;
}

const DLL_LICENSE_RE = /^(MIT|ISC|Apache|GPL|LGPL|AGPL|BSD|MPL|Unlicense|CC0|WTFPL|Zlib|Proprietary)[-\s0-9.]*$/i;

// Extracts ASCII/UTF-8 strings — where attribute arguments live (the #Blob heap), used by
// the BepInPlugin attribute on client mods.
function extractAsciiStrings(buffer: Buffer, minLen = 3, maxLen = 120): string[] {
  const out: string[] = [];
  let current: number[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const byte = buffer[i];
    if (byte >= 0x20 && byte <= 0x7e) {
      current.push(byte);
      if (current.length > maxLen) current = [];
    } else {
      if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
      current = [];
    }
  }
  if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
  return out;
}

function looksLikeModGuid(value: string): boolean {
  if (!DLL_GUID_RE.test(value)) return false;
  if (/^(system|microsoft|mscorlib|netstandard|newtonsoft|unityengine|bepinex|comfort|eft)\./i.test(value)) return false;
  if (/\.(dll|exe|json|jsonc|md|txt|cs|pdb|png|cfg)$/i.test(value)) return false;
  return true;
}

// A plausible mod name — rejects neighbouring strings that clearly are NOT a name (a log
// message, a VS_VERSION_INFO field, a path, a sentence).
function looksLikeModName(value: string): boolean {
  if (!value || value.length > 60) return false;
  if (/[[\]{}<>:;/\\|=]/.test(value)) return false;
  if (value.trim().split(/\s+/).length > 6) return false;
  if (/\.(dll|exe|json|jsonc|md|txt|cs|pdb|png|cfg)$/i.test(value)) return false;
  if (/^(InternalName|ProductName|FileDescription|CompanyName|OriginalFilename|LegalCopyright|FileVersion|ProductVersion|Assembly Version|Translation|VarFileInfo|StringFileInfo|VS_VERSION_INFO|ModMetadata|AllowMultiple)$/i.test(value)) return false;
  return /[a-zA-Z]/.test(value);
}

/**
 * Server mod (SPT 4.0): the values sit as UTF-16 literals right after the "ModMetadata"
 * marker. THE FIELD ORDER VARIES from mod to mod, because it depends on how the author
 * wrote the initialiser — verified across two mods by the same author:
 *
 *   bosseshavelegamedals: ModMetadata, " { ", GUID, name, author, version, ~spt, MIT
 *   brightlasers:         ModMetadata, " { ", name, author, version, ~spt, MIT, GUID
 *
 * So reading by fixed offset from the GUID does NOT work (that is what left half the mods
 * blank). We anchor on the "ModMetadata" marker and classify each string by SHAPE; the
 * leftover text is name and author, in that order (consistent across the mods checked).
 */
function parseServerModMetadata(utf16: string[]): DllModMetadata | null {
  const anchor = utf16.findIndex((v) => v === "ModMetadata");
  if (anchor === -1) return null;
  const window = utf16.slice(anchor + 1, anchor + 10);

  const guid = window.find(looksLikeModGuid);
  const version = window.find((v) => DLL_VERSION_RE.test(v));
  const sptVersion = window.find((v) => DLL_CONSTRAINT_RE.test(v) && /\d/.test(v));
  const textual = window.filter(
    (v) =>
      // Excludes ANY GUID-shaped string, not just the chosen one — mods that declare a
      // dependency have more than one, and the second was being treated as "author".
      !looksLikeModGuid(v) &&
      !DLL_VERSION_RE.test(v) &&
      !DLL_CONSTRAINT_RE.test(v) &&
      !DLL_LICENSE_RE.test(v) &&
      !/^https?:/i.test(v) &&
      looksLikeModName(v)
  );
  if (!guid && !version) return null;
  return { guid, name: textual[0], author: textual[1], version, sptVersion };
}

/**
 * Client mod (BepInEx): [BepInPlugin(GUID, Name, Version)]. Attribute arguments are
 * compile-time constants stored in the #Blob heap as UTF-8 — NOT UTF-16 — which is why
 * reading only UTF-16 found nothing in these mods. The three values sit adjacent to each
 * other, and the GUID is lowercase by convention (which distinguishes it from the
 * assembly's own PascalCase namespaces, e.g. "DrakiaXYZ.BigBrain").
 * This format has no author field — we leave it empty rather than inventing one.
 */
function parseClientModMetadata(ascii: string[]): DllModMetadata | null {
  // Collects ALL plausible (guid, name, version) blocks and keeps the one with the most
  // "qualified" GUID (the most reverse-domain segments).
  //
  // Requiring 3+ segments, as before, served to skip a decoy block some assemblies carry
  // ahead of the real one — but it discarded legitimate two-segment GUIDs
  // ("Kat.BetterAmmoLoadingList", "Tosox.DynamicItemWeights"), leaving those mods with no
  // version at all in the list. Picking the most qualified solves both: in IcyClawz the
  // decoy has 2 segments and the real one has 3, so the real one wins.
  const candidates: { meta: DllModMetadata; segments: number }[] = [];
  for (let i = 0; i < ascii.length - 2; i++) {
    const value = ascii[i];
    if (!looksLikeModGuid(value)) continue;
    const name = ascii[i + 1];
    const version = ascii[i + 2];
    if (!looksLikeModName(name) || !DLL_VERSION_RE.test(version)) continue;
    candidates.push({ meta: { guid: value, name, version }, segments: value.split(".").length });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.segments - a.segments);
  return candidates[0].meta;
}

export function parseModMetadataFromStrings(utf16: string[], ascii: string[] = []): DllModMetadata {
  return parseServerModMetadata(utf16) ?? parseClientModMetadata(ascii) ?? {};
}

export function readDllModMetadata(dllPath: string): DllModMetadata {
  try {
    const buffer = fs.readFileSync(dllPath);
    if (buffer.length < 2 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) return {}; // not a PE ("MZ")

    // Preferred: read the declared identity out of the CLI metadata tables. This is exact
    // — an attribute argument or a property assignment, not a string that looked right.
    const parsed = readAssemblyModMetadata(buffer);
    if (parsed?.guid) {
      return {
        guid: parsed.guid,
        name: parsed.name,
        author: parsed.author,
        version: parsed.version,
        sptVersion: parsed.sptVersion,
        assemblyVersion: parsed.assemblyVersion
      };
    }

    // Fallback: the original string-scanning heuristic. Deliberately kept rather than
    // deleted — it still covers obfuscated assemblies, unusual build shapes, and any case
    // the parser does not yet understand. Losing a result outright would be worse than an
    // imprecise one, and the parser's output is preferred whenever it produces a GUID.
    const scanned = parseModMetadataFromStrings(extractUtf16Strings(buffer), extractAsciiStrings(buffer));
    // Merge: prefer anything the parser did establish, fill the rest from the scan.
    return {
      guid: parsed?.guid ?? scanned.guid,
      name: parsed?.name ?? scanned.name,
      author: parsed?.author ?? scanned.author,
      version: parsed?.version ?? scanned.version,
      sptVersion: parsed?.sptVersion ?? scanned.sptVersion,
      // Carried on this path too. It used to be returned ONLY when a BepInPlugin GUID was found,
      // which excluded precisely the files that have no such attribute — prepatchers. The
      // companion reads their assembly version happily, so the two sides disagreed about whether
      // a patcher had a version at all, and every one of them compared as "can't compare".
      assemblyVersion: parsed?.assemblyVersion
    };
  } catch {
    return {};
  }
}

function readModMetadata(modPath: string): {
  version?: string;
  assemblyVersion?: string;
  author?: string;
  guid?: string;
  declaredName?: string;
  sptVersion?: string;
} {
  try {
    if (!fs.existsSync(modPath)) return {};

    // A client mod can be a loose .dll with no folder of its own.
    if (!fs.statSync(modPath).isDirectory()) {
      if (modPath.toLowerCase().endsWith(".dll")) {
        const meta = readDllModMetadata(modPath);
        return {
          version: meta.version,
          assemblyVersion: meta.assemblyVersion,
          author: meta.author,
          guid: meta.guid,
          declaredName: meta.name,
          sptVersion: meta.sptVersion
        };
      }
      return {};
    }

    /*
     * The DLL FIRST, package.json second.
     *
     * This order was the other way round, from when 3.x mods were the norm, and it cost a real
     * bug. A 4.x mod that ALSO ships a vestigial package.json returned from that branch with no
     * GUID and the package's version — so FWKnightMaskFix read as "FWKnightMaskFix" 1.0.0 with
     * no guid at all, while the DLL beside it declared com.umbigopreto.facetheknightmaskfix,
     * "Face the Knight - Mask Fix", 2.0.0.
     *
     * Two consequences, both quiet. The declared version was simply wrong. And with no guid
     * there was nothing to match the server's declared ModGuid against, so one mod produced two
     * rows in the server comparison: "Not on server" on the left, "Missing here" with an Install
     * button on the right, at the same version.
     *
     * Nothing loses a source by this swap. A genuine 3.x mod has no DLL to read and still falls
     * through; so does a 4.x mod whose DLL cannot be parsed. The authoritative source is simply
     * asked first, and package.json now fills only what the DLL did not say.
     */
    for (const dll of findFilesRecursive(modPath, ".dll")) {
      const meta = readDllModMetadata(dll);
      if (meta.version || meta.guid) {
        return {
          version: meta.version,
          assemblyVersion: meta.assemblyVersion,
          author: meta.author,
          guid: meta.guid,
          declaredName: meta.name,
          sptVersion: meta.sptVersion
        };
      }
    }

    // SPT 3.x, and any 4.x mod whose DLL told us nothing.
    const pkgPath = path.join(modPath, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
      if (typeof pkg.version === "string") {
        return { version: pkg.version, author, declaredName: typeof pkg.name === "string" ? pkg.name : undefined };
      }
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Resolves the absolute path (folder or file) of an already-scanned mod, accounting for
 * whether it is enabled or disabled. Used by "Open folder" and other one-off actions.
 */
export function resolveModPath(
  clientRoot: string,
  serverRoot: string,
  mod: Pick<ModInfo, "id" | "type" | "enabled">
): string {
  const isServer = mod.type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const dir = p(
    base,
    mod.enabled ? (isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR) : isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR
  );
  return path.join(dir, mod.id);
}
const SERVER_EXE_CANDIDATES = ["SPT.Server.exe", "Aki.Server.exe"];
const CLIENT_EXE_CANDIDATES = ["EscapeFromTarkov.exe"];

function hasClientMarkers(dir: string): boolean {
  return CLIENT_EXE_CANDIDATES.some((exe) => fs.existsSync(path.join(dir, exe))) || fs.existsSync(path.join(dir, "BepInEx"));
}

function hasServerMarkers(dir: string): boolean {
  return SERVER_EXE_CANDIDATES.some((exe) => fs.existsSync(path.join(dir, exe))) || fs.existsSync(path.join(dir, "user"));
}

export function validateSptPath(sptPath: string): { valid: boolean; reason?: string } {
  if (!fs.existsSync(sptPath)) {
    return { valid: false, reason: "Folder does not exist." };
  }
  if (!fs.statSync(sptPath).isDirectory()) {
    return { valid: false, reason: "The selected path is not a folder." };
  }

  const valid = hasClientMarkers(sptPath) || hasServerMarkers(sptPath);

  if (!valid) {
    return {
      valid: false,
      reason:
        "This does not look like a valid SPT instance. Expected to find SPT.Server.exe, EscapeFromTarkov.exe, or the user/ and BepInEx/ folders together."
    };
  }
  return { valid: true };
}

export interface SptInstancePaths {
  clientRoot: string; // where BepInEx/ and the game executable live
  serverRoot: string; // where SPT.Server.exe and user/ live — same as clientRoot in the vast majority of cases
  split: boolean; // true when client and server sit in different folders
}

/**
 * Works out where the client files (BepInEx/, game exe) and server files (SPT.Server.exe,
 * user/) live, starting from the folder the user picked. In most installations both sit
 * together in the same folder. But SPT 4.x's official installer can create a "split"
 * layout: the client in the chosen folder, and the server in a subfolder (usually also
 * called "SPT") one level down. If that is not handled separately, server mods
 * (user/mods/...) end up installed in the wrong place — the real server never sees them,
 * because it runs from inside the subfolder.
 */
export function resolveSptInstance(chosenPath: string): { instance: SptInstancePaths; autoDetected: boolean } | null {
  if (!fs.existsSync(chosenPath) || !fs.statSync(chosenPath).isDirectory()) return null;

  const chosenHasClient = hasClientMarkers(chosenPath);
  const chosenHasServer = hasServerMarkers(chosenPath);

  // Common case: everything is already in the chosen folder.
  if (chosenHasClient && chosenHasServer) {
    return { instance: { clientRoot: chosenPath, serverRoot: chosenPath, split: false }, autoDetected: false };
  }

  let clientRoot = chosenHasClient ? chosenPath : undefined;
  let serverRoot = chosenHasServer ? chosenPath : undefined;

  const subEntries = fs.readdirSync(chosenPath, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const entry of subEntries) {
    const candidate = path.join(chosenPath, entry.name);
    if (!clientRoot && hasClientMarkers(candidate)) clientRoot = candidate;
    if (!serverRoot && hasServerMarkers(candidate)) serverRoot = candidate;
  }

  if (clientRoot && serverRoot) {
    const split = clientRoot !== serverRoot;
    const autoDetected = clientRoot !== chosenPath || serverRoot !== chosenPath;
    return { instance: { clientRoot, serverRoot, split }, autoDetected };
  }

  // Only one of the two was found (e.g. client only, if the server has never run) — use
  // the same path for both, preserving the previous behaviour for that case.
  const single = clientRoot || serverRoot;
  if (single) {
    return { instance: { clientRoot: single, serverRoot: single, split: false }, autoDetected: single !== chosenPath };
  }

  return null;
}

// --- Local registry of mods installed through the app (so we can tell them apart from "installed manually") ---
function getRegistryPath(sptPath: string): string {
  return path.join(sptPath, ".spt-mod-manager-registry.json");
}

function loadRegistry(sptPath: string): RegistryEntry[] {
  const regPath = getRegistryPath(sptPath);
  if (!fs.existsSync(regPath)) return [];
  try {
    return JSON.parse(fs.readFileSync(regPath, "utf-8"));
  } catch {
    return [];
  }
}

function saveRegistry(sptPath: string, entries: RegistryEntry[]) {
  fs.writeFileSync(getRegistryPath(sptPath), JSON.stringify(entries, null, 2), "utf-8");
}

/**
 * Records a mod installed from a preset payload.
 *
 * Exported because installing from a payload is a THIRD install path, and the first two both
 * shipped recording nothing until it was noticed: `performMerge` had its own addToRegistry
 * calls that were never instrumented, and before that `forgeVersion` was only ever set by the
 * Forge browse flow.
 *
 * It also has to exist for a reason peculiar to payloads. A payload install rewrites every
 * file, so mtimes change even when the bytes are identical — and the ledger's fingerprint is
 * deliberately stat-only. Without re-recording here, installing a preset would mark every mod
 * it touched `stale-record` and fall back to whatever the mod declares about itself, which is
 * exactly what the ledger exists to stop trusting. The preset knows the version AND carries a
 * content hash for it, so this is the best-evidenced install path of the three.
 */
export function recordPayloadInstall(
  sptPath: string,
  entry: { id: string; type: ModType; installedPath: string; version?: string; presetName?: string; payloadHash?: string }
): void {
  const existing = loadRegistry(sptPath).find((e) => e.id === entry.id && e.type === entry.type);
  addToRegistry(sptPath, {
    ...(existing ?? { id: entry.id, type: entry.type, installedAt: new Date().toISOString() }),
    id: entry.id,
    type: entry.type,
    installedVersion: entry.version ?? existing?.installedVersion,
    versionOrigin: entry.version ? "preset" : existing?.versionOrigin,
    versionEvidence: entry.version
      ? `Preset${entry.presetName ? ` "${entry.presetName}"` : ""}${entry.payloadHash ? ` — payload ${entry.payloadHash.slice(0, 12)}` : ""}`
      : existing?.versionEvidence,
    fingerprint: fingerprintPath(entry.installedPath)
  } as RegistryEntry);
}

/**
 * Records a mod pulled straight from a server.
 *
 * The best-evidenced install path there is. Everything else infers a version — from an archive
 * name, from what the mod declares, from which catalogue build was chosen — whereas here the
 * files came from the machine being matched and the version is the one THAT machine recorded for
 * them. Nothing was looked up and nothing was guessed, so the evidence names the server.
 */
export function recordServerPullInstall(
  sptPath: string,
  entry: { id: string; type: ModType; installedPath: string; version?: string; serverUrl: string }
): void {
  const existing = loadRegistry(sptPath).find((e) => e.id === entry.id && e.type === entry.type);
  addToRegistry(sptPath, {
    ...(existing ?? { id: entry.id, type: entry.type, installedAt: new Date().toISOString() }),
    id: entry.id,
    type: entry.type,
    installedAt: new Date().toISOString(),
    installedVersion: entry.version ?? existing?.installedVersion,
    versionOrigin: entry.version ? "server" : existing?.versionOrigin,
    versionEvidence: entry.version ? `Pulled from ${entry.serverUrl}` : existing?.versionEvidence,
    // Re-fingerprinted, or the very next scan reports the mod as `stale-record` and falls back to
    // whatever it declares about itself — which is the guess the ledger exists to replace.
    fingerprint: fingerprintPath(entry.installedPath)
  } as RegistryEntry);
}

/**
 * Records a plugin copied from the main install into the HEADLESS client's own ledger.
 *
 * Until this existed the sync wrote files and recorded nothing, so the headless ledger either
 * had no entry or had one whose fingerprint no longer matched. Either way the next headless scan
 * fell through to what the plugin DECLARES about itself — the guess the ledger exists to replace.
 *
 * Both reported symptoms were this one gap:
 *   * WTT-ArmoryClient synced at 3.0.0 read back as 2.0.5, because 2.0.5 is what its
 *     [BepInPlugin] still says and the author never bumped it.
 *   * BorkelRNVG lost the "+spt4.0" half of "3.0.3+spt4.0" — that suffix is the CATALOGUE's
 *     version string and only ever existed in the ledger; the DLL declares a plain 3.0.2.
 * So it was never a problem with parsing text in a version. It was the record going missing,
 * and the declared value that replaced it happening to look like a truncation.
 *
 * The version recorded is the one the MAIN install resolved. That is the point of the sync: the
 * headless is a copy of main, so main's evidence is the headless's evidence.
 */
export function recordHeadlessSyncInstall(
  headlessRoot: string,
  entry: { id: string; type: ModType; installedPath: string; version?: string }
): void {
  const existing = loadRegistry(headlessRoot).find((e) => e.id === entry.id && e.type === entry.type);
  addToRegistry(headlessRoot, {
    ...(existing ?? { id: entry.id, type: entry.type, installedAt: new Date().toISOString() }),
    id: entry.id,
    type: entry.type,
    installedAt: new Date().toISOString(),
    // CLEARED rather than carried when main has no version to give. The files underneath any
    // previous value have just been replaced, so it no longer describes what is on disk — and
    // keeping it while re-fingerprinting below would promote a stale version to a trusted one.
    // That is worse than the gap it papers over, because nothing downstream would mark it.
    installedVersion: entry.version,
    versionOrigin: entry.version ? "headless-sync" : undefined,
    versionEvidence: entry.version ? `Synced from the main install, which had ${entry.version}` : undefined,
    // Re-fingerprinted against what was just written, or the very next scan calls it stale.
    fingerprint: fingerprintPath(entry.installedPath)
  } as RegistryEntry);
}

export interface SupersededMod {
  /** The GUID both copies declare — the evidence that they are one mod. */
  guid: string;
  /** The folder that just arrived. */
  installed: { id: string; type: ModType };
  /** The older folder that is now a duplicate of it. */
  superseded: { id: string; type: ModType; version?: string };
}

/**
 * Finds an older copy of a mod that has just been installed under a DIFFERENT folder name.
 *
 * Mods rename their own folders between releases — DynamicMaps shipped as `DynamicMaps` and
 * later as `DynamicMaps-1.1.3`. An install matches nothing by folder name, so the new copy
 * lands beside the old one and BepInEx loads both: two plugins, same GUID, and behaviour that
 * looks like the mod being broken rather than being installed twice.
 *
 * Identity here is the GUID and nothing else. It is the same evidence `detectConflicts`
 * already trusts for duplicates, and the only thing that survives a folder rename.
 *
 * This REPORTS; it does not delete. Removing files the user did not ask to remove, during an
 * install, is a different and much worse failure than leaving a duplicate — especially since
 * a mod may legitimately ship two folders in one archive, which is why anything installed by
 * the same operation is excluded rather than flagged against itself.
 */
export function findSupersededByGuid(
  clientRoot: string,
  serverRoot: string,
  justInstalled: { id: string; type: ModType }[],
  /**
   * The installed set, when the caller already has one. Supplied by the tests so the
   * GROUPING can be exercised without forging real .NET assemblies — GUIDs are read from
   * PE/CLI metadata, and reading them is covered separately.
   */
  scanned?: ModInfo[]
): SupersededMod[] {
  if (justInstalled.length === 0) return [];
  const mods = scanned ?? scanMods(clientRoot, serverRoot);
  const fresh = new Set(justInstalled.map((m) => `${m.type}:${m.id.toLowerCase()}`));

  const byGuid = new Map<string, ModInfo[]>();
  for (const mod of mods) {
    if (!mod.guid) continue; // no guid, no claim of identity — never guess from a name here
    const key = mod.guid.toLowerCase();
    const list = byGuid.get(key);
    if (list) list.push(mod);
    else byGuid.set(key, [mod]);
  }

  const out: SupersededMod[] = [];
  for (const [guid, group] of byGuid) {
    if (group.length < 2) continue;
    const arrived = group.filter((m) => fresh.has(`${m.type}:${m.id.toLowerCase()}`));
    const older = group.filter((m) => !fresh.has(`${m.type}:${m.id.toLowerCase()}`));
    // Both halves of one archive sharing a guid is normal; only an OLD folder that the new
    // install has replaced in spirit but not on disk is worth reporting.
    if (arrived.length === 0 || older.length === 0) continue;
    for (const stale of older) {
      out.push({
        guid,
        installed: { id: arrived[0].id, type: arrived[0].type },
        superseded: { id: stale.id, type: stale.type, version: stale.version }
      });
    }
  }
  return out;
}

/**
 * Refreshes a mod's fingerprint without touching what was recorded about its version.
 *
 * For when a mod's FOLDER changed but the mod did not. An addon that merges into its parent
 * adds files to the parent's directory, which changes the parent's stat fingerprint, so the
 * ledger concludes its record no longer describes what is on disk and downgrades it to
 * `stale-record` — falling back to whatever the mod declares about itself, which is exactly
 * what the ledger exists to stop trusting. Measured on the reference install: installing four
 * addons left ManimalIcebreaker and SAIN stale, both at the correct version.
 *
 * The version, its origin and its evidence are kept deliberately. Nothing about the parent's
 * identity changed — only the bytes beside it — so re-deriving them would discard good
 * evidence to describe an event that did not happen.
 *
 * A no-op when there is no existing record: inventing one from an addon install would claim
 * an install this app never performed.
 */
export function refreshFingerprint(sptPath: string, id: string, type: ModType, installedPath: string): boolean {
  const existing = loadRegistry(sptPath).find((e) => e.id === id && e.type === type);
  if (!existing) return false;
  const fingerprint = fingerprintPath(installedPath);
  if (!fingerprint) return false;
  addToRegistry(sptPath, { ...existing, fingerprint });
  return true;
}

function addToRegistry(sptPath: string, entry: RegistryEntry) {
  const reg = loadRegistry(sptPath);
  const previous = reg.find((e) => e.id === entry.id && e.type === entry.type);
  // An entry's identity is id + type, not id alone: one package can install a server part
  // and a client part with the SAME folder name (Wedge does this). Filtering by id alone
  // made the second one's registry entry erase the first's.
  const filtered = reg.filter((e) => !(e.id === entry.id && e.type === entry.type));
  filtered.push(carryAddonMark(previous, entry));
  saveRegistry(sptPath, filtered);
}

/**
 * Keeps a row's addon identity when the row is rewritten by something that does not know about
 * addons.
 *
 * The archive installers build each row from scratch, so reinstalling or updating an addon that
 * has its OWN folder replaced its row with one that had no `addonOf` — and the folder went back to
 * being treated as a mod. Measured on the 4.1 install: ORBIT's Fika addon (folder `Orbit.Fika`)
 * was updated in-app, lost its mark, and was then fuzzy-matched to an unrelated catalogue mod
 * ("Fika Hub") and offered for confirmation as though it were one.
 *
 * Being an addon is a recorded fact about the folder, not about one install of it, so only an
 * explicit unlink (`clearAddonMark`) or a row that states its own addon fields changes it.
 */
export function carryAddonMark(previous: RegistryEntry | undefined, incoming: RegistryEntry): RegistryEntry {
  if (!previous?.addonOf) return incoming;
  const incomingSaysAnything =
    incoming.addonOf !== undefined ||
    incoming.addonOfType !== undefined ||
    incoming.forgeAddonId !== undefined ||
    incoming.addonParentConstraint !== undefined;
  if (incomingSaysAnything) return incoming;
  return {
    ...incoming,
    addonOf: previous.addonOf,
    addonOfType: previous.addonOfType,
    forgeAddonId: previous.forgeAddonId,
    addonParentConstraint: previous.addonParentConstraint
  };
}

/**
 * Gives a row a version taken from the addon ledger — but only if its files have not changed
 * since the row was last fingerprinted.
 *
 * Used when a folder is linked to an addon record by hand. The registry row for ORBIT's Fika
 * addon read 1.0.0 while the addon ledger recorded the 1.2.0 that was actually installed: the
 * addon install had wrongly "restored" the row's old version, treating the addon's own folder as
 * an unrelated mod it had clobbered. The fingerprint was written by that same 1.2.0 install, so
 * while it still matches the disk, the ledger's version describes these exact files. If the
 * fingerprint no longer matches, nothing is claimed — the files changed since, and the ledger
 * would be describing something that is no longer there.
 */
/**
 * Starts tracking a folder the app never installed, so it can carry a mark.
 *
 * Marking an addon writes to the folder's registry row, and a hand-installed folder has none —
 * so the mark silently landed nowhere. The row claims no version: the app did not install these
 * files and has no evidence of which build they are.
 */
export function trackFolderIfUntracked(sptPath: string, id: string, type: ModType, installedPath: string): boolean {
  if (loadRegistry(sptPath).some((e) => e.id === id && e.type === type)) return false;
  addToRegistry(sptPath, {
    id,
    displayName: id,
    type,
    installedAt: new Date().toISOString(),
    source: "manual",
    fingerprint: fingerprintPath(installedPath)
  });
  return true;
}

export function adoptLedgerVersionIfUnchanged(
  sptPath: string,
  id: string,
  type: ModType,
  installedPath: string,
  version: string,
  evidence: string,
  origin: VersionOrigin
): boolean {
  const existing = loadRegistry(sptPath).find((e) => e.id === id && e.type === type);
  if (!existing) return false;
  if (!fingerprintMatches(existing.fingerprint, fingerprintPath(installedPath))) return false;
  addToRegistry(sptPath, { ...existing, installedVersion: version, versionOrigin: origin, versionEvidence: evidence });
  return true;
}

function removeFromRegistry(sptPath: string, id: string, type?: ModType) {
  const reg = loadRegistry(sptPath);
  // Same reason as addToRegistry: without the type, removing Wedge's server part would
  // also erase the client part's registry entry, since they share an id.
  saveRegistry(
    sptPath,
    reg.filter((e) => !(e.id === id && (type === undefined || e.type === type)))
  );
}

// --- Aliases (custom display name; touches no files at all) ---
function getAliasesPath(sptPath: string): string {
  return path.join(sptPath, ".spt-mod-manager-aliases.json");
}

function loadAliases(sptPath: string): Record<string, string> {
  const aliasPath = getAliasesPath(sptPath);
  if (!fs.existsSync(aliasPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(aliasPath, "utf-8"));
  } catch {
    return {};
  }
}

function saveAliases(sptPath: string, aliases: Record<string, string>) {
  fs.writeFileSync(getAliasesPath(sptPath), JSON.stringify(aliases, null, 2), "utf-8");
}

export function setModAlias(sptPath: string, modId: string, alias: string): { success: boolean; message: string } {
  const aliases = loadAliases(sptPath);
  const trimmed = alias.trim();
  if (trimmed.length === 0) {
    delete aliases[modId];
    saveAliases(sptPath, aliases);
    return { success: true, message: "Name restored to original." };
  }
  aliases[modId] = trimmed;
  saveAliases(sptPath, aliases);
  return { success: true, message: "Name updated." };
}

// --- Manifest of "orphan" files (hybrid mods installed via merge with no named folder) ---
// When a zip/7z/rar ships user/ and/or BepInEx/ but the files do not land in any
// recognisable folder (user/mods/<name> or BepInEx/plugins/<name>), we track each file
// that was written individually, so that "mod" at least shows up as a removable row in
// the list instead of becoming a ghost entry nobody can manage.
function getManifestPath(sptPath: string): string {
  return path.join(sptPath, ".spt-mod-manager-manifest.json");
}

function loadManifest(sptPath: string): Record<string, string[]> {
  const manifestPath = getManifestPath(sptPath);
  if (!fs.existsSync(manifestPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch {
    return {};
  }
}

function saveManifest(sptPath: string, manifest: Record<string, string[]>) {
  fs.writeFileSync(getManifestPath(sptPath), JSON.stringify(manifest, null, 2), "utf-8");
}

function addManifestEntry(sptPath: string, id: string, relativeFiles: string[]) {
  const manifest = loadManifest(sptPath);
  manifest[id] = relativeFiles;
  saveManifest(sptPath, manifest);
}

function removeManifestEntry(sptPath: string, id: string) {
  const manifest = loadManifest(sptPath);
  delete manifest[id];
  saveManifest(sptPath, manifest);
}

/** Lists every file (recursively) under baseDir, with relative paths always using "/". */
function listFilesRelative(baseDir: string, currentDir: string = baseDir): string[] {
  let results: string[] = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(listFilesRelative(baseDir, full));
    } else {
      results.push(path.relative(baseDir, full).split(path.sep).join("/"));
    }
  }
  return results;
}

// --- Load order (server mods load alphabetically; we prefix with a number) ---
function stripLoadOrderPrefix(name: string): { order: number; cleanName: string } {
  const match = name.match(/^(\d{2})_(.+)$/);
  if (match) {
    return { order: parseInt(match[1], 10), cleanName: match[2] };
  }
  return { order: 99, cleanName: name };
}

// --- Scanning installed mods ---
/**
 * Builds the export payload for the current mod list — reuses scanMods, so it reflects
 * exactly what the UI shows (original name, type, status, version/author where present).
 */
export function exportModListData(clientRoot: string, serverRoot: string) {
  const mods = scanMods(clientRoot, serverRoot);
  return {
    exportedAt: new Date().toISOString(),
    mods: mods.map((m) => ({
      name: m.originalName,
      type: m.type,
      enabled: m.enabled,
      version: m.version,
      author: m.author,
      // The GUID is what lets the list be restored later by exact identifier, instead of
      // guessing from the folder name (which almost never matches the name on Forge).
      guid: m.guid
    }))
  };
}

/**
 * Compares an imported list of mod names (from an earlier export, yours or someone
 * else's) against what is installed now. Installs nothing automatically — we do not keep
 * the mods' original archives, so the honest thing is to show the difference and let you
 * decide what to reinstall.
 */
export function compareModList(clientRoot: string, serverRoot: string, importedNames: string[]): ModListComparison {
  const currentNames = scanMods(clientRoot, serverRoot).map((m) => m.originalName);
  const currentSet = new Set(currentNames);
  const importedSet = new Set(importedNames);
  return {
    missing: importedNames.filter((n) => !currentSet.has(n)),
    extra: currentNames.filter((n) => !importedSet.has(n))
  };
}

export interface ConflictReport {
  clientFileConflicts: { fileName: string; mods: string[] }[];
  duplicateServerNames: { declaredName: string; mods: string[] }[];
  duplicateClientMods?: { declaredName: string; mods: string[] }[];
}

/**
 * Best-effort conflict checking at the file level — this is not (and does not try to be) a
 * semantic analysis of "these two mods touch the same game item". What can be detected
 * safely from the filesystem:
 *
 * 1) DLLs with the same name coming from DIFFERENT client mods — BepInEx loads every DLL
 *    it finds recursively under BepInEx/plugins/, so two copies of the same dependency (or
 *    two same-named dlls from different mods) can collide at runtime.
 * 2) Server mods declaring the same "name" in package.json but sitting in different
 *    folders — the classic sign of "I installed the same mod twice without noticing"
 *    (e.g. it was updated and the old folder was never removed).
 */
/**
 * Compares the SPT version constraint declared by the mod against the instance's version.
 *
 * This is 100% LOCAL: the information comes from the mod's own DLL ("~4.0.0", "4.0.13",
 * "~4.0"), so it works without querying any API at all.
 *
 * That property is about to matter a great deal. The original author noted this mattered
 * "now that Forge is going offline" — SPT Forge is scheduled to shut down on 2026-08-10.
 * When it does, every Forge-backed feature in this app stops working, and this local check
 * becomes the ONLY compatibility information available. Treat it as load-bearing, not as a
 * fallback. See docs/FORGE-SHUTDOWN.md.
 *
 * Returns "unknown" when the mod declares nothing (3.x mods, or 4.0 mods that omit the
 * field): in that case nothing can be asserted, and asserting would be worse than silence.
 */
export function checkSptCompatibility(
  modConstraint: string | undefined,
  instanceVersion: string | undefined
): "compatible" | "incompatible" | "unknown" {
  if (!modConstraint?.trim() || !instanceVersion?.trim()) return "unknown";

  const actual = parseVersionParts(instanceVersion);
  if (actual.length === 0) return "unknown";

  /*
   * `||` separates ALTERNATIVES, any one of which is enough.
   *
   * SPT 5.0 made this common overnight: "~4.1.0 || ~5.0.0" is how an author says one build serves
   * both. Read as a single list it demanded 4.1 AND 5.0 at once, so 8 of the 50 most-downloaded
   * mods for 5.0.1 were called incompatible with it — and the browser, left with only the builds
   * that declare nothing, installed a 2023 Amands's Graphics on SPT 5.
   */
  const verdicts = modConstraint.split("||").map((range) => satisfiesRange(actual, range));
  if (verdicts.includes(true)) return "compatible";
  return verdicts.includes(false) ? "incompatible" : "unknown";
}

/** One alternative: every clause must hold. Undefined when nothing in it could be read. */
function satisfiesRange(actual: number[], range: string): boolean | undefined {
  // "5.0.0 - 5.0.1", inclusive at both ends. The spaces are what make it a range: "5.0.0-0" is a
  // pre-release tag.
  const hyphen = /^\s*v?(\d[\w.*]*)\s+-\s+v?(\d[\w.*]*)\s*$/i.exec(range);
  if (hyphen) {
    const upper = parseVersionParts(hyphen[2]);
    return compareParts(actual, parseVersionParts(hyphen[1])) >= 0 && compareParts(actual.slice(0, upper.length), upper) <= 0;
  }

  /*
   * Constraints are a SPACE-SEPARATED LIST of clauses, all of which must hold.
   *
   * This used to treat the whole string as one clause: it stripped the leading operator and
   * split the rest on ".", so "~4 <4.1.0" — which HollywoodFX publishes, and which plainly
   * includes 4.0.13 — parsed as [4, 1, 0] and was read as "~4.1.0". The mod was then
   * declared incompatible with the very version it targets, both on its badge and, once the
   * reinstall started honouring SPT versions, by being skipped entirely.
   */
  // An operator may stand apart from its version ("< 4.0.9"). Split there, the bare "4.0.9" that
  // was left meant EXACTLY 4.0.9 — the opposite of what the author wrote.
  const clauses = range.replace(/([<>=~^])\s+(?=v?\d)/gi, "$1").trim().split(/\s+/).filter(Boolean);
  let decided = false;
  for (const clause of clauses) {
    const verdict = satisfiesClause(actual, clause);
    if (verdict === undefined) continue; // unparseable clause — ignore rather than guess
    decided = true;
    if (!verdict) return false;
  }
  return decided ? true : undefined;
}

function parseVersionParts(v: string): number[] {
  return v
    .trim()
    .replace(/^[~^>=<!\s]+/, "")
    .replace(/^v/i, "")
    .split(/[.\-+]/)
    .map((n) => parseInt(n, 10))
    .filter((n) => !Number.isNaN(n));
}

/** Compares version parts, treating a missing component as 0 ("4.0" === "4.0.0"). */
function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * Evaluates ONE clause. Returns undefined when the clause cannot be understood, so callers
 * can ignore it instead of inventing a verdict.
 */
function satisfiesClause(actual: number[], clause: string): boolean | undefined {
  const match = clause.match(/^(>=|<=|>|<|\^|~|=)?\s*v?(\d[\d.]*)/i);
  if (!match) return undefined;
  const operator = match[1] ?? "";
  const wanted = parseVersionParts(match[2]);
  if (wanted.length === 0) return undefined;

  const cmp = compareParts(actual, wanted);

  switch (operator) {
    case ">=":
      return cmp >= 0;
    case ">":
      return cmp > 0;
    case "<=":
      return cmp <= 0;
    case "<":
      return cmp < 0;
    case "^": {
      // Same major, and not below the stated version.
      if (cmp < 0) return false;
      return (actual[0] ?? 0) === (wanted[0] ?? 0);
    }
    case "~": {
      // Same major, and same minor WHEN a minor was stated. "~4" is therefore any 4.x,
      // which is what makes "~4 <4.1.0" mean "4.x, below 4.1".
      if (cmp < 0) return false;
      if ((actual[0] ?? 0) !== (wanted[0] ?? 0)) return false;
      if (wanted.length >= 2 && (actual[1] ?? 0) !== (wanted[1] ?? 0)) return false;
      return true;
    }
    default:
      // Bare or "=": a prefix match at the precision given, so "4.0" accepts any 4.0.x.
      for (let i = 0; i < wanted.length; i++) {
        if ((actual[i] ?? 0) !== wanted[i]) return false;
      }
      return true;
  }
}

export function detectConflicts(clientRoot: string, serverRoot: string): ConflictReport {
  const clientFileConflicts: { fileName: string; mods: string[] }[] = [];
  const dllOwners = new Map<string, Set<string>>();

  const clientDir = p(clientRoot, CLIENT_PLUGINS_DIR);
  if (fs.existsSync(clientDir)) {
    for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dlls = findFilesRecursive(path.join(clientDir, entry.name), ".dll");
        for (const dllPath of dlls) {
          const base = path.basename(dllPath);
          if (!dllOwners.has(base)) dllOwners.set(base, new Set());
          dllOwners.get(base)!.add(entry.name);
        }
      } else if (entry.name.toLowerCase().endsWith(".dll")) {
        if (!dllOwners.has(entry.name)) dllOwners.set(entry.name, new Set());
        dllOwners.get(entry.name)!.add("(loose in BepInEx/plugins)");
      }
    }
  }
  for (const [fileName, owners] of dllOwners) {
    if (owners.size > 1) clientFileConflicts.push({ fileName, mods: [...owners] });
  }

  const duplicateServerNames: { declaredName: string; mods: string[] }[] = [];
  const nameOwners = new Map<string, Set<string>>();
  const serverDir = p(serverRoot, SERVER_MODS_DIR);
  if (fs.existsSync(serverDir)) {
    for (const entry of fs.readdirSync(serverDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      // Identifies the mod by its declared GUID (read from the DLL on SPT 4.0) and, absent
      // that, by the "name" in package.json (3.x mods).
      //
      // This previously looked only at package.json — which 4.0 mods no longer ship, since
      // the metadata moved inside the assembly. In other words, the check detected no
      // duplicates whatsoever on a 4.0 installation.
      const metadata = readModMetadata(path.join(serverDir, entry.name));
      const identity = metadata.guid ?? metadata.declaredName;
      if (!identity) continue;
      if (!nameOwners.has(identity)) nameOwners.set(identity, new Set());
      nameOwners.get(identity)!.add(entry.name);
    }
  }
  for (const [declaredName, owners] of nameOwners) {
    if (owners.size > 1) duplicateServerNames.push({ declaredName, mods: [...owners] });
  }

  // Duplicate CLIENT mod: the same mod installed in two different folders. Detected via
  // the BepInPlugin GUID — the folder name is useless here, since the whole point is that
  // the names differ ("SAIN" and "SAIN.4.4.3", for example).
  const duplicateClientMods: { declaredName: string; mods: string[] }[] = [];
  const clientGuidOwners = new Map<string, Set<string>>();
  if (fs.existsSync(clientDir)) {
    for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
      if (isProtectedClientEntry(entry.name)) continue;
      const meta = readModMetadata(path.join(clientDir, entry.name));
      if (!meta.guid) continue;
      if (!clientGuidOwners.has(meta.guid)) clientGuidOwners.set(meta.guid, new Set());
      clientGuidOwners.get(meta.guid)!.add(entry.name);
    }
  }
  for (const [guid, owners] of clientGuidOwners) {
    if (owners.size > 1) duplicateClientMods.push({ declaredName: guid, mods: [...owners] });
  }

  return { clientFileConflicts, duplicateServerNames, duplicateClientMods };
}

// Resolves the real path of a manifest-tracked file: anything starting with "user/"
// belongs to the server side (serverRoot); everything else (BepInEx/, or any loose file
// left at the mod's root) belongs to the client side (clientRoot). On non-split installs
// (the common case) clientRoot === serverRoot, so this changes nothing — it only matters
// when the two folders genuinely differ.
function resolveManifestFilePath(clientRoot: string, serverRoot: string, relPath: string): string {
  const base = relPath.toLowerCase().startsWith("user/") ? serverRoot : clientRoot;
  return path.join(base, relPath);
}

export function scanMods(clientRoot: string, serverRoot: string): ModInfo[] {
  const registry = loadRegistry(clientRoot);
  const registryIds = new Set(registry.map((r) => r.id));
  const aliases = loadAliases(clientRoot);
  const mods: ModInfo[] = [];

  // Resolves the display name of a "linked" mod (e.g. a loose file from the same install)
  // — used both to show a hint in the list and so the confirmation dialog before removal
  // can warn that the other one goes too.
  function resolveLinkedName(linkedModId: string | undefined): string | undefined {
    if (!linkedModId) return undefined;
    const linkedEntry = registry.find((r) => r.id === linkedModId);
    if (!linkedEntry) return undefined;
    return aliases[linkedModId] ?? linkedEntry.displayName;
  }

  function pushMod(id: string, cleanName: string, type: ModType, enabled: boolean, loadOrder: number, modPath?: string) {
    const metadata = modPath ? readModMetadata(modPath) : {};
    // Look up by id + type: with Wedge-server and Wedge-client both in the registry,
    // searching by id alone would return the wrong entry for one of the two rows.
    const registryEntry = registry.find((r) => r.id === id && r.type === type);

    /*
     * Which version to believe.
     *
     * A mod's own declaration used to win. It should not: several authors never bump it, so
     * the app confidently reported a version nobody had. Fika's server mod declares 2.0.9
     * whichever build is installed — download 2.3.5 and the app still said 2.0.9.
     *
     * What the app INSTALLED is better evidence, because the place it was downloaded from
     * said so. That holds only while the files are the ones we put there, so the record is
     * used only if the fingerprint still matches; otherwise the mod was changed outside the
     * app and its own claim is the better guess again.
     */
    const recorded = registryEntry?.installedVersion;
    const recordStillValid =
      !!recorded && !!modPath && fingerprintMatches(registryEntry?.fingerprint, fingerprintPath(modPath));

    let version: string | undefined;
    let versionSource: ModInfo["versionSource"];
    if (recordStillValid) {
      version = recorded;
      versionSource = "recorded";
    } else if (metadata.version) {
      version = metadata.version;
      versionSource = recorded ? "stale-record" : undefined;
    } else {
      version = registryEntry?.forgeVersion;
    }
    mods.push({
      id,
      name: aliases[id] ?? cleanName,
      originalName: cleanName,
      type,
      enabled,
      installedManually: !registryIds.has(id),
      loadOrder,
      version,
      versionSource,
      versionOrigin: recordStillValid ? registryEntry?.versionOrigin : undefined,
      versionEvidence: recordStillValid ? registryEntry?.versionEvidence : undefined,
      // Carried only when the two genuinely disagree — that is the case worth surfacing, and
      // it is how a mod that never updates its version string gets spotted (WTT-Artem ships
      // 3.0.1 while declaring 3.0.0).
      //
      // Compared numerically, not as text: "5.3.11" and "5.3.11.0" are the same version
      // written two ways, and flagging that as a disagreement is noise that trains people to
      // ignore the marker that matters.
      declaredVersion:
        recordStillValid && metadata.version && recorded && compareVersions(metadata.version, recorded) !== 0
          ? metadata.version
          : undefined,
      // Carried, not applied. The sibling and assembly fallbacks run after grouping, once
      // package membership is known, and only fill mods still without a version.
      assemblyVersion: metadata.assemblyVersion,
      author: metadata.author ?? registryEntry?.forgeAuthor,
      // The GUID Forge ITSELF gave us at install time comes first: it is Forge's own
      // identifier, and the one the API filters understand. The GUID read from the DLL
      // (BepInPlugin) belongs to the mod's runtime and is not always the same — it serves
      // as plan B for mods installed outside the app.
      guid: registryEntry?.forgeGuid ?? metadata.guid,
      // Both identities kept UNMIXED alongside the catalogue-first one above, because comparing
      // against another machine needs to know WHICH it is holding. The assembly GUID is what a
      // remote machine's plugins compare against; the catalogue GUID corroborates a name match.
      assemblyGuid: metadata.guid,
      catalogueGuid: registryEntry?.forgeGuid,
      sptVersion: metadata.sptVersion,
      build: modPath && (type === "client" || type === "server") ? readModBuild(modPath, type) : undefined,
      packageId: registryEntry?.packageId,
      installedAt: registryEntry?.installedAt,
      linkedModName: resolveLinkedName(registryEntry?.linkedModId),
      // Whether this row is an addon of something else, carried from the registry so a
      // preset can capture the RELATIONSHIP and not merely the files. A preset that
      // reproduces an install without knowing which mods were addons rebuilds a setup that
      // looks the same and has forgotten what attaches to what.
      addonOf: registryEntry?.addonOf,
      addonOfType: registryEntry?.addonOfType,
      forgeAddonId: registryEntry?.forgeAddonId,
      addonParentConstraint: registryEntry?.addonParentConstraint
    });
  }

  // Server mods (enabled)
  const serverDir = p(serverRoot, SERVER_MODS_DIR);
  if (fs.existsSync(serverDir)) {
    for (const entry of fs.readdirSync(serverDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const { order, cleanName } = stripLoadOrderPrefix(entry.name);
      pushMod(entry.name, cleanName, "server", true, order, path.join(serverDir, entry.name));
    }
  }

  // Server mods (disabled)
  const serverDisabledDir = p(serverRoot, SERVER_MODS_DISABLED_DIR);
  if (fs.existsSync(serverDisabledDir)) {
    for (const entry of fs.readdirSync(serverDisabledDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const { order, cleanName } = stripLoadOrderPrefix(entry.name);
      pushMod(entry.name, cleanName, "server", false, order, path.join(serverDisabledDir, entry.name));
    }
  }

  // Client mods (enabled) — loose plugins (.dll) or ones in subfolders
  const clientDir = p(clientRoot, CLIENT_PLUGINS_DIR);
  if (fs.existsSync(clientDir)) {
    const companions = listCompanionFolderNames(clientDir);
    for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
      if (isProtectedClientEntry(entry.name)) continue; // SPT's own core — never a mod
      // data folder belonging to a loose .dll of the same name: part of it, not a separate mod
      if (entry.isDirectory() && companions.has(entry.name.toLowerCase())) continue;
      if (entry.name.endsWith(".dll") || entry.isDirectory()) {
        pushMod(entry.name, entry.name.replace(/\.dll$/i, ""), "client", true, 0, path.join(clientDir, entry.name));
      }
    }
  }

  // Client mods (disabled)
  const clientDisabledDir = p(clientRoot, CLIENT_PLUGINS_DISABLED_DIR);
  if (fs.existsSync(clientDisabledDir)) {
    const companions = listCompanionFolderNames(clientDisabledDir);
    for (const entry of fs.readdirSync(clientDisabledDir, { withFileTypes: true })) {
      if (isProtectedClientEntry(entry.name)) continue; // SPT's own core — never a mod
      // data folder belonging to a loose .dll of the same name: part of it, not a separate mod
      if (entry.isDirectory() && companions.has(entry.name.toLowerCase())) continue;
      if (entry.name.endsWith(".dll") || entry.isDirectory()) {
        pushMod(entry.name, entry.name.replace(/\.dll$/i, ""), "client", false, 0, path.join(clientDisabledDir, entry.name));
      }
    }
  }

  // "Orphan" mods tracked by manifest (files with no named folder of their own) — they do
  // not support enable/disable, but they appear in the list and can be removed cleanly.
  const manifest = loadManifest(clientRoot);
  // Ids of the "real" mods (with their own folder) already listed above.
  const namedModIds = new Set(mods.map((m) => m.id));
  for (const [manifestId, files] of Object.entries(manifest)) {
    const stillExists = files.some((relPath) => fs.existsSync(resolveManifestFilePath(clientRoot, serverRoot, relPath)));
    if (!stillExists) continue; // files are gone (removed outside the app) — do not show a ghost
    const registryEntry = registry.find((r) => r.id === manifestId);

    // When these loose files came from the same archive as a single named mod, they are
    // not a separate item from the user's point of view — they are part of that mod.
    // Hiding them avoids the duplicated row ("DynamicMaps" + "DynamicMaps-1.1.3"), and
    // removing the mod takes these files with it (see uninstallMod).
    // If the linked mod no longer exists, the orphan REAPPEARS — otherwise it would become
    // an invisible file that the app could never remove.
    const linkedTo = registryEntry?.linkedModIds ?? (registryEntry?.linkedModId ? [registryEntry.linkedModId] : []);
    if (linkedTo.length > 0 && linkedTo.some((id) => namedModIds.has(id))) continue;

    // Implicit link: an orphan sharing a display name with an existing mod is, in
    // practice, leftovers from that mod. This covers installs made before the explicit
    // link existed — without it, they duplicate the mod's row forever.
    const displayName = registryEntry?.displayName;
    if (displayName && namedModIds.has(displayName)) continue;

    // An orphan's name usually comes from the downloaded file, with the version stuck on
    // ("MergeConsumables.1.5.4"), while the mod itself is called "MergeConsumables".
    // Comparing the cleaned forms links the two and drops the duplicate row.
    if (displayName) {
      const cleanedVariants = stripFolderNameNoise(displayName).map((v) => v.toLowerCase());
      const namedLower = new Map([...namedModIds].map((id) => [id.toLowerCase(), id]));
      if (cleanedVariants.some((v) => namedLower.has(v))) continue;
    }

    mods.push({
      id: manifestId,
      name: aliases[manifestId] ?? registryEntry?.displayName ?? manifestId,
      originalName: registryEntry?.displayName ?? manifestId,
      type: registryEntry?.type ?? "hybrid",
      enabled: true,
      installedManually: false,
      loadOrder: 99,
      installedAt: registryEntry?.installedAt,
      manifestOnly: true,
      linkedModName: resolveLinkedName(registryEntry?.linkedModId)
    });
  }

  // INFERRED package, for mods already installed before the explicit link existed.
  //
  // The signal: the same folder appearing on both sides (user/mods/Wedge +
  // BepInEx/plugins/Wedge). Mod authors name the folder after the mod, so two DIFFERENT
  // mods sharing an identical folder name is quite unlikely — verified against a real
  // 136-mod installation, where all 8 pairs in this situation were the same mod.
  //
  // The id starts with "inferred:" deliberately: it is a guess, not a record, so it is
  // never written to disk and vanishes if the folder is renamed. If it guesses wrong,
  // undoing it is just a matter of toggling again.
  // The key ignores separators and the suffix denoting the part's ROLE rather than the
  // mod: "MoreBotsServer" + "MoreBotsAPI" -> "morebots"; "MergeConsumablesServer" +
  // "MergeConsumables" -> "mergeconsumables". Verified against 9 real pairs from an actual
  // installation — all grouped correctly, and pairs that are NOT the same mod
  // ("WTT-ServerCommonLib" and "WTT-ClientCommonLib") stayed separate, because only a
  // trailing suffix is stripped.
  const packageBaseKey = (folderName: string): string => {
    let key = folderName.toLowerCase().replace(/[-._\s]/g, "");
    for (const suffix of ["serverside", "clientside", "backend", "server", "client", "api"]) {
      if (key.endsWith(suffix) && key.length > suffix.length + 2) {
        key = key.slice(0, -suffix.length);
        break;
      }
    }
    return key;
  };

  // Mods that ALREADY have a registry packageId are included in this pool, not skipped.
  // Skipping them (the original behaviour) created a blind spot: a mod installed through
  // the app gets a registry package containing only what was in that one archive. If its
  // other half was installed separately, the halves could never pair up — the registry one
  // was excluded from inference, leaving the other alone in its key group.
  //
  // Real example: BorkelRNVG (client, installed via the app) and BorkelRNVGServer
  // (installed by hand). Both reduce to the key "borkelrnvg" and have different types, so
  // they should obviously pair — but the client half was locked out, so neither grouped,
  // and the server half went unmatched against Forge as a result.
  const byFolderName = new Map<string, ModInfo[]>();
  for (const mod of mods) {
    if (mod.manifestOnly) continue;
    const key = packageBaseKey(mod.id);
    if (!key) continue;
    if (!byFolderName.has(key)) byFolderName.set(key, []);
    byFolderName.get(key)!.push(mod);
  }
  for (const [key, group] of byFolderName) {
    const distinctTypes = new Set(group.map((m) => m.type));
    if (group.length < 2 || distinctTypes.size < 2) continue;

    // If members already belong to registry packages, only adopt when there is at most ONE
    // such package in the group. Two distinct registry packages sharing a name key means
    // the key is ambiguous, and merging them would cascade a toggle across mods that were
    // deliberately installed as separate packages.
    const existingPackageIds = new Set(
      group.map((m) => m.packageId).filter((id): id is string => !!id && !id.startsWith("inferred:"))
    );
    if (existingPackageIds.size > 1) continue;

    // Prefer the registry package id when one exists: it is a record of what actually
    // shipped together, which outranks a name-derived guess.
    const groupId = existingPackageIds.size === 1 ? [...existingPackageIds][0] : `inferred:${key}`;

    for (const mod of group) {
      // Trust follows the EVIDENCE, not the label. A mod joining a registry package purely
      // because its folder name looks similar is a name guess wearing a registry id — it
      // must not inherit that id's credibility. Only members that already carried this
      // packageId were genuinely recorded as shipping together.
      //
      // Concretely: BorkelRNVGServer joins BorkelRNVG's registry package on name
      // similarity alone. The pairing is very likely right, but the evidence for it is the
      // folder name, so anything inherited through that link is flagged for confirmation.
      if (mod.packageId !== groupId) mod.packageInferred = true;
      mod.packageId = groupId;
      // Record the other parts: their names can differ, so the toggle has no way to
      // rediscover them on its own.
      mod.packageSiblings = group
        .filter((other) => !(other.id === mod.id && other.type === mod.type))
        .map((other) => ({ id: other.id, type: other.type }));
    }
  }

  /* --- Borrow a missing version from a package sibling -------------------------------
   * The two halves of a mod ship together and carry the same version, so when one half
   * declares no version the other half's is the right answer.
   *
   * This matters beyond cosmetics: without a local version there is nothing to compare
   * against Forge, so the mod drops out of update checking entirely and is reported only
   * as "Forge has vX" with no idea whether that is newer than what is installed.
   *
   * Measured on the reference install: 13 of 54 mods declared no version — all server
   * halves, because SPT's AbstractModMetadata types Version as a SemanticVersioning.Version
   * object rather than a string and the value is not recoverable the way the other fields
   * are. Nine of those thirteen have a sibling that does declare one.
   *
   * The borrowed value is flagged so the UI can be honest that it was inferred from the
   * other half rather than read from this mod's own files.
   */
  const membersByPackage = new Map<string, ModInfo[]>();
  for (const mod of mods) {
    if (!mod.packageId) continue;
    if (!membersByPackage.has(mod.packageId)) membersByPackage.set(mod.packageId, []);
    membersByPackage.get(mod.packageId)!.push(mod);
  }
  for (const mod of mods) {
    if (mod.version || !mod.packageId) continue;
    const donor = (membersByPackage.get(mod.packageId) ?? []).find((s) => s !== mod && s.version);
    if (donor) {
      mod.version = donor.version;
      mod.versionSource = "sibling";
    }
  }

  /* --- Last resort: the assembly's own version ---------------------------------------
   * Only for mods that declare nothing and have no sibling to borrow from. It is the
   * weakest signal — an author who never bumps their assembly leaves it stale, and one mod
   * checked earlier declared 0.0.1.0 while shipping as 2.0.0 — so it is used only when the
   * alternative is no version at all, and is marked as such.
   *
   * On the reference install this covers the final four (Epic_Shaders, EpicsAIO,
   * fika-server, WTT-CAG). Epic_Shaders' assembly version matches Forge exactly; EpicsAIO's
   * correctly reveals a pending 4.0.7 -> 4.0.8 update that was previously invisible.
   */
  for (const mod of mods) {
    if (mod.version || !mod.assemblyVersion) continue;
    mod.version = mod.assemblyVersion;
    mod.versionSource = "assembly";
  }

  return mods.sort((a, b) => a.loadOrder - b.loadOrder || a.name.localeCompare(b.name));
}

// --- Installing a mod from a .zip or .7z ---
export interface InstallResult {
  success: boolean;
  message: string;
  needsConfirmation?: boolean;
  tmpDir?: string;
  rootEntries?: string[];
  archivePath?: string;
  /**
   * Older copies of the same mod, identified by GUID, still installed under a different
   * folder name. Reported so they can be removed; never removed automatically.
   */
  superseded?: SupersededMod[];
}

/**
 * Installs an archive, and says so when what went in cannot load on this SPT.
 *
 * Said rather than refused: the file is the user's choice and removing it is one click. But the
 * game skips a plugin built for the other loader silently, so nothing else would ever tell them.
 */
export async function installModFromArchive(
  clientRoot: string,
  serverRoot: string,
  archivePath: string,
  preferredDisplayName?: string,
  forgeInfo?: ForgeInstallInfo
): Promise<InstallResult> {
  const startedAt = Date.now();
  const result = await installArchive(clientRoot, serverRoot, archivePath, preferredDisplayName, forgeInfo);
  if (!result.success) return result;
  try {
    const spt = detectSptSemver(clientRoot);
    for (const entry of loadRegistry(clientRoot)) {
      if (Date.parse(entry.installedAt) < startedAt || (entry.type !== "client" && entry.type !== "server")) continue;
      const dir = entry.type === "client" ? p(clientRoot, CLIENT_PLUGINS_DIR) : p(serverRoot, SERVER_MODS_DIR);
      const installed = path.join(dir, entry.id);
      const { sptVersion } = readModMetadata(installed);
      const builtFor = wrongSptFor({ type: entry.type, build: readModBuild(installed, entry.type), sptVersion }, spt);
      if (builtFor) {
        const alsoStops = entry.type === "server" && sptVersion ? " While it is enabled, the server may load no mods at all." : "";
        const warning = `Warning: "${entry.displayName}" was built for SPT ${builtFor} and will not load on SPT ${spt}.${alsoStops}`;
        return { ...result, message: `${result.message} ${warning}` };
      }
    }
  } catch {
    // The install itself succeeded; a check that cannot run must not turn that into a failure.
  }
  return result;
}

async function installArchive(
  clientRoot: string,
  serverRoot: string,
  archivePath: string,
  preferredDisplayName?: string,
  forgeInfo?: ForgeInstallInfo
): Promise<InstallResult> {
  const tmpExtractDir = path.join(clientRoot, ".tmp-mod-extract-" + Date.now());
  try {
    ensureDir(tmpExtractDir);
    await extractArchive(archivePath, tmpExtractDir);

    const mergeRoot = findMergeRoot(tmpExtractDir);

    if (mergeRoot) {
      return performMerge(clientRoot, serverRoot, mergeRoot, archivePath, tmpExtractDir, preferredDisplayName, forgeInfo);
    }

    // Case 2: the archive holds loose DLLs or a single folder -> try to tell client from server
    const dllFiles = findFilesRecursive(tmpExtractDir, ".dll");
    const hasPackageJson = findFilesRecursive(tmpExtractDir, "package.json").length > 0;

    let destBase: string;
    let modId: string;
    let type: ModType;

    if (hasPackageJson && dllFiles.length === 0) {
      // Server mod: assume the extracted root (or its single subfolder) is the mod's folder
      const rootEntries = fs.readdirSync(tmpExtractDir, { withFileTypes: true });
      const singleDir = rootEntries.length === 1 && rootEntries[0].isDirectory() ? rootEntries[0].name : null;
      const sourceDir = singleDir ? path.join(tmpExtractDir, singleDir) : tmpExtractDir;
      modId = singleDir ?? path.parse(archivePath).name;
      destBase = p(serverRoot, SERVER_MODS_DIR);
      ensureDir(destBase);
      const serverDest = path.join(destBase, modId);
      copyRecursive(sourceDir, serverDest);
      const verification = verifyCopyRecursive(sourceDir, serverDest);
      if (!verification.ok) {
        cleanup(tmpExtractDir);
        return { success: false, message: `Incomplete installation: file not confirmed at the destination (${verification.missing}).` };
      }
      type = "server";
    } else if (dllFiles.length > 0) {
      // Client mod: copy the folder (or loose files) into BepInEx/plugins
      destBase = p(clientRoot, CLIENT_PLUGINS_DIR);
      ensureDir(destBase);
      const rootEntries = fs.readdirSync(tmpExtractDir, { withFileTypes: true });
      const singleDir = rootEntries.length === 1 && rootEntries[0].isDirectory() ? rootEntries[0].name : null;
      if (singleDir) {
        modId = singleDir;
        const clientDest = path.join(destBase, singleDir);
        copyRecursive(path.join(tmpExtractDir, singleDir), clientDest);
        const verification = verifyCopyRecursive(path.join(tmpExtractDir, singleDir), clientDest);
        if (!verification.ok) {
          cleanup(tmpExtractDir);
          return { success: false, message: `Incomplete installation: file not confirmed at the destination (${verification.missing}).` };
        }
      } else {
        modId = path.parse(archivePath).name;
        const clientDest = path.join(destBase, modId);
        copyRecursive(tmpExtractDir, clientDest);
        const verification = verifyCopyRecursive(tmpExtractDir, clientDest);
        if (!verification.ok) {
          cleanup(tmpExtractDir);
          return { success: false, message: `Incomplete installation: file not confirmed at the destination (${verification.missing}).` };
        }
      }
      type = "client";
    } else {
      // Unrecognised structure (no DLL, no package.json, no user/BepInEx folder at any
      // level). Rather than rejecting outright, hand the root contents back for the user
      // to decide — deliberately does NOT clean up the temp folder here, so the same
      // extraction can be reused if they choose to continue, instead of making them
      // select the file again.
      const rootEntries = fs
        .readdirSync(tmpExtractDir, { withFileTypes: true })
        .map((e) => e.name + (e.isDirectory() ? "/" : ""));
      return {
        success: false,
        needsConfirmation: true,
        tmpDir: tmpExtractDir,
        rootEntries,
        archivePath,
        message: "Unusual file structure: found no DLL, package.json, or user/BepInEx folder."
      };
    }

    cleanup(tmpExtractDir);

    // What we actually installed, best evidence first. Forge (or a GitHub release) states
    // which build it served; the archive filename is next best; the mod's own claim at this
    // moment is the last resort and is at least pinned to a known point in time.
    const installedPath = path.join(destBase, modId);
    addToRegistry(clientRoot, {
      id: modId,
      displayName: modId,
      type,
      installedAt: new Date().toISOString(),
      source: "archive-install",
      ...determineInstalledVersion(installedPath, archivePath, forgeInfo),
      fingerprint: fingerprintPath(installedPath),
      forgeName: forgeInfo?.name,
      forgeAuthor: forgeInfo?.author,
      forgeVersion: forgeInfo?.version,
      forgeGuid: forgeInfo?.guid
    });
    return { success: true, message: `Mod "${modId}" installed and verified as a ${type === "server" ? "server mod" : "client mod"}.` };
  } catch (err) {
    cleanup(tmpExtractDir);
    return { success: false, message: "Error while installing: " + (err as Error).message };
  }
}

/**
 * Copies the contents of `mergeRoot` (a folder that already has "user/" and/or "BepInEx/"
 * inside it, whether auto-detected or confirmed by the user for an unusual structure) into
 * the SPT instance, registers each mod found individually, and tracks any "loose" file via
 * the manifest. Shared between the normal install flow and manual confirmation of an
 * unusual structure.
 *
 * When the instance is "split" (clientRoot !== serverRoot), the copy is split too:
 * everything under "user/" goes to serverRoot, and the rest (BepInEx/ and any loose file
 * at the mod's root) goes to clientRoot. On normal instances (the vast majority)
 * clientRoot and serverRoot are the same folder, so this changes nothing in practice.
 */
/**
 * Some mods package the server part inside a wrapper folder (almost always called "SPT"),
 * side by side with a loose BepInEx at the root:
 *
 *   BepInEx/plugins/FooClient/     <- straight at the root
 *   SPT/user/mods/Foo/             <- wrapped
 *
 * Because "BepInEx" exists at the root, findMergeRoot stops there and never descends into
 * the wrapper — so the server part went unrecognised (no registry entry, showing up as
 * "installed manually") and, on a non-split install, was also copied to the wrong place
 * (<root>/SPT/user/mods instead of <root>/user/mods).
 *
 * Here we flatten those wrappers BEFORE merging, moving "user"/"BepInEx" out of them and
 * up to the extraction root. The rest of the logic then works without knowing the wrapper
 * ever existed. This all happens inside the temp folder, so moving is cheap.
 */
function flattenWrapperDirs(mergeRoot: string): void {
  for (const entry of fs.readdirSync(mergeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (lower === "user" || lower === "bepinex") continue; // already in the right place

    const wrapperPath = path.join(mergeRoot, entry.name);
    const inner = fs.readdirSync(wrapperPath, { withFileTypes: true });
    const relevant = inner.filter(
      (e) => e.isDirectory() && (e.name.toLowerCase() === "user" || e.name.toLowerCase() === "bepinex")
    );
    if (relevant.length === 0) continue; // not a wrapper — this is the mod's own content

    for (const folder of relevant) {
      const from = path.join(wrapperPath, folder.name);
      const to = path.join(mergeRoot, folder.name);
      if (fs.existsSync(to)) {
        // Already exists at the root (e.g. BepInEx in both places) — merge, don't overwrite.
        copyRecursive(from, to);
        fs.rmSync(from, { recursive: true, force: true });
      } else {
        fs.renameSync(from, to);
      }
    }
    // Drop the wrapper if nothing is left inside it.
    if (fs.readdirSync(wrapperPath).length === 0) {
      fs.rmSync(wrapperPath, { recursive: true, force: true });
    }
  }
}

function performMerge(
  clientRoot: string,
  serverRoot: string,
  mergeRoot: string,
  archivePath: string,
  tmpExtractDir: string,
  preferredDisplayName?: string,
  forgeInfo?: ForgeInstallInfo
): InstallResult {
  flattenWrapperDirs(mergeRoot);
  const mergeEntries = fs.readdirSync(mergeRoot, { withFileTypes: true });
  const hasUserFolder = mergeEntries.some((e) => e.isDirectory() && e.name.toLowerCase() === "user");
  const hasBepInExFolder = mergeEntries.some((e) => e.isDirectory() && e.name.toLowerCase() === "bepinex");

  // Before copying/cleaning up, record the names of the real mod folders coming in (e.g.
  // "EpicsAIO" inside "user/mods/"), so each can be registered individually afterwards —
  // rather than losing that information the moment the temp folder is deleted.
  const serverModNames: string[] = [];
  const clientModNames: string[] = [];
  if (hasUserFolder) {
    const srcModsDir = path.join(mergeRoot, "user", "mods");
    if (fs.existsSync(srcModsDir)) {
      for (const entry of fs.readdirSync(srcModsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) serverModNames.push(entry.name);
      }
    }
  }
  if (hasBepInExFolder) {
    const srcPluginsDir = path.join(mergeRoot, "BepInEx", "plugins");
    if (fs.existsSync(srcPluginsDir)) {
      for (const entry of fs.readdirSync(srcPluginsDir, { withFileTypes: true })) {
        if (isProtectedClientEntry(entry.name)) continue; // never register SPT's own core as a mod
        if (entry.isDirectory() || entry.name.endsWith(".dll")) clientModNames.push(entry.name);
      }
    }
  }

  // Any file that does not land inside one of those named folders is an "orphan" — e.g.
  // something loose directly in user/ or BepInEx/ outside mods/plugins. We track those
  // paths in a manifest before deleting the temp folder, so the trail is not lost.
  const allCopiedFiles = listFilesRelative(mergeRoot);
  const attributedPrefixes = [
    ...serverModNames.map((name) => `user/mods/${name}/`),
    ...clientModNames.map((name) => `BepInEx/plugins/${name}/`)
  ];
  const attributedExactFiles = new Set(clientModNames.map((name) => `BepInEx/plugins/${name}`));
  const orphanFiles = allCopiedFiles.filter(
    (f) =>
      !attributedExactFiles.has(f) &&
      !attributedPrefixes.some((prefix) => f.startsWith(prefix)) &&
      // Never track SPT's core: besides not being copied, if it entered the manifest then
      // removing the mod would delete the client's core.
      !isProtectedInstancePath(f)
  );

  // Split copy: "user/" goes to serverRoot, everything else (BepInEx/ and any loose file
  // at the root) goes to clientRoot. When both roots are the same folder, the result is
  // exactly what it always was.
  const userSrc = path.join(mergeRoot, "user");
  if (hasUserFolder) {
    copyRecursive(userSrc, path.join(serverRoot, "user"));
    const verification = verifyCopyRecursive(userSrc, path.join(serverRoot, "user"));
    if (!verification.ok) {
      cleanup(tmpExtractDir);
      return { success: false, message: `Incomplete installation: file not confirmed at the destination (${verification.missing}).` };
    }
  }
  const skippedCoreFiles: string[] = [];
  for (const entry of mergeEntries) {
    if (entry.name.toLowerCase() === "user") continue; // handled above
    const srcPath = path.join(mergeRoot, entry.name);
    const destPath = path.join(clientRoot, entry.name);
    if (entry.isDirectory()) {
      copyRecursiveProtected(srcPath, destPath, entry.name, skippedCoreFiles);
      const verification = verifyCopyRecursive(srcPath, destPath, skippedCoreFiles, entry.name);
      if (!verification.ok) {
        cleanup(tmpExtractDir);
        return { success: false, message: `Incomplete installation: file not confirmed at the destination (${verification.missing}).` };
      }
    } else if (!isProtectedInstancePath(entry.name)) {
      ensureDir(clientRoot);
      fs.copyFileSync(srcPath, destPath);
    } else {
      skippedCoreFiles.push(entry.name);
    }
  }

  cleanup(tmpExtractDir);
  const mergedType: ModType = hasUserFolder && hasBepInExFolder ? "hybrid" : hasUserFolder ? "server" : hasBepInExFolder ? "client" : "unknown";

  // Where it can be established with certainty that the loose file(s) belong to a single
  // named mod from this same install (the common case: a stray .cfg beside the plugin's
  // real folder), we link the two — removing one removes the other, so nothing is left
  // behind and the mod is never "broken" by removing only half of it. If there is more
  // than one named mod in the same install, there is no way to tell which it belongs to,
  // so nothing is linked.
  const orphanId = orphanFiles.length > 0 ? "hybrid-manifest-" + Date.now() : undefined;
  // Loose files belong to the PACKAGE, not to one specific mod — a single archive can
  // install both the server and client parts (e.g. mpstark-dynamicmaps + DynamicMaps) and
  // the loose config belongs to both. So every named mod from this same archive points at
  // the loose files, and they only disappear when the LAST of them is removed.
  const allNamedModIds = [...serverModNames, ...clientModNames];

  // All parts coming from this same archive share a package id — that is what allows
  // "Wedge server" and "Wedge client" to be treated as a single mod later on.
  const packageId = `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Every part of the package gets the SAME recorded version, because they came out of one
  // archive. Without this the merge path recorded nothing, and since most real mods ship
  // user/ and BepInEx/ together, that meant almost nothing was ever recorded at all.
  for (const name of serverModNames) {
    const installedPath = path.join(p(serverRoot, SERVER_MODS_DIR), name);
    addToRegistry(clientRoot, {
      id: name,
      displayName: name,
      type: "server",
      installedAt: new Date().toISOString(),
      source: "archive-install",
      ...determineInstalledVersion(installedPath, archivePath, forgeInfo),
      fingerprint: fingerprintPath(installedPath),
      forgeName: forgeInfo?.name,
      forgeAuthor: forgeInfo?.author,
      forgeVersion: forgeInfo?.version,
      forgeGuid: forgeInfo?.guid,
      packageId,
      linkedModId: orphanId
    });
  }
  for (const name of clientModNames) {
    const installedPath = path.join(p(clientRoot, CLIENT_PLUGINS_DIR), name);
    addToRegistry(clientRoot, {
      id: name,
      displayName: name,
      type: "client",
      installedAt: new Date().toISOString(),
      source: "archive-install",
      ...determineInstalledVersion(installedPath, archivePath, forgeInfo),
      fingerprint: fingerprintPath(installedPath),
      forgeName: forgeInfo?.name,
      forgeAuthor: forgeInfo?.author,
      forgeVersion: forgeInfo?.version,
      forgeGuid: forgeInfo?.guid,
      packageId,
      linkedModId: orphanId
    });
  }
  if (orphanId) {
    // Reinstalling the same mod must not stack up entries: the orphan's id is timestamp
    // based, so every install created another one. Remove earlier ones from the same
    // package before registering the new one.
    const orphanDisplayName = preferredDisplayName ?? path.parse(archivePath).name;
    for (const previous of loadRegistry(clientRoot)) {
      const isSamePackageOrphan =
        previous.id.startsWith("hybrid-manifest-") && previous.displayName === orphanDisplayName;
      if (isSamePackageOrphan) {
        removeManifestEntry(clientRoot, previous.id);
        removeFromRegistry(clientRoot, previous.id);
      }
    }

    // Register as an "orphan" mod tracked by manifest — it has no folder of its own to
    // enable/disable, but at least it shows up in the list and can be removed cleanly.
    addManifestEntry(clientRoot, orphanId, orphanFiles);
    addToRegistry(clientRoot, {
      id: orphanId,
      displayName: preferredDisplayName ?? path.parse(archivePath).name,
      type: mergedType,
      installedAt: new Date().toISOString(),
      source: "archive-install",
      linkedModIds: allNamedModIds
    });
  }
  /*
   * An older copy of this same mod, under a different folder name, is now sitting beside the
   * one just installed. Mods rename their own folders between releases (DynamicMaps ->
   * DynamicMaps-1.1.3), nothing matches by name, and BepInEx then loads both plugins — which
   * presents as the mod misbehaving rather than as being installed twice.
   *
   * Reported, never removed. Deleting files during an install that the user did not ask to
   * have deleted is a worse failure than the duplicate it would prevent.
   */
  const superseded = findSupersededByGuid(
    clientRoot,
    serverRoot,
    [...serverModNames.map((id) => ({ id, type: "server" as ModType })), ...clientModNames.map((id) => ({ id, type: "client" as ModType }))]
  );
  const supersededNote = superseded.length
    ? ` An older copy of the same mod is still installed under a different folder name: ${superseded
        .map((s) => `"${s.superseded.id}"${s.superseded.version ? ` (v${s.superseded.version})` : ""}`)
        .join(", ")}. Remove it — both would load at once.`
    : "";

  if (skippedCoreFiles.length > 0) {
    return {
      success: true,
      superseded,
      message:
        `Mod installed. ${skippedCoreFiles.length} SPT core file(s) shipped inside the package were skipped, to avoid breaking the installation.` +
        supersededNote
    };
  }
  return { success: true, superseded, message: "Mod installed and verified (full structure detected)." + supersededNote };
}

/**
 * Only accepts folders the Manager itself created for temporary extraction in this
 * instance — never an arbitrary path from the renderer process, which is not trusted
 * enough to delete or merge things directly into the SPT instance. Temp folders are always
 * created inside clientRoot (see installModFromArchive above).
 */
function isOwnTempExtractDir(clientRoot: string, tmpDir: string): boolean {
  const resolved = path.resolve(tmpDir);
  const expectedParent = path.resolve(clientRoot);
  return path.dirname(resolved) === expectedParent && path.basename(resolved).startsWith(".tmp-mod-extract-");
}

// Used when the user reviews an unusual file structure and chooses "Continue anyway" —
// reuses the extraction already performed (no re-download, no re-extract) and forces the
// merge straight into the SPT instance.
export function finalizeUnrecognizedInstall(
  clientRoot: string,
  serverRoot: string,
  tmpDir: string,
  archivePath: string,
  preferredDisplayName?: string
): InstallResult {
  if (!isOwnTempExtractDir(clientRoot, tmpDir)) {
    return { success: false, message: "Invalid temporary path." };
  }
  if (!fs.existsSync(tmpDir)) {
    return { success: false, message: "The temporary extraction no longer exists — try installing the file again." };
  }
  return performMerge(clientRoot, serverRoot, tmpDir, archivePath, tmpDir, preferredDisplayName);
}

// Used when the user aborts after reviewing an unusual file structure.
export function discardPendingInstall(clientRoot: string, tmpDir: string): { success: boolean; message: string } {
  if (!isOwnTempExtractDir(clientRoot, tmpDir)) {
    return { success: false, message: "Invalid temporary path." };
  }
  cleanup(tmpDir);
  return { success: true, message: "Installation cancelled." };
}

// --- Enable/disable (moves between the active folder and .disabled) ---
/**
 * Moves a mod's folder between the active folder and .disabled. Returns false when there
 * is nothing to move (absent at the source, or the destination is already occupied).
 */
function moveModEntry(clientRoot: string, serverRoot: string, id: string, type: ModType, enable: boolean): boolean {
  const isServer = type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const activeDir = p(base, isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR);
  const disabledDir = p(base, isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  const from = enable ? path.join(disabledDir, id) : path.join(activeDir, id);
  const to = enable ? path.join(activeDir, id) : path.join(disabledDir, id);
  if (!fs.existsSync(from) || fs.existsSync(to)) return false;
  ensureDir(enable ? activeDir : disabledDir);
  fs.renameSync(from, to);
  return true;
}

/** The other parts of the same package (e.g. the server half of a client+server mod). */
function findPackageSiblings(clientRoot: string, modId: string, modType: ModType): RegistryEntry[] {
  const registry = loadRegistry(clientRoot);
  const own = registry.find((r) => r.id === modId && r.type === modType);
  if (!own?.packageId) return [];
  // Compare by id + type: Wedge's two halves share an id, and comparing by id alone would
  // discard precisely the other part we want to toggle alongside it.
  return registry.filter(
    (r) => r.packageId === own.packageId && !(r.id === modId && r.type === modType) && !r.id.startsWith("hybrid-manifest-")
  );
}

export function toggleMod(clientRoot: string, serverRoot: string, mod: ModInfo): { success: boolean; message: string } {
  if (mod.type === "client" && isProtectedClientEntry(mod.id)) {
    return { success: false, message: "This item is one of SPT's own files (not a mod) and can't be toggled." };
  }

  const isServer = mod.type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const activeDir = p(base, isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR);
  const disabledDir = p(base, isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  ensureDir(disabledDir);
  ensureDir(activeDir);

  const from = mod.enabled ? path.join(activeDir, mod.id) : path.join(disabledDir, mod.id);
  const to = mod.enabled ? path.join(disabledDir, mod.id) : path.join(activeDir, mod.id);

  if (!fs.existsSync(from)) {
    return { success: false, message: "Mod file/folder not found: " + from };
  }
  fs.renameSync(from, to);

  // The data folder accompanying a loose .dll has to follow the enable/disable too —
  // otherwise the plugin moves and its data is left behind.
  if (!isServer && mod.id.toLowerCase().endsWith(".dll")) {
    const baseName = mod.id.slice(0, -4);
    const companionFrom = path.join(mod.enabled ? activeDir : disabledDir, baseName);
    const companionTo = path.join(mod.enabled ? disabledDir : activeDir, baseName);
    if (fs.existsSync(companionFrom) && fs.statSync(companionFrom).isDirectory() && !fs.existsSync(companionTo)) {
      fs.renameSync(companionFrom, companionTo);
    }
  }

  // Prepatchers from the same mod follow the enable/disable. Without this, disabling Wedge
  // (for example) moved Wedge.Client.dll but left Wedge.Prepatch.dll running.
  let movedPatchers = 0;
  if (!isServer) {
    const patchersActive = p(clientRoot, CLIENT_PATCHERS_DIR);
    const patchersDisabled = p(clientRoot, CLIENT_PATCHERS_DISABLED_DIR);
    const patchersFrom = mod.enabled ? patchersActive : patchersDisabled;
    const patchersTo = mod.enabled ? patchersDisabled : patchersActive;

    const registryEntry = loadRegistry(clientRoot).find((r) => r.id === mod.id);
    const manifestFiles = registryEntry?.linkedModId
      ? (loadManifest(clientRoot)[registryEntry.linkedModId] ?? [])
      : [];

    const related = findRelatedPatcherFiles(patchersFrom, mod.id, manifestFiles);
    if (related.length > 0) {
      ensureDir(patchersTo);
      for (const filePath of related) {
        const target = path.join(patchersTo, path.basename(filePath));
        if (!fs.existsSync(target)) {
          fs.renameSync(filePath, target);
          movedPatchers++;
        }
      }
    }
  }

  // The other parts of the same package follow along: a mod with a server half and a
  // client half, only half disabled, usually does not work — and users almost never want
  // that.
  let movedSiblings = 0;
  if (mod.packageId?.startsWith("inferred:")) {
    // Inferred package: the parts can have DIFFERENT names ("MoreBotsServer" and
    // "MoreBotsAPI"), so the scan is what knows which they are — and it already passed the
    // ids on the mod itself. Without this, grouping only worked for identical names.
    for (const sibling of mod.packageSiblings ?? []) {
      if (moveModEntry(clientRoot, serverRoot, sibling.id, sibling.type, !mod.enabled)) movedSiblings++;
    }
  } else {
    for (const sibling of findPackageSiblings(clientRoot, mod.id, mod.type)) {
      if (moveModEntry(clientRoot, serverRoot, sibling.id, sibling.type, !mod.enabled)) movedSiblings++;
    }
  }

  if (movedSiblings > 0) {
    return {
      success: true,
      message: mod.enabled
        ? `Mod disabled (${movedSiblings + 1} package parts).`
        : `Mod enabled (${movedSiblings + 1} package parts).`
    };
  }

  if (movedPatchers > 0) {
    return {
      success: true,
      message: mod.enabled
        ? `Mod disabled (along with ${movedPatchers} patcher(s)).`
        : `Mod enabled (along with ${movedPatchers} patcher(s)).`
    };
  }
  return { success: true, message: mod.enabled ? "Mod disabled." : "Mod enabled." };
}

// --- Uninstall ---
export function uninstallMod(clientRoot: string, serverRoot: string, mod: ModInfo): { success: boolean; message: string } {
  if (mod.type === "client" && isProtectedClientEntry(mod.id)) {
    return { success: false, message: "This item is one of SPT's own files (not a mod) and can't be removed by the Manager." };
  }

  // "Orphan" mods (manifestOnly) have no folder of their own named after the mod — they
  // are loose files tracked individually in the manifest. Each listed file has to be
  // deleted, rather than looking for a folder called `mod.id`.
  if (mod.manifestOnly) {
    const manifest = loadManifest(clientRoot);
    const files = manifest[mod.id];
    if (!files || files.length === 0) {
      // The record was already empty/inconsistent — clear the list entry anyway, so no
      // ghost is left that nobody can remove.
      removeManifestEntry(clientRoot, mod.id);
      removeFromRegistry(clientRoot, mod.id, mod.type);
      return { success: true, message: "Entry removed from the list (no tracked files)." };
    }
    let removedCount = 0;
    for (const relPath of files) {
      const target = resolveManifestFilePath(clientRoot, serverRoot, relPath);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
        removedCount++;
      }
    }
    removeManifestEntry(clientRoot, mod.id);
    removeFromRegistry(clientRoot, mod.id);
    return { success: true, message: `${removedCount} orphan file(s) removed.` };
  }

  const isServer = mod.type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const dir = p(base, mod.enabled ? (isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR) : isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  const target = path.join(dir, mod.id);
  if (!fs.existsSync(target)) {
    return { success: false, message: "Mod not found: " + target };
  }
  fs.rmSync(target, { recursive: true, force: true });

  // The mod's prepatchers go too — from both folders, since the mod may be disabled at the
  // moment it is removed.
  if (!isServer) {
    for (const patchersDir of [p(clientRoot, CLIENT_PATCHERS_DIR), p(clientRoot, CLIENT_PATCHERS_DISABLED_DIR)]) {
      for (const filePath of findRelatedPatcherFiles(patchersDir, mod.id)) {
        // Can be a file OR a folder: some mods put their patchers in a subfolder
        // (BepInEx/patchers/Wedge/), so removal has to be recursive.
        fs.rmSync(filePath, { recursive: true, force: true });
      }
    }
  }

  // A loose client mod (.dll) usually has a same-named data folder beside it — that folder
  // is not listed as a mod (it is the mod's data), so it has to go too.
  if (!isServer && mod.id.toLowerCase().endsWith(".dll")) {
    const companion = path.join(dir, mod.id.slice(0, -4));
    if (fs.existsSync(companion) && fs.statSync(companion).isDirectory()) {
      fs.rmSync(companion, { recursive: true, force: true });
    }
  }

  // Also removes the loose files that came in this mod's own archive. They do not appear
  // as a separate item in the list (see scanMods), so they have to go with it — otherwise
  // they would become true orphans: unowned and impossible to remove.
  const registryAfter = loadRegistry(clientRoot);
  const registryEntry = registryAfter.find((r) => r.id === mod.id);
  let linkedFilesRemoved = 0;
  // Only removes the package's files when no other mod from the same archive is still
  // installed — otherwise it would delete the config of a mod that is still there.
  const orphanEntry =
    (registryEntry?.linkedModId ? registryAfter.find((r) => r.id === registryEntry.linkedModId) : undefined) ??
    // Implicit link (see scanMods): an orphan sharing this mod's display name.
    registryAfter.find((r) => r.id.startsWith("hybrid-manifest-") && r.displayName === mod.id);
  // A "sibling" can be of another type (the package installs both server and client), and
  // can be enabled or disabled — hence checking all four combinations.
  const siblingsStillInstalled = (orphanEntry?.linkedModIds ?? []).some((id) => {
    if (id === mod.id) return false;
    return (["server", "client"] as const).some((type) =>
      [true, false].some((enabled) => fs.existsSync(resolveModPath(clientRoot, serverRoot, { id, type, enabled })))
    );
  });
  if (orphanEntry && !siblingsStillInstalled) {
    const manifest = loadManifest(clientRoot);
    for (const relPath of manifest[orphanEntry.id] ?? []) {
      const linkedTarget = resolveManifestFilePath(clientRoot, serverRoot, relPath);
      if (fs.existsSync(linkedTarget)) {
        fs.rmSync(linkedTarget, { force: true });
        linkedFilesRemoved++;
      }
    }
    removeManifestEntry(clientRoot, orphanEntry.id);
    removeFromRegistry(clientRoot, orphanEntry.id);
  }

  removeFromRegistry(clientRoot, mod.id, mod.type);
  return {
    success: true,
    message:
      linkedFilesRemoved > 0
        ? `Mod removed (along with ${linkedFilesRemoved} file(s) that shipped with it).`
        : "Mod removed."
  };
}

/* ==========================================================================
 * Syncing a client plugin from the main install to the headless client
 *
 * Copying rather than installing separately is deliberate, and it is what Fika's own
 * documentation recommends: "configure your mods on your main game, then copy the folder
 * over". Installing the same mod twice from Forge is how the two ends drift apart, which is
 * precisely the failure this feature exists to prevent — the raid host being authoritative
 * means a version mismatch changes the raid for everyone.
 *
 * A plugin is rarely one file. All four of these have to travel together or the mod is
 * half-installed in a way nothing reports:
 *   - the folder OR the loose .dll named by mod.id;
 *   - the companion data folder a loose .dll may own ("Mod.dll" + "Mod/");
 *   - prepatchers in BepInEx/patchers, which load before BepInEx does;
 *   - the mod's config in BepInEx/config, so the headless client behaves the same. SAIN and
 *     Donuts keep their settings INSIDE the plugin folder instead, so those come along with
 *     the folder copy automatically.
 * ========================================================================== */

export interface HeadlessSyncResult {
  success: boolean;
  message: string;
  copiedPlugin?: boolean;
  copiedCompanion?: boolean;
  copiedPatchers?: number;
  /** Other mods' prepatchers brought across because this mod's prepatchers reference them. */
  copiedReferencedPatchers?: string[];
  copiedConfigs?: number;
}

/**
 * Copies one client plugin from the main install into the headless client, overwriting what
 * is there. Overwriting IS the drift repair: the main install is treated as the source of
 * truth, because that is the copy the user actually configures and plays with.
 */
export function copyClientModToHeadless(
  mainClientRoot: string,
  headlessRoot: string,
  mod: Pick<ModInfo, "id" | "type" | "enabled" | "guid" | "name" | "version">
): HeadlessSyncResult {
  // Structural refusal, not a preference. A headless client loads BepInEx/ and nothing else,
  // so a server mod copied there would sit in a folder that is never read — the appearance
  // of having done something, with no effect.
  if (mod.type === "server") {
    return {
      success: false,
      message: `"${mod.name}" is a server mod. A headless client never loads user/mods, so copying it there would do nothing.`
    };
  }
  if (path.resolve(mainClientRoot) === path.resolve(headlessRoot)) {
    return { success: false, message: "The main install and the headless client are the same folder." };
  }
  if (isProtectedClientEntry(mod.id)) {
    return { success: false, message: `"${mod.id}" belongs to SPT itself and is not copied.` };
  }

  // Read from wherever it actually is. A plugin disabled on the main install still has files
  // worth copying, and it lands enabled on the headless side only if it is enabled here.
  const sourceDir = p(mainClientRoot, mod.enabled ? CLIENT_PLUGINS_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  const targetDir = p(headlessRoot, mod.enabled ? CLIENT_PLUGINS_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  const source = path.join(sourceDir, mod.id);

  if (!fs.existsSync(source)) {
    return { success: false, message: `Couldn't find "${mod.id}" in the main install.` };
  }

  const result: HeadlessSyncResult = { success: true, message: "", copiedPatchers: 0, copiedConfigs: 0 };

  try {
    ensureDir(targetDir);
    const stat = fs.statSync(source);
    const target = path.join(targetDir, mod.id);

    if (stat.isDirectory()) {
      // Replaced rather than merged: leftovers from an older version of the mod would
      // otherwise survive underneath the new files, which is its own class of bug.
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
      copyRecursive(source, target);
    } else {
      fs.copyFileSync(source, target);

      // "Mod.dll" often owns a "Mod/" folder holding its assets and config. Copying only the
      // DLL leaves the plugin loading against nothing.
      const base = mod.id.replace(/\.dll$/i, "");
      const companionSource = path.join(sourceDir, base);
      if (base && fs.existsSync(companionSource) && fs.statSync(companionSource).isDirectory()) {
        const companionTarget = path.join(targetDir, base);
        if (fs.existsSync(companionTarget)) fs.rmSync(companionTarget, { recursive: true, force: true });
        copyRecursive(companionSource, companionTarget);
        result.copiedCompanion = true;
      }
    }
    result.copiedPlugin = true;

    // Prepatchers load before BepInEx and are a separate directory. A mod split across both
    // is half-installed without them — the same reasoning as the toggle cascade.
    //
    // The install record is consulted, not just the name rule. MoreBotsPlugin ships
    // MoreBotsPrepatch; no name rule connects those two, but the ledger recorded it, and
    // ignoring the ledger here is how the plugin reached a headless client without it.
    const manifestFiles = manifestFilesForMod(mainClientRoot, mod.id);
    const copiedEntries: string[] = [];
    for (const [from, to] of [
      [p(mainClientRoot, CLIENT_PATCHERS_DIR), p(headlessRoot, CLIENT_PATCHERS_DIR)],
      [p(mainClientRoot, CLIENT_PATCHERS_DISABLED_DIR), p(headlessRoot, CLIENT_PATCHERS_DISABLED_DIR)]
    ]) {
      for (const patcher of findRelatedPatcherFiles(from, mod.id, manifestFiles)) {
        if (isSptOwnPatcher(path.basename(patcher))) continue;
        ensureDir(to);
        const dest = path.join(to, path.basename(patcher));
        if (fs.statSync(patcher).isDirectory()) {
          if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
          copyRecursive(patcher, dest);
        } else {
          fs.copyFileSync(patcher, dest);
        }
        result.copiedPatchers!++;
        if (from === p(mainClientRoot, CLIENT_PATCHERS_DIR)) copiedEntries.push(path.basename(patcher));
      }
    }

    // And whatever those prepatchers need from OTHER mods' prepatchers. BlackDiv's references
    // MoreBotsPrepatch; with it absent BepInEx skips BlackDiv's patch entirely at preload, and
    // nothing says so until a raid crashes on a missing bot type.
    if (copiedEntries.length) {
      const deps = copyReferencedPatchersToHeadless(mainClientRoot, headlessRoot, copiedEntries);
      result.copiedReferencedPatchers = deps.copied.map((c) => c.entry);
    }

    // BepInEx names a config after the plugin's GUID ("com.tyfon.uifixes.cfg"), though some
    // use the mod's name instead, so both are tried. Without this the headless client runs
    // the right mod with default settings, which looks like the mod misbehaving.
    const configDir = path.join(mainClientRoot, "BepInEx", "config");
    if (fs.existsSync(configDir)) {
      const candidates = new Set(
        [mod.guid, mod.id.replace(/\.dll$/i, ""), mod.name].filter((x): x is string => !!x).map((x) => `${x.toLowerCase()}.cfg`)
      );
      for (const entry of fs.readdirSync(configDir, { withFileTypes: true })) {
        if (!entry.isFile() || !candidates.has(entry.name.toLowerCase())) continue;
        const destDir = path.join(headlessRoot, "BepInEx", "config");
        ensureDir(destDir);
        fs.copyFileSync(path.join(configDir, entry.name), path.join(destDir, entry.name));
        result.copiedConfigs!++;
      }
    }
  } catch (err: any) {
    return { success: false, message: `Couldn't copy "${mod.name}": ${err?.message ?? err}` };
  }

  // Recorded AFTER the copy succeeded and before the message is built, so a failure above
  // returns early and never leaves the ledger claiming an install that did not happen.
  recordHeadlessSyncInstall(headlessRoot, {
    id: mod.id,
    type: mod.type,
    installedPath: path.join(targetDir, mod.id),
    version: mod.version
  });

  const extras = [
    result.copiedCompanion ? "data folder" : null,
    result.copiedPatchers ? `${result.copiedPatchers} patcher file(s)` : null,
    result.copiedReferencedPatchers?.length
      ? `${result.copiedReferencedPatchers.join(", ")}, which its prepatcher depends on`
      : null,
    result.copiedConfigs ? `${result.copiedConfigs} config file(s)` : null
  ].filter(Boolean);

  result.message = `Copied "${mod.name}" to the headless client${extras.length ? ` (plus ${extras.join(", ")})` : ""}.`;
  return result;
}

/**
 * Removes a client plugin from the headless client only. The main install is untouched.
 *
 * Reuses uninstallMod with the headless root as BOTH roots, which is correct rather than a
 * shortcut: a headless instance genuinely has no separate server root, so passing its own
 * path for both is what every other headless code path already does.
 */
export function removeModFromHeadless(
  headlessRoot: string,
  mod: Pick<ModInfo, "id" | "type" | "enabled" | "name">
): { success: boolean; message: string } {
  if (mod.type === "server") {
    return { success: false, message: "That is a server mod; the headless client does not load it in the first place." };
  }
  return uninstallMod(headlessRoot, headlessRoot, mod as ModInfo);
}

/* ==========================================================================
 * Recording what was actually installed
 *
 * A mod's own version string is not evidence of which build you have. Fika's server mod
 * declares 2.0.9 regardless, so installing 2.3.5 reports as 2.0.9 for ever; several other
 * authors simply never bump theirs. The download, by contrast, is unambiguous: Forge says
 * which version it served, a GitHub release has a tag, and an archive is usually named after
 * its version.
 *
 * So the app records what it installed and prefers that. The fingerprint is what keeps that
 * honest — if the files change afterwards (someone drops a newer build in by hand) the
 * record is no longer describing what is on disk, and the app falls back to the declaration
 * rather than stating a stale version confidently.
 * ========================================================================== */

/**
 * Stat-only signature of a mod's files. No contents are read: the biggest mods here are
 * ~4.7 GB of Unity asset bundles, and hashing those on every scan would make scanning
 * unusable. This catches files being replaced, added or removed, which is what actually
 * happens when someone updates a mod outside the app.
 */
export function fingerprintPath(target: string): ModFingerprint | undefined {
  if (!fs.existsSync(target)) return undefined;
  let files = 0;
  let bytes = 0;
  let newest = 0;

  const walk = (current: string) => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(current);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) walk(path.join(current, entry.name));
      return;
    }
    files++;
    bytes += stat.size;
    if (stat.mtimeMs > newest) newest = stat.mtimeMs;
  };

  walk(target);
  return { files, bytes, newestMtime: new Date(newest).toISOString() };
}

/**
 * Whether the files still look like what was installed.
 *
 * mtime is compared with a second of tolerance: copying preserves timestamps only
 * approximately across filesystems, and a sub-second difference is not someone editing a
 * mod. File count and total size are exact — those do not drift on their own.
 */
function fingerprintMatches(recorded: ModFingerprint | undefined, current: ModFingerprint | undefined): boolean {
  if (!recorded || !current) return false;
  if (recorded.files !== current.files || recorded.bytes !== current.bytes) return false;
  const a = Date.parse(recorded.newestMtime);
  const b = Date.parse(current.newestMtime);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true; // sizes matched; do not fail on a bad date
  return Math.abs(a - b) <= 1000;
}

/**
 * Pulls a version out of a downloaded archive's filename.
 *
 * Mod archives are named for their release far more reliably than mods declare their
 * version: "Fika.Server.Release.2.3.5.zip", "SAIN-4.4.3.zip", "MergeConsumables.1.5.4.zip".
 *
 * Requires at least two numeric parts, so a name ending in a single number ("Wedge2.zip")
 * is not mistaken for a version. Anchored to the END of the name, because that is where
 * versions live — a leading number is far more often part of the mod's own name.
 */
/**
 * Works out what version was actually installed, from the best evidence available.
 *
 * Shared by BOTH install paths. It was originally inlined in the single-mod path only, so
 * the merge path — which handles every archive shipping user/ and BepInEx/ together, i.e.
 * most real mods — recorded nothing at all. A 67-entry bulk reinstall captured zero
 * versions before this was pulled out.
 */
export function determineInstalledVersion(
  installedPath: string,
  archivePath: string,
  forgeInfo?: ForgeInstallInfo
): { installedVersion?: string; versionOrigin?: VersionOrigin; versionEvidence?: string } {
  if (forgeInfo?.version) {
    const origin = forgeInfo.origin ?? "forge";
    return {
      installedVersion: forgeInfo.version,
      versionOrigin: origin,
      versionEvidence:
        origin === "github"
          ? `GitHub release ${forgeInfo.version}${forgeInfo.sourceUrl ? ` — ${forgeInfo.sourceUrl}` : ""}`
          : forgeInfo.name
            ? `Forge: ${forgeInfo.name} ${forgeInfo.version}`
            : `Forge ${forgeInfo.version}`
    };
  }

  const fromName = versionFromArchiveName(archivePath);
  if (fromName) {
    return { installedVersion: fromName, versionOrigin: "archive-name", versionEvidence: path.basename(archivePath) };
  }

  const declaredNow = readModMetadata(installedPath)?.version;
  if (declaredNow) {
    return {
      installedVersion: declaredNow,
      versionOrigin: "declared-at-install",
      versionEvidence: `declared ${declaredNow} when installed`
    };
  }
  return {};
}

export function versionFromArchiveName(archivePath: string): string | undefined {
  const base = path.parse(archivePath).name;
  const match = base.match(/(?:^|[^0-9A-Za-z])[vV]?(\d+(?:[._]\d+){1,3})(?:[-_.]?(?:release|final|spt)?)?$/i);
  if (!match) return undefined;
  const version = match[1].replace(/_/g, ".");
  // A four-part all-zeros or a date-like run is not a version anyone means.
  if (/^0(\.0)+$/.test(version)) return undefined;
  return version;
}

// --- Filesystem helpers ---
function copyRecursive(src: string, dest: string) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Like copyRecursive, but never writes over SPT's client core. `relPrefix` is the path
 * walked so far from the instance root, so protection is decided on the full path (not
 * just the filename). Returns what was skipped, so the installer can say so.
 */
function copyRecursiveProtected(src: string, dest: string, relPrefix = "", skipped: string[] = []): string[] {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (isProtectedInstancePath(rel)) {
      skipped.push(rel);
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursiveProtected(srcPath, destPath, rel, skipped);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
  return skipped;
}

function findFilesRecursive(dir: string, extOrName: string): string[] {
  let results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(findFilesRecursive(fullPath, extOrName));
    } else if (entry.name.toLowerCase().endsWith(extOrName.toLowerCase())) {
      results.push(fullPath);
    }
  }
  return results;
}

function cleanup(tmpDir: string) {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Some mods ship with a "wrapper" folder at the top of the zip (e.g. "SPT/user/mods/ModName"
 * instead of "user/mods/ModName" at the root — common when whoever packaged the mod simply
 * zipped their own instance folder). This searches recursively (down a few levels) for a
 * folder that has "user" and/or "BepInEx" as direct children, rather than looking only at
 * the shallowest level of the extracted zip.
 */
function findMergeRoot(dir: string, depth = 0): string | null {
  if (depth > 5) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const hasUser = entries.some((e) => e.isDirectory() && e.name.toLowerCase() === "user");
  const hasBepInEx = entries.some((e) => e.isDirectory() && e.name.toLowerCase() === "bepinex");
  if (hasUser || hasBepInEx) return dir;

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findMergeRoot(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Checks, file by file, that everything present in src also exists in dest (same size).
 * Used to confirm an installation genuinely finished, rather than assuming copyRecursive
 * did not fail silently.
 */
function verifyCopyRecursive(
  src: string,
  dest: string,
  // Files deliberately not copied (SPT core that shipped inside the package) — without
  // this, verification would report "incomplete installation" for something we chose to
  // skip on purpose.
  intentionallySkipped: string[] = [],
  relPrefix = ""
): { ok: boolean; missing?: string } {
  const skippedSet = new Set(intentionallySkipped);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (skippedSet.has(rel) || isProtectedInstancePath(rel)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      const result = verifyCopyRecursive(srcPath, destPath, intentionallySkipped, rel);
      if (!result.ok) return result;
    } else {
      if (!fs.existsSync(destPath)) return { ok: false, missing: destPath };
      if (fs.statSync(srcPath).size !== fs.statSync(destPath).size) {
        return { ok: false, missing: destPath };
      }
    }
  }
  return { ok: true };
}

/* ==========================================================================
 * Integration with the mod registry API — the catalogue SPT mods are published
 * to. Public, read-only, no key required; the API does not support
 * authentication at all, so there is no "logged in" mode that would raise the
 * limits. This is why the name lookups below run one at a time with an interval
 * between them instead of firing all at once.
 *
 * The address moved when Forge shut down on 2026-08-10. It is deliberately NOT
 * hardcoded here any more — see registry.ts for where it lives, what carried
 * over (ids, guids, the whole /api/v0 surface) and the handful of response
 * differences. The `forge*` names below are kept: they are this codebase's word
 * for "the registry", they appear in persisted files (the match cache, the
 * version ledger's `forge` origin) that must keep parsing, and renaming them
 * would be a large diff with no behavioural gain.
 * ========================================================================== */

/** Read through a function, not a constant: the base is overridable at runtime. */
const registryApi = (): string => getRegistryApiBase();

export interface ForgeUpdateItem {
  name: string;
  originalName?: string; // folder name — the stable key for dismissals and pins
  currentVersion?: string;
  recommendedVersion?: string;
  downloadLink?: string;
  guid?: string; // Forge identifier, recorded when the app performs an update
  reason?: string;
}

/** A match the app cannot stand behind, offered to the user to confirm or correct. */
export interface ForgeUnconfirmedMatch {
  name: string; // display name
  originalName: string; // folder name — the key a manual pin is stored against
  modId: number;
  forgeName?: string;
  method: string;
  /** Absent when the match carried no slug — see modPageUrl. */
  detailUrl?: string;
}

export interface ForgeUpdateCheckResult {
  sptVersionUsed: string;
  updates: ForgeUpdateItem[];
  blocked: ForgeUpdateItem[];
  upToDate: ForgeUpdateItem[];
  incompatible: ForgeUpdateItem[];
  /** Called incompatible by the catalogue, but accepted by the user on this SPT. */
  acceptedOnSpt?: ForgeUpdateItem[];
  infoOnly: ForgeUpdateItem[];
  unmatched: string[];
  skippedByBudget?: string[]; // never queried: the request budget ran out first
  unconfirmed?: ForgeUnconfirmedMatch[]; // matched, but by guesswork — needs a human
}

export interface ForgeSptVersion {
  version: string;
  modCount: number;
}

// The list of SPT versions Forge itself knows about — used to build a picker instead of
// relying on free-text entry (avoids typos and invalid versions).
export async function getForgeSptVersions(fetchImpl: typeof fetch = fetch): Promise<ForgeSptVersion[]> {
  // The API does not accept version_major/minor/patch as a SORT parameter (only as data
  // fields) — sorting by the "version" string would put "3.9.0" after "3.10.0"
  // (alphabetical, not numeric). So we request the separate numbers and sort properly here.
  //
  // Endpoint path verified against the live API: /spt/versions returns 200 with real data.
  // (The published docs list this as /spt-versions; that path does not answer. Trust this
  // one — it is what actually works.)
  //
  // Every page, because 50 is the most one holds and there are more versions than that: reading
  // only the first left out 5.0.0 and 5.0.1. The sort is what makes paging safe, not the order
  // shown; without one the pages overlap, so some versions come twice and others never.
  const url = `${registryApi()}/spt/versions?per_page=50&sort=-version&fields=version,mod_count,version_major,version_minor,version_patch`;
  try {
    const found = new Map<string, any>();
    for (let page = 1, last = 1; page <= last && page <= 20; page++) {
      const res = await fetchImpl(`${url}&page=${page}`, { headers: { Accept: "application/json" } });
      if (!res.ok) break; // the pages already read are still worth showing
      const json: any = await res.json();
      for (const v of json?.data || []) found.set(v.version, v);
      last = Number(json?.meta?.last_page) || 1;
    }
    const list = [...found.values()].map((v: any) => ({
      version: v.version as string,
      modCount: v.mod_count as number,
      major: v.version_major ?? 0,
      minor: v.version_minor ?? 0,
      patch: v.version_patch ?? 0
    }));
    list.sort((a: any, b: any) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);
    return list.map(({ version, modCount }: any) => ({ version, modCount }));
  } catch {
    return [];
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* --------------------------------------------------------------------------
 * Matching an installed mod -> a mod on Forge.
 *
 * Strategies, most reliable first. Each match records HOW it was made (see
 * ForgeMatchMethod), because a wrong match is worse than no match at all: besides
 * showing a bogus "update available", the modlist restorer uses this same mapping to
 * download automatically — so matching wrong would install the wrong mod.
 *
 *   1. manual      — the user pinned this folder to a Forge id. Final; never overridden.
 *   2. guid        — the mod's declared GUID equals the published guid. Unambiguous, and
 *                    batchable: filter[guid] takes a comma-separated list, so dozens of
 *                    mods resolve in one request.
 *   3. cached-id   — a numeric id resolved by an earlier run, re-validated now.
 *   4. name        — the published name matches exactly, or the author confirms it.
 *   5. fuzzy       — full-text search plus a plausibility check. THIS IS A GUESS: it is
 *                    flagged for confirmation and deliberately never cached.
 *
 * Folder names almost never equal the published Forge name, which is why name matching
 * alone fails for most mods:
 *   "DrakiaXYZ-BigBrain"                -> "BigBrain"
 *   "unbreakableKeys"                   -> "Unbreakable keys"
 *   "acidphantasm-bosseshavelegamedals" -> "Bosses Have Lega Medals"
 *
 * include=versions rides along on these queries so the latest known version arrives in
 * the same call — useful for mods with no readable local version (e.g. pure .dll mods
 * with no package.json, like SVM), where no comparison is possible but we can still show
 * "this is the newest version Forge knows about".
 *
 * NOTE: an earlier version of this comment claimed we "only store the NAME locally, not
 * an ID/GUID". That has not been true for a while — mods declare GUIDs (SPT 4.0), Forge
 * gives us one at install time, and the match cache stores the numeric id. It also listed
 * slug-based strategies that were since removed: Forge's slug is derived from the
 * PUBLISHED name, which is precisely what we do not know.
 * ------------------------------------------------------------------------ */

function slugifyName(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2") // camelCase -> camel-Case
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-zA-Z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

// Reduces to a comparable form: letters and digits only, lowercase. Used to verify that a
// Forge result genuinely corresponds to what we asked for.
function normalizeForCompare(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function splitAuthorPrefix(name: string): { author?: string; rest: string } {
  // The dot is as common as the hyphen as an author separator: in a real installation, 16
  // mods failed to match for this reason alone (Tyfon.UIFixes, IcyClawz.ItemAttributeFix,
  // Kat.BetterAmmoLoadingList, Tosox.DynamicItemWeights, ...).
  const match = /^([A-Za-z0-9]+)[-_.](.+)$/.exec(name);
  // The remainder must contain a letter: otherwise "SAIN.4.4.3" would become author "SAIN"
  // plus name "4.4.3", and the version suffix would be treated as the mod's name.
  if (match && match[2].length >= 3 && /[a-zA-Z]/.test(match[2])) {
    return { author: match[1], rest: match[2] };
  }
  return { rest: name };
}

/**
 * A folder named after the mod's GUID ("com.swiftxp.spt.showmethemoney"). The last segment
 * is usually the name, and the second is the author — which serves as a cross-check.
 */
function splitGuidLikeFolder(name: string): { author?: string; rest?: string } {
  const parts = name.split(".");
  if (parts.length < 3) return {};
  if (!/^(com|org|net|me|xyz|io|dev)$/i.test(parts[0])) return {};
  return { author: parts[1], rest: parts[parts.length - 1] };
}

interface MatchCandidates {
  strictSlugs: string[]; // derived from the FULL folder name — high confidence
  strictNames: string[];
  looseSlugs: string[]; // author prefix stripped — these need verification
  looseNames: string[];
  authorHint?: string;
}

/**
 * Strips from the folder name whatever is not part of the mod's name on Forge. Patterns
 * observed in a real 136-mod installation, all of which failed to match before this:
 *
 *   "WTT-PackNStrap-2.0.4"        -> "WTT-PackNStrap"    (version appended to the folder)
 *   "SAIN.4.4.3"                  -> "SAIN"
 *   "MedicalAttention-Client"     -> "MedicalAttention"  (client half of a package)
 *   "MergeConsumablesServer"      -> "MergeConsumables"
 *   "[SVM] Server Value Modifier" -> "Server Value Modifier"
 */
function stripFolderNameNoise(name: string): string[] {
  const variants = new Set<string>([name]);
  let current = name;

  // "[SVM] Name" -> "Name"
  const withoutTag = current.replace(/^\[[^\]]+\]\s*/, "").trim();
  if (withoutTag && withoutTag !== current) {
    variants.add(withoutTag);
    current = withoutTag;
  }

  // version suffix: "-2.0.4", ".4.4.3", "_1.2"
  const withoutVersion = current.replace(/[-._]v?\d+(\.\d+){1,3}$/i, "").trim();
  if (withoutVersion && withoutVersion !== current) {
    variants.add(withoutVersion);
    current = withoutVersion;
  }

  // package-part suffix: "-Client", "Server", ".Net"
  const withoutPart = current.replace(/[-._]?(client|server|\.net)$/i, "").trim();
  if (withoutPart && withoutPart.length >= 3 && withoutPart !== current) {
    variants.add(withoutPart);
  }

  return [...variants].filter(Boolean);
}

function buildMatchCandidates(folderName: string): MatchCandidates {
  const { cleanName } = stripLoadOrderPrefix(folderName); // ignores the "01_" on legacy folders
  const { author, rest } = splitAuthorPrefix(cleanName);
  const spaced = (v: string) =>
    v
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // camelCase -> camel Case
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") // "UIFixes" -> "UI Fixes"
      .replace(/[-_.]+/g, " ")
      .trim();

  const guidLike = splitGuidLikeFolder(cleanName);
  const cleanVariants = [...new Set([...stripFolderNameNoise(cleanName), ...(guidLike.rest ? [guidLike.rest] : [])])];
  const strictSlugs = [...new Set(cleanVariants.map(slugifyName))].filter(Boolean);
  // At most a couple of name attempts per mod: the cleanest first (most likely to match
  // the published name) and the raw form as a fallback. More than that multiplies requests
  // without proportional gain, and the budget is tight.
  const orderedVariants = [...cleanVariants].sort((a, b) => a.length - b.length);
  const strictNames = [...new Set(orderedVariants.flatMap((v) => [v, spaced(v)]))]
    // A variant with no letters at all ("4 4 3") will never match a mod name — it would
    // only burn a request from the budget.
    .filter((v) => v && /[a-zA-Z]/.test(v))
    .slice(0, 3);
  const looseSlugs =
    rest !== cleanName ? [...new Set([slugifyName(rest)])].filter(Boolean) : [];
  // Spaced form first: the published name almost always has spaces ("UI Fixes", "Dynamic
  // Item Weights") rather than camelCase.
  // The author-stripped name also needs the cleanup pass: "Tyfon.UIFixes.Server" leaves
  // "UIFixes.Server", and what we actually want is "UI Fixes".
  const looseRaw = guidLike.rest ?? (rest !== cleanName ? rest : undefined);
  const looseBase = looseRaw ? (stripFolderNameNoise(looseRaw).sort((a, b) => a.length - b.length)[0] ?? looseRaw) : undefined;
  const looseNames = looseBase
    ? [...new Set([spaced(looseBase), looseBase])].filter((v) => v && /[a-zA-Z]/.test(v))
    : [];

  // On a GUID-style folder ("com.swiftxp.spt.showmethemoney") the naive split would take
  // "com" as the author — the real author is the second segment.
  return { strictSlugs, strictNames, looseSlugs, looseNames, authorHint: guidLike.author ?? author };
}

/**
 * A "loose" match (author prefix stripped, or found via full-text search) only counts if
 * it can be confirmed some other way: either the Forge author matches the prefix we took
 * from the folder name, or the published name contains what we searched for.
 */
function isPlausibleMatch(candidate: any, searched: string, authorHint?: string): boolean {
  const rawName = String(candidate?.name ?? "");
  // The PUBLISHED name can carry a bracketed prefix too ("[SAIN] Twitch Players"), so the
  // comparison has to consider both forms on both sides.
  const rawNameNoTag = rawName.replace(/^\[[^\]]+\]\s*/, "").trim();
  const rawSlug = String(candidate?.slug ?? "");
  const forgeName = normalizeForCompare(rawName);
  const forgeSlug = normalizeForCompare(rawSlug);
  const forgeOwner = normalizeForCompare(String(candidate?.owner?.name ?? ""));
  const target = normalizeForCompare(searched);
  if (!target) return false;

  // 1) Equality — the ideal case.
  if (forgeSlug === target || forgeName === target) return true;

  // 2) Author agrees — strong enough even when the name differs.
  if (authorHint && forgeOwner && forgeOwner === normalizeForCompare(authorHint)) return true;

  // 3) Published name starts with what we searched for, ending at a word boundary.
  //    Covers the VERY common case of Forge using a long title while the folder uses the
  //    short name: "SAIN" -> "SAIN - Solarint's AI Modifications - ...".
  //    The word boundary stops "keys" matching "KeysReworked": we require that whatever
  //    follows in the ORIGINAL name is not alphanumeric.
  if (normalizeForCompare(rawNameNoTag) === target) return true;
  if (target.length >= 3 && startsWithAtWordBoundary(rawName, searched)) return true;
  if (target.length >= 3 && rawNameNoTag !== rawName && startsWithAtWordBoundary(rawNameNoTag, searched)) return true;
  if (target.length >= 3 && startsWithAtWordBoundary(rawSlug, searched)) return true;

  return false;
}

/**
 * "SAIN - Solarint's..." starts with "SAIN" followed by a space -> true.
 * "KeysReworked" starts with "Keys" followed by "R" (a letter) -> false.
 * The comparison ignores case and punctuation within the compared span, but requires the
 * character immediately after it to be a genuine separator.
 */
function startsWithAtWordBoundary(fullValue: string, prefix: string): boolean {
  const normalizedPrefix = normalizeForCompare(prefix);
  if (!normalizedPrefix) return false;
  let consumed = 0;
  let matchedChars = 0;
  for (const char of fullValue) {
    const isAlphaNum = /[a-zA-Z0-9]/.test(char);
    if (isAlphaNum) {
      if (matchedChars >= normalizedPrefix.length) return false; // still inside a word -> not a boundary
      if (char.toLowerCase() !== normalizedPrefix[matchedChars]) return false;
      matchedChars++;
    } else if (matchedChars >= normalizedPrefix.length) {
      return true; // consumiu o prefixo inteiro e chegou num separador
    }
    consumed++;
    if (matchedChars === normalizedPrefix.length && consumed === fullValue.length) return true;
  }
  return matchedChars === normalizedPrefix.length;
}

/**
 * HOW the match was made. This is not telemetry: a WRONG match is worse than none at all,
 * because the modlist restorer downloads and installs using this same mapping — matching
 * wrong installs the wrong mod over the top of yours.
 *
 * Verified against a real 53-mod installation, in the cache the previous version produced:
 *   "Fika"                -> "Fika Headless Launcher"      (a different mod, different author)
 *   "fika-server"         -> "Server Value Modifier [SVM]" (SVM's guid is
 *                            "fika.ghostfenixx.svm" — it starts with "fika", and the name
 *                            search took the bait)
 *   "WTT-ContentBackport" -> "Content Backport - Prestiges" (similar mod, different author)
 * None of these looked suspicious on screen: a bad guess was indistinguishable from a hit.
 * Recording the method is what lets the UI say "confirm this" instead of lying.
 */
type ForgeMatchMethod =
  | "manual" // the user pinned this mod to a Forge id by hand — never overwrite
  | "guid" // GUID declared by the mod == published guid. No ambiguity possible.
  | "cached-id" // numeric id from an earlier check, re-validated now
  | "name" // published name identical to what we searched for
  | "sibling" // inherited from another part of the same installed package
  | "fuzzy"; // full-text search + plausibility — THIS IS A GUESS and may be wrong

/**
 * "fuzzy" always needs confirmation. "sibling" depends on how the package was established:
 * a registry package is a record of what actually shipped in one archive (hard evidence),
 * while an inferred package is a name-similarity guess. The caller signals which via
 * groupTrusted, so this takes an explicit flag rather than deciding from the method alone.
 */
function methodNeedsConfirmation(method: ForgeMatchMethod, groupTrusted = true): boolean {
  if (method === "fuzzy") return true;
  if (method === "sibling") return !groupTrusted;
  return false;
}

export interface ForgeVersionOption {
  version?: string;
  link?: string;
  sptConstraint?: string;
}

interface ForgeMatch {
  identifier: string;
  modId: number; // Forge's numeric id — always present, even when guid is null
  latestVersion?: string;
  latestVersionLink?: string;
  /**
   * Every published version, newest first, with its SPT constraint.
   *
   * Only the newest used to be kept, which made "reinstall everything for SPT 4.0.13"
   * impossible to honour — it silently fetched each mod's newest release instead, and
   * installed builds for a different SPT version.
   */
  versions?: ForgeVersionOption[];
  forgeName?: string;
  /** Kept for compatibility with the rest of the code/UI that already reads this field. */
  confidence: "exact" | "derived";
  method: ForgeMatchMethod;
  /** true = show as "needs confirmation" rather than asserting a match. */
  needsConfirmation: boolean;
  /** The guid published on Forge, when present — used to confirm the match. */
  forgeGuid?: string;
  /**
   * How to LINK to this mod. Carried because the registry addresses mod pages
   * by slug, not by id: a page URL can no longer be built from `modId` alone.
   * `detailUrl` is the API's own answer and is preferred over both.
   */
  slug?: string;
  detailUrl?: string;
}

function toForgeMatch(entry: any, method: ForgeMatchMethod, groupTrusted = true): ForgeMatch {
  const versions = Array.isArray(entry.versions) ? entry.versions : [];
  const latest = versions[0];
  const needsConfirmation = methodNeedsConfirmation(method, groupTrusted);
  return {
    identifier: typeof entry.guid === "string" ? entry.guid : String(entry.id),
    modId: Number(entry.id),
    latestVersion: latest?.version,
    latestVersionLink: latest?.link,
    versions: versions.map((v: any) => ({
      version: v?.version,
      link: v?.link,
      sptConstraint: v?.spt_version_constraint || undefined
    })),
    forgeName: typeof entry.name === "string" ? entry.name : undefined,
    confidence: needsConfirmation ? "derived" : "exact",
    method,
    needsConfirmation,
    forgeGuid: typeof entry.guid === "string" ? entry.guid : undefined,
    slug: typeof entry.slug === "string" ? entry.slug : undefined,
    detailUrl: typeof entry.detail_url === "string" ? entry.detail_url : undefined
  };
}

/* Pacing, inherited from Forge's limits and deliberately not relaxed.
 *
 * Forge documented 40 req/10s (burst) and 200 req/60s (sustained). 40/10s = one request
 * every 250ms at best; we use 320ms of headroom to stay off the limit (it was 120ms
 * before, giving ~83 req/10s — double what is allowed, which is why the check fell into a
 * 429 -> wait -> 429 loop that looked like a hang). Those limits were real: probing the
 * API hard enough during development earned a Cloudflare 403 for the whole IP, not just
 * a 429.
 *
 * The successor publishes ~300 req/60s per IP with no separate burst rule — MORE headroom
 * than this pacing assumes, so it stays correct without retuning. Left as-is on purpose:
 * 320ms is comfortably inside both budgets, and going faster would buy a few seconds on
 * an operation that is already batched, at the risk of re-earning an IP ban. */
const FORGE_MIN_REQUEST_INTERVAL_MS = 320;
let lastForgeRequestAt = 0;

async function forgeRateLimitGate(): Promise<void> {
  const since = Date.now() - lastForgeRequestAt;
  if (since < FORGE_MIN_REQUEST_INTERVAL_MS) {
    await delay(FORGE_MIN_REQUEST_INTERVAL_MS - since);
  }
  lastForgeRequestAt = Date.now();
}

// Per-run state: a request ceiling and a 429 counter, to guarantee the operation ALWAYS
// finishes in predictable time instead of retrying forever.
interface ForgeBudget {
  remaining: number;
  rateLimitHits: number;
  aborted: boolean;
}

function newForgeBudget(modCount: number): ForgeBudget {
  // Roughly a handful of attempts per mod, with a floor and a ceiling. The old ceiling of
  // 160 silently truncated large installations: with 118 mods the search stopped halfway
  // and the rest were reported as "not found" without ever having been queried.
  // The headroom matters: with the budget exactly at the limit, a mod that uses every
  // attempt pushes another out, and the one pushed out shows as "not found" despite never
  // having been looked up.
  //
  // Since the include_legacy fix (see below) most mods resolve in the batched guid/id
  // queries — one request per 25 mods — so this ceiling is now rarely approached at all.
  return { remaining: Math.min(Math.max(modCount * 7, 30), 1400), rateLimitHits: 0, aborted: false };
}

/**
 * A Forge request respecting the rate limit, the budget, and 429 (with Retry-After).
 * Returns null on any failure — the caller carries on without breaking the whole check.
 */
async function forgeFetchJson(url: string, budget: ForgeBudget, retriedAfter429 = false): Promise<any | null> {
  if (budget.aborted || budget.remaining <= 0) return null;
  budget.remaining--;
  await forgeRateLimitGate();
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "SPT-Mod-Manager" }
    });
    if (res.status === 429) {
      budget.rateLimitHits++;
      // If we keep hitting the limit, giving up beats insisting: the docs treat evading
      // the limit as hostile behaviour, and users prefer a quick partial result over a
      // "Checking..." screen frozen for minutes.
      if (budget.rateLimitHits >= 3 || retriedAfter429) {
        budget.aborted = true;
        return null;
      }
      const retryAfter = Number(res.headers.get("retry-after") || 0);
      await delay(Math.min(Math.max(retryAfter, 1), 35) * 1000);
      return forgeFetchJson(url, budget, true);
    }
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/* ==========================================================================
 * WARNING — API BUG, and the root cause of "it finds almost nothing":
 *
 * Passing filter[include_legacy] alongside ANY other filter[...] makes the API silently
 * ignore the other filter and return the entire unfiltered catalogue, with HTTP 200.
 * Verified against the live API:
 *
 *   filter[id]=791                                -> [791] SAIN                  (correct)
 *   filter[id]=791 + filter[include_legacy]=true  -> [2] More Variety, [3] ...    (raw catalogue)
 *   filter[id]=791,902                            -> [791] SAIN, [902] BigBrain  (batching works!)
 *   filter[name]=BigBrain                         -> [902] BigBrain              (correct)
 *   filter[name]=BigBrain + include_legacy        -> same junk list
 *   filter[name]=any_nonsense + include_legacy    -> THE SAME junk list
 *
 * That last line is the giveaway: a nonsense value returns identical results to a real
 * one, so the value is not being used at all.
 *
 * The previous version sent include_legacy on EVERY identity query, so the guid batch,
 * the cached-id batch and the name lookup were all dead — leaving only the full-text
 * search, which is the last resort and runs after burning ~4 requests per mod for nothing.
 *
 * The flag CANNOT simply be removed: without it Forge hides legacy mods (those with no SPT
 * version constraint) — filter[id]=2 without the flag returns empty. Hence the two-pass
 * strategy: real filters first (no flag), and whatever is left goes to the full-text
 * search WITH the flag, which is the one thing it does not break (query= is Meilisearch,
 * a separate pipeline from the filters).
 * ========================================================================== */

/**
 * filter[name] is a genuine filter when it is not sabotaged by include_legacy. The result
 * still goes through verification: "filter" here does not guarantee equality, and matching
 * wrong is worse than not matching.
 */
async function fetchForgeByFuzzyFilter(filterKey: "slug" | "name", value: string, budget: ForgeBudget): Promise<any[]> {
  const url = new URL(`${registryApi()}/mods`);
  url.searchParams.set(`filter[${filterKey}]`, value);
  url.searchParams.set("per_page", "10");
  url.searchParams.set("include", "versions");
  // No "fields" restriction: restoring a modlist needs each version's download LINK, and
  // the trimmed response does not guarantee that field. Requesting the full object costs a
  // few extra KB and avoids a silent "downloads nothing".
  //
  // Do NOT add filter[include_legacy] here — see the block above: it kills this filter.
  const json = await forgeFetchJson(url.toString(), budget);
  return Array.isArray(json?.data) ? json.data : [];
}

/**
 * Second pass, only for what did not match: full-text search WITH include_legacy, which is
 * the only way to reach a legacy mod (the id/guid filters cannot see them).
 */
async function fetchForgeByQuery(term: string, budget: ForgeBudget, perPage = 10): Promise<any[]> {
  const url = new URL(`${registryApi()}/mods`);
  url.searchParams.set("query", term);
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("include", "versions");
  // Here the flag is both safe AND necessary: query= does not go through the filter pipeline.
  url.searchParams.set("filter[include_legacy]", "true");
  const json = await forgeFetchJson(url.toString(), budget);
  return Array.isArray(json?.data) ? json.data : [];
}

// GUID and id DO accept genuine batching — the only path that is both reliable and cheap.
// One request resolves dozens of mods, with no fuzziness and no ambiguity.
async function fetchForgeByIds(ids: string[], budget: ForgeBudget): Promise<any[]> {
  if (ids.length === 0) return [];
  const results: any[] = [];
  const CHUNK = 25;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const url = new URL(`${registryApi()}/mods`);
    url.searchParams.set("filter[id]", ids.slice(i, i + CHUNK).join(","));
    url.searchParams.set("per_page", "50");
    url.searchParams.set("include", "versions");
    // no include_legacy: it would nullify the whole filter[id] (see the block above)
    const json = await forgeFetchJson(url.toString(), budget);
    if (Array.isArray(json?.data)) results.push(...json.data);
  }
  return results;
}

/**
 * What the catalogue offers for a set of GUIDs, resolved for one SPT version. For dependencies
 * read out of mod files, which name a GUID and nothing else.
 */
export async function findForgeModsByGuid(
  guids: string[],
  sptVersion: string
): Promise<Map<string, { modId: number; name: string; version?: string; link?: string }>> {
  const out = new Map<string, { modId: number; name: string; version?: string; link?: string }>();
  for (const raw of await fetchForgeByGuids(guids, newForgeBudget(guids.length))) {
    if (!raw?.guid || !Number.isFinite(Number(raw.id))) continue;
    const versions: ForgeVersionOption[] = (raw.versions ?? []).map((v: any) => ({
      version: v?.version,
      link: v?.link,
      sptConstraint: v?.spt_version_constraint || undefined
    }));
    versions.sort((a, b) => compareVersions(b.version ?? "0", a.version ?? "0"));
    const build = pickForgeVersionForSpt(versions, sptVersion);
    out.set(String(raw.guid).toLowerCase(), {
      modId: Number(raw.id),
      name: String(raw.name ?? raw.guid),
      version: build?.version,
      link: build?.link
    });
  }
  return out;
}

async function fetchForgeByGuids(guids: string[], budget: ForgeBudget): Promise<any[]> {
  if (guids.length === 0) return [];
  const results: any[] = [];
  const CHUNK = 25;
  for (let i = 0; i < guids.length; i += CHUNK) {
    const url = new URL(`${registryApi()}/mods`);
    url.searchParams.set("filter[guid]", guids.slice(i, i + CHUNK).join(","));
    url.searchParams.set("per_page", "50");
    url.searchParams.set("include", "versions");
    // no include_legacy: it would nullify the whole filter[guid] (see the block above)
    const json = await forgeFetchJson(url.toString(), budget);
    if (Array.isArray(json?.data)) results.push(...json.data);
  }
  return results;
}

/**
 * Resolves many mods at once. Returns a map of folder-name -> match.
 * Does the bulk in a few batched requests and only falls back to per-mod (full-text)
 * lookups for whatever is left.
 */
/**
 * Match cache: folder-name -> the Forge id it resolved to.
 *
 * Finding a mod that does NOT declare a GUID costs several queries, and the pace is capped
 * by the API — roughly a second per mod. Storing what was discovered means the next check
 * resolves that mod alongside the others in the batched query, which is one request per 25
 * mods. In practice: the first check is slow, subsequent ones are near-instant.
 */
const FORGE_MATCH_CACHE_FILE = ".spt-mod-manager-forge-match.json";

/**
 * The cache stores Forge's NUMERIC ID, not the guid, because the id always exists while
 * the guid may be null.
 *
 * Historical note: an earlier version of this comment reported that 8 of 11 mods in a
 * sample had "guid": null. That is no longer representative — measured against the live
 * API, 100% of the 150 most recently created mods and ~74% of the top 100 by downloads now
 * publish a guid. GUID matching is therefore the primary path, not a lucky case. The id is
 * still what gets cached, since it is the one identifier guaranteed to be present.
 */
/**
 * Format v2. v1 was a raw folder -> id map with no record of HOW that was discovered — so
 * a bad guess became permanent truth: once written, every later check reused the wrong id
 * and never reconsidered. That is how "fika-server" got stuck on "Server Value Modifier
 * [SVM]".
 *
 * In v2 each entry stores its method. "fuzzy" entries (guesses) are re-validated; "manual"
 * entries (confirmed by the user) are sovereign and never overwritten by automation. A v1
 * cache is DISCARDED on read: there is no way to tell which of its entries were guesses,
 * and keeping the good ones is not worth keeping the bad ones.
 */
const FORGE_MATCH_CACHE_VERSION = 2;

interface ForgeMatchCacheEntry {
  modId: string;
  method: ForgeMatchMethod;
  guid?: string;
  verifiedAt?: string;
}

type ForgeMatchCache = Record<string, ForgeMatchCacheEntry>;

function loadForgeMatchCache(root: string): ForgeMatchCache {
  try {
    const file = path.join(root, FORGE_MATCH_CACHE_FILE);
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!parsed || typeof parsed !== "object") return {};
    // v1: raw folder -> "1234" map. With no provenance, none of it can be trusted.
    if (parsed.version !== FORGE_MATCH_CACHE_VERSION) return {};
    const entries = parsed.entries;
    if (!entries || typeof entries !== "object") return {};
    const out: ForgeMatchCache = {};
    for (const [folder, value] of Object.entries(entries as Record<string, any>)) {
      if (value && typeof value.modId === "string" && typeof value.method === "string") {
        out[folder] = value as ForgeMatchCacheEntry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveForgeMatchCache(root: string, cache: ForgeMatchCache): void {
  try {
    const payload = { version: FORGE_MATCH_CACHE_VERSION, entries: cache };
    fs.writeFileSync(path.join(root, FORGE_MATCH_CACHE_FILE), JSON.stringify(payload, null, 2), "utf-8");
  } catch {
    // the cache is an optimisation; a failed write must not bring the check down
  }
}

/**
 * Turns scanned mods into matcher input, deriving the package grouping used for sibling
 * propagation. Shared by the update check and the audit script so both measure the same
 * thing — a divergence there would make the audit's numbers meaningless.
 *
 * A packageId beginning with "inferred:" came from folder-name similarity rather than an
 * install record, so the grouping is marked untrusted and anything inherited through it is
 * flagged for confirmation.
 */
export function buildForgeMatchInput(
  mods: Pick<ModInfo, "originalName" | "guid" | "packageId" | "packageInferred">[]
): ForgeMatchInput[] {
  return mods.map((m) => ({
    folderName: m.originalName,
    guid: m.guid,
    groupKey: m.packageId,
    // Untrusted if the package id is itself inferred, OR if this particular mod joined an
    // otherwise-real package by name similarity (see the note in scanMods).
    groupTrusted: m.packageId ? !m.packageId.startsWith("inferred:") && !m.packageInferred : undefined
  }));
}

/* ==========================================================================
 * Dismissed updates.
 *
 * A mod's declared version can be wrong. Authors sometimes ship a new build without
 * bumping the version inside the files — WTT-Artem 3.0.1 still declares 3.0.0 — so Forge
 * correctly reports a newer version than the installed files claim, and the app correctly
 * reports an update that the user already has.
 *
 * Nothing local can detect this: the only evidence that the installed copy is really 3.0.1
 * is the user knowing it. So they get to say so, and it sticks.
 *
 * Keyed by folder name AND the dismissed version, deliberately. Dismissing 3.0.1 hides
 * only 3.0.1 — when 3.0.2 is published the update reappears, because the reason for
 * dismissing it no longer applies.
 * ========================================================================== */
const FORGE_DISMISSED_FILE = ".spt-mod-manager-forge-dismissed.json";

function loadDismissedUpdates(root: string): Record<string, string> {
  try {
    const file = path.join(root, FORGE_DISMISSED_FILE);
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return typeof parsed === "object" && parsed ? parsed : {};
  } catch {
    return {};
  }
}

function saveDismissedUpdates(root: string, data: Record<string, string>): void {
  try {
    fs.writeFileSync(path.join(root, FORGE_DISMISSED_FILE), JSON.stringify(data, null, 2), "utf-8");
  } catch {
    // Best-effort: failing to record a dismissal must not break the update check.
  }
}

/** Marks a specific recommended version as "already installed, stop offering it". */
export function dismissForgeUpdate(root: string, originalName: string, version: string): void {
  const data = loadDismissedUpdates(root);
  data[originalName] = version.trim().replace(/^v/i, "");
  saveDismissedUpdates(root, data);
}

/** Restores a dismissed update so it is offered again. */
export function undismissForgeUpdate(root: string, originalName: string): void {
  const data = loadDismissedUpdates(root);
  if (data[originalName]) {
    delete data[originalName];
    saveDismissedUpdates(root, data);
  }
}

/**
 * Folders with no catalogue id cached, resolved by EXACT GUID and nothing else.
 *
 * The Addons panel decides which addons to offer from the match cache alone, and only the
 * update check, bulk reinstall and manual pins ever write it. A mod that arrived any other way
 * — pulled from a server, synced, installed by hand — is unknown to the panel until someone
 * runs "Check for updates". Found 2026-11-20: a friend with Show Me The Money (4.1.x), pulled
 * from the host, was never offered Quick Sell (4.1.x), because nothing had matched the parent.
 *
 * GUID equality only: one batched request per 25 GUIDs, no name search and no guesswork, so it
 * is cheap enough to run whenever the panel opens and cannot cache a wrong match. Existing
 * entries — manual pins above all — are never touched. Returns how many folders it resolved.
 */
export async function cacheCatalogueIdsByGuid(
  cacheRoot: string,
  entries: { folderName: string; guids: (string | undefined)[] }[]
): Promise<number> {
  const cache = loadForgeMatchCache(cacheRoot);
  const wanted = entries
    .filter((e) => e.folderName && !cache[e.folderName])
    .map((e) => ({
      folderName: e.folderName,
      guids: [...new Set(e.guids.filter((g): g is string => !!g && !!g.trim()).map((g) => g.trim().toLowerCase()))]
    }))
    .filter((e) => e.guids.length > 0);
  if (wanted.length === 0) return 0;

  const allGuids = [...new Set(wanted.flatMap((e) => e.guids))];
  const rows = await fetchForgeByGuids(allGuids, newForgeBudget(allGuids.length));
  const added = applyGuidMatches(cache, wanted, rows);
  if (added > 0) saveForgeMatchCache(cacheRoot, cache);
  return added;
}

/**
 * The pure half of cacheCatalogueIdsByGuid: writes an entry for each folder whose GUID the
 * catalogue publishes EXACTLY. A GUID claimed by more than one catalogue mod is ambiguous and
 * skipped — guessing between them is what a GUID lookup exists to avoid.
 */
export function applyGuidMatches(
  cache: Record<string, { modId: string; method: string; guid?: string; verifiedAt?: string }>,
  wanted: { folderName: string; guids: string[] }[],
  rows: any[]
): number {
  const idsByGuid = new Map<string, Set<string>>();
  for (const row of rows ?? []) {
    const guid = typeof row?.guid === "string" ? row.guid.trim().toLowerCase() : "";
    const id = Number(row?.id);
    if (!guid || !Number.isFinite(id) || id <= 0) continue;
    if (!idsByGuid.has(guid)) idsByGuid.set(guid, new Set());
    idsByGuid.get(guid)!.add(String(id));
  }
  let added = 0;
  for (const e of wanted) {
    if (cache[e.folderName]) continue;
    for (const guid of e.guids) {
      const ids = idsByGuid.get(guid.toLowerCase());
      if (!ids || ids.size !== 1) continue;
      cache[e.folderName] = { modId: [...ids][0], method: "guid", guid, verifiedAt: new Date().toISOString() };
      added++;
      break;
    }
  }
  return added;
}

/** A link made by hand by the user — takes precedence over any automation. */
export function setManualForgeMatch(root: string, folderName: string, modId: number | string): void {
  const cache = loadForgeMatchCache(root);
  cache[folderName] = { modId: String(modId), method: "manual", verifiedAt: new Date().toISOString() };
  saveForgeMatchCache(root, cache);
}

/**
 * Turns a pasted mod reference into a numeric id.
 *
 * Needed because the registry addresses mod pages by SLUG — the URL someone
 * copies out of the browser no longer contains the id that a manual pin is
 * stored against. A bare id and an old Forge /mod/<id> link still resolve
 * without a request; only a slug costs a lookup.
 *
 * Returns null when the reference is unparseable OR when the slug matches
 * nothing, and those are deliberately the same answer to the caller: both mean
 * "this did not identify a mod", and pinning on a guess is what the manual
 * override exists to prevent.
 */
export async function resolveModRef(input: string): Promise<number | null> {
  const ref = parseModRef(input);
  if (!ref) return null;
  if (ref.kind === "id") return ref.id;

  const url = new URL(`${registryApi()}/mods`);
  url.searchParams.set("filter[slug]", ref.slug);
  url.searchParams.set("per_page", "2");
  url.searchParams.set("fields", "id,name,slug");
  try {
    const res = await fetch(url.toString(), { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const json: any = await res.json();
    const rows: any[] = Array.isArray(json?.data) ? json.data : [];
    // filter[slug] is a filter, not a guarantee of equality — the same lesson as
    // filter[name]. Require an exact slug match rather than trusting the first row.
    const hit = rows.find((r) => String(r?.slug || "").toLowerCase() === ref.slug.toLowerCase());
    const id = Number(hit?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Undoes the manual link, returning the mod to the automatic path. */
export function clearManualForgeMatch(root: string, folderName: string): void {
  const cache = loadForgeMatchCache(root);
  if (cache[folderName]?.method === "manual") {
    delete cache[folderName];
    saveForgeMatchCache(root, cache);
  }
}

export interface ForgeMatchInput {
  folderName: string;
  guid?: string;
  /**
   * Identifies the installed package this mod is part of. Parts of one package are the
   * same Forge mod, so a part that cannot be resolved on its own can inherit the match
   * from a sibling that could. Without this, the server half of a mod whose folder name
   * differs from the client half (BorkelRNVG / BorkelRNVGServer) is reported as missing
   * even though the mod was found.
   */
  groupKey?: string;
  /**
   * Whether the grouping is evidence or inference. A registry package records what
   * actually shipped in one archive; an inferred package is a name-similarity guess.
   * Inherited matches from an inferred group are flagged for confirmation.
   */
  groupTrusted?: boolean;
}

export async function matchForgeMods(
  input: (string | ForgeMatchInput)[],
  onProgress?: (done: number, total: number) => void,
  cacheRoot?: string,
  /**
   * `writeCache: false` reads the cache but does not update it — for a read-only audit.
   *
   * These were once the same switch: cacheRoot meant both "read from here" and "write to
   * here", so an audit that only wanted to avoid writing also silently stopped reading. It
   * reported five manually pinned mods as unconfirmed guesses, one of them pointing at
   * entirely the wrong mod, while the app itself resolved all five correctly.
   */
  options?: { writeCache?: boolean }
): Promise<Map<string, ForgeMatch> & { notChecked?: Set<string> }> {
  const cache = cacheRoot ? loadForgeMatchCache(cacheRoot) : {};
  const entries = input
    .map((v) => (typeof v === "string" ? { folderName: v, guid: undefined as string | undefined } : { ...v }))
    // Already resolved by an earlier check. Only entries we can still stand behind are
    // reused: a "fuzzy" entry was a guess, so it gets re-resolved from scratch instead of
    // being promoted to fact. A "manual" entry is the user's own decision and is final.
    .map((e) => {
      const cached = cache[e.folderName];
      return {
        ...e,
        cachedId: cached && cached.method !== "fuzzy" ? cached.modId : undefined,
        pinned: cached?.method === "manual"
      };
    });
  const folderNames = entries.map((e) => e.folderName);
  const budget = newForgeBudget(folderNames.length);
  const matched = new Map<string, ForgeMatch>();
  // Mods the request budget never reached — different from "searched and not found", and
  // the UI needs to say so honestly.
  const notChecked = new Set<string>();
  // Progress counts RESOLVED MODS, not attempts. Counting attempts gave a total of
  // "mods x 4 strategies" (552 for 136 mods), which looked on screen like an absurd number
  // of mods — and hid the fact that, with GUIDs, most resolve on the first try in a single
  // batched request. A mod counts as done when it matches, or when it exhausts every
  // strategy.
  let exhausted = 0;
  const reportProgress = () =>
    onProgress?.(Math.min(matched.size + exhausted, folderNames.length), folderNames.length);
  const candidatesByName = new Map<string, MatchCandidates>();
  for (const folderName of folderNames) {
    candidatesByName.set(folderName, buildMatchCandidates(folderName));
  }

  // --- Passo 0: GUID (exato e em lote de verdade) ---
  // By far the best path: filter[guid] accepts a comma-separated list and is not fuzzy, so
  // dozens of mods resolve in a single request with no name guessing. Only works for mods
  // that declare a GUID (SPT 4.0); the rest fall through to the steps below.
  // Batch by numeric id: covers everything resolved previously, including mods with no guid.
  const cachedEntries = entries.filter((e) => e.cachedId);
  if (cachedEntries.length > 0) {
    const byId = new Map<string, any>();
    for (const entry of await fetchForgeByIds(cachedEntries.map((e) => e.cachedId!), budget)) {
      if (entry?.id !== undefined) byId.set(String(entry.id), entry);
    }
    for (const entry of cachedEntries) {
      const hit = byId.get(String(entry.cachedId));
      if (hit) matched.set(entry.folderName, toForgeMatch(hit, entry.pinned ? "manual" : "cached-id"));
    }
    reportProgress();
  }

  const guidEntries = entries.filter((e) => e.guid && !matched.has(e.folderName));
  if (guidEntries.length > 0) {
    const byGuid = new Map<string, any>();
    for (const entry of await fetchForgeByGuids(guidEntries.map((e) => e.guid!), budget)) {
      if (entry?.guid) byGuid.set(String(entry.guid).toLowerCase(), entry);
    }
    for (const entry of guidEntries) {
      const hit = byGuid.get(String(entry.guid).toLowerCase());
      if (hit) matched.set(entry.folderName, toForgeMatch(hit, "guid"));
    }
    reportProgress(); // with GUIDs, most are already done at this point
  }

  // --- Busca por nome, mod a mod ---
  //
  // At MOST two requests per mod: the name filter and, failing that, the full-text search.
  //
  // The slug strategy was removed: Forge's slug is derived from the PUBLISHED name, which
  // is precisely what we do not know. Verified against the live API — SAIN's slug is
  // "sain-solarints-ai-modifications-full-ai-combat-system-replacement", while Wedge's is
  // just "wedge". In other words, the slug only hits when it equals the name, and in that
  // case the name lookup already finds it. Meanwhile it cost up to 2 requests per mod.
  //
  // This matters because the budget is bounded by Forge's rate limit: at 6 requests per
  // mod, a 136-mod installation blew the budget halfway down the list, and the remaining
  // mods were reported as "not found" without ever having been queried.
  for (const [folderName, cand] of candidatesByName) {
    if (matched.has(folderName)) continue; // already resolved by the id/guid batches
    if (budget.aborted) break;

    // 1) name filter (the result ALWAYS goes through verification)
    for (const name of cand.strictNames) {
      const hits = await fetchForgeByFuzzyFilter("name", name, budget);
      const exact = hits.find((entry) => normalizeForCompare(entry?.name ?? "") === normalizeForCompare(name));
      const hit = exact ?? hits.find((entry) => isPlausibleMatch(entry, name, cand.authorHint));
      if (hit) {
        matched.set(folderName, toForgeMatch(hit, exact ? "name" : "fuzzy"));
        break;
      }
      if (budget.aborted) break;
    }

    // 2) name with the author prefix stripped ("Tyfon.UIFixes" -> "UI Fixes")
    //
    // Verification is stricter here: without the author, the name turns generic ("Pause",
    // "Skipper") and any prefix would match the wrong mod. Only accepted if the published
    // name is identical, or the Forge author confirms it.
    if (!matched.has(folderName) && !budget.aborted) {
      for (const name of cand.looseNames.slice(0, 1)) {
        const hits = await fetchForgeByFuzzyFilter("name", name, budget);
        const hit = hits.find((entry) => {
          const target = normalizeForCompare(name);
          const forgeName = normalizeForCompare(String(entry?.name ?? ""));
          const forgeNameNoTag = normalizeForCompare(String(entry?.name ?? "").replace(/^\[[^\]]+\]\s*/, ""));
          if (forgeName === target || forgeNameNoTag === target) return true;
          const owner = normalizeForCompare(String(entry?.owner?.name ?? ""));
          return !!cand.authorHint && !!owner && owner === normalizeForCompare(cand.authorHint);
        });
        if (hit) {
          // Confirmed by exact published name OR by matching author — good enough to
          // stand behind, but it is still a name match, not an identity match.
          matched.set(folderName, toForgeMatch(hit, "name"));
          break;
        }
        if (budget.aborted) break;
      }
    }

    // 3) Full-text search, last resort. This is the ONLY path that reaches legacy mods,
    //    because filter[id]/filter[guid] cannot see them and adding include_legacy to a
    //    filtered query destroys the filter. Anything landing here is a guess and is
    //    flagged for confirmation rather than reported as a match.
    if (!matched.has(folderName) && !budget.aborted) {
      const term = cand.looseNames[0] ?? cand.strictNames[0];
      if (term) {
        const hits = await fetchForgeByQuery(term, budget, 5);
        // If the mod declares a GUID, prefer the candidate whose published guid equals
        // it — that turns a guess into a certainty, and is exactly how a legacy mod with
        // a GUID gets resolved correctly.
        const declaredGuid = entries.find((e) => e.folderName === folderName)?.guid?.toLowerCase();
        const byGuid = declaredGuid
          ? hits.find((entry: any) => String(entry?.guid ?? "").toLowerCase() === declaredGuid)
          : undefined;
        if (byGuid) {
          matched.set(folderName, toForgeMatch(byGuid, "guid"));
        } else {
          const hit = hits.find((entry: any) => isPlausibleMatch(entry, term, cand.authorHint));
          if (hit) matched.set(folderName, toForgeMatch(hit, "fuzzy"));
        }
      }
    }

    if (!matched.has(folderName)) {
      // Only counts as "searched and not found" if searching was actually possible. If the
      // budget ran out, this mod was never queried — and saying "not found" in that case
      // would be a lie.
      if (budget.aborted || budget.remaining <= 0) notChecked.add(folderName);
      else exhausted++;
    }
    reportProgress();
  }

  /* --- Sibling propagation ---------------------------------------------------------
   * Parts of one installed package are, by definition, the same Forge mod. So a part that
   * could not be resolved on its own inherits the match from a sibling that could.
   *
   * This costs no requests — it is pure bookkeeping over results already fetched.
   *
   * Measured on a real 54-mod install: HollywoodGraphics declares the guid
   * "com.janky.hollywoodgraphics", which is not published on Forge, so every lookup
   * strategy failed. But it shipped in the same archive as HollywoodFX, which resolved by
   * GUID to [2003] — so it is not a missing mod, it is a component of a found one.
   *
   * The inherited match is only as trustworthy as the grouping: a registry package is a
   * record of one archive (trusted), an inferred package is a name guess (flagged).
   * Preference order matters — inherit from the most reliable sibling available, so a
   * GUID-resolved sibling wins over one that was itself a guess.
   */
  const METHOD_RANK: Record<ForgeMatchMethod, number> = {
    manual: 0,
    guid: 1,
    "cached-id": 2,
    name: 3,
    sibling: 4,
    fuzzy: 5
  };
  const byGroup = new Map<string, typeof entries>();
  for (const entry of entries) {
    if (!entry.groupKey) continue;
    if (!byGroup.has(entry.groupKey)) byGroup.set(entry.groupKey, []);
    byGroup.get(entry.groupKey)!.push(entry);
  }
  for (const [, members] of byGroup) {
    const unresolved = members.filter((m) => !matched.has(m.folderName));
    if (unresolved.length === 0) continue;

    // Never inherit from a guess: propagating a fuzzy match would multiply one bad guess
    // across every part of the package.
    const donors = members
      .map((m) => matched.get(m.folderName))
      .filter((m): m is ForgeMatch => !!m && m.method !== "fuzzy")
      .sort((a, b) => METHOD_RANK[a.method] - METHOD_RANK[b.method]);
    const donor = donors[0];
    if (!donor) continue;

    for (const target of unresolved) {
      matched.set(target.folderName, {
        ...donor,
        method: "sibling",
        needsConfirmation: methodNeedsConfirmation("sibling", target.groupTrusted !== false),
        confidence: target.groupTrusted !== false ? "exact" : "derived"
      });
      notChecked.delete(target.folderName);
    }
  }

  // Mods left unqueried (the budget ran out before reaching them).
  for (const [folderName] of candidatesByName) {
    if (!matched.has(folderName) && !notChecked.has(folderName) && (budget.aborted || budget.remaining <= 0)) {
      notChecked.add(folderName);
    }
  }

  // Close out progress: if the budget was interrupted, some mods were neither matched nor
  // exhausted — the operation is over either way.
  exhausted = folderNames.length - matched.size;
  reportProgress();

  if (cacheRoot && options?.writeCache !== false) {
    // Persist what was resolved so the next check finds it in the cheap batch query.
    // Guesses are deliberately NOT persisted: caching a guess is how a bad match becomes
    // permanent truth. A manual pin always wins and is never overwritten here.
    const updated: ForgeMatchCache = { ...cache };
    const now = new Date().toISOString();
    for (const [folderName, match] of matched) {
      if (!match.modId) continue;
      if (cache[folderName]?.method === "manual") continue;
      // Nothing unconfirmed is persisted — not just fuzzy matches, but any inherited match
      // from an inferred group too. Caching an unconfirmed result is precisely how a guess
      // hardens into permanent truth.
      if (match.needsConfirmation) continue;
      updated[folderName] = {
        modId: String(match.modId),
        method: match.method,
        guid: match.forgeGuid,
        verifiedAt: now
      };
    }
    saveForgeMatchCache(cacheRoot, updated);
  }

  (matched as Map<string, ForgeMatch> & { notChecked?: Set<string> }).notChecked = notChecked;
  return matched;
}

async function findForgeModInfo(
  name: string,
  sptVersion?: string
): Promise<{ identifier: string; latestVersion?: string; latestVersionLink?: string; forgeName?: string } | null> {
  try {
    const url = new URL(`${registryApi()}/mods`);
    url.searchParams.set("filter[name]", name);
    url.searchParams.set("per_page", "1");
    url.searchParams.set("include", "versions");
    url.searchParams.set("fields", "id,guid,name");
    if (sptVersion?.trim()) url.searchParams.set("filter[spt_version]", sptVersion.trim());
    const res = await fetch(url.toString(), { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const json: any = await res.json();
    const match = json?.data?.[0];
    if (!match) return null;
    const identifier = typeof match.guid === "string" ? match.guid : String(match.id);
    const versions = Array.isArray(match.versions) ? match.versions : [];
    const latest = versions[0];
    return {
      identifier,
      latestVersion: latest?.version,
      latestVersionLink: latest?.link,
      forgeName: typeof match.name === "string" ? match.name : undefined
    };
  } catch {
    return null;
  }
}

// Finds, by name (the same matching used by the update check), the download link for a
// mod's latest version on Forge — used to "restore" an imported modlist
// by automatically downloading whatever is missing.
/**
 * BATCHED version of the download-link lookup, used when restoring a modlist.
 *
 * Previously the restorer called findForgeDownloadForName once per mod. Each call created
 * a NEW budget, so the "give up after 3 x 429" protection reset for every mod: once the
 * API started limiting, each of 118 mods would wait out its own Retry-After (up to 35s).
 * Sharing a single budget means the whole operation gives up together and finishes in
 * predictable time.
 */
/**
 * Picks the newest published version that is safe to install on a given SPT version.
 *
 * A mod's newest release is frequently built for a NEWER SPT than the one installed —
 * DynamicMaps 1.2.0 against an SPT 4.0.13 install, for instance. Taking versions[0]
 * unconditionally is what made "reinstall everything for SPT 4.0.13" install things that
 * do not run on 4.0.13.
 *
 * Explicitly compatible wins. A version with no constraint at all ("unknown") is accepted
 * only if nothing compatible exists, because a missing constraint is not a promise. A
 * version known to be incompatible is never chosen; if every version is incompatible, this
 * returns nothing and the caller leaves the mod alone rather than installing something that
 * will not load.
 */
export function pickForgeVersionForSpt(
  versions: ForgeVersionOption[] | undefined,
  sptVersion: string | undefined
): ForgeVersionOption | undefined {
  const withLink = (versions ?? []).filter((v) => v.link);
  if (withLink.length === 0) return undefined;
  if (!sptVersion) return withLink[0];

  const compatible = withLink.find((v) => checkSptCompatibility(v.sptConstraint, sptVersion) === "compatible");
  if (compatible) return compatible;

  /*
   * A build that declares NO SPT version is a maybe — but only if it is newer than every build
   * that does declare one.
   *
   * Authors started declaring constraints at some point, so a constraint-less build numbered BELOW
   * a constrained one is almost always from before that, for an SPT long gone. UnityToolkit is the
   * case that found this: 2.0.2 declares exactly "4.1.5", nothing declares 4.1.6, and the newest
   * build declaring nothing is 1.1.0 from January 2025. The fallback picked 1.1.0 — so the update
   * check called it "the catalogue's current build", and a bulk reinstall for 4.1.6 would have
   * DOWNGRADED 2.0.2 to it and broken every mod that depends on it.
   *
   * A newer constraint-less build is different: the author stopped declaring, and that build is
   * still the best guess. Returning nothing otherwise is the honest outcome — the caller reports
   * it and leaves the installed copy alone.
   */
  // "Declares" means a constraint the parser can READ. A wildcard (`*`) or junk reads as unknown,
  // exactly like an empty one, so it counts as declaring nothing — otherwise a newest build
  // marked `*` would become the bar that every fallback has to clear, itself included, and the
  // mod would get no build at all on any SPT.
  const newestConstrained = withLink
    .filter((v) => checkSptCompatibility(v.sptConstraint, sptVersion) !== "unknown")
    .reduce<string | undefined>(
      (max, v) => (v.version && (!max || compareVersions(v.version, max) > 0) ? v.version : max),
      undefined
    );
  return withLink.find(
    (v) =>
      checkSptCompatibility(v.sptConstraint, sptVersion) === "unknown" &&
      (!newestConstrained || (v.version !== undefined && compareVersions(v.version, newestConstrained) > 0))
  );
}

/* ==========================================================================
 * "It works on this SPT" — accepting a mod the catalogue calls incompatible.
 *
 * Authors pin their builds, and pin them narrowly: UnityToolkit 2.0.2 declares exactly "4.1.5".
 * On 4.1.6 the catalogue then calls it incompatible and offers nothing, while a litany of mods
 * built FOR 4.1.6 require it and it runs fine. Only the person running it knows that.
 *
 * Keyed by folder name, the version installed AND the SPT version, so it lapses on its own the
 * moment any of the three changes: a new build, or a new SPT, is a new question. Same shape as
 * the per-version "Already have it" dismissal.
 *
 * Accepting never installs anything. It changes what is REPORTED, and makes reinstall-type paths
 * keep the build that is installed rather than hunting for one that "fits".
 * ========================================================================== */
const SPT_ACCEPTED_FILE = ".spt-mod-manager-spt-accepted.json";

export interface SptAcceptance {
  version: string;
  spt: string;
  acceptedAt: string;
}

const normVersion = (v: string | undefined) => (v ?? "").trim().replace(/^v/i, "");

export function loadSptAcceptances(root: string): Record<string, SptAcceptance> {
  try {
    const file = path.join(root, SPT_ACCEPTED_FILE);
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return typeof parsed === "object" && parsed && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Whether an acceptance still describes this exact install: same build, same SPT. */
export function acceptanceApplies(
  entry: SptAcceptance | undefined,
  installedVersion: string | undefined,
  sptVersion: string | undefined
): boolean {
  if (!entry || !installedVersion || !sptVersion) return false;
  return normVersion(entry.version) === normVersion(installedVersion) && normVersion(entry.spt) === normVersion(sptVersion);
}

export function acceptSptIncompatibility(root: string, originalName: string, version: string, spt: string): void {
  const data = loadSptAcceptances(root);
  data[originalName] = { version: normVersion(version), spt: normVersion(spt), acceptedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(root, SPT_ACCEPTED_FILE), JSON.stringify(data, null, 2), "utf-8");
}

export function unacceptSptIncompatibility(root: string, originalName: string): boolean {
  const data = loadSptAcceptances(root);
  if (!data[originalName]) return false;
  delete data[originalName];
  fs.writeFileSync(path.join(root, SPT_ACCEPTED_FILE), JSON.stringify(data, null, 2), "utf-8");
  return true;
}

export async function findForgeDownloadsForNames(
  /**
   * `wantVersion` is the build to fetch when it is known — the version a server is actually
   * running, or the one a preset recorded. Without it this resolves to the newest release, which
   * for "Match server" is precisely the wrong answer: it is a button whose whole promise is to
   * arrive at the SAME version, and installing something newer than the server breaks the parity
   * it was pressed to achieve. Same fault as the preset sync bug, one path along.
   */
  entries: { name: string; guid?: string; wantVersion?: string }[],
  onProgress?: (done: number, total: number) => void,
  cacheRoot?: string,
  /** When given, each mod resolves to its newest release built for THIS SPT version. */
  sptVersion?: string
): Promise<Record<string, { downloadLink: string; version?: string; forgeName?: string; guid?: string }>> {
  // When the exported list carries GUIDs, matching is exact and resolved in a batch — no
  // name guessing. Older lists (without GUIDs) still work via the name path.
  const matches = await matchForgeMods(
    entries.map((e) => ({ folderName: e.name, guid: e.guid })),
    onProgress,
    cacheRoot
  );
  const out: Record<string, { downloadLink: string; version?: string; forgeName?: string; guid?: string }> = {};
  const budget = newForgeBudget(entries.length);
  for (const { name, wantVersion } of entries) {
    const info = matches.get(name);
    if (!info) continue;

    // Order of preference: the exact version asked for, then the newest build compatible with
    // this SPT, and only then the newest overall. The first is what makes "match" mean match;
    // the second stops a mod arriving that cannot load. A leading "v" is stripped because
    // catalogues and mod authors disagree about it and "v1.0.2" is not a different release.
    const sameVersion = (a?: string, b?: string) =>
      (a ?? "").trim().replace(/^v/i, "") === (b ?? "").trim().replace(/^v/i, "");
    const exactWanted = wantVersion
      ? (info.versions ?? []).find((v) => v.link && sameVersion(v.version, wantVersion))
      : undefined;

    const chosen = exactWanted ?? (sptVersion ? pickForgeVersionForSpt(info.versions, sptVersion) : undefined);
    if (chosen?.link) {
      out[name] = {
        downloadLink: chosen.link,
        version: chosen.version,
        forgeName: info.forgeName,
        guid: info.identifier
      };
      continue;
    }
    // An SPT version was requested and NOTHING this mod publishes suits it. Skipping is the
    // honest outcome: the caller reports it and leaves the installed copy alone.
    if (sptVersion && info.versions && info.versions.length > 0) continue;

    if (info.latestVersionLink) {
      out[name] = {
        downloadLink: info.latestVersionLink,
        version: info.latestVersion,
        forgeName: info.forgeName,
        guid: info.identifier
      };
      continue;
    }

    // Matched the mod on Forge, but the response carried no download link. Rather than
    // giving up silently (the symptom was "imports, shows the difference, downloads
    // nothing"), fetch that mod's versions directly by identifier.
    const url = new URL(`${registryApi()}/mods`);
    url.searchParams.set("filter[guid]", info.identifier);
    url.searchParams.set("per_page", "1");
    url.searchParams.set("include", "versions");
    url.searchParams.set("filter[include_legacy]", "true");
    const json = await forgeFetchJson(url.toString(), budget);
    const versions = json?.data?.[0]?.versions;
    const latest = Array.isArray(versions) ? versions[0] : undefined;
    if (latest?.link) {
      out[name] = { downloadLink: latest.link, version: latest.version, forgeName: info.forgeName, guid: info.identifier };
    }
  }
  return out;
}

/**
 * Resolves one mod to a download.
 *
 * **Pass the guid whenever there is one.** A folder name is not the published name, so a
 * name-only lookup fails for most mods and — worse — occasionally succeeds on the wrong one.
 * Measured against the live catalogue: by name alone, "BorkelRNVG", "WTT-Artem",
 * "tacticaltoaster-untargohome" and "Solarint-SAIN-ServerMod" all resolve to NOTHING, and
 * "fika-server" resolves to Fika Headless Launcher instead of Project Fika - Server. With the
 * guid, all five are exact. This shipped in preset sync, where a friend's install reported
 * four "not found" and one unusable archive — the unusable archive being the wrong mod.
 *
 * `allowGuess` exists for the same reason. In an UNATTENDED bulk run, a match the matcher
 * itself flags as needing confirmation must not be acted on: failing is recoverable, and
 * quietly installing the wrong mod is not.
 */
export async function findForgeDownloadForName(
  name: string,
  sptVersion?: string,
  options: { guid?: string; allowGuess?: boolean; wantVersion?: string } = {}
): Promise<{
  found: boolean;
  downloadLink?: string;
  version?: string;
  forgeName?: string;
  guessed?: boolean;
  /** Set when nothing could be offered, phrased for a person. */
  reason?: string;
}> {
  // Uses the same multi-strategy matcher as the update check, so restoring a modlist finds
  // as much as the update check does. The guid turns that into an exact, batched lookup.
  const matches = await matchForgeMods([{ folderName: name, guid: options.guid }]);
  const info = matches.get(name);
  if (info?.latestVersionLink) {
    if (info.needsConfirmation && options.allowGuess === false) {
      return { found: false, guessed: true, forgeName: info.forgeName };
    }

    /*
     * Pick a BUILD, rather than taking latestVersionLink.
     *
     * This branch used to return the newest published build with no SPT filtering at all —
     * sptVersion was only ever applied by the fallback below. Anything matched here therefore
     * installed the latest version regardless of whether it runs on the target SPT, and a
     * friend syncing a preset got a set of mods too new for his install.
     *
     * It got worse when presets started carrying GUIDs, because a GUID always matches here and
     * so nothing reached the filtered path any more. The fix that made matching exact also made
     * every match unfiltered.
     *
     * Order of preference: the version the preset actually recorded, then the newest build
     * compatible with this SPT, and otherwise nothing.
     */
    const sameVersion = (a?: string, b?: string) =>
      (a ?? "").trim().replace(/^v/i, "") === (b ?? "").trim().replace(/^v/i, "");
    const exactWanted = options.wantVersion
      ? (info.versions ?? []).find((v) => v.link && sameVersion(v.version, options.wantVersion))
      : undefined;

    const chosen = exactWanted ?? pickForgeVersionForSpt(info.versions, sptVersion);
    if (chosen?.link) {
      return {
        found: true,
        downloadLink: chosen.link,
        version: chosen.version,
        forgeName: info.forgeName,
        guessed: info.needsConfirmation
      };
    }

    // A build list with nothing compatible is a real answer, and a better one than installing
    // something that will not load. Refusing is recoverable; a broken install is not.
    if ((info.versions ?? []).some((v) => v.link)) {
      return {
        found: false,
        forgeName: info.forgeName,
        reason: sptVersion
          ? `No published build of this mod is compatible with SPT ${sptVersion}.`
          : "No published build of this mod could be selected."
      };
    }

    // No version list at all (an older cache, say) — fall back to what the matcher offered,
    // since refusing on missing metadata would be worse than the previous behaviour.
    return {
      found: true,
      downloadLink: info.latestVersionLink,
      version: info.latestVersion,
      forgeName: info.forgeName,
      guessed: info.needsConfirmation
    };
  }
  // Fallback: exact name match with the SPT version filter applied.
  const exact = await findForgeModInfo(name, sptVersion);
  if (!exact || !exact.latestVersionLink) return { found: false };
  return { found: true, downloadLink: exact.latestVersionLink, version: exact.latestVersion, forgeName: exact.forgeName };
}

export async function checkForgeUpdates(
  // packageId/packageInferred are required for sibling propagation: a mod part that cannot
  // be resolved alone inherits its package sibling's match. Omitting them here silently
  // disables that — the matcher still runs, just with every mod in a group of one.
  mods: {
    name: string;
    originalName: string;
    version?: string;
    guid?: string;
    packageId?: string;
    packageInferred?: boolean;
  }[],
  sptVersion: string,
  onProgress?: (done: number, total: number) => void,
  cacheRoot?: string
): Promise<ForgeUpdateCheckResult> {
  const trimmedVersion = sptVersion.trim();
  if (!trimmedVersion) {
    throw new Error("Enter the SPT version before checking for updates.");
  }

  const pairs: string[] = [];
  const nameByIdentifier = new Map<string, string>();
  // Display name -> folder name. Updates are reported under the display name, but anything
  // persisted (a dismissal, a pin) has to key off the folder name, which never changes.
  const originalByDisplayName = new Map<string, string>();
  for (const m of mods) originalByDisplayName.set(m.name, m.originalName);
  const dismissed = cacheRoot ? loadDismissedUpdates(cacheRoot) : {};
  const accepted = cacheRoot ? loadSptAcceptances(cacheRoot) : {};
  const localVersionByOriginal = new Map<string, string | undefined>();
  for (const m of mods) localVersionByOriginal.set(m.originalName, m.version);
  /** The user has said this exact build runs on this exact SPT. */
  const isAccepted = (originalName: string | undefined) =>
    !!originalName &&
    acceptanceApplies(accepted[originalName], localVersionByOriginal.get(originalName), trimmedVersion);
  const unmatched: string[] = [];
  const skippedByBudget: string[] = [];
  const infoOnly: ForgeUpdateItem[] = [];

  // Resolves ALL mods at once (a few batched requests) instead of one request per mod with
  // a pause between each — far faster and far more likely to find a match.
  // Searches by the ORIGINAL (folder) name, not the alias the user gave it — so renaming a
  // mod for display never breaks the match against Forge.
  // The version read from the mod itself, used to discard an "update" to a version already
  // installed.
  const localVersionByName = new Map<string, string>();
  for (const m of mods) if (m.version) localVersionByName.set(m.name, m.version);

  const matches = await matchForgeMods(buildForgeMatchInput(mods), onProgress, cacheRoot);

  const notChecked = (matches as Map<string, ForgeMatch> & { notChecked?: Set<string> }).notChecked;

  // Matches the app is NOT confident about. These are reported separately from the update
  // buckets because they are a different kind of statement: not "this mod has an update",
  // but "this mod was guessed, and acting on the guess could install the wrong thing".
  // Without surfacing this, a guess is indistinguishable from a verified match — which is
  // exactly how the previous version silently mapped fika-server onto SVM.
  const unconfirmed: ForgeUnconfirmedMatch[] = [];
  /** Candidates whose catalogue release is numbered lower than the installed one — see below. */
  const renumbered: (ForgeUpdateItem & { guid: string })[] = [];
  for (const mod of mods) {
    const info = matches.get(mod.originalName);
    if (info?.needsConfirmation) {
      unconfirmed.push({
        name: mod.name,
        originalName: mod.originalName,
        modId: info.modId,
        forgeName: info.forgeName,
        method: info.method,
        // May be undefined: the registry addresses pages by slug, so a match
        // that arrived without one gets no link rather than a link that 404s.
        detailUrl: modPageUrl({ detailUrl: info.detailUrl, slug: info.slug })
      });
    }
  }

  for (const mod of mods) {
    const info = matches.get(mod.originalName);
    if (!info) {
      // Distinguishes those never queried (request budget exhausted) from those that were
      // searched for and genuinely are not on Forge under that name.
      if (notChecked?.has(mod.originalName)) skippedByBudget.push(mod.name);
      else unmatched.push(mod.name);
      continue;
    }
    if (mod.version) {
      // Has a local version — goes into the real comparison against Forge.
      pairs.push(`${info.identifier}:${mod.version}`);
      nameByIdentifier.set(info.identifier, mod.name);

      /*
       * A release the catalogue offers that is numbered LOWER than what you have.
       *
       * The update check is the catalogue's, not ours: we post guid:version pairs and it
       * decides. So when an author RENUMBERS downward, its answer is "up to date" and the newer
       * build never surfaces. WTT - Clothing and Gear went 1.0.0-pre1, 1.0.0-pre2, then 0.1.3 —
       * 0.1.3 is the current release and is the lowest number of the three, so an install on
       * pre-2 is told there is nothing to get.
       *
       * Collected here and reconciled after the response, because a mod the catalogue DID
       * classify as an update must not also be reported as this.
       */
      const newest = pickForgeVersionForSpt(info.versions, trimmedVersion);
      // An accepted build is the one the user has said is right here; a lower "current" build
      // for this SPT is not news about it.
      if (newest?.version && compareVersions(newest.version, mod.version) < 0 && !isAccepted(mod.originalName)) {
        renumbered.push({
          guid: info.identifier,
          name: mod.name,
          currentVersion: mod.version,
          recommendedVersion: newest.version,
          downloadLink: newest.link,
          reason: "catalogue_version_lower"
        });
      }
    } else if (info.latestVersion) {
      // No local version to compare against (e.g. a .dll-only mod with no package.json) —
      // show the latest known version as information, without claiming an "update is
      // available", since we do not know what is installed.
      infoOnly.push({ name: mod.name, recommendedVersion: info.latestVersion, reason: "no_local_version" });
    } else {
      unmatched.push(mod.name);
    }
  }

  const empty: ForgeUpdateCheckResult = {
    sptVersionUsed: trimmedVersion,
    updates: [],
    blocked: [],
    upToDate: [],
    incompatible: [],
    acceptedOnSpt: [],
    infoOnly,
    unmatched,
    skippedByBudget,
    unconfirmed
  };
  if (pairs.length === 0) return empty;

  const url = `${registryApi()}/mods/updates?mods=${encodeURIComponent(pairs.join(","))}&spt_version=${encodeURIComponent(trimmedVersion)}`;
  let json: any;
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    json = await res.json();
    if (!res.ok || json?.success === false) {
      throw new Error(json?.message || `Forge responded ${res.status}`);
    }
  } catch (err: any) {
    throw new Error(`Couldn't reach Forge: ${err.message || err}`);
  }

  const data = json.data || {};
  const nameFor = (guid: string, fallback?: string) => nameByIdentifier.get(guid) || fallback || guid;

  /*
   * The lower-numbered releases the catalogue's own check could not report.
   *
   * Anything it DID call an update is dropped: that path already offers the right build, and two
   * rows for one mod saying different things is worse than the gap this closes. What remains is
   * the genuinely odd case — a current release numbered below what is installed — reported as
   * information rather than as an update, because whether to take it is a judgement. Sometimes
   * the author renumbered; sometimes you are simply ahead of the catalogue.
   */
  // Carries the folder name, so accepting one can be keyed by something that never changes.
  const incompatibleRows: ForgeUpdateItem[] = (data.incompatible_with_spt || []).map((i: any) => {
    const name = nameFor(i.guid, i.name);
    return { name, originalName: originalByDisplayName.get(name), currentVersion: i.version, guid: i.guid, reason: i.reason };
  });

  const offeredGuids = new Set<string>((data.updates || []).map((u: any) => String(u.current_version?.guid ?? "")));
  for (const item of renumbered) {
    if (offeredGuids.has(item.guid)) continue;
    infoOnly.push({
      name: item.name,
      currentVersion: item.currentVersion,
      recommendedVersion: item.recommendedVersion,
      downloadLink: item.downloadLink,
      guid: item.guid,
      reason: "catalogue_version_lower"
    });
  }

  return {
    sptVersionUsed: data.spt_version || trimmedVersion,
    updates: (data.updates || [])
      .map((u: any) => ({
        name: nameFor(u.current_version?.guid, u.current_version?.name),
        currentVersion: u.current_version?.version,
        recommendedVersion: u.recommended_version?.version,
        downloadLink: u.recommended_version?.link,
        // The Forge identifier, so that updating through the app records the same GUID and
        // future checks of this mod no longer depend on name matching.
        guid: u.current_version?.guid,
        reason: u.update_reason
      }))
      // Forge sometimes returns as an "update" a version identical to the installed one
      // (for example, the same number published for a different SPT version). Announcing
      // "v1.2.6 available" to someone already on v1.2.6 is noise: if the number is the
      // same, there is nothing to update.
      .filter((u: { name: string; currentVersion?: string; recommendedVersion?: string }) => {
        const norm = (v?: string) => (v ?? "").trim().replace(/^v/i, "");
        if (!norm(u.recommendedVersion)) return true;
        // Compares against Forge's version AND the one read locally. Forge is sometimes
        // out of date about what you have installed (MakeMedsGreatAgain: it claims you are
        // on 1.2.5 and recommends 1.2.6, while the local DLL is already 1.2.6), and
        // announcing an update to a version the person already has is noise.
        const local = localVersionByName.get(u.name);
        if (local && norm(u.recommendedVersion) === norm(local)) return false;
        // Explicitly dismissed by the user: they know the installed files are really this
        // version even though the mod declares otherwise.
        const original = originalByDisplayName.get(u.name);
        if (original && dismissed[original] && norm(dismissed[original]) === norm(u.recommendedVersion)) return false;
        return norm(u.recommendedVersion) !== norm(u.currentVersion);
      })
      .map((u: ForgeUpdateItem) => ({ ...u, originalName: originalByDisplayName.get(u.name) })),
    blocked: (data.blocked_updates || []).map((b: any) => ({
      name: nameFor(b.current_version?.guid, b.current_version?.name),
      currentVersion: b.current_version?.version,
      recommendedVersion: b.latest_version?.version,
      reason: b.block_reason
    })),
    upToDate: (data.up_to_date || []).map((u: any) => ({
      name: nameFor(u.guid, u.name),
      currentVersion: u.version,
      reason: "up_to_date"
    })),
    incompatible: incompatibleRows.filter((i) => !isAccepted(i.originalName)),
    acceptedOnSpt: incompatibleRows.filter((i) => isAccepted(i.originalName)),
    infoOnly,
    unmatched,
    skippedByBudget,
    // Must be repeated here: this function has two return paths, and omitting it from this
    // one meant the confirmation UI silently never rendered on any install that had at
    // least one comparable mod — i.e. essentially always.
    unconfirmed
  };
}

/* ==========================================================================
 * Searching/browsing Forge's mod catalogue plus one-click installation.
 * Unlike checkForgeUpdates above (which compares mods ALREADY installed), this part lets
 * the user discover new mods inside the app, without opening a browser.
 * ========================================================================== */

export interface ForgeCatalogVersion {
  id: number;
  version: string;
  sptConstraint?: string;
  link: string;
  downloads: number;
  contentLength?: number;
}

export interface ForgeCatalogMod {
  id: number;
  guid: string;
  name: string;
  slug: string;
  teaser?: string;
  thumbnail?: string;
  downloads: number;
  author?: string;
  category?: string;
  fikaCompatible?: boolean;
  detailUrl?: string;
  versions: ForgeCatalogVersion[];
}

export interface ForgeSearchResult {
  mods: ForgeCatalogMod[];
  page: number;
  lastPage: number;
  total: number;
}

export interface ForgeCategory {
  id: number;
  title: string;
  slug: string;
}

function mapCatalogMod(m: any): ForgeCatalogMod {
  return {
    id: m.id,
    guid: m.guid,
    name: m.name,
    slug: m.slug,
    teaser: m.teaser || undefined,
    thumbnail: m.thumbnail || undefined,
    downloads: m.downloads ?? 0,
    author: m.owner?.name,
    // Not `m.category?.name`: the label's key differs between registries, and
    // reading the wrong one showed a blank category for every mod. See
    // readCategoryLabel.
    category: readCategoryLabel(m.category),
    fikaCompatible: typeof m.fika_compatibility === "boolean" ? m.fika_compatibility : undefined,
    detailUrl: m.detail_url,
    versions: Array.isArray(m.versions)
      ? m.versions.map((v: any) => ({
          id: v.id,
          version: v.version,
          sptConstraint: v.spt_version_constraint || undefined,
          link: v.link,
          downloads: v.downloads ?? 0,
          contentLength: v.content_length ?? undefined
        }))
      : []
  };
}

/**
 * Paginated search of the catalogue. `query` uses their full-text search (Meilisearch, over
 * name/slug/description); `sptVersionConstraint` is optional.
 *
 * The API's `filter[spt_version]` filters the MOD, not each individual version: a mod is
 * returned when ANY of its versions matches, and the versions it comes back with are still
 * all of them. Left alone, that put SPT 4.1.x builds at the top of a list the user had
 * explicitly narrowed to 4.0.13 — the newest version of a matching mod, offered first, and
 * incompatible with the very version that was asked for. Choosing it installs a build that
 * will not load, and the failure appears in-game rather than here.
 *
 * So the version LIST is filtered here too, with the same clause parser the compatibility
 * badges use. A mod left with no compatible version is dropped entirely, since there is
 * nothing on it that could be installed. Versions that declare no constraint are KEPT:
 * "unknown" is not "incompatible", and dropping them would hide mods that simply never
 * declared a target.
 */
export async function searchForgeMods(params: {
  query?: string;
  categorySlug?: string;
  sptVersionConstraint?: string;
  sort?: string;
  page?: number;
  perPage?: number;
}): Promise<ForgeSearchResult> {
  const url = new URL(`${registryApi()}/mods`);
  url.searchParams.set("include", "category,versions");
  url.searchParams.set("sort", params.sort || "-downloads");
  url.searchParams.set("page", String(params.page || 1));
  url.searchParams.set("per_page", String(params.perPage || 24));
  if (params.query) url.searchParams.set("query", params.query);
  if (params.categorySlug) url.searchParams.set("filter[category_slug]", params.categorySlug);
  if (params.sptVersionConstraint) url.searchParams.set("filter[spt_version]", params.sptVersionConstraint);

  const res = await fetch(url.toString(), { headers: { Accept: "application/json" } });
  const json: any = await res.json();
  if (!res.ok || json?.success === false) {
    throw new Error(json?.message || `Forge responded ${res.status}`);
  }

  const mods: ForgeCatalogMod[] = (json.data || []).map(mapCatalogMod);
  return {
    mods: params.sptVersionConstraint ? filterVersionsForSpt(mods, params.sptVersionConstraint) : mods,
    page: json.meta?.current_page ?? 1,
    lastPage: json.meta?.last_page ?? 1,
    total: json.meta?.total ?? (json.data || []).length
  };
}

/**
 * Keeps only the versions that fit the requested SPT version, dropping mods left with none.
 *
 * Exported for the test suite: the failure this prevents is silent — an incompatible build
 * installs perfectly happily and only misbehaves once the game is running.
 */
export function filterVersionsForSpt(mods: ForgeCatalogMod[], sptVersion: string): ForgeCatalogMod[] {
  const out: ForgeCatalogMod[] = [];
  for (const mod of mods) {
    // A mod with no published versions at all is passed through untouched, so it keeps
    // reporting "no version published" rather than silently vanishing from the results.
    if (mod.versions.length === 0) {
      out.push(mod);
      continue;
    }
    // A build that declares nothing is kept only when it is newer than every build that does
    // declare something, as in pickForgeVersionForSpt. An older one is from before the author
    // started declaring, for an SPT long gone. Leaving those in is what offered a 3.8-era Trader
    // Modding, as the only choice, on SPT 5.
    const newestDeclared = mod.versions
      .filter((v) => checkSptCompatibility(v.sptConstraint, sptVersion) !== "unknown")
      .reduce<string | undefined>((max, v) => (!max || compareVersions(v.version, max) > 0 ? v.version : max), undefined);
    const versions = mod.versions.filter((v) => {
      const verdict = checkSptCompatibility(v.sptConstraint, sptVersion);
      if (verdict === "unknown") return !newestDeclared || compareVersions(v.version, newestDeclared) > 0;
      return verdict === "compatible";
    });
    if (versions.length > 0) out.push({ ...mod, versions });
  }
  return out;
}

export async function getForgeCategories(): Promise<ForgeCategory[]> {
  const url = `${registryApi()}/mod-categories?per_page=100&fields=id,title,slug`;
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return [];
    const json: any = await res.json();
    return (json?.data || []).map((c: any) => ({ id: c.id, title: c.title, slug: c.slug }));
  } catch {
    return [];
  }
}

// Downloads a mod version's archive from Forge into a temp folder and reuses
// installModFromArchive (the same install path used for manually chosen files). The
// filename/extension is resolved from Content-Disposition when present; failing that, from
// the URL; failing that, it assumes
// .zip (formato mais comum na Forge).
export async function installForgeModVersion(
  clientRoot: string,
  serverRoot: string,
  downloadLink: string,
  suggestedName: string,
  onProgress?: (receivedBytes: number, totalBytes: number) => void,
  forgeInfo?: ForgeInstallInfo
): Promise<InstallResult> {
  let tmpFilePath: string | undefined;
  try {
    const res = await fetch(downloadLink);
    if (!res.ok) {
      return { success: false, message: `Couldn't download the mod from Forge (HTTP ${res.status}).` };
    }

    let ext = ".zip";
    const disposition = res.headers.get("content-disposition");
    const dispositionMatch = disposition && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
    const dispositionName = dispositionMatch ? decodeURIComponent(dispositionMatch[1]) : undefined;
    /*
     * The FINAL url after redirects, not the one we asked for.
     *
     * A catalogue download link is an endpoint, not a filename: Couturier's is
     * `/mod/download/2239/couturier-gear-and-clothing-pack/2.0.4`, whose extension reads as
     * ".4" and falls through to the ".zip" default. It redirects to `Couturier2.0.4.7z` on the
     * author's own host, and `res.url` is where the bytes actually came from.
     *
     * The extension only decides the temporary file's NAME now — extraction sniffs the content
     * either way — but a file named for what it is beats one named for what we assumed.
     */
    const nameToInspect = dispositionName || new URL(res.url || downloadLink).pathname;
    const inferredExt = path.extname(nameToInspect).toLowerCase();
    if (inferredExt === ".zip" || inferredExt === ".7z" || inferredExt === ".rar") {
      ext = inferredExt;
    }

    const safeName = suggestedName.replace(/[^a-z0-9._-]/gi, "_").slice(0, 60) || "forge-mod";
    tmpFilePath = path.join(clientRoot, `.tmp-forge-download-${Date.now()}-${safeName}${ext}`);

    // Streams STRAIGHT TO DISK, chunk by chunk. Never holds the whole file in memory:
    // content mods easily exceed 1 GB, and both concatenating chunks at the end and using
    // arrayBuffer() would need the entire file (or double it) in RAM — which is exactly
    // what made large mods fail.
    const totalBytes = Number(res.headers.get("content-length") || 0);
    const reader = res.body?.getReader();
    if (!reader) {
      return { success: false, message: "Failed to download/install from Forge: response had no content." };
    }
    const fileHandle = fs.createWriteStream(tmpFilePath);
    let receivedBytes = 0;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        // Respects disk backpressure: if the buffer filled up, wait for it to drain
        // antes de pedir mais dados da rede.
        if (!fileHandle.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => fileHandle.once("drain", () => resolve()));
        }
        receivedBytes += value.byteLength;
        onProgress?.(receivedBytes, totalBytes);
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        fileHandle.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    }

    return await installModFromArchive(clientRoot, serverRoot, tmpFilePath, suggestedName, forgeInfo);
  } catch (err: any) {
    return { success: false, message: `Failed to download/install from Forge: ${err.message || err}` };
  } finally {
    if (tmpFilePath && fs.existsSync(tmpFilePath)) {
      try {
        fs.unlinkSync(tmpFilePath);
      } catch {
        // best-effort — do not fail the installation over temp cleanup
      }
    }
  }
}
/* ==========================================================================
 * Update check for the Mod Manager itself (via GitHub releases).
 *
 * Deliberately NOTIFIES ONLY — never downloads or installs anything by itself. A
 * self-updating app is a very different risk class (and the SPT community is, with good
 * reason, wary of managers that act on their own). Here we only mention that a new version
 * exists and open the release page in
 * navegador se a pessoa quiser.
 * ========================================================================== */

/*
 * This fork checks ONLY its own repository. Upstream (Nevek20/SPT_Mod_Manager) is
 * deliberately not consulted: pointing at it would announce someone else's releases and
 * offer to install the original over this build, which is worse than no check at all.
 *
 * Credit for the original work belongs to TioEmir / Nevek20 and is recorded in LICENSE
 * and README.md — cutting the update channel is not a claim of authorship.
 *
 * NOTE ON PRIVATE REPOSITORIES: GitHub's releases API returns 404 for a private repo
 * without authentication, and this function treats any non-OK response as "no update
 * known" rather than an error. So while this repository stays private and unauthenticated,
 * the check is effectively inert — it will never report an update, and never nag. That is
 * the intended behaviour for now; if releases are published later, or a token is wired in
 * (see docs/FORGE-SHUTDOWN.md on GitHub tokens), it starts working with no further change.
 */
const GITHUB_REPO = "cspicer5/SPTarky-Mod-Manager-Spicy";
const GITHUB_RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

export interface AppUpdateInfo {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion?: string;
  /** The specific GitHub release — changelog AND download, since the zip is attached to it. */
  releaseUrl?: string;
  releaseName?: string;
}

// Compares two semver versions numerically ("0.10.0" > "0.9.0", which a string comparison
// would get wrong). Ignores a leading "v", common in git tags.
//
// Exported so the remote-server comparison uses the SAME ordering as Forge update checking.
// Two version comparators in one app would eventually disagree, and the disagreement would
// surface as "the app says I need an update in one place and not in another".
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const cleaned = v.trim().replace(/^v/i, "");
    // The first `-` OR `+` starts the pre-release tag.
    //
    // Strict semver says `+build` is metadata and ignored for precedence. That rule is wrong for
    // this ecosystem: mods here use `+preN` as a SEQUENCE, and WTT - Clothing and Gear shipped
    // 1.0.0+pre1 then 1.0.0+pre2. Ignoring it makes those two the same version, so moving from
    // one to the other is never offered as an update — which is half of the bug this fixes.
    const at = cleaned.search(/[-+]/);
    const release = at < 0 ? cleaned : cleaned.slice(0, at);
    const pre = at < 0 ? "" : cleaned.slice(at + 1);
    return {
      parts: release.split(".").map((n) => parseInt(n, 10) || 0),
      pre
    };
  };

  const pa = split(a);
  const pb = split(b);

  // The numeric release, padded — "5.3.11" and "5.3.11.0" are one version written two ways, and
  // calling that a difference is noise that trains people to ignore real ones.
  for (let i = 0; i < Math.max(pa.parts.length, pb.parts.length); i++) {
    const diff = (pa.parts[i] ?? 0) - (pb.parts[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }

  // Same release. A pre-release is BELOW the release it leads to: 1.0.0-pre2 < 1.0.0.
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;

  // Both pre-release: compare dot-separated identifiers, numeric ones numerically so that
  // pre10 sorts above pre9 rather than below it as text would have it.
  const ida = pa.pre.split(".");
  const idb = pb.pre.split(".");
  for (let i = 0; i < Math.max(ida.length, idb.length); i++) {
    const xa = ida[i];
    const xb = idb[i];
    if (xa === undefined) return -1; // fewer identifiers sorts lower
    if (xb === undefined) return 1;
    // "pre1" and "pre2" are one identifier each, so they are compared by their trailing number
    // when the leading text matches — the shape every mod here actually uses.
    const ma = /^(\D*)(\d+)$/.exec(xa);
    const mb = /^(\D*)(\d+)$/.exec(xb);
    if (ma && mb && ma[1].toLowerCase() === mb[1].toLowerCase()) {
      const diff = Number(ma[2]) - Number(mb[2]);
      if (diff !== 0) return diff > 0 ? 1 : -1;
      continue;
    }
    if (xa.toLowerCase() !== xb.toLowerCase()) return xa.toLowerCase() < xb.toLowerCase() ? -1 : 1;
  }
  return 0;
}

export async function checkAppUpdate(currentVersion: string): Promise<AppUpdateInfo> {
  try {
    const res = await fetch(GITHUB_RELEASES_API, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "SPT-Mod-Manager" }
    });
    // Network failure, rate limit (GitHub's public API limits per IP), or a repo with no
    // releases yet: none of these are the user's error, we simply cannot know right now.
    // Better to stay quiet than to raise a false alarm.
    if (!res.ok) return { updateAvailable: false, currentVersion };
    const json: any = await res.json();
    const latestVersion: string | undefined = json?.tag_name;
    if (!latestVersion) return { updateAvailable: false, currentVersion };

    return {
      updateAvailable: compareVersions(latestVersion, currentVersion) > 0,
      currentVersion,
      latestVersion: latestVersion.replace(/^v/i, ""),
      releaseUrl: json?.html_url,
      releaseName: json?.name || undefined
    };
  } catch {
    return { updateAvailable: false, currentVersion };
  }
}