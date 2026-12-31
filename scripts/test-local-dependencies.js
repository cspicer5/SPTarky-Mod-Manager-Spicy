/**
 * What the mod files themselves say: which SPT they were built for, and what they need.
 *
 * SPT 5.0 changed the game's runtime, so a plugin for 4.x is on disk, enabled, and simply never
 * loads. Nothing reports it. And the catalogue knew the dependencies of only 14 of the first 300
 * mods for 5.0, while the DLLs had them all along.
 *
 * The assemblies are built in memory (see fake-assembly.js); the shapes were taken from real mods
 * in a 5.0.1 and a 4.1.6 install.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const AdmZip = require(path.join(__dirname, "..", "node_modules", "adm-zip"));
const { buildAssembly } = require("./fake-assembly");

const dist = path.join(__dirname, "..", "dist-electron");
const L = require(path.join(dist, "localDependencies.js"));
const M = require(path.join(dist, "modManager.js"));
const { readAssemblyDeclarations, readAssemblyModMetadata } = require(path.join(dist, "peMetadata.js"));

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(
    `  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n          expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`
  );
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), "sptarky-localdeps-"));
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
};

const IL2CPP = ["BepInEx.Core@6.0.0.0", "BepInEx.Unity.IL2CPP@6.0.0.0", "SPTushonka.Reflection@5.0.0.0"];
const MONO = ["BepInEx@5.4.23.5", "spt-reflection@4.1.6.0"];
const AKI = ["BepInEx@5.4.21.0", "Aki.Reflection@3.8.0.0"];
const plugin = (guid, refs, extra = {}) => buildAssembly({ name: guid, refs, plugins: [{ guid }], ...extra });

(async () => {
  console.log("\n=== reading a mod's own files ===\n");

  console.log("dependencies a client plugin declares");
  {
    const declared = readAssemblyDeclarations(
      plugin("com.a", IL2CPP, {
        depends: [
          { guid: "com.hard" },
          { guid: "com.soft", flags: 2 },
          { guid: "com.ranged", version: "~5.0.0" },
          // Three characters, so the string is exactly as long as the enum the other form carries.
          { guid: "com.short", version: "1.2" }
        ]
      })
    );
    check("its own GUID", declared.pluginGuids, ["com.a"]);
    check("hard, soft and versioned are told apart", declared.dependencies, [
      { guid: "com.hard", required: true },
      { guid: "com.soft", required: false },
      { guid: "com.ranged", version: "~5.0.0", required: true },
      { guid: "com.short", version: "1.2", required: true }
    ]);
    check("a file that is not .NET is 'could not check'", readAssemblyDeclarations(Buffer.from("MZ nothing")), null);
  }

  console.log("\na server mod's metadata");
  for (const viaBaseClass of [false, true]) {
    const era = viaBaseClass ? "4.0 base class" : "4.1/5.0 interface";
    const dll = buildAssembly({
      name: "Server",
      serverMod: { guid: "com.srv", version: "2.1.0", sptVersion: "~5.0.0", viaBaseClass, deps: { "com.lib": "~4.0.0", "com.other": ">=1.0.0" } }
    });
    const meta = readAssemblyModMetadata(dll);
    check(`${era}: identity and SPT range`, [meta.guid, meta.version, meta.sptVersion], ["com.srv", "2.1.0", "~5.0.0"]);
    const declared = readAssemblyDeclarations(dll);
    check(`${era}: dependencies`, [declared.serverGuid, declared.dependencies], [
      "com.srv",
      [
        { guid: "com.lib", version: "~4.0.0", required: true },
        { guid: "com.other", version: ">=1.0.0", required: true }
      ]
    ]);
  }

  console.log("\nwhich SPT a build is for");
  {
    const built = (refs, spt) => L.builtForAnotherSpt(L.readPluginBuild(plugin("x", refs)), spt);
    check("a 5.0 build on 5.0", built(IL2CPP, "5.0.1"), undefined);
    check("a 4.1 build on 4.1", built(MONO, "4.1.6"), undefined);
    check("a 4.0 build on 4.1 is left to its declared range", built(["BepInEx@5.4.21.0", "spt-common@4.0.0.0"], "4.1.6"), undefined);
    check("a 4.1 build on 5.0", built(MONO, "5.0.1"), "4.1");
    check("a 3.8 build on 5.0", built(AKI, "5.0.1"), "3.8");
    check("an Aki build stamped 1.0.0.0 claims no version", built(["BepInEx@5.4.21.0", "Aki.Common@1.0.0.0"], "5.0.1"), "4.x or earlier");
    check("a 5.0 build on 4.1", built(IL2CPP, "4.1.6"), "5.0 or later");
    check("a helper library says nothing", built(["netstandard"], "5.0.1"), undefined);
    check("nor does anything when the SPT version is unknown", built(MONO, undefined), undefined);
  }

  console.log("\na server mod is held to the range it declares, as the server does");
  {
    const wrong = (type, sptVersion, spt = "5.0.1") => L.wrongSptFor({ type, sptVersion }, spt);
    check("a 4.1 one on 5.0", wrong("server", "~4.1.0"), "~4.1.0");
    check("one for both", wrong("server", "~4.1.0 || ~5.0.0"), undefined);
    check("one that declares nothing", wrong("server", undefined), undefined);
    check("a client plugin's range stops nothing", wrong("client", "~4.1.0"), undefined);
  }

  // --- a 5.0 install ---------------------------------------------------------------
  const client = path.join(root, "SPT5");
  const server = path.join(client, "SPT_Runtime");
  const plugins = path.join(client, "BepInEx", "plugins");
  const mods = path.join(server, "user", "mods");
  write(path.join(client, "EscapeFromTarkov.exe"), "");
  write(path.join(client, "GameAssembly.dll"), "");
  write(path.join(server, "SPT.Server.exe"), "");
  write(path.join(server, "SPT.Server.dll"), buildAssembly({ name: "SPT.Server", fileVersion: "5.0.1" }));
  write(path.join(plugins, "sptushonka", "SPTushonka.Core.dll"), plugin("com.sptushonka.core", ["BepInEx.Core@6.0.0.0"]));
  write(
    path.join(plugins, "sptushonka", "ConfigurationManager", "ConfigurationManager.dll"),
    plugin("com.bepis.bepinex.configurationmanager", ["BepInEx.Core@6.0.0.0"])
  );
  write(path.join(plugins, "Good.dll"), plugin("com.good", IL2CPP));
  write(path.join(plugins, "Old", "Old.dll"), plugin("com.old", MONO));
  write(path.join(plugins, "Both", "mono.dll"), plugin("com.both", MONO));
  write(path.join(plugins, "Both", "il2cpp.dll"), plugin("com.both", IL2CPP));
  write(path.join(mods, "OldServer", "package.json"), JSON.stringify({ name: "OldServer", version: "1.7.0" }));
  write(path.join(mods, "GoodServer", "GoodServer.dll"), buildAssembly({ name: "GoodServer", serverMod: { guid: "com.good", sptVersion: "~5.0.0" } }));

  console.log("\nscanning a 5.0 install");
  {
    const spt = M.detectSptSemver(client);
    check("its version is read", spt, "5.0.1");
    const scanned = M.scanMods(client, server);
    const judged = Object.fromEntries(scanned.map((m) => [m.id, L.builtForAnotherSpt(m.build, spt) ?? "ok"]));
    check("SPT's own folder is not a mod", "sptushonka" in judged, false);
    check("each mod is judged by its files", Object.entries(judged).sort(), [
      ["Both", "ok"],
      ["Good.dll", "ok"],
      ["GoodServer", "ok"],
      ["Old", "4.1"],
      ["OldServer", "3.x"]
    ]);
    const own = { id: "sptushonka", name: "sptushonka", originalName: "sptushonka", type: "client", enabled: true };
    check("SPT's own folder cannot be switched off", M.toggleMod(client, server, own).success, false);
    check("nor removed", M.uninstallMod(client, server, own).success, false);
    check("and is still there", fs.existsSync(path.join(plugins, "sptushonka", "SPTushonka.Core.dll")), true);
  }

  console.log("\ninstalling a build for another SPT");
  {
    const zipOf = (name, dll) => {
      const zip = new AdmZip();
      zip.addFile(`BepInEx/plugins/${name}/${name}.dll`, dll);
      const file = path.join(root, `${name}.zip`);
      zip.writeZip(file);
      return file;
    };
    const stale = await M.installModFromArchive(client, server, zipOf("Stale", plugin("com.stale", AKI)));
    check("it installs, and says it will not load", [stale.success, /"Stale" was built for SPT 3\.8 and will not load on SPT 5\.0\.1/.test(stale.message)], [true, true]);
    const zip = new AdmZip();
    zip.addFile("SPT_Runtime/user/mods/Late/Late.dll", buildAssembly({ name: "Late", serverMod: { guid: "com.late", sptVersion: "~4.1.0" } }));
    zip.writeZip(path.join(root, "late.zip"));
    const late = await M.installModFromArchive(client, server, path.join(root, "late.zip"));
    check("a server mod for 4.1 is said to stop the rest", [late.success, /built for SPT ~4\.1\.0 .*no mods at all/.test(late.message)], [true, true]);
    const fresh = await M.installModFromArchive(client, server, zipOf("Fresh", plugin("com.fresh", IL2CPP)));
    check("a 5.0 build brings no warning, whatever else is installed", [fresh.success, /Warning/.test(fresh.message)], [true, false]);
  }

  console.log("\nprepatchers before the first launch");
  {
    write(path.join(client, "BepInEx", "patchers", "Patch.dll"), buildAssembly({ name: "Patch", refs: ["Assembly-CSharp"] }));
    write(path.join(client, "BepInEx", "patchers", "sptushonka-prepatch.dll"), buildAssembly({ name: "sptushonka-prepatch" }));
    const find = () => M.checkPatcherReferences(client).files.find((f) => f.entry === "Patch.dll");
    check("the game's assemblies do not exist yet, so nothing is claimed", find().unresolved, undefined);
    write(path.join(client, "BepInEx", "interop", "Assembly-CSharp.dll"), buildAssembly({ name: "Assembly-CSharp" }));
    check("once generated, they count", find().unresolved, []);
    check("SPT 5.0's own prepatcher is known", M.isSptOwnPatcher("sptushonka-prepatch.dll"), true);
  }

  // --- unmet dependencies -------------------------------------------------------------
  console.log("\nwhat is needed and not there");
  {
    const at = (name, dll) => write(path.join(root, "unmet", `${name}.dll`), dll);
    const mod = (name, type, dll, extra = {}) => ({ name, type, enabled: true, version: "1.0.0", path: at(`${type}-${name}`, dll), ...extra });
    const needs = (name, ...depends) => mod(name, "client", plugin(`com.${name}`, IL2CPP, { depends }));
    const unmet = (list) =>
      L.findUnmetDependencies(list, [path.join(plugins, "sptushonka")], L.satisfiesDependencyRange).map((u) => `${u.mod}:${u.guid}:${u.problem}`);

    const lib = (extra) => mod("Lib", "client", plugin("com.lib", IL2CPP), extra);
    check("a missing one", unmet([needs("a", { guid: "com.lib" })]), ["a:com.lib:missing"]);
    check("GUIDs match whatever their case", unmet([needs("a", { guid: "COM.Lib" }), lib()]), []);
    check("a disabled one does not load either", unmet([needs("a", { guid: "com.lib" }), lib({ enabled: false })]), ["a:com.lib:disabled"]);
    check("too old", unmet([needs("a", { guid: "com.lib", version: ">=2.0.0" }), lib()]), ["a:com.lib:version"]);
    check("a bare version is a minimum", unmet([needs("a", { guid: "com.lib", version: "1.0.0" }), lib({ version: "1.4.0" })]), []);
    check("a soft one is not needed", unmet([needs("a", { guid: "com.lib", flags: 2 })]), []);
    check("SPT's own plugins count", unmet([needs("a", { guid: "com.sptushonka.core", version: "~5.0.0" }, { guid: "com.bepis.bepinex.configurationmanager" })]), []);
    check("a disabled mod needs nothing", unmet([{ ...needs("a", { guid: "com.lib" }), enabled: false }]), []);

    // MergeConsumables as shipped: the plugin, and a second one for use with Fika.
    const pair = (mainNeeds) => {
      const dir = path.join(root, "unmet", `pair-${mainNeeds.length}`);
      write(path.join(dir, "Merge.dll"), plugin("com.merge", IL2CPP, { depends: mainNeeds }));
      write(path.join(dir, "MergeFika.dll"), plugin("com.merge.fika", IL2CPP, { depends: [{ guid: "com.fika.core" }, { guid: "com.merge" }] }));
      return { name: "Merge", type: "client", enabled: true, version: "1.0.0", path: dir };
    };
    check("an optional extra for Fika does not make the mod need Fika", unmet([pair([])]), []);
    check("what the mod itself needs still counts", unmet([pair([{ guid: "com.lib" }])]), ["Merge:com.lib:missing"]);

    const srv = (name, guid, deps) => mod(name, "server", buildAssembly({ name, serverMod: { guid, deps } }));
    check("a server mod's", unmet([srv("s", "com.s", { "com.lib": "~1.0.0" })]), ["s:com.lib:missing"]);
    check("a client plugin does not satisfy a server mod", unmet([srv("s", "com.s", { "com.lib": "~1.0.0" }), lib()]), ["s:com.lib:missing"]);
    check("its server half does", unmet([srv("s", "com.s", { "com.lib": "~1.0.0" }), srv("l", "com.lib")]), []);
  }

  console.log("\nas rows for the dependency panel");
  {
    const known = new Map([
      ["com.lib", { modId: 7, name: "The Library", version: "2.0.0", link: "https://x/2" }],
      ["com.late", { modId: 8, name: "Not ported yet" }]
    ]);
    const rows = L.groupUnmet(
      [
        { mod: "a", guid: "com.lib", problem: "missing" },
        { mod: "a", guid: "COM.LIB", problem: "missing" },
        { mod: "a", guid: "com.late", problem: "missing" },
        { mod: "a", guid: "com.private", problem: "missing" },
        { mod: "b", guid: "com.lib", problem: "disabled", provider: "Lib", installedVersion: "2.0.0" },
        { mod: "c", guid: "com.lib", problem: "version", wanted: ">=3.0.0", installedVersion: "1.0.0" }
      ],
      known
    );
    const brief = rows.map((r) => [r.mod, r.reports.map((x) => [x.name, x.status, x.downloadLink ?? null])]);
    check("each says what can be done about it", brief, [
      [
        "a",
        [
          ["The Library", "missing", "https://x/2"],
          ["Not ported yet", "no-compatible-build", null],
          ["com.private", "missing", null]
        ]
      ],
      // Enabling it is the fix, so no download is offered.
      ["b", [["The Library", "disabled", null]]],
      // The newest build is still too old: "updating" to it would fix nothing.
      ["c", [["The Library", "outdated", null]]]
    ]);
    check("one the catalogue does not know cannot be taken for a mod that it does", rows[0].reports[2].modId < 0, true);
  }

  fs.rmSync(root, { recursive: true, force: true });
  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error("FAILED:", err?.stack ?? err);
  process.exit(1);
});
