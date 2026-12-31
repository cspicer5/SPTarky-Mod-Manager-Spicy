/**
 * What the mod FILES say, for what the catalogue does not.
 *
 * The catalogue's dependency data is optional and authors mostly skip it: when SPT 5.0 came out,
 * 14 of the 300 mods with a 5.0 build declared anything there. The files do say. A client plugin
 * carries [BepInDependency] and a server mod fills in ModDependencies, and those are what BepInEx
 * and the SPT server actually enforce, by refusing to load the mod.
 *
 * They also say which SPT a mod was built for, even when its author declared nothing. SPT 5.0
 * moved the game from Mono to IL2CPP and BepInEx from 5 to 6, so the loader a plugin references
 * settles it. The game skips a plugin for the other loader without a word.
 */
import fs from "fs";
import path from "path";
import { DeclaredDependency, readAssemblyDeclarations, readAssemblyReferences } from "./peMetadata";
import type { DependencyReport } from "./dependencies";
import { checkSptCompatibility } from "./modManager";

/** How a mod was built. "js" is an SPT 3.x server mod: no DLL, so 4.0 and later cannot load it. */
export type ModBuild = { kind: "mono" | "il2cpp" | "js"; spt?: string };

function dllsUnder(modPath: string): string[] {
  try {
    if (!fs.statSync(modPath).isDirectory()) return /\.dll$/i.test(modPath) ? [modPath] : [];
    return fs
      .readdirSync(modPath, { withFileTypes: true })
      .flatMap((e) => dllsUnder(path.join(modPath, e.name)));
  } catch {
    return [];
  }
}

const parts = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
const newer = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 4; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** Which loader one plugin DLL targets, and the newest SPT library it links to. */
export function readPluginBuild(buf: Buffer): ModBuild | undefined {
  let kind: ModBuild["kind"] | undefined;
  let spt: string | undefined;
  for (const ref of readAssemblyReferences(buf).references ?? []) {
    const name = ref.name.toLowerCase();
    const isNewSpt = name.startsWith("sptushonka.");
    const isOldSpt = /^(spt-(common|core|custom|debugging|reflection|singleplayer)|aki\..+)$/.test(name);
    if (isNewSpt || name === "bepinex.core" || name === "bepinex.unity.il2cpp") kind = "il2cpp";
    else if ((isOldSpt || name === "bepinex") && kind !== "il2cpp") kind = "mono";
    if ((isNewSpt || isOldSpt) && (!spt || newer(ref.version, spt))) spt = ref.version;
  }
  return kind && { kind, spt };
}

/** The same, for a whole mod. Undefined when nothing in it says. */
export function readModBuild(modPath: string, type: "client" | "server"): ModBuild | undefined {
  const dlls = dllsUnder(modPath);
  if (type === "server") {
    // Which SPT a server DLL is for is declared in its metadata, and read from there.
    return dlls.length === 0 && fs.existsSync(path.join(modPath, "package.json")) ? { kind: "js" } : undefined;
  }
  let found: ModBuild | undefined;
  for (const dll of dlls) {
    let build: ModBuild | undefined;
    try {
      build = readPluginBuild(fs.readFileSync(dll));
    } catch {
      continue; // unreadable is not evidence either way
    }
    if (!build) continue;
    // A mod can ship a build for each loader; the one that loads is the one that counts.
    if (!found || (build.kind === "il2cpp" && found.kind === "mono")) found = build;
    else if (build.kind === found.kind && build.spt && (!found.spt || newer(build.spt, found.spt))) found = build;
  }
  return found;
}

/**
 * Names the SPT a mod was built for when this install cannot load it; undefined when it can, or
 * when there is no telling.
 *
 * Only the 4.x/5.x divide is judged. Within a line, a mod built against 4.1.2 usually runs on
 * 4.1.6, and its declared range is the better witness.
 */
export function builtForAnotherSpt(build: ModBuild | undefined, sptVersion: string | undefined): string | undefined {
  const major = parseInt(sptVersion ?? "", 10);
  if (!build || !Number.isFinite(major)) return undefined;
  if (build.kind === "js") return major >= 4 ? "3.x" : undefined;
  if ((build.kind === "il2cpp") === (major >= 5)) return undefined;
  if (build.kind === "il2cpp") return "5.0 or later";
  // Aki-era assemblies are often stamped 1.0.0.0, which is no SPT version at all.
  const stamped = build.spt && parts(build.spt)[0] >= 3 ? parts(build.spt).slice(0, 2).join(".") : undefined;
  return stamped ?? "4.x or earlier";
}

/**
 * The same question for an installed mod, with the server's own rule added: it checks each mod's
 * declared range at startup, and one that does not fit is refused.
 *
 * More than that one mod is at stake. SPT 5.0.1 given a single 4.1 mod logs "Errors were found
 * with mods, NO MODS WILL BE LOADED" and starts with none of them.
 */
export function wrongSptFor(
  mod: { type: string; build?: ModBuild; sptVersion?: string },
  sptVersion: string | undefined
): string | undefined {
  const built = builtForAnotherSpt(mod.build, sptVersion);
  if (built || mod.type !== "server") return built;
  return checkSptCompatibility(mod.sptVersion, sptVersion) === "incompatible" ? mod.sptVersion : undefined;
}

export interface LocalMod {
  name: string;
  type: "client" | "server";
  enabled: boolean;
  /** Absolute path of the mod's folder or loose DLL. */
  path: string;
  version?: string;
}

export interface UnmetDependency {
  mod: string;
  guid: string;
  /** What was asked for, as written. */
  wanted?: string;
  /** "disabled": it is here, but switched off, so it does not load. */
  problem: "missing" | "disabled" | "version";
  installedVersion?: string;
  /** Name of the mod that provides it, when one is installed. */
  provider?: string;
}

/**
 * Requirements the installed mods declare and this install does not meet.
 *
 * Client and server GUIDs are looked up separately: a plugin cannot be satisfied by a server mod,
 * and packages routinely give both halves the same GUID.
 *
 * `satisfies` answers undefined for a range it cannot read, which is not reported.
 */
export function findUnmetDependencies(
  mods: LocalMod[],
  /** SPT's own plugin folders, whose GUIDs (ConfigurationManager's, say) count as present. */
  ownPluginDirs: string[],
  satisfies: (installed: string, wanted: string) => boolean | undefined
): UnmetDependency[] {
  type Provider = { mod?: string; enabled: boolean; version?: string };
  const providers = { client: new Map<string, Provider>(), server: new Map<string, Provider>() };
  const needs: { mod: LocalMod; dep: DeclaredDependency }[] = [];

  const provide = (side: "client" | "server", guid: string, provider: Provider) => {
    const key = guid.toLowerCase();
    if (!providers[side].get(key)?.enabled) providers[side].set(key, provider);
  };
  const read = (dll: string) => {
    try {
      return readAssemblyDeclarations(fs.readFileSync(dll));
    } catch {
      return null;
    }
  };

  for (const dir of ownPluginDirs) {
    for (const dll of dllsUnder(dir)) read(dll)?.pluginGuids.forEach((g) => provide("client", g, { enabled: true }));
  }
  for (const mod of mods) {
    const files = dllsUnder(mod.path).map(read).filter((d) => d !== null);
    for (const declared of files) {
      const own = { mod: mod.name, enabled: mod.enabled, version: mod.version };
      if (mod.type === "client") declared.pluginGuids.forEach((g) => provide("client", g, own));
      else if (declared.serverGuid) provide("server", declared.serverGuid, own);
      // A plugin that needs another plugin of its own mod is an optional extra for a third one:
      // MergeConsumables ships MergeConsumablesFika.dll, which needs MergeConsumables and Fika.
      // Without Fika only that file is skipped and the mod works, so the mod does not need Fika.
      const isExtra = declared.dependencies.some(
        (d) => d.required && files.some((f) => f !== declared && f.pluginGuids.some((g) => g.toLowerCase() === d.guid.toLowerCase()))
      );
      if (mod.enabled && !isExtra) needs.push(...declared.dependencies.filter((d) => d.required).map((dep) => ({ mod, dep })));
    }
  }

  const out = new Map<string, UnmetDependency>();
  for (const { mod, dep } of needs) {
    const found = providers[mod.type].get(dep.guid.toLowerCase());
    const base = { mod: mod.name, guid: dep.guid, wanted: dep.version };
    const key = `${mod.type}|${mod.name}|${dep.guid}`.toLowerCase();
    if (!found) out.set(key, { ...base, problem: "missing" });
    else if (!found.enabled) out.set(key, { ...base, problem: "disabled", provider: found.mod, installedVersion: found.version });
    else if (dep.version && found.version && satisfies(found.version, dep.version) === false) {
      out.set(key, { ...base, problem: "version", provider: found.mod, installedVersion: found.version });
    }
  }
  return [...out.values()];
}

/**
 * Whether an installed version meets a declared one.
 *
 * A bare version means "at least this" here. BepInEx 5 reads it that way; BepInEx 6 and the SPT
 * server read it as exactly this, but an author who wrote "1.2.0" and shipped against 1.3.0 is
 * common enough that insisting on it would mostly raise false alarms.
 */
export function satisfiesDependencyRange(installed: string, wanted: string): boolean | undefined {
  const bare = /^\s*v?(\d+(?:\.\d+)*)\s*$/i.exec(wanted);
  const verdict = checkSptCompatibility(bare ? `>=${bare[1]}` : wanted, installed);
  return verdict === "unknown" ? undefined : verdict === "compatible";
}

/**
 * Unmet requirements as the dependency panel's rows, one per mod.
 *
 * `known` is what the catalogue offers per lowercased GUID. A GUID it does not know still makes a
 * row, without a download: that the mod will not load is worth saying either way. Those get a
 * negative id, so they can never be taken for a catalogue mod.
 */
export function groupUnmet(
  unmet: UnmetDependency[],
  known: Map<string, { modId: number; name: string; version?: string; link?: string }>
): { mod: string; reports: DependencyReport[] }[] {
  const rows = new Map<string, DependencyReport[]>();
  const unlisted = new Map<string, number>();
  for (const u of unmet) {
    const guid = u.guid.toLowerCase();
    const offer = known.get(guid);
    if (!offer && !unlisted.has(guid)) unlisted.set(guid, -1 - unlisted.size);
    // An "update" that still falls short of what was asked for would fix nothing.
    const helps = !!offer?.link && (!u.wanted || !offer.version || satisfiesDependencyRange(offer.version, u.wanted) !== false);
    const status: DependencyReport["status"] =
      u.problem === "disabled" ? "disabled" : u.problem === "version" ? "outdated" : offer && !offer.link ? "no-compatible-build" : "missing";
    const reports = rows.get(u.mod) ?? [];
    if (reports.some((r) => r.guid?.toLowerCase() === guid)) continue; // both halves of a package asked
    reports.push({
      modId: offer?.modId ?? unlisted.get(guid)!,
      guid: u.guid,
      name: offer?.name ?? u.provider ?? u.guid,
      status,
      conflict: false,
      installedVersion: u.installedVersion,
      version: helps ? offer?.version : u.wanted,
      downloadLink: helps && status !== "disabled" ? offer?.link : undefined,
      transitive: false,
      fromFiles: true
    });
    rows.set(u.mod, reports);
  }
  return [...rows].map(([mod, reports]) => ({ mod, reports }));
}
