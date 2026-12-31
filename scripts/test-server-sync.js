/**
 * The three-way comparison against a live server: server mods, client plugins, addons.
 *
 * This function had no unit test until it compared three things instead of one, and the bugs it
 * has produced were all of the same kind — reporting a difference that was not there. Each is
 * pinned below, because every one of them was found against real machines rather than by
 * reading the code, and none would have shown up as an exception:
 *
 *   - a plugin shipping as BOTH `Mod.dll` and `Mod/` counted twice, once on each side
 *   - prepatchers listed individually on the server, folded into their parent locally, so four
 *     mods sitting on disk were reported missing
 *   - the companion itself compared as a mod, which it never is
 *   - an addon carrying a Forge id on one machine and not the other, matched as two addons
 *
 * The governing rule, and the reason for most of the checks: an empty list from a machine that
 * COULD NOT BE ASKED must never be compared against. Undefined means unknown; only a real answer
 * may produce "the server does not have this".
 */
const path = require("path");
const { buildServerSyncReport, parseSptVersionText } = require(path.join(__dirname, "..", "dist-electron", "sptServer.js"));

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(
    `  ${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n          expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`
  );
};

const localMod = (over) => ({
  id: over.id,
  name: over.name ?? over.id,
  originalName: over.originalName ?? over.id,
  type: over.type ?? "client",
  enabled: true,
  installedManually: false,
  loadOrder: 0,
  ...over
});

const snapshot = (over) => ({
  url: "https://192.168.1.78:6969",
  reachable: true,
  sptVersion: "4.0.13",
  mods: [],
  fikaRequired: [],
  fikaOptional: [],
  fetchedAt: "2026-08-10T00:00:00.000Z",
  companion: { present: true, manifest: true, files: true, clientVersions: true, version: "1.1.0" },
  ...over
});

const remoteClient = (over) => ({ type: "client", enabled: true, versionSource: "declared", area: "plugins", ...over });

const rowFor = (report, key) => report.rows.find((r) => r.key === key);

console.log("\n=== server sync: server, client and addons ===\n");

console.log("without a companion, only server mods are compared");
{
  // The client half is UNDEFINED, not empty. Folding local plugins in here would report every
  // one of them as "not on server" — a confident claim built on having no information at all.
  const report = buildServerSyncReport(
    snapshot({ companion: { present: false, manifest: false, files: false, clientVersions: false }, mods: [{ name: "WTT-Artem", modGuid: "com.crackbone.artem-wtt", version: "3.0.1" }] }),
    [localMod({ id: "WTT-Artem", type: "server", guid: "com.crackbone.artem-wtt", version: "3.0.1" }), localMod({ id: "SAIN", version: "4.4.3" })]
  );
  check("the server mod is in sync", report.counts.inSync, 1);
  check("and the local plugin is not reported at all", report.rows.some((r) => r.side === "client"), false);
  check("addons were not compared either", report.addonsCompared, false);
}

console.log("\na server mod whose declared guid is not its catalogue id");
{
  // ECOTI, found on the real 192.168.1.66. Its server half declares `com.lennoxp90.coti.server`
  // while the Forge package is `com.lennoxp90.coti`. Matched on the catalogue id the two sides
  // never met, so ONE mod produced TWO rows: "Not on server" on the left, and "Missing here"
  // with an Install button on the right — both reading 2.0.2. Offering to install something the
  // user already has is the worst shape this can fail in.
  const report = buildServerSyncReport(
    snapshot({ mods: [{ name: "ECOTI", modGuid: "com.lennoxp90.coti.server", version: "2.0.2" }] }),
    [
      localMod({
        id: "LennoxP90-COTI",
        type: "server",
        guid: "com.lennoxp90.coti", // catalogue-first, exactly as the scan builds it
        catalogueGuid: "com.lennoxp90.coti",
        assemblyGuid: "com.lennoxp90.coti.server", // what the DLL actually declares
        version: "2.0.2"
      })
    ]
  );
  check("one row, not two", report.rows.length, 1);
  check("matched on the declared guid", rowFor(report, "com.lennoxp90.coti.server")?.matchedBy, "guid");
  check("reads as in sync", report.counts.inSync, 1);
  check("nothing is offered for install", report.counts.needInstalling, 0);
  // The label the user recognises is the folder they installed, with the server's own name kept
  // beside it rather than thrown away — "ECOTI" is still what that machine calls it.
  check("labelled with the local folder name", rowFor(report, "com.lennoxp90.coti.server")?.name, "LennoxP90-COTI");
  check("the declared name is kept alongside", rowFor(report, "com.lennoxp90.coti.server")?.serverName, "ECOTI");
}

console.log("\nthe catalogue id still matches when it is all there is");
{
  // A mod whose DLL could not be read has no declared guid to compare, so the catalogue id is
  // the only identity either side holds. It still pairs — and says so honestly as a weaker
  // match, rather than claiming a guid match it did not make.
  const report = buildServerSyncReport(
    snapshot({ mods: [{ name: "WTT - Clothing and Gear", modGuid: "com.wtt.cag", version: "1.0.0" }] }),
    [localMod({ id: "WTT-CAG", type: "server", guid: "com.wtt.cag", catalogueGuid: "com.wtt.cag", version: "1.0.0" })]
  );
  check("still pairs", report.counts.inSync, 1);
  check("and is marked as the weaker match", rowFor(report, "com.wtt.cag")?.matchedBy, "package");
}

console.log("\nclient plugins, once a companion can report them");
{
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [
        { id: "SAIN", type: "client", version: "4.4.3", versionSource: "declared", guid: "me.sol.sain", enabled: true, area: "plugins" },
        // Ships as a loose dll AND a folder. One mod, two entries — collapsing them is what
        // stopped BlackDiv appearing twice against the real server.
        { id: "BlackDiv.dll", type: "client", version: "1.2.1", versionSource: "declared", enabled: true, area: "plugins", guid: "com.blackdiv.tacticaltoaster" },
        { id: "BlackDiv", type: "client", versionSource: "unknown", enabled: true, area: "plugins" },
        // A prepatcher. The local scanner folds these into their parent and never lists them,
        // so comparing them standalone reports mods as missing that are sitting on disk.
        { id: "UNTARGHPrepatch.dll", type: "client", version: "3.1.1", versionSource: "declared", enabled: true, area: "patchers" },
        // SPT's own file. Nobody installs or removes it.
        { id: "spt", type: "client", version: "4.0.13", versionSource: "declared", enabled: true, area: "plugins" },
        { id: "sptushonka", type: "client", version: "5.0.1", versionSource: "declared", enabled: true, area: "plugins" }
      ]
    }),
    [
      localMod({ id: "SAIN", version: "4.0.0" }),
      localMod({ id: "BlackDiv.dll", version: "1.2.1" }),
      localMod({ id: "BlackDiv" })
    ]
  );

  check("an outdated plugin is caught", rowFor(report, "client:sain").issue, "outdated-locally");
  check("with both versions shown", rowFor(report, "client:sain").detail, "The server machine has 4.4.3; you have 4.0.0.");
  check("the dll and its folder collapse to ONE row", report.rows.filter((r) => r.key === "client:blackdiv").length, 1);
  check("and it is in sync rather than half-missing", rowFor(report, "client:blackdiv").issue, undefined);
  check("patchers are left out entirely", report.rows.some((r) => /untargh/i.test(r.key)), false);
  check("as is SPT's own plugin folder", report.rows.some((r) => r.key === "client:spt"), false);
  check("and its SPT 5.0 name", report.rows.some((r) => r.key === "client:sptushonka"), false);
  check("nothing is invented as missing", report.counts.needInstalling, 0);
}

console.log("\nwhat makes a row fetchable");
{
  /*
   * The distinction this pins down cost a wrong implementation to find. There are TWO kinds of
   * GUID in play and they are not interchangeable:
   *
   *   catalogueGuid  identifies the PACKAGE, recorded by that machine's manager at install
   *                  time. This is what a catalogue lookup understands.
   *   guid           identifies ONE ASSEMBLY, read from [BepInPlugin].
   *
   * They frequently differ — `Tyfon.UIFixes.dll` declares `Tyfon.UIFixes` while its catalogue
   * id is `com.tyfon.uifixes` — so passing the assembly's as if it were the catalogue's is a
   * lookup that matches whatever happens to share the string.
   */
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [
        {
          id: "QuickSell",
          type: "client",
          version: "2.3.0",
          versionSource: "ledger",
          guid: "com.swiftxp.spt.showmethemoney.quicksell",
          catalogueGuid: "com.swiftxp.showmethemoney",
          displayName: "Quick Sell",
          enabled: true,
          area: "plugins"
        },
        // Declares itself perfectly well, but the server installed it BY HAND — so no catalogue
        // record exists and there is nothing safe to look it up with.
        {
          id: "HandInstalled",
          type: "client",
          version: "1.0.0",
          versionSource: "declared",
          guid: "com.someone.handinstalled",
          enabled: true,
          area: "plugins"
        },
        // Nothing at all beyond a file name, load-order prefix and all.
        { id: "01-SomeHelper.dll", type: "client", version: "1.0.0", versionSource: "assembly", enabled: true, area: "plugins" }
      ]
    }),
    []
  );

  const quicksell = rowFor(report, "client:quicksell");
  check("a plugin with a catalogue record can be installed", quicksell.installable, true);
  // The FOLDER name, not the author's declared one. Every row in this section is a folder, and a
  // lone declared name broke the column: the same mod read "CSGas" in the server section and
  // "Manimal-CSGas" here. The declared name lives in the tooltip instead.
  check("shown under its folder name", quicksell.name, "QuickSell");
  // And the folder is what a file pull is addressed by, so it travels separately from anything
  // chosen for display.
  check("with the server-side folder carried for a pull", quicksell.serverModId, "QuickSell");
  check("and it is the CATALOGUE id that travels, not the assembly's", quicksell.guid, "com.swiftxp.showmethemoney");

  // The guard. An assembly GUID looks like a perfectly good identifier and is the wrong one;
  // accepting it here is how a lookup lands on a different mod. Since the server can send the
  // files itself (1.3.0 work), the row IS installable — but only by copying from the server, never
  // by a catalogue lookup.
  const byHand = rowFor(report, "client:handinstalled");
  check("a [BepInPlugin] GUID alone does NOT allow a catalogue lookup", byHand.catalogueLookup, false);
  check("the only route left is copying it from the server", [byHand.pullable, byHand.installable], [true, true]);
  const noServing = rowFor(
    buildServerSyncReport(
      snapshot({
        companion: { present: true, manifest: true, files: false, clientVersions: true },
        clientMods: [{ id: "HandInstalled", type: "client", version: "1.0.0", versionSource: "declared", guid: "com.someone.handinstalled", enabled: true, area: "plugins" }]
      }),
      []
    ),
    "client:handinstalled"
  );
  check("without that route it is not fetchable at all", noServing.installable, false);
  check("and the reason names where the gap is", /installed by hand there/.test(noServing.notInstallableReason), true);

  // The load-order prefix is stripped from the KEY, so "01-SomeHelper.dll" and "SomeHelper"
  // are the same plugin — but a name is still not enough to look one up by.
  const helper = rowFor(report, "client:somehelper");
  check("nor does a bare file name", helper.catalogueLookup, false);

  // The side door: on an OUTDATED row the local mod is present, and its GUID is
  // catalogue-first with an assembly-GUID plan B. A plugin installed by hand on BOTH machines
  // therefore offers a [BepInPlugin] GUID from the local side, and accepting it would put the
  // wrong namespace straight back into the lookup.
  const outdated = buildServerSyncReport(
    snapshot({
      clientMods: [{ id: "HandBoth", type: "client", version: "2.0.0", versionSource: "declared", guid: "com.someone.handboth", enabled: true, area: "plugins" }]
    }),
    [localMod({ id: "HandBoth", guid: "com.someone.handboth", version: "1.0.0" })]
  );
  const row = rowFor(outdated, "client:handboth");
  check("an outdated hand-installed plugin is still caught", row.issue, "outdated-locally");
  check("but the local assembly GUID does not allow a catalogue lookup", row.catalogueLookup, false);
}

console.log("\nclient plugins match on the ASSEMBLY guid, never across GUID namespaces");
{
  /*
   * The fault this guards against, measured on the reference install: HollywoodFX 2.0.0 is ONE
   * catalogue package that installs TWO plugin folders, so `ModInfo.guid` — which prefers the
   * registry's forgeGuid — reads `com.janky.hollywoodfx` for BOTH. Each DLL declares its own
   * `[BepInPlugin]`, which is what the companion reports.
   *
   * Matching remote-assembly against local-CATALOGUE made remote `HollywoodFX` match both local
   * folders and pick one by version order. It agreed, so the report looked right while the
   * matching was not. `assemblyGuid` is the like-for-like field and is what must be used.
   */
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [
        { id: "HollywoodFX", type: "client", version: "2.0.0", versionSource: "declared", guid: "com.janky.hollywoodfx", enabled: true, area: "plugins" },
        { id: "HollywoodGraphics", type: "client", version: "2.0.0", versionSource: "declared", guid: "com.janky.hollywoodgraphics", enabled: true, area: "plugins" }
      ]
    }),
    [
      // Both local folders share the PACKAGING guid, exactly as the registry records them, while
      // each keeps its own assembly guid.
      localMod({ id: "HollywoodFX", guid: "com.janky.hollywoodfx", assemblyGuid: "com.janky.hollywoodfx", version: "2.0.0" }),
      localMod({ id: "HollywoodGraphics", guid: "com.janky.hollywoodfx", assemblyGuid: "com.janky.hollywoodgraphics", version: "2.0.0" })
    ]
  );

  check("each folder gets its own row", report.rows.filter((r) => r.side === "client").length, 2);
  check("matched to itself", rowFor(report, "client:hollywoodgraphics").localModId, "HollywoodGraphics");
  check("and not to its packaging sibling", rowFor(report, "client:hollywoodfx").localModId, "HollywoodFX");
  check("reported as the exact match it now is", rowFor(report, "client:hollywoodfx").matchedBy, "guid");
  check("with nothing invented on either side", [report.counts.needInstalling, report.counts.notOnServer], [0, 0]);
}

console.log("\nthe assembly guid beats a renamed folder");
{
  // People rename plugins to control BepInEx load order. The name key strips a leading numeric
  // prefix, but not an arbitrary rename — the GUID survives both.
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [{ id: "SAIN", type: "client", version: "4.4.3", versionSource: "declared", guid: "me.sol.sain", enabled: true, area: "plugins" }]
    }),
    [localMod({ id: "zz-SAIN-loadlast.dll", guid: "me.sol.sain", assemblyGuid: "me.sol.sain", version: "4.4.3" })]
  );
  const row = rowFor(report, "client:sain");
  check("matched despite the rename", row.localModId, "zz-SAIN-loadlast.dll");
  check("by GUID", row.matchedBy, "guid");
  check("so it is not reported as missing", report.counts.needInstalling, 0);
  check("nor the local copy as an extra", report.counts.notOnServer, 0);
}

console.log("\na plugin with no assembly guid still matches by name");
{
  // `Tyfon.UIFixes.Net.dll` has no [BepInPlugin] at all. The name path has to keep working, or
  // adding GUID matching would lose the plugins that have none.
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [{ id: "Tyfon.UIFixes.Net.dll", type: "client", version: "5.3.11", versionSource: "assembly", enabled: true, area: "plugins" }]
    }),
    [localMod({ id: "Tyfon.UIFixes.Net.dll", version: "5.3.11" })]
  );
  const row = rowFor(report, "client:tyfon.uifixes.net");
  check("still matched", row.localModId, "Tyfon.UIFixes.Net.dll");
  check("by name, and it says so", row.matchedBy, "name");
  check("and comes out in sync", row.issue, undefined);
}

console.log("\naddons, which only a ledger can see");
{
  const report = buildServerSyncReport(
    snapshot({
      addons: [
        { forgeAddonId: 42, name: "CAG BRNVG patch", version: "1.1.0", parentName: "BorkelRNVG" },
        { name: "hand-made patch", version: "1.0.0", parentName: "SAIN" },
        { forgeAddonId: 7, name: "shared", version: "2.0.0", parentName: "WTT-Artem" }
      ]
    }),
    [],
    undefined,
    [
      { forgeAddonId: 42, name: "CAG BRNVG patch", version: "1.0.0", parentName: "BorkelRNVG" },
      // Same addon as the server's id-7 entry, but installed from a FILE here so it carries no
      // Forge id. Keying on the id alone would make this two addons: one missing, one extra.
      { name: "shared", version: "2.0.0", parentName: "WTT-Artem" },
      { name: "only here", version: "1.0.0", parentName: "SAIN" }
    ]
  );

  check("the comparison happened", report.addonsCompared, true);

  const brnvg = rowFor(report, "addon:id:42");
  check("an out-of-date addon is caught", brnvg.issue, "outdated-locally");
  check("named against the mod it patches", brnvg.detail, "The server has 1.1.0 of this BorkelRNVG patch; you have 1.0.0.");
  check("and is installable, because it has a catalogue id", brnvg.installable, true);

  const handMade = rowFor(report, "addon:n:hand-made patch|sain");
  check("one the server installed by hand is reported missing", handMade.issue, "missing-locally");
  check("but not offered as a download, since there is nothing to fetch", handMade.installable, false);
  check("with the parent named so it can be found", /SAIN/.test(handMade.notInstallableReason), true);

  check("an addon with an id on one side only still matches", report.rows.filter((r) => /shared/.test(r.name)).length, 1);
  check("and is in sync", report.rows.find((r) => /shared/.test(r.name)).issue, undefined);

  const localOnly = rowFor(report, "addon:n:only here|sain");
  check("a local-only addon is reported the other way round", localOnly.issue, "not-on-server");
  check("every addon row is labelled as one", report.rows.filter((r) => r.side === "addon").length, 4);
}

console.log("\naddons when one machine has no records");
{
  // Not a fault — plenty of people install addons by hand — but it must not be compared. Most
  // addons unpack INTO their parent's folder, so there is nothing on disk to check against and
  // the ledger is the only evidence they exist.
  const noRemote = buildServerSyncReport(snapshot({}), [], undefined, [{ name: "x", version: "1", parentName: "y" }]);
  check("no server ledger means no addon rows", noRemote.rows.some((r) => r.side === "addon"), false);
  check("and it is flagged, not silently skipped", noRemote.addonsCompared, false);

  const noLocal = buildServerSyncReport(snapshot({ addons: [{ name: "x", version: "1", parentName: "y" }] }), [], undefined, undefined);
  check("no local ledger, same answer", noLocal.rows.some((r) => r.side === "addon"), false);
  check("also flagged", noLocal.addonsCompared, false);

  // EMPTY is a real answer, unlike undefined: this machine genuinely has no addons, so the
  // server's are legitimately missing here.
  const emptyLocal = buildServerSyncReport(snapshot({ addons: [{ forgeAddonId: 9, name: "x", version: "1", parentName: "y" }] }), [], undefined, []);
  check("an empty local ledger IS compared", emptyLocal.addonsCompared, true);
  check("and the server's addon shows as missing", rowFor(emptyLocal, "addon:id:9").issue, "missing-locally");
}

console.log("\nmods switched the wrong way are a TOGGLE, not a download");
{
  /*
   * The files are already on disk; only the switch differs. Fetching would be both wasteful and
   * wrong — it would leave the copy sitting in the .disabled folder exactly where it was.
   */
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [
        // The server runs it, this install has it parked.
        { id: "SAIN", type: "client", version: "4.4.3", versionSource: "declared", enabled: true, area: "plugins" },
        // The server has it parked, this install runs it.
        { id: "AmandsGraphics", type: "client", version: "1.7.0", versionSource: "declared", enabled: false, area: "plugins" }
      ]
    }),
    [localMod({ id: "SAIN", version: "4.4.3", enabled: false }), localMod({ id: "AmandsGraphics", version: "1.7.0", enabled: true })]
  );

  const sain = rowFor(report, "client:sain");
  check("off here and on there is flagged", sain.issue, "disabled-locally");
  check("as a toggle", sain.fixBy, "toggle");
  // Never "missing": the mod is right there, and reinstalling it would not turn it on.
  check("and never as missing", sain.issue === "missing-locally", false);

  const amands = rowFor(report, "client:amandsgraphics");
  check("on here and off there is flagged the other way", amands.issue, "enabled-locally");
  check("also a toggle", amands.fixBy, "toggle");

  check("both count as work to do", report.counts.needUpdating, 2);
  check("and neither as something to install", report.counts.needInstalling, 0);
}

console.log("\nagreeing to have something switched off is not a difference");
{
  const report = buildServerSyncReport(
    snapshot({
      clientMods: [{ id: "SAIN", type: "client", version: "4.4.3", versionSource: "declared", enabled: false, area: "plugins" }]
    }),
    [localMod({ id: "SAIN", version: "4.4.3", enabled: false })]
  );
  check("off on both sides is in sync", rowFor(report, "client:sain").issue, undefined);
  check("with nothing to do", report.counts.needUpdating, 0);
}

console.log("\na SERVER mod the server has but keeps switched off");
{
  /*
   * /launcher/server/loadedServerMods reports what LOADED, so a mod turned off over there is
   * indistinguishable from one that was never installed — and "you have this and the server does
   * not" is the wrong repair. Only the companion's own folder scan can tell them apart.
   */
  const withCompanionView = buildServerSyncReport(
    snapshot({
      mods: [],
      remoteServerMods: [
        { id: "SVM", type: "server", version: "2.1.2", versionSource: "declared", guid: "com.servervaluemodifier", enabled: false }
      ]
    }),
    [localMod({ id: "SVM", type: "server", guid: "com.servervaluemodifier", version: "2.1.2", enabled: true })]
  );
  const row = withCompanionView.rows[0];
  check("it is reported as switched on here", row.issue, "enabled-locally");
  check("as a toggle", row.fixBy, "toggle");
  check("and NOT as absent from the server", row.issue === "not-on-server", false);

  // Off on both sides: agreement, so no row at all.
  const bothOff = buildServerSyncReport(
    snapshot({
      mods: [],
      remoteServerMods: [{ id: "SVM", type: "server", versionSource: "declared", guid: "com.servervaluemodifier", enabled: false }]
    }),
    [localMod({ id: "SVM", type: "server", guid: "com.servervaluemodifier", enabled: false })]
  );
  check("both off produces no row", bothOff.rows.length, 0);
  check("counted as in sync", bothOff.counts.inSync, 1);

  // Without a companion there is no folder view, so the old reading stands — it is the honest
  // one when the only evidence is "it did not load".
  const noCompanion = buildServerSyncReport(
    snapshot({ mods: [] }),
    [localMod({ id: "SVM", type: "server", guid: "com.servervaluemodifier", enabled: true })]
  );
  check("with no companion it stays 'not on server'", noCompanion.rows[0].issue, "not-on-server");
}

console.log("\nno local mod is ever reported twice");
{
  /*
   * The invariant, and the bug it exists for.
   *
   * Two loops share one claim set: the first records the local mods a server row matched, the
   * second reports whatever is left as "not on server". They built the key inline and drifted —
   * one used a NUL byte as the separator, the other a space — so nothing was ever seen as
   * claimed and EVERY matched mod also produced a "not on server" row. 34 mods reported as 65.
   *
   * Invisible in a diff, and it survived for months because the NUL was originally on both
   * sides and matched itself. The key is built in one place now; this is the check that would
   * have caught it either way.
   */
  const report = buildServerSyncReport(
    snapshot({
      mods: [
        { name: "AES", modGuid: "com.dono.aes", version: "0.7.9" },
        { name: "SVM", modGuid: "fika.ghostfenixx.svm", version: "2.1.2" }
      ]
    }),
    [
      localMod({ id: "AES", type: "server", guid: "com.dono.aes", version: "0.7.9" }),
      localMod({ id: "SVM", type: "server", guid: "fika.ghostfenixx.svm", version: "2.1.2" }),
      localMod({ id: "LocalOnly", type: "server", guid: "com.local.only", version: "1.0.0" })
    ]
  );

  const perLocal = new Map();
  for (const row of report.rows) {
    if (!row.localModId) continue;
    const k = `${row.side ?? "server"}:${row.localModId}`;
    perLocal.set(k, (perLocal.get(k) ?? 0) + 1);
  }
  check("every local mod appears in exactly one row", [...perLocal.values()].filter((n) => n > 1).length, 0);
  check("two matched and one local-only", report.rows.length, 3);
  check("the matched pair are in sync", report.counts.inSync, 2);
  check("and only the genuine extra is 'not on server'", report.counts.notOnServer, 1);
  check("named correctly", report.rows.find((r) => r.issue === "not-on-server").localModId, "LocalOnly");
}

console.log("\nthe companion is never compared as a mod");
{
  // It is infrastructure this manager installs, and whether a machine has it is a per-machine
  // decision — the server needs it, a plain client does not. Comparing the two produces a
  // difference that is always expected and never actionable.
  const report = buildServerSyncReport(
    snapshot({ mods: [{ name: "SptarkyCompanion", modGuid: "com.sptarky.companion", version: "1.1.0" }] }),
    [localMod({ id: "SptarkyCompanion", type: "server", guid: "com.sptarky.companion", version: "1.1.0" })]
  );
  check("it produces no row at all", report.rows.length, 0);
}

console.log("\nreadiness");
{
  const behind = buildServerSyncReport(
    snapshot({ clientMods: [{ id: "SAIN", type: "client", version: "4.4.3", versionSource: "declared", guid: "me.sol.sain", enabled: true, area: "plugins" }] }),
    [localMod({ id: "SAIN", version: "4.0.0" })],
    "4.0.13"
  );
  // A client plugin behind the server's counts against readiness exactly as a server mod does —
  // that is the point of comparing all three halves in one place.
  check("an outdated client plugin blocks readiness", behind.readyToPlay, false);

  const ahead = buildServerSyncReport(
    snapshot({ clientMods: [{ id: "SAIN", type: "client", version: "4.0.0", versionSource: "declared", guid: "me.sol.sain", enabled: true, area: "plugins" }] }),
    [localMod({ id: "SAIN", version: "4.4.3" })],
    "4.0.13"
  );
  // Being AHEAD is a mismatch worth showing but not one that stops you playing, and "matching"
  // it would mean rolling your own install backwards.
  check("being newer than the server does not", ahead.readyToPlay, true);
  check("though it is still reported", ahead.counts.newerLocally, 1);
}

console.log("\nthe server reports a display name, not a folder");
{
  /*
   * A server states the name its author wrote for people to read; locally a mod IS a directory.
   * On the reference server 40 of 52 mods report a name that differs from their folder — "Acid's
   * Progressive Bot System" in acidphantasm-progressivebotsystem, "ECOTI" in LennoxP90-COTI,
   * "server" in fika-server. Comparing the declared name against a folder name is the one
   * pairing guaranteed to disagree, so each of those produced TWO rows: "Not on server" on the
   * left and "Missing here" with an Install button on the right, for a mod already installed.
   *
   * Offering to install something the user already has is the worst shape this can fail in.
   */
  const report = buildServerSyncReport(
    snapshot({
      mods: [
        {
          name: "Acid's Progressive Bot System",
          folder: "acidphantasm-progressivebotsystem",
          modGuid: "com.acidphantasm.progressivebotsystem",
          version: "2.4.1"
        }
      ]
    }),
    // No guid of any kind — measured: this mod has none locally, so the folder is the only
    // identity it will ever have.
    [localMod({ id: "acidphantasm-progressivebotsystem", type: "server", version: "0.9.5" })],
    "4.1.5"
  );
  const serverRows = report.rows.filter((r) => r.side === "server");
  check("it produces ONE row, not two", serverRows.length, 1);
  check("matched on the folder", serverRows[0].matchedBy, "folder");
  check("and is compared, not offered for install", serverRows[0].issue, "outdated-locally");
  // The label is the folder the user installed; the author's name goes alongside rather than
  // replacing it, or the row stops matching everything else in the column.
  check("labelled with the local folder", serverRows[0].name, "acidphantasm-progressivebotsystem");
  check("with the server's own name kept", serverRows[0].serverName, "Acid's Progressive Bot System");
}

console.log("\nwhat folder matching must NOT do");
{
  // A different folder is a different mod. Folder matching is exact — it must never reach for
  // a near miss, or two unrelated mods collapse into one row and a real difference disappears.
  const report = buildServerSyncReport(
    snapshot({ mods: [{ name: "Some Mod", folder: "author-somemod", modGuid: "com.author.somemod", version: "1.0.0" }] }),
    [localMod({ id: "author-someothermod", type: "server", version: "1.0.0" })],
    "4.1.5"
  );
  const serverRows = report.rows.filter((r) => r.side === "server");
  check("they stay two rows", serverRows.length, 2);
  check("the server one is missing here", serverRows.find((r) => r.issue === "missing-locally") !== undefined, true);
  check("the local one is not on the server", serverRows.find((r) => r.issue === "not-on-server") !== undefined, true);

  /*
   * A DECLARED guid still outranks the folder. Renaming a folder is something people do; a mod
   * declaring another mod's guid is not. Measured: only 6 of 42 local server mods carry one, so
   * this rarely fires — but when it does it is the better evidence.
   */
  const renamed = buildServerSyncReport(
    snapshot({ mods: [{ name: "ECOTI", folder: "LennoxP90-COTI", modGuid: "com.lennoxp90.coti.server", version: "3.0.3" }] }),
    [localMod({ id: "COTI-renamed-by-me", type: "server", version: "3.0.3", assemblyGuid: "com.lennoxp90.coti.server" })],
    "4.1.5"
  );
  const row = renamed.rows.filter((r) => r.side === "server")[0];
  check("a renamed folder still matches on its guid", row.matchedBy, "guid");
  check("and produces one row", renamed.rows.filter((r) => r.side === "server").length, 1);
}

console.log("\na server with no folder information");
{
  // A stock SPT server reports declared names only — no folder. That path has to keep working
  // exactly as before, or the fix for companion users breaks everyone else.
  const report = buildServerSyncReport(
    snapshot({ mods: [{ name: "WTT-Armory", modGuid: "com.wtt.armory", version: "3.0.0" }] }),
    [localMod({ id: "WTT-Armory", type: "server", version: "3.0.0" })],
    "4.1.5"
  );
  const serverRows = report.rows.filter((r) => r.side === "server");
  check("it still matches by name", serverRows.length, 1);
  check("and says so", serverRows[0].matchedBy, "name");
}

console.log("\nreading the version a server reports");
{
  /*
   * SPT 4.1 REMOVED /launcher/server/version and /launcher/server/loadedServerMods. Both now
   * 404, and since any non-200 throws, a healthy 4.1.5 server was reported unreachable with
   * "Is the server running?" — against a server that was running, answering, and had the
   * companion loaded. Measured on a live 4.1.5 host.
   *
   * The fallback is /singleplayer/settings/version, which exists on both lines but answers a
   * LABEL rather than a version. Everything downstream compares bare numbers, so the label has
   * to be reduced to one or a 4.1.5 server matches no constraint at all.
   */
  check("the 4.1 label yields a bare semver", parseSptVersionText("SPT 4.1.5 - 7d7add"), "4.1.5");
  check("as does the 4.0 one", parseSptVersionText("SPT 4.0.13 - 2891fd"), "4.0.13");
  // What /launcher/server/version answers on 4.0, passed through untouched.
  check("a bare version survives", parseSptVersionText("4.0.13"), "4.0.13");
  check("and a four-part one is not truncated", parseSptVersionText("SPT 4.1.5.2 - abc"), "4.1.5.2");

  // Unparseable is not the same as absent: a version we cannot read is still better evidence
  // than none, and "unknown" is a state the callers already handle.
  check("something unrecognised comes back as itself", parseSptVersionText("  custom build  "), "custom build");
  check("a missing value is undefined", parseSptVersionText(undefined), undefined);
  check("so is a non-string", parseSptVersionText({ Version: "4.1.5" }), undefined);
  check("and so is an empty string", parseSptVersionText("   "), undefined);
}

console.log("\ncopying from the server: what can be pulled, and what may be looked up");
{
  const { serverClientParts, canPullClientParts } = require(path.join(__dirname, "..", "dist-electron", "sptServer.js"));
  // ShowMeTheMoney, as this user's server has it: the client half is ONE loose DLL, installed
  // from the catalogue there once (so a catalogue id exists) — and since delisted.
  const smtm = remoteClient({ id: "SwiftXP.ShowMeTheMoney.dll", version: "2.5.0", kind: "file", sizeBytes: 70144 });
  const byHand = remoteClient({ id: "PrivateBuild.dll", version: "1.0.0", kind: "file", sizeBytes: 1234 });

  const r = buildServerSyncReport(snapshot({ clientMods: [{ ...smtm, catalogueGuid: "com.dark.spt.showmethemoney" }, byHand] }), []);
  const row = rowFor(r, "client:swiftxp.showmethemoney");
  check("a missing single-DLL plugin can be pulled from a 1.2.0 companion", [row.pullable, row.installable], [true, true]);
  check("and may still be looked up, since the server recorded its catalogue id", row.catalogueLookup, true);
  const hand = rowFor(r, "client:privatebuild");
  // Before this, a plugin with no catalogue id was "install it by hand" even with the server able
  // to send it — which is how a mod only the server still has became impossible to get.
  check("a hand-installed plugin is pullable now", [hand.pullable, hand.installable], [true, true]);
  check("but never looked up by its file name", hand.catalogueLookup, false);

  const none = buildServerSyncReport(snapshot({ companion: { present: true, manifest: true, files: false, clientVersions: true }, clientMods: [byHand] }), []);
  const noFiles = rowFor(none, "client:privatebuild");
  check("without file serving it is not installable", [noFiles.pullable, noFiles.installable], [false, false]);
  check("and says to install it by hand", /Install it by hand/.test(noFiles.notInstallableReason), true);

  // A single file the manifest gave no size for cannot be checked against anything on a 1.2.0
  // companion, so it is not offered — but 1.3.0's file list covers it.
  const sizeless = remoteClient({ id: "Sizeless.dll", version: "1.0.0", kind: "file" });
  check("a sizeless single file is not pullable from 1.2.0", canPullClientParts(snapshot({}), [sizeless]), false);
  check("but is from 1.3.0, which lists single files", canPullClientParts(snapshot({ companion: { present: true, manifest: true, files: true, clientVersions: true, singleFiles: true } }), [sizeless]), true);

  // `Mod.dll` plus `Mod/` is one row and must be pulled whole.
  const parts = serverClientParts(
    snapshot({
      clientMods: [
        remoteClient({ id: "BlackDiv.dll", version: "1.3.1", kind: "file", sizeBytes: 10 }),
        remoteClient({ id: "BlackDiv", kind: "folder" }),
        remoteClient({ id: "BlackDiv.dll", area: "patchers", kind: "file", sizeBytes: 5 }),
        remoteClient({ id: "BlackDivOld", enabled: false, kind: "folder" })
      ]
    }),
    "BlackDiv.dll"
  );
  check("a plugin's file and folder halves are both its parts", parts.map((p) => p.id), ["BlackDiv.dll", "BlackDiv"]);

  // Prepatcher rows: copied from a 1.3.0 companion, never from the catalogue.
  const patcher = (over) => remoteClient({ area: "patchers", kind: "folder", ...over });
  const local = [];
  const with13 = buildServerSyncReport(
    snapshot({
      companion: { present: true, manifest: true, files: true, clientVersions: true, singleFiles: true, patchers: true },
      clientMods: [patcher({ id: "MoreBotsPrepatch", version: "2.1.2" })]
    }),
    [],
    undefined,
    undefined,
    local
  );
  const pRow = rowFor(with13, "patcher:morebotsprepatch");
  check("a missing prepatcher is pullable from a 1.3.0 companion", [pRow.issue, pRow.pullable, pRow.installable], ["missing-locally", true, true]);
  check("addressed by its entry name", pRow.serverModId, "MoreBotsPrepatch");
  check("and never looked up in the catalogue", pRow.catalogueLookup, false);
  check("it still does not block readiness", with13.readyToPlay, true);

  const with12 = buildServerSyncReport(snapshot({ clientMods: [patcher({ id: "MoreBotsPrepatch", version: "2.1.2" })] }), [], undefined, undefined, local);
  const oldRow = rowFor(with12, "patcher:morebotsprepatch");
  check("from a 1.2.0 companion it is not", oldRow.installable, false);
  check("and the reason names the fix", /too old to send prepatchers/.test(oldRow.notInstallableReason), true);

  const disabled = buildServerSyncReport(
    snapshot({
      companion: { present: true, manifest: true, files: true, clientVersions: true, patchers: true },
      clientMods: [patcher({ id: "MoreBotsPrepatch", version: "2.1.2" })]
    }),
    [],
    undefined,
    undefined,
    [{ id: "MoreBotsPrepatch", enabled: false, version: "2.1.2" }]
  );
  check("a prepatcher that is here but switched off is not re-pulled", rowFor(disabled, "patcher:morebotsprepatch").installable, false);
}

console.log(`
${failures === 0 ? "all checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
