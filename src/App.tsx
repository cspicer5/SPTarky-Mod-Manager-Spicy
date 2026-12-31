import { useEffect, useState, useCallback, useMemo, useRef, type DragEvent, type MouseEvent as ReactMouseEvent } from "react";
import {
  ModInfo,
  ModType,
  ConflictReport,
  ForgeUpdateCheckResult,
  ForgeSptVersion,
  ForgeStatusCacheEntry,
  ForgeCatalogMod,
  DependencyReport,
  ForgeCategory,
  InstallResult,
  AppUpdateInfo,
  AppRelease,
  HeadlessClass,
  HeadlessView as HeadlessViewData,
  InstanceId,
  ServerSyncReport,
  ServerSyncRow,
  Preset,
  PresetReport,
  PresetStoreStatus,
  PayloadProgress,
  StoreUsage,
  WritePolicy,
  AddonSuggestion,
  AddonLink,
  AddonIntegration,
  InstalledAddonRecord,
  PresetSyncProgress,
  BulkReinstallProgress,
  BulkReinstallOutcome,
  CompanionInstallState,
  AddonUpdateRow,
  AddonLinkCandidate,
  ForgeUpdateItem
} from "./types";
import { Lang, translate, translateBackendMessage } from "./i18n";
import { browseInstallState, compareSemver } from "./browseInstallState";
import { planSptVersionLock } from "./serverLock";
import CompanionStatus, { readServerCompanion } from "./CompanionStatus";
import { isCompanionMod } from "./companionState";
import { versionOnOpen, overrideToStore, needsConfirmation, onInstanceChanged } from "./sptVersionChoice";
import DependencyPanel from "./DependencyPanel";
import InstancesView from "./HeadlessView";
import PresetsPanel from "./PresetsPanel";
import AddonsPanel from "./AddonsPanel";


interface Toast {
  id: number;
  text: string;
  ok: boolean;
}

type TypeFilter = "all" | ModType;
type StatusFilter = "all" | "enabled" | "disabled";
type OriginFilter = "all" | "manual" | "manager";
type SortField = "name" | "status" | "origin" | "installedAt" | "forge";
type SortDirection = "asc" | "desc";

/**
 * Identity of a ROW, not of a mod.
 *
 * The enabled flag is part of it because the same mod can legitimately appear twice — an
 * enabled copy in plugins/ and a stale disabled one in plugins.disabled/, which is what a
 * reinstall used to leave behind. With `type:id` alone both rows shared one key, so
 * selecting either selected both, neither could be deselected, and package counting saw
 * four parts where there were two.
 */
function selectionKey(mod: ModInfo): string {
  return `${mod.type}:${mod.enabled ? "on" : "off"}:${mod.id}`;
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

/**
 * Orderings the catalogue can actually honour, checked one at a time against the live API.
 *
 * `-published_at` is "recently updated" rather than "newly added": a mod's published_at
 * tracks its NEWEST version's date, confirmed on four mods whose first and last versions are
 * years apart (BigBrain 2024-04-01 .. 2026-08-03).
 *
 * The site's own "Newest" is missing here deliberately. It sorts by descending id, and the
 * API rejects `sort=id`; the only other route, `created_at`, is null on every mod. Both ways
 * of expressing it are therefore unavailable, and the near-miss is dangerous rather than
 * merely absent — `sort=-created_at` returns 200 and yields plain id-ASCENDING order, so a
 * "Newest" built on it would confidently list the oldest mods in the catalogue.
 */
const BROWSE_SORTS: { value: string; labelKey: string }[] = [
  { value: "-downloads", labelKey: "browse.sortDownloads" },
  { value: "-published_at", labelKey: "browse.sortUpdated" },
  { value: "name", labelKey: "browse.sortName" }
];

function ToastStack({ toasts }: { toasts: Toast[] }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.ok ? "toast-ok" : "toast-error"}`}>
          {t.ok ? "✔ " : "❌ "}
          {t.text}
        </div>
      ))}
    </div>
  );
}

/**
 * A mod's thumbnail, or something deliberate when there isn't one.
 *
 * Roughly 7% of catalogue entries (22 of 300 measured) ship no thumbnail at all, and a bare
 * gradient box for those reads as a failed image rather than as "this mod has no icon". The
 * mod's initials say it is empty on purpose.
 *
 * The failure state is React state rather than a DOM mutation. It used to set
 * `style.display = "none"` on the <img> inside onError and strip a class off its sibling —
 * properties React neither owns nor resets, so when the list re-rendered and React reused the
 * element, a single transient failure left that card blank for the rest of the session. Keying
 * the state on src also means a genuine retry (a new URL) starts clean.
 */
function ModThumb({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false);
  // Reset when the card is reused for a different image, which React does freely.
  const [lastSrc, setLastSrc] = useState(src);
  if (lastSrc !== src) {
    setLastSrc(src);
    setFailed(false);
  }

  if (!src || failed) {
    const initials = name
      .replace(/[^\p{L}\p{N} ]/gu, " ")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("");
    return (
      <div className="forge-mod-thumb forge-mod-thumb-placeholder" aria-hidden="true">
        <span>{initials || "?"}</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt=""
      className="forge-mod-thumb"
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

export default function App() {
  // English-only fork: no picker, nothing to persist. Kept as a named constant rather
  // than inlined so every translate()/t()/tMsg() call site stays untouched.
  const lang: Lang = "en";
  // Relink dialog state — see relinkForgeMatch for why this is not window.prompt().
  const [relinkTarget, setRelinkTarget] = useState<{ originalName: string; displayName: string } | null>(null);
  const [relinkInput, setRelinkInput] = useState("");
  // Addons this install has recorded that the folder being relinked could really be. A folder
  // can look exactly like a mod and be an addon: ORBIT's Fika addon has its own folder, lost its
  // addon mark on an update, and was then guessed to be an unrelated mod.
  const [relinkAddonCandidates, setRelinkAddonCandidates] = useState<AddonLinkCandidate[]>([]);
  function t(key: string, vars?: Record<string, string | number>): string {
    return translate(lang, key, vars);
  }
  function tMsg(msg: string | undefined | null): string {
    return translateBackendMessage(msg, lang);
  }

  const [sptPath, setSptPath] = useState<string | null>(null);
  const [serverRoot, setServerRoot] = useState<string | null>(null);
  const [isSplitInstance, setIsSplitInstance] = useState(false);
  const [mods, setMods] = useState<ModInfo[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
  const [sortField, setSortField] = useState<SortField>("name");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [dragCounter, setDragCounter] = useState(0);
  const [compareResult, setCompareResult] = useState<{ missing: string[]; extra: string[] } | null>(null);
  const [sptVersion, setSptVersion] = useState<string | undefined>(undefined);
  const [conflictReport, setConflictReport] = useState<ConflictReport | null>(null);
  const [checkingConflicts, setCheckingConflicts] = useState(false);
  const [sptVersionInput, setSptVersionInput] = useState("");
  /**
   * The SPT version READ FROM THE INSTANCE, as opposed to whatever is currently selected.
   *
   * Kept separately so the two can disagree visibly. The instance's own version is the
   * truth — everything downstream (which mods are offered, which builds are installed, what
   * a dependency resolves to) is answered against it — so choosing a different one is a
   * deliberate act and is shown as one rather than silently accepted.
   */
  const [detectedSptVersion, setDetectedSptVersion] = useState("");

  /**
   * Changing the SPT version away from the instance's own.
   *
   * Warned about once, not blocked: there are real reasons to look at another version's
   * catalogue. But installing against the wrong one produces mods that load and then
   * misbehave in game, far from here, so it must not happen by accident.
   */
  /**
   * Changing the SPT version everything is answered against.
   *
   * Leaving the version this instance actually IS has consequences that show up far from this
   * dropdown: update checks resolve builds for the wrong SPT, browse filters to versions that
   * cannot load here, and compatibility verdicts start describing a different install. That is a
   * legitimate thing to want — checking what exists for the next SPT before upgrading — but it
   * should be deliberate, so it is confirmed rather than announced after the fact. A toast
   * arrives once the damage is done and is gone a few seconds later.
   *
   * Declining leaves state untouched, and the select is controlled, so the dropdown snaps back
   * to the instance's version on its own.
   */
  function handleSptVersionChange(next: string) {
    if (needsConfirmation(next, detectedSptVersion)) {
      const ok = window.confirm(
        `This install is SPT ${detectedSptVersion}. Switch to ${next}?\n\n` +
          `Update checks, browsing and compatibility will all be answered for ${next} rather than for what you have. ` +
          `Mods you install while it is set this way may not load.\n\n` +
          `Useful for looking ahead before you upgrade — just not something to leave set by accident.`
      );
      if (!ok) return;
    }
    setSptVersionInput(next);
    /*
     * Stored ONLY when it diverges. Choosing the instance's own version clears the override
     * rather than pinning that number, so the stored value means one thing — "the user chose to
     * differ" — and every reader already falls back to detection when it is absent.
     *
     * That is what makes an in-place SPT upgrade behave: 4.0.13 pinned as though it were a
     * choice would shadow 4.0.14 forever, silently answering for the version you used to have.
     */
    window.modManagerAPI.setSptVersionOverride(overrideToStore(next, detectedSptVersion));
    if (detectedSptVersion && next && next !== detectedSptVersion) {
      pushToast(t("toast.sptVersionOverridden", { chosen: next, detected: detectedSptVersion }), false);
    }
  }
  /**
   * The companion in THIS PC's instance — whether it is there, and what installing would do.
   *
   * Refreshed after installing rather than assumed, so a copy that failed to land cannot show
   * as installed. Its absence is the ordinary case and is never treated as an error.
   */
  const [companionState, setCompanionState] = useState<CompanionInstallState | null>(null);

  const refreshCompanionState = useCallback(async () => {
    try {
      setCompanionState(await window.modManagerAPI.getCompanionInstallState());
    } catch {
      setCompanionState(null);
    }
  }, []);

  useEffect(() => {
    void refreshCompanionState();
  }, [refreshCompanionState, sptPath]);

  const [companionBusy, setCompanionBusy] = useState(false);

  async function handleInstallCompanion() {
    setCompanionBusy(true);
    try {
      const result = await window.modManagerAPI.installCompanion();
      pushToast(result.message, result.ok);
      await refreshCompanionState();
    } finally {
      setCompanionBusy(false);
    }
  }

  /**
   * Removing deletes the mod's config.json along with the DLL, and that file holds the token.
   * On a server somebody else connects to, that is a change with consequences beyond this PC,
   * so it is confirmed rather than done on a single click.
   */
  async function handleRemoveCompanion() {
    const ok = window.confirm(
      "Remove the SPTarky companion from this instance?\n\n" +
        "Its config.json goes too, so any token you set will be lost. The SPT server keeps running, " +
        "but it will stop reporting real versions and client mods once you restart it."
    );
    if (!ok) return;

    setCompanionBusy(true);
    try {
      const result = await window.modManagerAPI.removeCompanion();
      pushToast(result.message, result.ok);
      await refreshCompanionState();
    } finally {
      setCompanionBusy(false);
    }
  }

  /**
   * "Lock to server" — browse and install against the SPT the connected server actually runs.
   *
   * The decision lives in planSptVersionLock so its awkward cases are testable without a
   * server. The one that matters: locking to a server whose SPT differs from the SPT installed
   * here succeeds and yet fixes nothing — it changes which catalogue you see, not what your
   * install can join. Reporting that as plain success would send someone off to install a set
   * of mods that cannot work until they upgrade SPT itself, so it is said out loud.
   */
  function handleLockToServer() {
    const plan = planSptVersionLock({
      serverVersion: serverSync?.sptVersion,
      currentVersion: sptVersionInput,
      instanceVersion: detectedSptVersion
    });

    if (plan.kind === "unavailable") {
      pushToast(plan.reason, false);
      return;
    }
    if (plan.kind === "already-matching") {
      pushToast(`Already set to SPT ${plan.version}, which is what this server runs.`, true);
      return;
    }

    // Deliberately NOT handleSptVersionChange: that warns you for departing from your
    // instance, which is precisely what this button exists to make you do on purpose. Being
    // scolded by the button you just pressed would be nonsense.
    setSptVersionInput(plan.version);
    window.modManagerAPI.setSptVersionOverride(plan.version);

    pushToast(
      plan.instanceMismatch
        ? `Locked to SPT ${plan.version} for browsing — but this install is ${plan.instanceMismatch}, so you cannot join until SPT itself is updated.`
        : `Locked to SPT ${plan.version} to match the server.`,
      !plan.instanceMismatch
    );
  }

  const [forgeResult, setForgeResult] = useState<ForgeUpdateCheckResult | null>(null);
  const [checkingForgeUpdates, setCheckingForgeUpdates] = useState(false);
  const [forgeError, setForgeError] = useState<string | null>(null);
  const [forgeStatusByName, setForgeStatusByName] = useState<
    Map<string, { status: "update" | "blocked" | "incompatible" | "info"; version?: string }>
  >(new Map());
  const [forgeSptVersions, setForgeSptVersions] = useState<ForgeSptVersion[]>([]);
  const [forgeCheckedAt, setForgeCheckedAt] = useState<string | null>(null);

  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseQuery, setBrowseQuery] = useState("");
  const [browseCategory, setBrowseCategory] = useState("");
  const [browseCategories, setBrowseCategories] = useState<ForgeCategory[]>([]);
  /**
   * On by default. The overwhelmingly common intent is "show me mods I can actually install",
   * and the failure of the opposite default is silent: a build for another SPT installs
   * happily and then misbehaves in game, far from here. It can still be turned off.
   */
  const [browseOnlyCompatible, setBrowseOnlyCompatible] = useState(true);
  /**
   * Ordering, as a raw API sort expression.
   *
   * Only the three in BROWSE_SORTS are offered, because they are the only ones that WORK.
   * The API also accepts sort=-created_at, -updated_at, -featured and -favourites_count and
   * answers 200 for all of them — while returning the unsorted default, since every one of
   * those columns is null for every mod. A "Newest" entry backed by -created_at would show
   * the OLDEST mods first and look like it was working.
   */
  const [browseSort, setBrowseSort] = useState<string>("-downloads");
  const [browseResults, setBrowseResults] = useState<ForgeCatalogMod[]>([]);
  const [browsePage, setBrowsePage] = useState(1);
  const [browseLastPage, setBrowseLastPage] = useState(1);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [selectedVersionByModId, setSelectedVersionByModId] = useState<Map<number, number>>(new Map());
  const [installingModId, setInstallingModId] = useState<number | null>(null);
  /**
   * Folder name -> catalogue mod id, from the match cache.
   *
   * Read from the cache rather than matched by name here: the cache only ever holds
   * identities the app is confident about, so "you already have this" inherits that
   * guarantee. Guessing by name is what once mapped fika-server onto SVM.
   */
  const [installedCatalogueIds, setInstalledCatalogueIds] = useState<Record<string, string>>({});

  interface QueueItem {
    id: string;
    name: string;
    status: "queued" | "active" | "done" | "error";
    receivedBytes?: number;
    totalBytes?: number;
    startedAt?: number;
    message?: string;
  }
  const [downloadQueue, setDownloadQueue] = useState<QueueItem[]>([]);

  // Update check for the app itself — runs once at startup. Notifies only; downloading
  // and installing remain the person's decision (and action), in their browser.
  const [forgeProgress, setForgeProgress] = useState<{ done: number; total: number } | null>(null);
  const [lookupInProgress, setLookupInProgress] = useState(false);
  const [installProgress, setInstallProgress] = useState<{ done: number; total: number } | null>(null);
  useEffect(() => {
    const unsubscribe = window.modManagerAPI.onForgeCheckProgress(setForgeProgress);
    return unsubscribe;
  }, []);

  /* --- updating the app itself --------------------------------------------
   * A version list rather than just "update to latest", so a bad release can be stepped
   * back from without hunting for a zip. Downgrading is an explicit choice, not the default.
   */
  const [updatePanelOpen, setUpdatePanelOpen] = useState(false);
  const [appReleases, setAppReleases] = useState<AppRelease[]>([]);
  const [releasesError, setReleasesError] = useState<string | null>(null);
  const [selectedRelease, setSelectedRelease] = useState<string>("");
  const [loadingReleases, setLoadingReleases] = useState(false);
  const [installingApp, setInstallingApp] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<{ received: number; total: number } | null>(null);

  useEffect(() => {
    const unsubscribe = window.modManagerAPI.onAppUpdateProgress(setUpdateProgress);
    return unsubscribe;
  }, []);

  async function openUpdatePanel() {
    setUpdatePanelOpen(true);
    setLoadingReleases(true);
    setReleasesError(null);
    try {
      const { releases, error } = await window.modManagerAPI.listAppReleases();
      setAppReleases(releases);
      setReleasesError(error ?? null);
      // Defaults to the newest release that is not the one already running.
      const newest = releases.find((r) => !r.prerelease) ?? releases[0];
      setSelectedRelease(newest?.tag ?? "");
    } finally {
      setLoadingReleases(false);
    }
  }

  async function handleInstallAppRelease() {
    const release = appReleases.find((r) => r.tag === selectedRelease);
    if (!release) return;
    const older = release.isCurrent
      ? "reinstall the version you are already running"
      : compareSemver(release.version, appVersionRunning) < 0
        ? `go BACK to ${release.version} from ${appVersionRunning}`
        : `update to ${release.version}`;
    if (
      !window.confirm(
        `This will ${older}.\n\n` +
          "The app closes, swaps itself over, and reopens. Your current version is kept as a backup and restored " +
          "automatically if the new one fails to start.\n\nYour settings and mods are not touched."
      )
    ) {
      return;
    }
    setInstallingApp(true);
    setUpdateProgress(null);
    const result = await window.modManagerAPI.installAppRelease(release.tag);
    pushToast(result.message, result.success);
    if (!result.success) {
      setInstallingApp(false);
      setUpdateProgress(null);
    }
    // On success the app is about to quit; leave the button spinning.
  }

  const [appUpdate, setAppUpdate] = useState<AppUpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  useEffect(() => {
    window.modManagerAPI.checkAppUpdate().then(setAppUpdate);
  }, []);
  const appVersionRunning = appUpdate?.currentVersion ?? "";

  // The catalogue's host, so tooltips can name the site actually being queried instead of
  // hardcoding one. The address is configurable and has already changed once; a hardcoded
  // name in a tooltip is exactly the kind of thing that quietly goes stale.
  const [registryHost, setRegistryHost] = useState("");
  useEffect(() => {
    window.modManagerAPI
      .getRegistrySource()
      .then((s) => setRegistryHost(s.host))
      .catch(() => setRegistryHost(""));
  }, []);

  // Re-read whenever the installed set changes, so a mod installed from the browse pane
  // immediately reads as installed rather than still offering a plain "Install".
  useEffect(() => {
    window.modManagerAPI
      .getInstalledCatalogueIds()
      .then(setInstalledCatalogueIds)
      .catch(() => setInstalledCatalogueIds({}));
  }, [mods]);

  /** Catalogue mod id -> the installed parts that are that mod (a mod can have two halves). */
  const installedByCatalogueId = useMemo(() => {
    const byId = new Map<number, ModInfo[]>();
    for (const mod of mods) {
      const catalogueId = Number(installedCatalogueIds[mod.originalName]);
      if (!Number.isFinite(catalogueId) || catalogueId <= 0) continue;
      const list = byId.get(catalogueId);
      if (list) list.push(mod);
      else byId.set(catalogueId, [mod]);
    }
    return byId;
  }, [mods, installedCatalogueIds]);

  useEffect(() => {
    const unsubscribe = window.modManagerAPI.onDownloadProgress(({ jobId, receivedBytes, totalBytes }) => {
      setDownloadQueue((prev) => prev.map((q) => (q.id === jobId ? { ...q, receivedBytes, totalBytes } : q)));
    });
    return unsubscribe;
  }, []);

  function pushQueueItem(name: string): string {
    const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setDownloadQueue((prev) => [...prev, { id, name, status: "queued" }]);
    return id;
  }
  function markQueueActive(id: string) {
    setDownloadQueue((prev) => prev.map((q) => (q.id === id ? { ...q, status: "active", startedAt: Date.now() } : q)));
  }
  function markQueueDone(id: string, success: boolean, message?: string) {
    setDownloadQueue((prev) => prev.map((q) => (q.id === id ? { ...q, status: success ? "done" : "error", message } : q)));
    // Removes itself from the list after a while, with no manual action needed — errors
    // stay visible a little longer than successes, being more likely worth reading.
    setTimeout(
      () => {
        setDownloadQueue((prev) => prev.filter((q) => q.id !== id));
      },
      success ? 3000 : 6000
    );
  }
  function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "—";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const pushToast = useCallback((text: string, ok: boolean) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, text, ok }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  }, []);

  const refreshMods = useCallback(async () => {
    const list = await window.modManagerAPI.scanMods();
    setMods(list);
    return list;
  }, []);

  /* --- multi-instance: main + live server + Fika headless -------------------
   * Entered deliberately, and only once there is a second instance to show. An SPT setup
   * with neither a headless client nor a server is the normal case, and the split view
   * would be a confusing empty half for everyone in it.
   */
  const [headlessPath, setHeadlessPath] = useState<string | null>(null);
  const [multiMode, setMultiMode] = useState(false);
  const [headlessData, setHeadlessData] = useState<HeadlessViewData | null>(null);
  const [headlessOverrides, setHeadlessOverrides] = useState<Record<string, HeadlessClass>>({});
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  /**
   * Bundle sync state.
   *
   * `outOfSync` is null until a check has run — which is NOT the same as zero. The button
   * says "Check bundles" until it knows, rather than implying everything is fine before
   * anything has been looked at.
   */
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleOutOfSync, setBundleOutOfSync] = useState<number>(0);
  const [bundleChecked, setBundleChecked] = useState(false);
  const [bundleProgress, setBundleProgress] = useState<string>("");

  useEffect(() => {
    return window.modManagerAPI.onBundleProgress((p) => {
      if (p.phase === "verify") {
        setBundleProgress(`Verifying ${p.done}/${p.total}`);
      } else {
        const mb = p.bytes ? ` — ${(p.bytes / 1048576).toFixed(0)} MB` : "";
        setBundleProgress(`Downloading ${p.done}/${p.total}${mb}`);
      }
    });
  }, []);

  const bundleLabel = bundleBusy
    ? bundleProgress || "Working…"
    : !bundleChecked
      ? "Check bundles"
      : bundleOutOfSync > 0
        ? `Sync ${bundleOutOfSync} bundle(s)`
        : "Bundles in sync";

  const bundleTitle =
    "Compares your bundle cache against the server's, by checksum, and downloads what is missing or out of date — " +
    "instead of the game fetching them one at a time during play.";

  /**
   * One button, two jobs: check first, then sync once it knows what is wrong.
   *
   * Deliberately not a single "just sync" action. Verifying 16 GB takes a few seconds and
   * downloading can be many gigabytes, so the size of the job is shown before it starts.
   */
  async function handleBundleButton() {
    setBundleBusy(true);
    setBundleProgress("");
    try {
      if (!bundleChecked || bundleOutOfSync === 0) {
        const res = await window.modManagerAPI.checkBundles();
        if (!res.success) {
          pushToast(tMsg(res.message) || "Couldn't check bundles.", false);
          return;
        }
        const out = (res.missing?.length ?? 0) + (res.stale?.length ?? 0);
        setBundleChecked(true);
        setBundleOutOfSync(out);
        const orphanNote =
          (res.orphans ?? 0) > 0
            ? ` ${res.orphans} local bundle(s) (${((res.orphanBytes ?? 0) / 1048576).toFixed(0)} MB) are not on the server — left alone.`
            : "";
        pushToast((res.summary ?? "") + orphanNote, out === 0);
        return;
      }

      const res = await window.modManagerAPI.syncBundles();
      if (!res.success) {
        pushToast(tMsg(res.message) || "Bundle sync failed.", false);
        return;
      }
      pushToast(res.message ?? "Bundle sync finished.", (res.failed ?? 0) === 0);
      for (const f of res.failures ?? []) pushToast(`${f.fileName}: ${f.message ?? "failed"}`, false);
      // Re-checked rather than assumed: the count shown next must reflect the disk, not a
      // prediction of what the downloads did.
      const after = await window.modManagerAPI.checkBundles();
      if (after.success) setBundleOutOfSync((after.missing?.length ?? 0) + (after.stale?.length ?? 0));
    } finally {
      setBundleBusy(false);
      setBundleProgress("");
    }
  }

  const [syncingAllFromServer, setSyncingAllFromServer] = useState(false);
  /**
   * Where mods come from when matching a server. ON by default, meaning "from the server".
   *
   * The default is the server because it is the only source that can answer the question being
   * asked — the exact build that machine is running. The catalogue can offer the newest release,
   * or the newest built for your SPT, and neither is necessarily what the host has. Turning this
   * off is for when you would rather have the catalogue's copy: a server whose files you do not
   * trust, or a slow link where the catalogue is nearer than the host.
   *
   * Either way the catalogue remains the fallback — a server that cannot serve one particular
   * mod does not stop the install.
   */
  const [preferServerSource, setPreferServerSource] = useState(true);
  /** Prepatchers are hidden by default: they travel with the mod that ships them, so a section
      of them sits between the things actually being reconciled and says nothing new. */
  const [showPrepatchers, setShowPrepatchers] = useState(false);
  const [serverSync, setServerSync] = useState<ServerSyncReport | null>(null);
  const [serverPrompt, setServerPrompt] = useState(false);
  const [serverInput, setServerInput] = useState("");
  const [multiRefreshing, setMultiRefreshing] = useState(false);

  useEffect(() => {
    window.modManagerAPI.getHeadlessPath().then(setHeadlessPath);
    window.modManagerAPI.getServerUrl().then(setServerUrl);
  }, []);

  const refreshHeadless = useCallback(async () => {
    const view = await window.modManagerAPI.getHeadlessView();
    setHeadlessData(view.configured ? view : null);
    if (view.configured && view.headlessPath) setHeadlessPath(view.headlessPath);
    return view;
  }, []);

  const refreshServer = useCallback(async () => {
    const result = await window.modManagerAPI.getServerSync();
    setServerSync(result.configured ? result.report ?? null : null);
  }, []);

  // Both sides refresh together so the panes can never show two different scans of the
  // world — the same reason getHeadlessView returns both mod lists in one call.
  const refreshMulti = useCallback(async () => {
    setMultiRefreshing(true);
    try {
      await Promise.all([refreshHeadless(), refreshServer()]);
    } finally {
      setMultiRefreshing(false);
    }
  }, [refreshHeadless, refreshServer]);

  useEffect(() => {
    if (multiMode) void refreshMulti();
  }, [multiMode, refreshMulti]);

  async function handleSelectHeadlessFolder() {
    const result = await window.modManagerAPI.selectHeadlessFolder();
    if (!result.success) {
      if (result.message) pushToast(result.message, false);
      return;
    }
    setHeadlessPath(result.path ?? null);
    setMultiMode(true);
    await refreshMulti();
    pushToast(result.message ?? "Headless client linked.", true);
  }

  async function submitServerUrl() {
    const value = serverInput.trim();
    if (!value) return;
    const result = await window.modManagerAPI.setServerUrl(value);
    pushToast(result.message ?? (result.success ? "Server linked." : "Couldn't reach that server."), result.success);
    if (!result.success) return;
    setServerUrl(result.url ?? value);
    setServerPrompt(false);
    setServerInput("");
    setMultiMode(true);
    await refreshMulti();
  }

  async function handleClearServer() {
    await window.modManagerAPI.clearServerUrl();
    setServerUrl(null);
    setServerSync(null);
    pushToast("Server disconnected.", true);
  }

  // Each button opens its own picker when nothing is configured, rather than showing an
  // empty pane and leaving the user to work out what to do with it.
  function handleServerButton() {
    if (!serverUrl) {
      setServerPrompt(true);
      return;
    }
    setMultiMode(true);
  }

  async function handleHeadlessButton() {
    if (!headlessPath) {
      await handleSelectHeadlessFolder();
      return;
    }
    setMultiMode(true);
  }

  async function handleHeadlessOverride(key: string, klass: HeadlessClass | null) {
    setHeadlessOverrides((prev) => {
      const next = { ...prev };
      if (klass) next[key] = klass;
      else delete next[key];
      return next;
    });
    await window.modManagerAPI.setHeadlessOverride(key, klass);
    await refreshHeadless();
  }

  async function handleInstanceToggle(mod: ModInfo, target: InstanceId) {
    const result = await window.modManagerAPI.toggleMod(mod, target);
    pushToast(tMsg(result.message), result.success);
    await refreshHeadless();
    if (target === "main") await refreshMods();
  }

  async function handleInstanceUninstall(mod: ModInfo, target: InstanceId) {
    const where = target === "headless" ? "the headless client" : "the main install";
    if (!window.confirm(`Remove "${mod.name}" from ${where}?`)) return;
    const result = await window.modManagerAPI.uninstallMod(mod, target);
    pushToast(tMsg(result.message), result.success);
    await refreshHeadless();
    if (target === "main") await refreshMods();
  }

  // The server pane has no equivalent of these. It is remote and read-only by design, so
  // there is no toggle, no removal and no install target — see electron/sptServer.ts.

  const [syncing, setSyncing] = useState(false);
  const [installingFromServer, setInstallingFromServer] = useState<string | null>(null);

  /* --- bulk reinstall ------------------------------------------------------- */
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkPreview, setBulkPreview] = useState<{
    modCount?: number;
    withoutRecord?: number;
    withRepo?: number;
    configDirs?: number;
    sptVersion?: string;
  } | null>(null);
  const [bulkSource, setBulkSource] = useState<"forge" | "github">("forge");
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<BulkReinstallProgress | null>(null);
  const [bulkResult, setBulkResult] = useState<{
    message: string;
    outcomes?: BulkReinstallOutcome[];
    counts?: { reinstalled: number; notFound: number; failed: number; skipped: number } | null;
  } | null>(null);
  const [bulkConfirmText, setBulkConfirmText] = useState("");

  useEffect(() => {
    const unsubscribe = window.modManagerAPI.onBulkReinstallProgress(setBulkProgress);
    return unsubscribe;
  }, []);

  async function openBulkReinstall() {
    setBulkOpen(true);
    setBulkResult(null);
    setBulkConfirmText("");
    setBulkPreview(null);
    const preview = await window.modManagerAPI.previewBulkReinstall();
    if (!preview.success) {
      pushToast(preview.message ?? "Couldn't check the install.", false);
      setBulkOpen(false);
      return;
    }
    setBulkPreview(preview);
  }

  // Typing the word is deliberate friction. This re-downloads every mod over a working
  // install, and the source it downloads from disappears on 2026-08-10.
  async function runBulkReinstall() {
    setBulkRunning(true);
    setBulkResult(null);
    setBulkProgress(null);
    try {
      const result = await window.modManagerAPI.runBulkReinstall({
        sptVersion: bulkPreview?.sptVersion,
        source: bulkSource
      });
      setBulkResult({ message: result.message, outcomes: result.outcomes, counts: result.counts });
      pushToast(result.message, result.success);
      await refreshMods();
    } finally {
      setBulkRunning(false);
      setBulkProgress(null);
    }
  }

  /* --- mod presets (phase 1: local) ---------------------------------------- */
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [presetReport, setPresetReport] = useState<PresetReport | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);

  const refreshPresets = useCallback(async () => {
    setPresets(await window.modManagerAPI.listPresets());
  }, []);

  const loadPresetReport = useCallback(async (id: string) => {
    setPresetReport(null);
    const result = await window.modManagerAPI.getPresetReport(id);
    setPresetReport(result.success ? result.report ?? null : null);
    if (!result.success && result.message) pushToast(result.message, false);
  }, []);

  async function openPresets() {
    setPresetsOpen(true);
    await Promise.all([refreshPresets(), refreshStore()]);
  }

  async function handleSelectPreset(id: string) {
    setSelectedPresetId(id);
    await loadPresetReport(id);
  }

  async function handleSavePreset(name: string, description: string) {
    setPresetBusy(true);
    try {
      const result = await window.modManagerAPI.createPreset({ name, description });
      pushToast(result.message ?? (result.success ? "Preset saved." : "Couldn't save."), result.success);
      if (result.success && result.preset) {
        await refreshPresets();
        await handleSelectPreset(result.preset.id);
      }
    } finally {
      setPresetBusy(false);
    }
  }

  async function handleRecapturePreset(id: string) {
    const preset = presets.find((p) => p.id === id);
    if (!window.confirm(`Overwrite "${preset?.name ?? id}" with the current install?\n\nThe preset's description and optional flags are kept.`)) return;
    setPresetBusy(true);
    try {
      const result = await window.modManagerAPI.updatePreset(id);
      pushToast(result.message ?? "Updated.", result.success);
      await refreshPresets();
      await loadPresetReport(id);
    } finally {
      setPresetBusy(false);
    }
  }

  async function handleDeletePreset(id: string) {
    const preset = presets.find((p) => p.id === id);
    if (!window.confirm(`Delete the preset "${preset?.name ?? id}"?\n\nYour mods are not touched.`)) return;
    const result = await window.modManagerAPI.deletePreset(id);
    pushToast(result.message, result.success);
    if (result.success) {
      setSelectedPresetId(null);
      setPresetReport(null);
      await refreshPresets();
    }
  }

  // Only switches mods on and off. It cannot install anything — the panel says so, rather
  // than leaving the user to discover that "apply" did less than the word implies.
  async function handleApplyPresetState(id: string) {
    setPresetBusy(true);
    try {
      const result = await window.modManagerAPI.applyPresetState(id);
      pushToast(tMsg(result.message), result.success);
      await refreshMods();
      await loadPresetReport(id);
    } finally {
      setPresetBusy(false);
    }
  }

  /* --- making this install match a preset -----------------------------------
   * The comparison could say what was wrong and offer nothing to fix it. Confirmation shows
   * the real plan first, because this downloads and overwrites mods.
   */
  const [syncProgress, setSyncProgress] = useState<PresetSyncProgress | null>(null);
  useEffect(() => window.modManagerAPI.onPresetSyncProgress(setSyncProgress), []);

  async function handleSyncToPreset(id: string, fromStore = false) {
    const planned = await window.modManagerAPI.planPresetSync(id, fromStore);
    if (!planned.success || !planned.plan) {
      pushToast(planned.message ?? "Couldn't work out what to change.", false);
      return;
    }
    const { plan, summary } = planned;
    if (plan.actionable.length === 0 && plan.blocked.length === 0) {
      pushToast("Nothing to do — this install already matches.", true);
      return;
    }

    const blockedNote = plan.blocked.length
      ? `\n\n${plan.blocked.length} cannot be fetched automatically and will be listed for you to get by hand:\n` +
        plan.blocked.slice(0, 6).map((b) => `  · ${b.name}`).join("\n") +
        (plan.blocked.length > 6 ? `\n  · …and ${plan.blocked.length - 6} more` : "")
      : "";

    if (
      !window.confirm(
        `Make this install match "${planned.presetName}"?\n\nThis will ${summary}\n\n` +
          `Mods you have that the preset doesn't mention are left alone — nothing is deleted.${blockedNote}`
      )
    )
      return;

    setSyncProgress(null);
    setPresetBusy(true);
    try {
      const result = await window.modManagerAPI.syncInstallToPreset(id, fromStore);
      pushToast(tMsg(result.message), result.success);
      // Named individually rather than counted: these are the ones the user now has to go
      // and fetch, and a bare number tells them nothing actionable.
      for (const b of result.blocked ?? []) pushToast(`${b.name}: ${b.message}`, false);
      for (const f of (result.failed ?? []).slice(0, 5)) pushToast(`${f.name}: ${f.message}`, false);
      await refreshMods();
      await refreshAddonSuggestions();
      if (selectedPresetId) await loadPresetReport(selectedPresetId);
    } finally {
      setPresetBusy(false);
      setSyncProgress(null);
    }
  }

  /* --- addons: compatibility and companion mods (v1.2.2) --------------------
   * Two halves with different lifetimes: the catalogue is frozen at the shutdown, while
   * reading the installed assemblies keeps working forever. The panel says which is which.
   */
  const [addonsOpen, setAddonsOpen] = useState(false);
  const [addonSuggestions, setAddonSuggestions] = useState<AddonSuggestion[]>([]);
  const [addonLinks, setAddonLinks] = useState<AddonLink[]>([]);
  const [addonIntegrations, setAddonIntegrations] = useState<AddonIntegration[]>([]);
  /**
   * Dependency findings, shown after a catalogue install and on demand for the whole install.
   * Null means the panel is closed; an empty rows array means "checked, nothing to report",
   * which is a different statement and is shown as such.
   */
  const [depPanel, setDepPanel] = useState<{
    title: string;
    note?: string;
    rows: { mod: string; reports: DependencyReport[] }[];
    wrongSpt?: { mod: string; builtFor: string; stopsServer?: boolean }[];
  } | null>(null);
  const [depBusy, setDepBusy] = useState(false);
  const [addonCatalogueSize, setAddonCatalogueSize] = useState(0);
  const [addonCatalogueLive, setAddonCatalogueLive] = useState(false);
  const [addonLedger, setAddonLedger] = useState<InstalledAddonRecord[]>([]);
  /**
   * Where each installed addon stands against the catalogue.
   *
   * Arrives with the suggestions rather than from a call of its own: that request has just
   * refreshed the catalogue, and asking for it twice would be the same fetch made again.
   */
  const [addonUpdates, setAddonUpdates] = useState<AddonUpdateRow[]>([]);
  const [addonsScanned, setAddonsScanned] = useState(false);
  const [addonBusy, setAddonBusy] = useState(false);
  /* Reinstalling every addon runs them one at a time — several share a parent, and two at once
     would each claim the other's files — so it is slow enough to need saying what it is on. */
  const [addonReinstallProgress, setAddonReinstallProgress] = useState<{ name: string; done: number; total: number } | null>(null);

  useEffect(() => {
    const unsubscribe = window.modManagerAPI.onAddonReinstallProgress(setAddonReinstallProgress);
    return unsubscribe;
  }, []);

  const refreshAddonSuggestions = useCallback(async () => {
    const result = await window.modManagerAPI.getAddonSuggestions();
    if (result.success) {
      setAddonSuggestions(result.suggestions ?? []);
      setAddonCatalogueSize(result.catalogueSize ?? 0);
      setAddonCatalogueLive(result.catalogueLive === true);
      setAddonLedger(result.ledger ?? []);
      setAddonUpdates(result.updates ?? []);
    } else if (result.message) {
      pushToast(result.message, false);
    }
  }, []);

  async function handleForgetAddon(forgeAddonId?: number, name?: string) {
    if (
      !window.confirm(
        `Remove "${name ?? "this addon"}" from the addon list?\n\nIts files are NOT deleted. An addon that installed into its parent's folder can't be separated from it — reinstall the parent if you want the files gone.`
      )
    )
      return;
    const result = await window.modManagerAPI.forgetAddon(forgeAddonId, name);
    pushToast(result.message, result.success);
    if (result.success) await refreshAddonSuggestions();
  }

  async function openAddons() {
    setAddonsOpen(true);
    await refreshAddonSuggestions();
  }

  // Deliberately explicit rather than automatic: this reads every plugin's assembly, which is
  // far more expensive than the folder listing a scan does.
  async function handleDetectAddonLinks() {
    setAddonBusy(true);
    try {
      const result = await window.modManagerAPI.detectAddonLinks();
      if (result.success) {
        setAddonLinks(result.links ?? []);
        setAddonIntegrations(result.integrations ?? []);
        setAddonsScanned(true);
        pushToast(
          `Found ${result.links?.length ?? 0} relationship(s) and ${result.integrations?.length ?? 0} optional integration(s).`,
          true
        );
      } else {
        pushToast(result.message ?? "Couldn't read the installed mods.", false);
      }
    } finally {
      setAddonBusy(false);
    }
  }

  async function handleInstallForgeAddon(addonId: number, options?: { ignoreParentConstraint?: boolean }) {
    setAddonBusy(true);
    try {
      const result = await window.modManagerAPI.installForgeAddon(`addon-${addonId}`, addonId, options);
      pushToast(tMsg(result.message), result.success);
      if (result.success) {
        await refreshMods();
        await refreshAddonSuggestions();
      }
    } finally {
      setAddonBusy(false);
    }
  }

  /**
   * Reinstalls one addon at the version its ledger record names.
   *
   * Separate from handleInstallForgeAddon even though both end at the catalogue, because they
   * want different builds: install takes the newest that fits the parent, reinstall restores
   * exactly what is recorded. Sharing one handler is how "reinstall" quietly becomes "update".
   */
  async function handleReinstallAddon(record: InstalledAddonRecord) {
    setAddonBusy(true);
    try {
      const result = await window.modManagerAPI.reinstallAddon(`addon-reinstall-${record.forgeAddonId ?? record.name}`, {
        forgeAddonId: record.forgeAddonId,
        name: record.name,
        parentName: record.parentName
      });
      pushToast(tMsg(result.message), result.success);
      if (result.success) {
        await refreshMods();
        await refreshAddonSuggestions();
      }
    } finally {
      setAddonBusy(false);
    }
  }

  async function handleReinstallAllAddons() {
    setAddonBusy(true);
    setAddonReinstallProgress(null);
    try {
      const result = await window.modManagerAPI.reinstallAllAddons("addon-reinstall-all");
      pushToast(tMsg(result.message), result.success);
      // Named, not just counted. A skip and a failure have different fixes, and burying either
      // in a total is how someone concludes everything worked.
      for (const s of result.skipped ?? []) pushToast(s.reason, false);
      for (const fa of result.failed ?? []) pushToast(`${fa.name}: ${fa.reason}`, false);
      await refreshMods();
      await refreshAddonSuggestions();
    } finally {
      setAddonBusy(false);
      setAddonReinstallProgress(null);
    }
  }

  async function handleInstallAddonFromFile(parentName: string) {
    setAddonBusy(true);
    try {
      const result = await window.modManagerAPI.installAddonFromFile(parentName);
      if (result.cancelled) return;
      pushToast(tMsg(result.message ?? (result.success ? "Installed." : "Couldn't install.")), result.success);
      if (result.success) {
        await refreshMods();
        await refreshAddonSuggestions();
      }
    } finally {
      setAddonBusy(false);
    }
  }

  async function handleSetAddonParent(id: string, type: ModType, parent: string | null) {
    const result = await window.modManagerAPI.setAddonParent(id, type, parent);
    pushToast(result.message, result.success);
    if (result.success) {
      await refreshMods();
      if (addonsScanned) await handleDetectAddonLinks();
    }
  }

  /* --- the shared preset store (phase 2) ------------------------------------
   * A folder other people can also reach. Everything here is one round trip that returns a
   * fresh status, so the panel never has to guess whether the store changed underneath it —
   * it is a shared folder, so it genuinely might have.
   */
  const [storeStatus, setStoreStatus] = useState<PresetStoreStatus | null>(null);
  const [presetIdentity, setPresetIdentity] = useState<string>("");

  const refreshStore = useCallback(async () => {
    const [status, identity] = await Promise.all([
      window.modManagerAPI.getPresetStoreStatus(),
      window.modManagerAPI.getPresetIdentity()
    ]);
    setStoreStatus(status);
    setPresetIdentity(identity.identity);
    if (status.connected) {
      const usage = await window.modManagerAPI.getStoreUsage();
      setStoreUsage(usage.success ? usage.usage ?? null : null);
    }
  }, []);

  async function withStoreBusy<T>(fn: () => Promise<T>): Promise<T> {
    setPresetBusy(true);
    try {
      return await fn();
    } finally {
      setPresetBusy(false);
    }
  }

  async function handleChooseStore() {
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.choosePresetStore();
      if (result.cancelled) return;
      if (result.status) setStoreStatus(result.status);
      // Connecting to a folder that is not a store yet is not an error; the panel then
      // offers to create one there.
      if (result.status && !result.status.connected && result.status.message) {
        pushToast(result.status.message, false);
      }
    });
  }

  async function handleCreateStore(name: string, writePolicy: WritePolicy) {
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.createPresetStore(name, writePolicy);
      pushToast(result.message, result.success);
      if (result.status) setStoreStatus(result.status);
    });
  }

  async function handleDisconnectStore() {
    const result = await window.modManagerAPI.disconnectPresetStore();
    pushToast(result.message, result.success);
    await refreshStore();
  }

  async function handleSetIdentity(name: string) {
    const result = await window.modManagerAPI.setPresetIdentity(name);
    pushToast(result.message, result.success);
    if (result.success) await refreshStore();
  }

  async function handleSetStorePolicy(policy: WritePolicy) {
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.setPresetStorePolicy(policy);
      pushToast(result.message, result.success);
      if (result.status) setStoreStatus(result.status);
    });
  }

  async function handlePublishPreset(id: string) {
    await withStoreBusy(async () => {
      let result = await window.modManagerAPI.publishPreset(id);
      // Publishing over someone ELSE's preset is the only thing that asks. Ids come from the
      // preset's name, so two people can collide entirely by accident.
      if (result.needsConfirmation) {
        if (!window.confirm(`${result.message}\n\nPublish anyway?`)) return;
        result = await window.modManagerAPI.publishPreset(id, true);
      }
      pushToast(result.message, result.success);
      if (result.status) setStoreStatus(result.status);
    });
  }

  async function handleUnpublishPreset(id: string) {
    const entry = storeStatus?.entries.find((e) => e.preset.id === id);
    if (!window.confirm(`Remove "${entry?.preset.name ?? id}" from the shared store?\n\nYour local copy is kept.`)) return;
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.unpublishPreset(id);
      pushToast(result.message, result.success);
      if (result.status) setStoreStatus(result.status);
    });
  }

  async function handleImportFromStore(id: string) {
    await withStoreBusy(async () => {
      let result = await window.modManagerAPI.importPreset(id);
      if (result.needsConfirmation) {
        if (!window.confirm(`${result.message}\n\nImport anyway?`)) return;
        result = await window.modManagerAPI.importPreset(id, true);
      }
      pushToast(result.message ?? "Imported.", result.success);
      if (result.success && result.preset) {
        await refreshPresets();
        await handleSelectPreset(result.preset.id);
      }
    });
  }

  /* --- payloads (phase 3) ---------------------------------------------------
   * The only preset operations that can run for tens of minutes, so they stream progress and
   * can be stopped. Stopping is safe: copies are staged and renamed into place only when
   * complete, and staging resumes rather than restarting.
   */
  const [payloadProgress, setPayloadProgress] = useState<PayloadProgress | null>(null);
  const [storeUsage, setStoreUsage] = useState<StoreUsage | null>(null);

  useEffect(() => window.modManagerAPI.onPresetPayloadProgress(setPayloadProgress), []);

  const refreshStoreUsage = useCallback(async () => {
    const result = await window.modManagerAPI.getStoreUsage();
    setStoreUsage(result.success ? result.usage ?? null : null);
  }, []);

  async function handlePublishWithPayloads(id: string) {
    const preset = presets.find((p) => p.id === id);
    if (
      !window.confirm(
        `Publish "${preset?.name ?? id}" WITH its mod files?\n\n` +
          `This copies every mod in the preset into the shared store. The first publish can be large — the reference install is 17.8 GB — but mods are stored once and shared between presets, so later publishes only copy what is new.\n\n` +
          `You can stop it at any point; progress is kept.`
      )
    )
      return;

    setPayloadProgress(null);
    await withStoreBusy(async () => {
      let result = await window.modManagerAPI.publishPresetWithPayloads(id);
      if (result.needsConfirmation) {
        if (!window.confirm(`${result.message}\n\nPublish anyway?`)) return;
        result = await window.modManagerAPI.publishPresetWithPayloads(id, true);
      }
      pushToast(result.message, result.success);
      // Which mods could not be gathered matters more than the headline: the preset is still
      // published, just carrying less than it says.
      if (result.failed?.length) {
        pushToast(`Not carried: ${result.failed.map((f) => f.name).join(", ")}`, false);
      }
      if (result.status) setStoreStatus(result.status);
      await Promise.all([refreshPresets(), refreshStoreUsage()]);
    });
    setPayloadProgress(null);
  }

  async function handleInstallPayloads(id: string) {
    const entry = storeStatus?.entries.find((e) => e.preset.id === id);
    const carried = entry?.preset.mods.filter((m) => m.payload).length ?? 0;
    if (
      !window.confirm(
        `Install the ${carried} mod(s) this preset carries?\n\n` +
          `Files are copied straight from the store — no catalogue, no downloads. Mods you already have are overwritten with the preset's copies; mods not in the preset are left alone.`
      )
    )
      return;

    setPayloadProgress(null);
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.installPresetPayloads(id);
      pushToast(result.message, result.success);
      // "Named but not carried" is a different problem from "failed", and sends the user
      // somewhere else entirely — to the mod's own page rather than to a retry.
      if (result.skipped?.length) {
        pushToast(`${result.skipped.length} mod(s) are named but not carried by this preset.`, false);
      }
      await refreshMods();
      if (selectedPresetId) await loadPresetReport(selectedPresetId);
    });
    setPayloadProgress(null);
  }

  async function handleVerifyPayloads(id: string, deep: boolean) {
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.verifyPresetPayloads(id, deep);
      pushToast(result.message, result.success);
    });
  }

  async function handleCleanStore() {
    if (!window.confirm("Delete payloads no preset in this store refers to any more?\n\nPresets are not touched.")) return;
    await withStoreBusy(async () => {
      const result = await window.modManagerAPI.cleanStorePayloads();
      pushToast(result.message, result.success);
      await refreshStoreUsage();
    });
  }

  async function handleCancelPayloads() {
    const result = await window.modManagerAPI.cancelPresetPayloads();
    pushToast(result.message, true);
  }

  async function handleExportPresetFile(id: string) {
    const result = await window.modManagerAPI.exportPresetFile(id);
    if (result.cancelled) return;
    pushToast(result.message ?? (result.success ? "Exported." : "Couldn't export."), result.success);
  }

  async function handleImportPresetFile() {
    await withStoreBusy(async () => {
      let result = await window.modManagerAPI.importPresetFile();
      if (result.cancelled) return;
      if (result.needsConfirmation) {
        if (!window.confirm(`${result.message}\n\nImport anyway?`)) return;
        // Reuses the file already chosen rather than making them find it a second time.
        result = await window.modManagerAPI.importPresetFile(true, result.path);
      }
      pushToast(result.message ?? (result.success ? "Imported." : "Couldn't import."), result.success);
      if (result.success && result.preset) {
        await refreshPresets();
        await handleSelectPreset(result.preset.id);
      }
    });
  }

  /**
   * Installs a mod the server runs but this install lacks (or has an older copy of).
   *
   * Always installs into the MAIN instance, never the headless client: the headless client
   * gets its copy by syncing from main, which is the only way to guarantee the two ends
   * agree on a version. The Forge lookup leads with the GUID the server reported, since that
   * is an exact identifier — falling back to the name is what produced wrong matches in V1.
   */
  /**
   * Takes one mod from the server. Shared by the per-row button and "Match server", so the
   * two can never drift into behaving differently.
   *
   * `quiet` suppresses the per-mod success toast during a bulk run, which ends with one
   * summary instead of N. A FAILURE is still announced either way — that is the part worth
   * interrupting for, and a bulk run that swallowed them would look like it worked.
   */
  async function installOneFromServer(
    row: ServerSyncRow,
    /**
     * `downloaded`: catalogue archives already installed in this run. A mod with a server half
     * and a client half is two rows here, and both resolve to the SAME archive — which installs
     * both halves at once. Match server used to download and install it twice.
     */
    options: { quiet?: boolean; downloaded?: Set<string> } = {}
  ): Promise<boolean> {
    // Rows the report has already decided cannot be fetched. The reason travels with the row
    // because it is a property of the data, not of the button — a client plugin that declares no
    // ID, or an addon that never came from the catalogue. Refusing here as well as hiding the
    // button matters for "Match server", which acts on rows without a button being pressed.
    /*
     * The files are already here and only the switch differs. Toggling, not downloading.
     *
     * Handled before anything else because every path below fetches something, and fetching a
     * mod that is sitting on disk in the .disabled folder would be both wasteful and wrong — it
     * would leave the disabled copy exactly where it was.
     */
    if (row.fixBy === "toggle") {
      const local = mods.find((m) => m.id === row.localModId && (row.side === "server" ? m.type === "server" : m.type !== "server"));
      if (!local) {
        if (!options.quiet) pushToast(`Couldn't find "${row.name}" to switch. Try rescanning.`, false);
        return false;
      }
      setInstallingFromServer(row.key);
      try {
        const result = await window.modManagerAPI.toggleMod(local);
        if (!options.quiet || !result.success) {
          pushToast(
            result.success ? `${local.name} is now ${local.enabled ? "off" : "on"}, matching the server.` : tMsg(result.message),
            result.success
          );
        }
        return result.success;
      } finally {
        setInstallingFromServer(null);
      }
    }

    if (row.installable === false) {
      if (!options.quiet) pushToast(row.notInstallableReason ?? `"${row.name}" cannot be installed automatically.`, false);
      return false;
    }

    /*
     * An addon is not a mod and cannot be fetched like one. It has no page of its own in the
     * catalogue, no folder of its own once installed, and is identified by an addon id against
     * its parent — so it goes through the same handler the addon panel uses. Searching for its
     * NAME would land on the parent mod and reinstall that instead, which would wipe out the
     * very patch this row is trying to add.
     */
    /*
     * Straight from the server, when that is available and the user has not turned it off.
     *
     * Preferred because it answers the question actually being asked. The catalogue can only
     * offer "the newest build", or "the newest built for your SPT"; the server has the exact
     * bytes it is running, which is what matching it means. It also covers mods the catalogue
     * cannot help with at all — a private build, one delisted since, or one the host installed
     * by hand.
     *
     * Addons are excluded: they have no folder of their own to pull, living inside their
     * parent, so there is nothing for the file routes to serve.
     *
     * A row the catalogue must not be searched for — a plugin with no catalogue id, a prepatcher —
     * is pulled whatever the Source toggle says: the server is the only correct place to get it,
     * and for a mod the catalogue has dropped (ShowMeTheMoney) it is the only place at all.
     */
    const serverOnly = row.catalogueLookup === false;
    if (
      (preferServerSource || serverOnly) &&
      serverSync?.companionPresent &&
      row.side !== "addon" &&
      row.serverModId &&
      row.pullable !== false
    ) {
      setInstallingFromServer(row.key);
      try {
        const result = await window.modManagerAPI.installModFromServer({
          modId: row.serverModId,
          half: row.side === "client" ? "client" : row.side === "patcher" ? "patchers" : "server",
          version: row.serverVersion
        });
        if (result.success) {
          if (!options.quiet) pushToast(tMsg(result.message), true);
          // Never quiet, and never green: a prepatcher that did not come with its plugin is how a
          // client crashes at raid start, and Match server would otherwise report success over it.
          if (result.warning) pushToast(tMsg(result.warning), false);
          return true;
        }
        // Nothing to fall back TO. Searching the catalogue by a file name is the lookup that
        // installs the wrong mod over a working one, so the server's own reason is the answer.
        if (serverOnly) {
          pushToast(tMsg(result.message), false);
          return false;
        }
        /*
         * Falls through to the catalogue rather than stopping. A server that cannot serve this
         * particular mod is an ordinary state — the companion may be older, or the mod may sit
         * somewhere its file routes do not reach — and the catalogue is still a route to it.
         *
         * Announced even during a bulk run, where every other per-mod message is suppressed.
         * `quiet` exists to stop N success toasts becoming noise, but this one is not progress:
         * it says the files came from somewhere OTHER than the source the toggle names, and a
         * silent change of provenance is precisely what nobody should have to discover later
         * from the version ledger.
         */
        pushToast(`${tMsg(result.message)} Falling back to the catalogue for "${row.name}".`, false);
      } finally {
        setInstallingFromServer(null);
      }
    }

    if (row.side === "addon") {
      setInstallingFromServer(row.key);
      try {
        /*
         * The SERVER first, exactly as a mod row does it. Those are the bytes that machine
         * actually runs — no catalogue lookup chose them — and it is the ONLY route for a patch
         * that was never published on the catalogue, which most compatibility patches are not.
         */
        const pulled = await window.modManagerAPI.installAddonFromServer({
          name: row.serverName ?? row.name,
          parentName: row.parentName ?? ""
        });
        if (pulled.success) {
          if (!options.quiet) pushToast(tMsg(pulled.message), true);
          return true;
        }
        if (row.forgeAddonId === undefined) {
          // Nothing to fall back TO, so the server's own reason is the answer. It names the thing
          // to fix rather than restating that this failed.
          if (!options.quiet) pushToast(tMsg(pulled.message), false);
          return false;
        }
        /*
         * Announced, never silent. Falling back means the files came from somewhere OTHER than
         * the machine being matched, and a quiet change of provenance is precisely what nobody
         * should have to discover later from the version ledger.
         */
        pushToast(`${tMsg(pulled.message)} Falling back to the catalogue for "${row.name}".`, false);
        const result = await window.modManagerAPI.installForgeAddon(`server-addon-${row.forgeAddonId}`, row.forgeAddonId);
        if (!options.quiet || !result.success) pushToast(tMsg(result.message), result.success);
        return result.success;
      } finally {
        setInstallingFromServer(null);
      }
    }

    // Reached only when the server could not be asked (no companion, or pulling is switched off
    // for a row it cannot send). A row that must not be looked up stops here, with its reason.
    if (row.catalogueLookup === false) {
      if (!options.quiet) {
        pushToast(row.notInstallableReason ?? `"${row.name}" can only be copied from the server, and the server cannot send it.`, false);
      }
      return false;
    }

    // The name to search the catalogue with. For a client plugin the row's `name` is a BepInEx
    // file name, so the DECLARED name the companion read out of the assembly is preferred — it is
    // what the author published under. The GUID passed alongside makes the match exact anyway;
    // the name only matters when there is none.
    const lookupName = row.side === "client" ? row.name : row.serverName ?? row.name;
    setInstallingFromServer(row.key);
    try {
      // The version the SERVER runs, and the SPT it runs on. Without these the lookup falls to
      // the newest release in the catalogue — which for a button called "Match server" is the
      // one answer that is certainly wrong, and is how a sync arrives with builds that will not
      // load. Same fault the preset sync had.
      const found = await window.modManagerAPI.findForgeDownloadsForNames(
        [{ name: lookupName, guid: row.guid, wantVersion: row.serverVersion }],
        serverSync?.sptVersion
      );
      const hit = found[lookupName];
      if (!hit) {
        pushToast(
          `Couldn't find "${lookupName}" in the catalogue.` +
            (row.url ? " It does list a source repository — open it from the row." : ""),
          false
        );
        return false;
      }
      // The other half of a mod whose archive this run already installed: nothing to fetch.
      if (options.downloaded?.has(hit.downloadLink)) return true;
      const queueId = pushQueueItem(hit.forgeName ?? lookupName);
      markQueueActive(queueId);
      const result = await installArchiveWithConfirmFlow(
        window.modManagerAPI.installForgeMod(queueId, hit.downloadLink, hit.forgeName ?? lookupName, {
          name: hit.forgeName,
          version: hit.version,
          guid: hit.guid
        })
      );
      markQueueDone(queueId, result.success, tMsg(result.message));
      if (!options.quiet || !result.success) pushToast(tMsg(result.message), result.success);
      if (result.success) options.downloaded?.add(hit.downloadLink);
      return result.success;
    } finally {
      setInstallingFromServer(null);
    }
  }

  async function handleInstallFromServer(row: ServerSyncRow) {
    const ok = await installOneFromServer(row);
    if (ok) {
      await refreshMods();
      await refreshMulti();
    }
  }

  /**
   * Installs or updates every mod the server has that this install does not, in one go.
   *
   * Only `missing-locally` and `outdated-locally` are acted on. The other issue kinds are
   * deliberately left alone: `newer-locally` means you are AHEAD of the server and matching
   * it would be a downgrade; `not-on-server` is a local extra the server never had, so there
   * is nothing to fetch; `unknown-local-version` means the comparison could not be made, and
   * acting on a comparison that failed is how you overwrite something that was fine.
   *
   * Sequential, like every other bulk action here: each one downloads, extracts and writes
   * the shared registry and version-ledger files, so running them at once would race on
   * those and make a failure impossible to attribute.
   */
  async function handleSyncAllFromServer() {
    // Everything the server has that this install does not match — including mods that are
    // merely switched the wrong way, which are a toggle rather than a download.
    const rows = (serverSync?.rows ?? []).filter(
      (r) =>
        // A prepatcher only when the server can actually send it. With an older companion every
        // one would fail in turn and bury the summary under the same message.
        (r.side !== "patcher" || r.installable !== false) &&
        (r.issue === "missing-locally" ||
          r.issue === "outdated-locally" ||
          r.issue === "disabled-locally" ||
          r.issue === "enabled-locally")
    );
    if (rows.length === 0) {
      pushToast("Nothing to take from the server — every mod it has is already here.", true);
      return;
    }
    if (
      !window.confirm(
        `Install or update ${rows.length} mod(s) to match the server?\n\n` +
          `Each is installed the same way the per-mod button does it — copied from the server where it can be, otherwise looked up in the catalogue. ` +
          `Mods you have that the server does not, and mods where you are already newer, are left alone.`
      )
    )
      return;

    setSyncingAllFromServer(true);
    let done = 0;
    // One download per catalogue archive for the whole run, however many rows it satisfies.
    const downloaded = new Set<string>();
    try {
      for (const row of rows) {
        const ok = await installOneFromServer(row, { quiet: true, downloaded });
        if (ok) done++;
      }
      await refreshMods();
      await refreshMulti();
    } finally {
      setSyncingAllFromServer(false);
    }
    pushToast(`${done} of ${rows.length} mod(s) taken from the server.`, done === rows.length);
    // The prepatchers the server runs and this install lacks, which this run could NOT take. Left
    // out of the run above so each one does not fail in turn — but said, because "N of N taken"
    // with a prepatcher still missing is exactly the success that hid the headless crash.
    const leftBehind = (serverSync?.rows ?? []).filter(
      (r) => r.side === "patcher" && r.installable === false && (r.issue === "missing-locally" || r.issue === "outdated-locally")
    );
    if (leftBehind.length) {
      pushToast(
        `${leftBehind.length} prepatcher(s) on the server were not taken: ${leftBehind.map((r) => r.name).join(", ")}. ` +
          (leftBehind[0].notInstallableReason ?? ""),
        false
      );
    }
  }

  async function handleSyncMod(mod: ModInfo) {
    setSyncing(true);
    try {
      const result = await window.modManagerAPI.syncModToHeadless(mod);
      pushToast(tMsg(result.message), result.success);
      await refreshHeadless();
    } finally {
      setSyncing(false);
    }
  }

  async function handleRemoveFromHeadless(mod: ModInfo) {
    if (!window.confirm(`Remove "${mod.name}" from the headless client? The main install is untouched.`)) return;
    const result = await window.modManagerAPI.removeModFromHeadless(mod);
    pushToast(tMsg(result.message), result.success);
    await refreshHeadless();
  }

  // Bulk sync is confirmed first because it overwrites whatever is on the headless side —
  // that overwrite IS the drift repair, but it should not be a surprise.
  async function handleSyncAll() {
    const pending = headlessData?.parity?.counts;
    const plugins = (pending?.missingOnHeadless ?? 0) + (pending?.versionDrift ?? 0);
    // Prepatchers count on their own. When every plugin matches, a missing prepatcher is the
    // ONLY thing out of step — and returning early here is how a sync would never reach it.
    const patchers = headlessData?.parity?.patchers?.counts.toSync ?? 0;
    const total = plugins + patchers;
    if (total === 0) {
      pushToast("Nothing to sync — the headless client already matches.", true);
      return;
    }
    const what = [plugins ? `${plugins} plugin(s)` : "", patchers ? `${patchers} prepatcher(s)` : ""].filter(Boolean).join(" and ");
    if (
      !window.confirm(
        `Copy ${what} from the main install to the headless client?\n\n` +
          "Anything already there with the same name is replaced. Only mods that must match are copied — " +
          "display-only and stash-only plugins are left alone."
      )
    ) {
      return;
    }
    setSyncing(true);
    try {
      const result = await window.modManagerAPI.syncAllToHeadless();
      pushToast(tMsg(result.message), result.success);
      await refreshHeadless();
    } finally {
      setSyncing(false);
    }
  }

  async function handleInstanceOpenFolder(mod: ModInfo, target: InstanceId) {
    const result = await window.modManagerAPI.openModFolder(mod, target);
    if (!result.success) pushToast(tMsg(result.message), false);
  }

  // Closes the open actions menu when clicking outside it.
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as HTMLElement;
      if (!target.closest(".action-menu-wrapper")) setOpenMenuKey(null);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const summary = useMemo(() => {
    const server = mods.filter((m) => m.type === "server").length;
    const client = mods.filter((m) => m.type === "client").length;
    const active = mods.filter((m) => m.enabled).length;
    const disabled = mods.length - active;
    return { total: mods.length, server, client, active, disabled };
  }, [mods]);

  // Extracted from the single-instance list so the multi-instance panes filter and sort by
  // exactly the same rules. Searching for "SAIN" has to mean the same thing in every pane;
  // two implementations would drift and the divergence would look like a scanning bug.
  const applyFilterSort = useCallback((source: ModInfo[]) => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = source.filter((m) => {
      // The companion is not a mod and never appears in a mod list. It has its own box in the
      // header, which is where it is installed, reported and removed. Filtered HERE because both
      // the single view and the instance panes read through this one function, so there is one
      // rule rather than a copy per list that can drift.
      if (isCompanionMod(m)) return false;
      if (q && !m.name.toLowerCase().includes(q)) return false;
      if (typeFilter !== "all" && m.type !== typeFilter) return false;
      if (statusFilter === "enabled" && !m.enabled) return false;
      if (statusFilter === "disabled" && m.enabled) return false;
      if (originFilter === "manual" && !m.installedManually) return false;
      if (originFilter === "manager" && m.installedManually) return false;
      return true;
    });

    // Natural comparison: "Mod 10" after "Mod 2" (not before, as plain text comparison
    // would give), and case-insensitive — otherwise "Zebra" sorted ahead of "apple".
    const byName = (a: ModInfo, b: ModInfo) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

    // Whatever needs action first: update available > blocked > incompatible >
    // informational only > no known status.
    const forgeRank = (mod: ModInfo) => {
      const status = forgeStatusByName.get(mod.name)?.status;
      return status === "update" ? 0 : status === "blocked" ? 1 : status === "incompatible" ? 2 : status === "info" ? 3 : 4;
    };

    const sorted = [...filtered].sort((a, b) => {
      // Mods with no install date (those installed outside the app) have nowhere to sit in
      // a chronological order — they always go to the end, in both directions, rather than
      // pretending to be the "oldest".
      if (sortField === "installedAt") {
        const da = a.installedAt ?? "";
        const db = b.installedAt ?? "";
        if (!da !== !db) return da ? -1 : 1;
        if (!da && !db) return byName(a, b);
      }

      let cmp = 0;
      switch (sortField) {
        case "name":
          cmp = byName(a, b);
          break;
        case "status":
          cmp = Number(b.enabled) - Number(a.enabled) || byName(a, b);
          break;
        case "origin":
          cmp = Number(a.installedManually) - Number(b.installedManually) || byName(a, b);
          break;
        case "installedAt":
          cmp = (a.installedAt ?? "").localeCompare(b.installedAt ?? "") || byName(a, b);
          break;
        case "forge":
          cmp = forgeRank(a) - forgeRank(b) || byName(a, b);
          break;
      }
      return sortDirection === "asc" ? cmp : -cmp;
    });

    return sorted;
  }, [searchQuery, typeFilter, statusFilter, originFilter, sortField, sortDirection, forgeStatusByName]);

  const filteredMods = useMemo(() => applyFilterSort(mods), [applyFilterSort, mods]);

  const filtersActive = searchQuery.trim() !== "" || typeFilter !== "all" || statusFilter !== "all" || originFilter !== "all";

  function clearFilters() {
    setSearchQuery("");
    setTypeFilter("all");
    setStatusFilter("all");
    setOriginFilter("all");
  }

  useEffect(() => {
    (async () => {
      const instance = await window.modManagerAPI.getSptPath();
      setSptPath(instance?.path ?? null);
      setServerRoot(instance?.serverRoot ?? null);
      setIsSplitInstance(instance?.split ?? false);
      if (instance?.path) {
        refreshMods();
        setSptVersion(await window.modManagerAPI.getSptVersion());
        // The instance's own version is the default and the thing everything downstream is
        // answered against, so it is adopted on selection rather than left for the user to
        // set. An override is still honoured, but it is now visible AS an override.
        const semver = await window.modManagerAPI.getSptSemver();
        const override = await window.modManagerAPI.getSptVersionOverride();
        setDetectedSptVersion(semver || "");
        // The instance's own version unless the user deliberately chose otherwise. Nothing is
        // written back for the ordinary case: an adopted value stored as though it were a choice
        // is indistinguishable from one later, and would keep answering for the version this
        // install used to be after SPT is upgraded underneath it.
        setSptVersionInput(versionOnOpen({ detected: semver || "", stored: override || "" }));

        window.modManagerAPI.getForgeSptVersions().then(setForgeSptVersions);

        const cache = await window.modManagerAPI.getForgeCache();
        if (cache.statusCache) {
          const restored = new Map(cache.statusCache.map((entry) => [entry.name, { status: entry.status, version: entry.version }]));
          setForgeStatusByName(restored);
        }
        setForgeCheckedAt(cache.checkedAt);
      }
    })();
  }, [refreshMods]);

  async function handleSelectFolder() {
    const result = await window.modManagerAPI.selectSptFolder();
    if (result.success && result.path) {
      setSptPath(result.path);
      setServerRoot(result.serverRoot ?? result.path);
      setIsSplitInstance(result.split ?? false);
      pushToast(tMsg(result.message) || t("toast.instanceConfigured"), true);
      refreshMods();
      setSptVersion(await window.modManagerAPI.getSptVersion());
      /*
       * A DIFFERENT install: adopt its version, and overwrite whatever was stored.
       *
       * An override belongs to the instance it was set for. Carrying it across meant picking a
       * 4.1 folder while everything downstream kept answering for the 4.0 install you left —
       * silently, since the dropdown showed the old number as though it had been detected. Worse,
       * `detectedSptVersion` was never updated here, so the "overridden" marker and the warning
       * were both comparing against an install that is no longer open.
       */
      const semver = await window.modManagerAPI.getSptSemver();
      setDetectedSptVersion(semver || "");
      const stored = (await window.modManagerAPI.getSptVersionOverride()) || "";
      const moved = onInstanceChanged(semver || "", stored);
      setSptVersionInput(moved.value);
      window.modManagerAPI.setSptVersionOverride(moved.store);
      // Without this, the SPT version dropdown showed only the placeholder the first time
      // someone selected the folder — it only populated after closing and reopening the
      // app (when the startup effect, which already fetched this, finally ran with a saved
      // sptPath).
      window.modManagerAPI.getForgeSptVersions().then(setForgeSptVersions);
    } else {
      pushToast(tMsg(result.message) || t("toast.folderSelectFailed"), false);
    }
  }

  function handleOpenModHub() {
    window.modManagerAPI.openModHub();
  }

  const confirmResolverRef = useRef<((result: InstallResult) => void) | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{ tmpDir: string; archivePath: string; rootEntries: string[] } | null>(null);

  // The single point every installation passes through. If the backend replies asking for
  // confirmation (unusual file structure), this opens the modal and "pauses" here until
  // the user decides — the caller only ever sees the final result (installed or cancelled).
  async function installArchiveWithConfirmFlow(installCall: Promise<InstallResult>): Promise<InstallResult> {
    const result = await installCall;
    if (!result.needsConfirmation || !result.tmpDir) return result;
    return new Promise<InstallResult>((resolve) => {
      confirmResolverRef.current = resolve;
      setPendingConfirm({ tmpDir: result.tmpDir!, archivePath: result.archivePath ?? "", rootEntries: result.rootEntries ?? [] });
    });
  }

  async function handleConfirmProceed() {
    if (!pendingConfirm) return;
    const { tmpDir, archivePath } = pendingConfirm;
    setPendingConfirm(null);
    const result = await window.modManagerAPI.confirmUnrecognizedInstall(tmpDir, archivePath);
    confirmResolverRef.current?.(result);
    confirmResolverRef.current = null;
  }

  async function handleConfirmAbort() {
    if (!pendingConfirm) return;
    const { tmpDir } = pendingConfirm;
    setPendingConfirm(null);
    const result = await window.modManagerAPI.abortUnrecognizedInstall(tmpDir);
    confirmResolverRef.current?.({ success: false, message: result.message });
    confirmResolverRef.current = null;
  }

  async function handleInstall() {
    setLoading(true);
    const previousKeys = new Set(mods.map(selectionKey));
    const result = await installArchiveWithConfirmFlow(window.modManagerAPI.installMod());
    pushToast(tMsg(result.message), result.success);
    setLoading(false);
    if (result.success) {
      const updated = await refreshMods();
      checkForgeForNewMods(previousKeys, updated);
    }
  }

  function handleDragEnter(e: DragEvent) {
    e.preventDefault();
    if (e.dataTransfer.types.includes("Files")) {
      setDragCounter((c) => c + 1);
      setIsDraggingFile(true);
    }
  }

  function handleDragOver(e: DragEvent) {
    e.preventDefault();
  }

  function handleDragLeave(e: DragEvent) {
    e.preventDefault();
    setDragCounter((c) => {
      const next = c - 1;
      if (next <= 0) setIsDraggingFile(false);
      return Math.max(next, 0);
    });
  }

  async function handleDrop(e: DragEvent) {
    e.preventDefault();
    setIsDraggingFile(false);
    setDragCounter(0);

    const files = Array.from(e.dataTransfer.files);
    const archives = files.filter((f) => /\.(zip|7z|rar)$/i.test(f.name));

    if (archives.length === 0) {
      pushToast(t("toast.dropInvalidFile"), false);
      return;
    }

    setLoading(true);
    const previousKeys = new Set(mods.map(selectionKey));
    let successCount = 0;
    // Pre-populates the queue with every file at once, so what is coming next is visible
    // immediately — without this, a batch of several files processed silently, one at a time.
    const queueIds = archives.map((file) => pushQueueItem(file.name));
    for (let i = 0; i < archives.length; i++) {
      const file = archives[i];
      const queueId = queueIds[i];
      // @ts-expect-error Electron injects `.path` onto the native File object, outside the standard DOM typings
      const filePath: string | undefined = file.path;
      if (!filePath) {
        markQueueDone(queueId, false, t("queue.noFilePath"));
        continue;
      }
      markQueueActive(queueId);
      const result = await installArchiveWithConfirmFlow(window.modManagerAPI.installModFromPath(filePath));
      if (result.success) successCount++;
      markQueueDone(queueId, result.success, tMsg(result.message));
      pushToast(tMsg(result.message), result.success);
    }
    setLoading(false);
    if (successCount > 0) {
      const updated = await refreshMods();
      checkForgeForNewMods(previousKeys, updated);
    }
  }

  async function handleToggle(mod: ModInfo) {
    setMutating(true);
    const result = await window.modManagerAPI.toggleMod(mod);
    pushToast(tMsg(result.message), result.success);
    if (result.success) {
      // Local update (no full disk re-scan) — much faster with many mods.
      //
      // Includes the OTHER PARTS of the same package: the backend toggles them together,
      // and without this the list kept showing the other half in its old state — which
      // looked like the cascade had not worked.
      setMods((prev) =>
        prev.map((m) => {
          const isSame = m.id === mod.id && m.type === mod.type;
          const isSamePackage = !!mod.packageId && m.packageId === mod.packageId;
          return isSame || isSamePackage ? { ...m, enabled: !mod.enabled } : m;
        })
      );
    }
    setMutating(false);
  }

  async function handleUninstall(mod: ModInfo) {
    const confirmed = window.confirm(t("toast.confirmRemove", { name: mod.name }));
    if (!confirmed) return;
    setMutating(true);
    const result = await window.modManagerAPI.uninstallMod(mod);
    pushToast(tMsg(result.message), result.success);
    if (result.success) {
      const key = selectionKey(mod);
      setMods((prev) => prev.filter((m) => selectionKey(m) !== key));
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
    setMutating(false);
  }

  async function handleOpenFolder(mod: ModInfo) {
    const result = await window.modManagerAPI.openModFolder(mod);
    if (!result.success) pushToast(tMsg(result.message), false);
  }

  async function handleReinstall() {
    pushToast(t("toast.selectUpdatedFile"), true);
    await handleInstall();
  }

  async function handleExportList() {
    const result = await window.modManagerAPI.exportModList();
    pushToast(tMsg(result.message), result.success);
  }

  async function handleImportList() {
    const result = await window.modManagerAPI.importModList();
    pushToast(tMsg(result.message), result.success);
    if (!result.success || !result.comparison) return;
    setCompareResult(result.comparison);

    const { missing, extra } = result.comparison;

    if (missing.length > 0) {
      const wantsDownload = window.confirm(t("restore.confirmDownload", { count: missing.length }));
      if (wantsDownload) {
        const previousKeys = new Set(mods.map(selectionKey));

        // The exported list stores folder names, and names can repeat between a server mod
        // and a client mod (e.g. "Wedge" on both sides). Without removing duplicates, the
        // same mod was downloaded twice.
        const targets = [...new Set(missing)];

        // Phase 1: one batched lookup for everything, with a single summary card. Filling
        // the queue with an item per mod seemed informative, but with 118 mods it pushed
        // the progress line itself out of the panel's visible area.
        setLookupInProgress(true);
        const guidByName = result.guidByName ?? {};
        const found = await window.modManagerAPI.findForgeDownloadsForNames(
          targets.map((name) => ({ name, guid: guidByName[name] }))
        );
        setLookupInProgress(false);
        setForgeProgress(null);

        // Phase 2: install only what was found, one at a time, with a visible count.
        const installable = targets.filter((name) => found[name]);
        const notFound = targets.filter((name) => !found[name]);
        let installedCount = 0;
        const failed: string[] = [];
        // Removing duplicate NAMES (above) is not enough: a mod's server folder and client DLL
        // have different names and come from the same archive, which installs both. Installed
        // once per run, and the other name counts as installed with it.
        const downloaded = new Set<string>();

        for (let i = 0; i < installable.length; i++) {
          const name = installable[i];
          const lookup = found[name]!;
          setInstallProgress({ done: i + 1, total: installable.length });
          if (downloaded.has(lookup.downloadLink)) {
            installedCount++;
            continue;
          }
          const queueId = pushQueueItem(lookup.forgeName ?? name);
          markQueueActive(queueId);
          const installResult = await installArchiveWithConfirmFlow(
            window.modManagerAPI.installForgeMod(queueId, lookup.downloadLink, lookup.forgeName ?? name, {
              name: lookup.forgeName,
              version: lookup.version,
              // Records the Forge identifier: from here on this mod is recognised by exact
              // ID, with no dependence on name matching.
              guid: lookup.guid
            })
          );
          markQueueDone(queueId, installResult.success, tMsg(installResult.message));
          if (installResult.success) {
            installedCount++;
            downloaded.add(lookup.downloadLink);
          } else failed.push(name);
        }
        setInstallProgress(null);

        const problems = [...notFound, ...failed];
        pushToast(
          problems.length === 0
            ? t("restore.allInstalled", { count: installedCount })
            : t("restore.partialInstalled", {
                installed: installedCount,
                // On a large list, dumping 100+ names into a toast helps nobody.
                notFound:
                  problems.slice(0, 5).join(", ") +
                  (problems.length > 5 ? t("restore.andMore", { count: problems.length - 5 }) : "")
              }),
          problems.length === 0
        );
        if (installedCount > 0) {
          const updated = await refreshMods();
          checkForgeForNewMods(previousKeys, updated);
        }
      }
    }

    if (extra.length > 0) {
      const wantsDisable = window.confirm(t("restore.confirmDisable", { count: extra.length }));
      if (wantsDisable) {
        const targets = mods.filter((m) => extra.includes(m.originalName) && m.enabled);
        let disabledCount = 0;
        for (const mod of targets) {
          const toggleResult = await window.modManagerAPI.toggleMod(mod);
          if (toggleResult.success) disabledCount++;
        }
        pushToast(t("restore.disabledCount", { count: disabledCount }), true);
        if (disabledCount > 0) refreshMods();
      }
    }
  }

  async function handleDetectConflicts() {
    setCheckingConflicts(true);
    const report = await window.modManagerAPI.detectConflicts();
    setConflictReport(report);
    setCheckingConflicts(false);
    const total = report.clientFileConflicts.length + report.duplicateServerNames.length;
    pushToast(total === 0 ? t("toast.noConflictsFound") : t("toast.conflictsFound", { count: total }), total === 0);
  }

  function persistForgeStatus(map: Map<string, { status: "update" | "blocked" | "incompatible" | "info"; version?: string }>) {
    const asArray: ForgeStatusCacheEntry[] = Array.from(map.entries()).map(([name, v]) => ({ name, ...v }));
    window.modManagerAPI.setForgeCache(asArray);
    setForgeCheckedAt(new Date().toISOString());
  }

  async function handleCheckForgeUpdates() {
    if (!sptVersionInput.trim()) {
      pushToast(t("toast.enterSptVersion"), false);
      return;
    }
    setCheckingForgeUpdates(true);
    setForgeError(null);
    // Addons are deliberately NOT asked about here. An addon is judged against its PARENT's
    // version, not the SPT version, and it lives in the addon catalogue rather than the mod one —
    // so looking one up as a mod either finds nothing or, worse, matches something else with a
    // similar name. ORBIT's Fika addon installs its own folder (Orbit.Fika), which made it
    // indistinguishable from a mod here. Addon updates come from checkAddonUpdates instead.
    // The companion is left out too: it ships with this app, so the catalogue never has it, and
    // asking only produced "Not found in the catalogue: SptarkyCompanion" on every check.
    const payload = mods.filter((m) => !m.addonOf && !isCompanionMod(m)).map((m) => ({
      name: m.name,
      originalName: m.originalName,
      version: m.version,
      guid: m.guid,
      // Carried through so the backend can inherit a match across parts of one package.
      // Dropping these leaves every mod in a group of one and quietly disables that.
      packageId: m.packageId,
      packageInferred: m.packageInferred
    }));
    const response = await window.modManagerAPI.checkForgeUpdates(payload, sptVersionInput.trim());
    setCheckingForgeUpdates(false);
    setForgeProgress(null);
    if (!response.success || !response.result) {
      const message = tMsg(response.message) || t("toast.forgeUpdateCheckFailed");
      setForgeError(message);
      pushToast(message, false);
      return;
    }
    setForgeResult(response.result);
    // Refreshed as part of the SAME sweep, so the addon rows below are answering about the
    // install as it is now rather than as it was when the panel was last opened.
    await refreshAddonSuggestions();
    // A fresh check supersedes anything settled against the previous one.
    setUpdatedMods(new Map());

    const statusMap = new Map<string, { status: "update" | "blocked" | "incompatible" | "info"; version?: string }>();
    for (const u of response.result.updates) {
      statusMap.set(u.name, { status: "update", version: u.recommendedVersion });
    }
    for (const b of response.result.blocked) {
      if (!statusMap.has(b.name)) statusMap.set(b.name, { status: "blocked", version: b.recommendedVersion });
    }
    for (const i of response.result.incompatible) {
      if (!statusMap.has(i.name)) statusMap.set(i.name, { status: "incompatible" });
    }
    for (const info of response.result.infoOnly) {
      if (!statusMap.has(info.name)) statusMap.set(info.name, { status: "info", version: info.recommendedVersion });
    }
    setForgeStatusByName(statusMap);
    persistForgeStatus(statusMap);

    const total = response.result.updates.length;
    pushToast(total === 0 ? t("toast.forgeAllUpToDate") : t("toast.forgeUpdatesAvailable", { count: total }), true);
  }

  // Runs the Forge check only for mods that just arrived (by diffing the list before and
  // after installation), without re-querying the ones already verified. Silently does
  // nothing if no SPT version has been supplied yet (there is no way to check without it).
  async function checkForgeForNewMods(previousKeys: Set<string>, updatedMods: ModInfo[]) {
    if (!sptVersionInput.trim()) return;
    const newMods = updatedMods.filter((m) => !previousKeys.has(selectionKey(m)));
    if (newMods.length === 0) return;

    // Same exclusions as above: an addon, or the companion, is not a mod the catalogue can answer about.
    const payload = newMods.filter((m) => !m.addonOf && !isCompanionMod(m)).map((m) => ({
      name: m.name,
      originalName: m.originalName,
      version: m.version,
      guid: m.guid,
      // Carried through so the backend can inherit a match across parts of one package.
      // Dropping these leaves every mod in a group of one and quietly disables that.
      packageId: m.packageId,
      packageInferred: m.packageInferred
    }));
    const response = await window.modManagerAPI.checkForgeUpdates(payload, sptVersionInput.trim());
    if (!response.success || !response.result) return;

    const next = new Map(forgeStatusByName);
    for (const u of response.result.updates) next.set(u.name, { status: "update", version: u.recommendedVersion });
    for (const b of response.result.blocked) {
      if (!next.has(b.name)) next.set(b.name, { status: "blocked", version: b.recommendedVersion });
    }
    for (const i of response.result.incompatible) {
      if (!next.has(i.name)) next.set(i.name, { status: "incompatible" });
    }
    for (const info of response.result.infoOnly) {
      if (!next.has(info.name)) next.set(info.name, { status: "info", version: info.recommendedVersion });
    }
    setForgeStatusByName(next);
    persistForgeStatus(next);
  }

  /**
   * The SPT version the browse results are being narrowed to, or undefined for "any".
   *
   * Derived rather than read at call time so it can be a dependency: the filters re-run the
   * search on their own, and they need a value that changes exactly when the filtering does.
   * Unticking the box or clearing the version both collapse to undefined.
   */
  const browseSptConstraint =
    browseOnlyCompatible && sptVersionInput.trim() ? sptVersionInput.trim() : undefined;

  /**
   * Guards against an out-of-order response.
   *
   * The filters now fire a search on every change, so two can easily be in flight at once —
   * tick the box, change the category. Without this the SLOWER request wins whenever it
   * happens to land second, leaving the list showing results for filters that are no longer
   * selected, with no error and nothing to click to correct it.
   */
  const browseRequestSeq = useRef(0);

  const runForgeSearch = useCallback(
    async (page: number) => {
      const seq = ++browseRequestSeq.current;
      setBrowseLoading(true);
      setBrowseError(null);
      const response = await window.modManagerAPI.searchForgeMods({
        query: browseQuery.trim() || undefined,
        categorySlug: browseCategory || undefined,
        sptVersionConstraint: browseSptConstraint,
        sort: browseSort,
        page
      });
      // Superseded while this was in flight — drop it, including its loading state, which
      // the newer request now owns.
      if (seq !== browseRequestSeq.current) return;
      setBrowseLoading(false);
      if (!response.success || !response.result) {
        setBrowseError(tMsg(response.message) || t("toast.forgeSearchFailed"));
        return;
      }
      setBrowseResults(response.result.mods);
      setBrowsePage(response.result.page);
      setBrowseLastPage(response.result.lastPage);
    },
    [browseQuery, browseCategory, browseSptConstraint, browseSort, lang]
  );

  /**
   * The filter controls apply on change; the text box does not.
   *
   * A checkbox and a dropdown read as "this is the state of the list", so leaving them
   * pending until Search is pressed shows results that contradict the controls above them.
   * Typing is different — a request per keystroke, and the query is not final until you say
   * so — which is why the text box keeps Enter and the button.
   *
   * This also covers opening the panel: browseOpen flips true and the same effect runs the
   * first search, so there is no separate call to keep in step with this one.
   */
  useEffect(() => {
    if (!browseOpen) return;
    runForgeSearch(1);
    // Deliberately NOT depending on runForgeSearch itself: it is rebuilt whenever the query
    // text changes, which would turn every keystroke into a search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseOpen, browseCategory, browseSptConstraint, browseSort]);

  function handleOpenBrowse() {
    setBrowseOpen(true);
    if (browseCategories.length === 0) {
      window.modManagerAPI.getForgeCategories().then(setBrowseCategories);
    }
  }

  function handleSelectVersion(modId: number, versionId: number) {
    setSelectedVersionByModId((prev) => new Map(prev).set(modId, versionId));
  }

  const [updatingModName, setUpdatingModName] = useState<string | null>(null);
  /**
   * Mods updated since this check ran, name -> the version now installed.
   *
   * The check result is a SNAPSHOT taken before any of it was acted on, so a row that has
   * just been updated still reads "0.2.2 -> 0.2.3" with a live Update button next to it.
   * That is not merely untidy: it invites updating the same mod twice, and re-offers
   * "Already have it" for a version you now genuinely have. Re-running the whole check after
   * every install would cost a network round trip per mod and reorder the list under the
   * user's cursor, so the row is settled locally instead.
   */
  const [updatedMods, setUpdatedMods] = useState<Map<string, string>>(new Map());
  const [updatingAll, setUpdatingAll] = useState(false);

  /**
   * "I already have this." Some authors ship a new build without bumping the version
   * recorded inside the files, so Forge reports a version the installed copy already is.
   * Nothing local can tell the difference — only the user knows — so this records their
   * answer and stops offering that specific version.
   */
  async function dismissUpdate(originalName: string, version: string, displayName: string) {
    const res = await window.modManagerAPI.dismissForgeUpdate(originalName, version);
    pushToast(tMsg(res.message) || t("forge.dismissed", { name: displayName, version }), res.success);
    if (res.success) {
      setForgeResult((prev) =>
        prev ? { ...prev, updates: prev.updates.filter((u) => u.originalName !== originalName) } : prev
      );
      // The row also carries an "update available" marker in the mod list; clear it so the
      // list agrees with the panel.
      setForgeStatusByName((prev) => {
        const next = new Map(prev);
        next.delete(displayName);
        return next;
      });
    }
  }

  /**
   * "It works on this SPT." Authors pin narrowly — UnityToolkit 2.0.2 declares exactly 4.1.5 —
   * so a mod that plainly runs, and that mods built for this SPT require, is reported as
   * incompatible with no build to offer. Only the person running it knows better.
   *
   * Asked with a plain confirm rather than one click, because this silences a warning: it should
   * be a decision, made knowing it lapses when the build or the SPT version changes.
   */
  async function acceptOnSpt(item: ForgeUpdateItem, spt: string) {
    if (!item.originalName || !item.currentVersion) return;
    const ok = window.confirm(
      t("forge.acceptConfirm", { name: item.name, version: item.currentVersion, spt })
    );
    if (!ok) return;
    const res = await window.modManagerAPI.acceptSptIncompatibility(item.originalName, item.currentVersion, spt);
    pushToast(tMsg(res.message), res.success);
    if (!res.success) return;
    setForgeResult((prev) =>
      prev
        ? {
            ...prev,
            incompatible: prev.incompatible.filter((i) => i.originalName !== item.originalName),
            acceptedOnSpt: [...(prev.acceptedOnSpt ?? []), item],
            // A lower-numbered "current build" is no news about a build you have accepted.
            infoOnly: prev.infoOnly.filter(
              (i) => !(i.reason === "catalogue_version_lower" && i.name === item.name)
            )
          }
        : prev
    );
    setForgeStatusByName((prev) => {
      const next = new Map(prev);
      if (next.get(item.name)?.status === "incompatible") next.delete(item.name);
      persistForgeStatus(next);
      return next;
    });
  }

  async function unacceptOnSpt(item: ForgeUpdateItem) {
    if (!item.originalName) return;
    const res = await window.modManagerAPI.unacceptSptIncompatibility(item.originalName);
    pushToast(tMsg(res.message), res.success);
    if (!res.success) return;
    setForgeResult((prev) =>
      prev
        ? {
            ...prev,
            acceptedOnSpt: (prev.acceptedOnSpt ?? []).filter((i) => i.originalName !== item.originalName),
            incompatible: [...prev.incompatible, item]
          }
        : prev
    );
    setForgeStatusByName((prev) => {
      const next = new Map(prev);
      if (!next.has(item.name)) next.set(item.name, { status: "incompatible" });
      persistForgeStatus(next);
      return next;
    });
  }

  /**
   * Accepts a guessed match. The pin outranks all automatic strategies from here on, so
   * the same guess never has to be re-made or re-confirmed.
   */
  async function confirmForgeMatch(originalName: string, modId: number, label: string) {
    const res = await window.modManagerAPI.setForgeMatch(originalName, modId);
    pushToast(tMsg(res.message) || t("forge.linkSaved", { name: label }), res.success);
    if (res.success) {
      setForgeResult((prev) =>
        prev ? { ...prev, unconfirmed: (prev.unconfirmed ?? []).filter((u) => u.originalName !== originalName) } : prev
      );
    }
  }

  /**
   * Opens the relink dialog. This is a real modal rather than window.prompt() because
   * Electron does not implement prompt() at all — calling it throws
   * "prompt() is and will not be supported." and the button silently does nothing.
   * (window.confirm IS supported, which is why the removal dialogs elsewhere work.)
   */
  function relinkForgeMatch(originalName: string, displayName: string) {
    setRelinkTarget({ originalName, displayName });
    setRelinkInput("");
    setRelinkAddonCandidates([]);
    window.modManagerAPI
      .listAddonLinkCandidates(originalName)
      .then((r) => setRelinkAddonCandidates(r.success ? r.candidates : []))
      .catch(() => setRelinkAddonCandidates([]));
  }

  /**
   * Records the folder as an addon instead of pinning it to a mod.
   *
   * Never goes through setForgeMatch: that pin is the MOD namespace, and addons are numbered
   * separately — addon 123 is not mod 123. Once linked, the folder is an addon of its parent, so
   * it leaves the mod lookup entirely and the row it came from no longer applies.
   */
  async function linkFolderAsAddon(
    originalName: string,
    choice: { forgeAddonId?: number; name?: string; parentName?: string }
  ) {
    setRelinkTarget(null);
    const res = await window.modManagerAPI.linkFolderToAddon(originalName, undefined, choice);
    pushToast(tMsg(res.message), res.success);
    if (res.success) {
      setForgeResult((prev) =>
        prev ? { ...prev, unconfirmed: (prev.unconfirmed ?? []).filter((u) => u.originalName !== originalName) } : prev
      );
      await refreshMods();
      await refreshAddonSuggestions();
    }
  }

  /**
   * Accepts a mod page URL pasted straight from the browser, or a bare numeric id, because
   * a URL is what someone actually has to hand after looking a mod up.
   *
   * Parsing moved to the main process: catalogue pages are addressed by SLUG, so the id a
   * pin is stored against is no longer present in the URL and has to be looked up. Old
   * Forge /mod/<id> links and bare ids still resolve without a request.
   */
  async function submitRelink() {
    if (!relinkTarget) return;
    const trimmed = relinkInput.trim();
    if (!trimmed) return;
    const target = relinkTarget;
    setRelinkTarget(null);
    const resolved = await window.modManagerAPI.resolveModRef(trimmed);
    // An addon page: link it as an addon. Reading it as a mod id would pin an unrelated mod.
    if (resolved.addonId) {
      await linkFolderAsAddon(target.originalName, { forgeAddonId: resolved.addonId });
      return;
    }
    if (!resolved.success || !resolved.modId) {
      pushToast(tMsg(resolved.message) || t("forge.relinkInvalid"), false);
      return;
    }
    await confirmForgeMatch(target.originalName, resolved.modId, String(resolved.modId));
  }

  // Updates without leaving the app: the result's link is a direct download of the
  // recommended version, so it can go through the same installer used by catalogue search —
  // instead of opening a browser and leaving a .zip in Downloads to install by hand.
  //
  // Returns whether it worked, so "Update all" can report a real count rather than assuming.
  async function handleInstallUpdate(
    modName: string,
    downloadLink: string,
    version?: string,
    guid?: string,
    options: { quiet?: boolean } = {}
  ): Promise<boolean> {
    setUpdatingModName(modName);
    const previousKeys = new Set(mods.map(selectionKey));
    const queueId = pushQueueItem(modName);
    markQueueActive(queueId);
    const result = await installArchiveWithConfirmFlow(
      window.modManagerAPI.installForgeMod(queueId, downloadLink, modName, { name: modName, version, guid })
    );
    markQueueDone(queueId, result.success, tMsg(result.message));
    setUpdatingModName(null);
    // Quiet during "Update all", which ends with one summary instead of N toasts. A FAILURE
    // is still announced immediately either way — that is the part worth interrupting for.
    if (!options.quiet || !result.success) pushToast(tMsg(result.message), result.success);
    if (result.success) {
      // Settles this row: version shown, buttons gone. See the note on updatedMods.
      setUpdatedMods((prev) => new Map(prev).set(modName, version ?? ""));
      const updated = await refreshMods();
      checkForgeForNewMods(previousKeys, updated);
    }
    return result.success;
  }

  /** Updates still outstanding: has a download link, and not already done this session. */
  const pendingUpdates = (forgeResult?.updates ?? []).filter((u) => u.downloadLink && !updatedMods.has(u.name));

  /*
   * The addon half of the same sweep.
   *
   * "update" is the ONLY actionable status — a newer build that fits the parent you actually
   * have. "needs-parent-update" is named but never offered: pressing a button there would
   * install an addon built for a mod version that is not installed. The remaining statuses
   * (no-build-for-parent, delisted, detached) are not updates at all and belong in the Addons
   * panel, which explains them properly.
   */
  const addonUpdatesActionable = addonUpdates.filter((u) => u.status === "update" && u.availableVersion);
  const addonUpdatesBlocked = addonUpdates.filter((u) => u.status === "needs-parent-update");

  /**
   * Updates everything outstanding, one at a time.
   *
   * Sequential on purpose. These downloads are large (the mod that prompted this was 1.6 GB),
   * they write into a shared instance and they all touch the same registry and version-ledger
   * files — running them at once would race on those and make a failure impossible to
   * attribute. It also keeps the progress bar meaningful.
   *
   * Re-read from `forgeResult` at the start rather than captured, and a mod that fails does
   * not stop the rest: one bad download should not block the other nine.
   */
  async function handleUpdateAll() {
    const queue = (forgeResult?.updates ?? []).filter((u) => u.downloadLink && !updatedMods.has(u.name));
    if (queue.length === 0) return;
    setUpdatingAll(true);
    let done = 0;
    for (const u of queue) {
      const ok = await handleInstallUpdate(u.name, u.downloadLink!, u.recommendedVersion, u.guid, { quiet: true });
      if (ok) done++;
    }
    setUpdatingAll(false);
    pushToast(t("forge.updateAllDone", { done, total: queue.length }), done === queue.length);
  }

  async function handleInstallFromForge(mod: ForgeCatalogMod) {
    const versionId = selectedVersionByModId.get(mod.id) ?? mod.versions[0]?.id;
    const version = mod.versions.find((v) => v.id === versionId) ?? mod.versions[0];
    if (!version) {
      pushToast(t("browse.noVersionPublished", { name: mod.name }), false);
      return;
    }
    setInstallingModId(mod.id);
    const previousKeys = new Set(mods.map(selectionKey));
    const queueId = pushQueueItem(mod.name);
    markQueueActive(queueId);
    const result = await installArchiveWithConfirmFlow(
      window.modManagerAPI.installForgeMod(queueId, version.link, mod.name, {
        name: mod.name,
        author: mod.author,
        version: version.version,
        guid: mod.guid
      })
    );
    markQueueDone(queueId, result.success, tMsg(result.message));
    setInstallingModId(null);
    pushToast(tMsg(result.message), result.success);
    if (result.success) {
      const updated = await refreshMods();
      checkForgeForNewMods(previousKeys, updated);
      // Asked AFTER the install, so the mod itself counts as present and the answer reflects
      // what is actually on disk rather than what was about to be.
      await reportDependenciesFor(mod.id, version.version, mod.name, mod.guid);
    }
  }

  /**
   * Checks what a just-installed mod needs, and shows the panel only if there is something
   * to do about it.
   *
   * Silent when everything is satisfied: a dialog that says "nothing is wrong" after every
   * install trains people to dismiss it without reading, which is exactly when it matters.
   * A failure to CHECK is still reported, because that is not the same as nothing being
   * wrong — it is not knowing.
   */
  async function reportDependenciesFor(modId: number, version: string, modName: string, guid?: string) {
    const res = await window.modManagerAPI.checkModDependencies(modId, version, guid);
    if (!res.success || !res.check) {
      if (res.message) pushToast(tMsg(res.message), false);
      return;
    }
    const check = res.check;
    if (check.error) {
      pushToast(`Couldn't check what ${modName} needs: ${check.error}`, false);
      return;
    }
    const worth = [...check.missing, ...check.outdated, ...check.unavailable];
    if (worth.length === 0) return;
    setDepPanel({
      title: `${modName} needs something`,
      note:
        check.unavailable.length > 0
          ? "One or more of these has no build for your SPT version, so installing it is not the fix — the mod itself may not be ready for your SPT yet."
          : undefined,
      rows: [{ mod: modName, reports: worth }]
    });
  }

  /** Every installed mod at once. One batched request, so it is cheap enough to be a button. */
  async function handleCheckAllDependencies() {
    setDepBusy(true);
    const res = await window.modManagerAPI.checkAllDependencies();
    setDepBusy(false);
    if (!res.success) {
      pushToast(tMsg(res.message) || "Couldn't check dependencies.", false);
      return;
    }
    const rows = res.rows ?? [];
    setDepPanel({
      title: "Dependency check",
      wrongSpt: res.wrongSpt,
      // The count of mods the catalogue could not answer for is part of the result: an empty
      // list means "nothing found among those checked", not "everything is fine".
      note:
        `${res.checked ?? 0} mod(s) checked, ${res.answered ?? 0} answered by the catalogue` +
        ((res.unknown ?? 0) > 0 ? `, ${res.unknown} with no dependency information.` : "."),
      rows
    });
  }

  /** Installs one dependency, then re-runs the sweep so the panel reflects the new state. */
  async function handleInstallDependency(dep: DependencyReport) {
    if (!dep.downloadLink) return;
    setDepBusy(true);
    const queueId = pushQueueItem(dep.name);
    markQueueActive(queueId);
    const result = await installArchiveWithConfirmFlow(
      window.modManagerAPI.installForgeMod(queueId, dep.downloadLink, dep.name, {
        name: dep.name,
        version: dep.version,
        guid: dep.guid
      })
    );
    markQueueDone(queueId, result.success, tMsg(result.message));
    pushToast(tMsg(result.message), result.success);
    await refreshMods();
    setDepBusy(false);
    if (result.success) await handleCheckAllDependencies();
  }

  /**
   * Installs several, one at a time.
   *
   * Sequential for the same reason "Update all" is: they write into one instance and share
   * the registry and version-ledger files, and a dependency can itself pull in another.
   */
  async function handleInstallAllDependencies(deps: DependencyReport[]) {
    setDepBusy(true);
    let done = 0;
    for (const dep of deps) {
      if (!dep.downloadLink) continue;
      const queueId = pushQueueItem(dep.name);
      markQueueActive(queueId);
      const result = await installArchiveWithConfirmFlow(
        window.modManagerAPI.installForgeMod(queueId, dep.downloadLink, dep.name, {
          name: dep.name,
          version: dep.version,
          guid: dep.guid
        })
      );
      markQueueDone(queueId, result.success, tMsg(result.message));
      if (result.success) done++;
      else pushToast(tMsg(result.message), false);
    }
    await refreshMods();
    setDepBusy(false);
    pushToast(`${done} of ${deps.length} dependency(ies) installed.`, done === deps.length);
    await handleCheckAllDependencies();
  }

  function startRename(mod: ModInfo) {
    setEditingKey(selectionKey(mod));
    setEditingValue(mod.name);
    setOpenMenuKey(null);
  }

  function cancelRename() {
    setEditingKey(null);
    setEditingValue("");
  }

  async function confirmRename(mod: ModInfo) {
    const trimmed = editingValue.trim();
    const newAlias = trimmed === mod.originalName ? "" : trimmed;
    const result = await window.modManagerAPI.renameMod(mod.id, newAlias);
    pushToast(tMsg(result.message), result.success);
    setEditingKey(null);
    if (result.success) {
      const displayName = newAlias || mod.originalName;
      setMods((prev) => prev.map((m) => (m.id === mod.id && m.type === mod.type ? { ...m, name: displayName } : m)));
    }
  }

  function toggleSelect(mod: ModInfo) {
    const key = selectionKey(mod);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function selectAllVisible() {
    setSelectedKeys(new Set(filteredMods.map(selectionKey)));
  }

  function clearSelection() {
    setSelectedKeys(new Set());
  }

  const selectedMods = useMemo(() => mods.filter((m) => selectedKeys.has(selectionKey(m))), [mods, selectedKeys]);

  async function runBulk(action: "enable" | "disable" | "remove") {
    if (selectedMods.length === 0) return;
    if (action === "remove") {
      const confirmed = window.confirm(t("toast.confirmRemoveBulk", { count: selectedMods.length }));
      if (!confirmed) return;
    }
    setMutating(true);
    const succeededKeys = new Set<string>();
    for (const mod of selectedMods) {
      if (action === "enable" && mod.enabled) continue;
      if (action === "disable" && !mod.enabled) continue;
      const result = action === "remove" ? await window.modManagerAPI.uninstallMod(mod) : await window.modManagerAPI.toggleMod(mod);
      if (result.success) succeededKeys.add(selectionKey(mod));
    }

    if (action === "remove") {
      setMods((prev) => prev.filter((m) => !succeededKeys.has(selectionKey(m))));
    } else {
      setMods((prev) => prev.map((m) => (succeededKeys.has(selectionKey(m)) ? { ...m, enabled: action === "enable" } : m)));
    }

    pushToast(t("toast.bulkProcessed", { done: succeededKeys.size, total: selectedMods.length }), true);
    // In bulk, a package item drags its sibling parts along — the local update above does
    // not know that, so re-scan to make the list agree with the disk.
    if (selectedMods.some((m) => m.packageId)) refreshMods();
    clearSelection();
    setMutating(false);
  }

  function selectRange(keys: string[]) {
    setSelectedKeys((prev) => new Set([...prev, ...keys]));
  }

  // How many parts of each package are installed. Used to flag on the mod's row that it
  // belongs to a set — without it, seeing the other half disable itself looks like a bug.
  const packagePartsById = useMemo(() => {
    const counts = new Map<string, ModInfo[]>();
    for (const m of mods) {
      if (!m.packageId) continue;
      if (!counts.has(m.packageId)) counts.set(m.packageId, []);
      counts.get(m.packageId)!.push(m);
    }
    return counts;
  }, [mods]);

  const listProps = {
    onToggle: handleToggle,
    onUninstall: handleUninstall,
    onOpenFolder: handleOpenFolder,
    onReinstall: handleReinstall,
    onRenameStart: startRename,
    onRenameCancel: cancelRename,
    onRenameConfirm: confirmRename,
    editingKey,
    editingValue,
    onEditingValueChange: setEditingValue,
    selectedKeys,
    onToggleSelect: toggleSelect,
    onRangeSelect: selectRange,
    openMenuKey,
    onSetOpenMenuKey: setOpenMenuKey,
    disabled: mutating,
    forgeStatusByName,
    packagePartsById,
    t
  };

  return (
    <>
      <ToastStack toasts={toasts} />

      {appUpdate?.updateAvailable && !updateDismissed && (
        <div className="update-banner">
          <span>
            {t("update.available", {
              latest: appUpdate.latestVersion ?? "",
              current: appUpdate.currentVersion
            })}
          </span>
          <div className="update-banner-actions">
            {/* There was a "Download on Forge" button here. This fork is not published on
                Forge — the link already pointed at this repository's releases, so the label
                was simply wrong, and it duplicated the release link beside it. One link, to
                the release itself, which is where the download actually is. */}
            {appUpdate.releaseUrl && (
              <button className="primary" onClick={() => window.modManagerAPI.openReleasePage(appUpdate.releaseUrl!)}>
                {t("update.viewRelease")}
              </button>
            )}
            <button onClick={() => setUpdateDismissed(true)}>{t("update.dismiss")}</button>
          </div>
        </div>
      )}

      {downloadQueue.length > 0 && (
        <div className="download-queue-panel">
          {lookupInProgress && (
            <div className="download-queue-item queue-summary-card">
              <div className="queue-item-name">
                {forgeProgress && forgeProgress.total > 0
                  ? t("restore.lookingUpCount", { done: forgeProgress.done, total: forgeProgress.total })
                  : t("restore.lookingUp")}
              </div>
              {forgeProgress && forgeProgress.total > 0 && (
                <>
                  <div className="queue-progress-track">
                    <div
                      className="queue-progress-fill"
                      style={{ width: `${Math.round((forgeProgress.done / forgeProgress.total) * 100)}%` }}
                    />
                  </div>
                </>
              )}
            </div>
          )}
          {installProgress && (
            <div className="download-queue-item queue-summary-card">
              <div className="queue-item-name">
                {t("restore.installingProgress", { done: installProgress.done, total: installProgress.total })}
              </div>
              <div className="queue-progress-track">
                <div
                  className="queue-progress-fill"
                  style={{ width: `${Math.round((installProgress.done / installProgress.total) * 100)}%` }}
                />
              </div>
            </div>
          )}
          {downloadQueue.map((item) => {
            const hasProgress = (item.totalBytes ?? 0) > 0;
            const pct = hasProgress ? Math.min(100, Math.round(((item.receivedBytes ?? 0) / item.totalBytes!) * 100)) : null;
            const elapsedSec = item.startedAt ? (Date.now() - item.startedAt) / 1000 : 0;
            const speedBps = item.status === "active" && elapsedSec > 0.5 ? (item.receivedBytes ?? 0) / elapsedSec : 0;
            return (
              <div key={item.id} className={`download-queue-item queue-status-${item.status}`}>
                <div className="queue-item-name" title={item.name}>{item.name}</div>
                {item.status === "queued" && <div className="queue-item-status">{t("queue.waiting")}</div>}
                {item.status === "active" &&
                  (hasProgress ? (
                    <>
                      <div className="queue-progress-track">
                        <div className="queue-progress-fill" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="queue-item-meta">
                        <span>{pct}%</span>
                        <span>
                          {formatBytes(item.receivedBytes ?? 0)} / {formatBytes(item.totalBytes ?? 0)}
                        </span>
                        {speedBps > 0 && <span>{formatBytes(speedBps)}/s</span>}
                      </div>
                    </>
                  ) : (
                    <div className="queue-item-status">{t("queue.installing")}</div>
                  ))}
                {item.status === "done" && <div className="queue-item-status queue-status-done-text">✔ {t("queue.done")}</div>}
                {item.status === "error" && (
                  <div className="queue-item-status queue-status-error-text">✕ {item.message ?? t("queue.failed")}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!sptPath ? (
        <div className="empty-state">
          {/* Display name only. Deliberately NOT the package name, productName, or the
              executable filename - this is the title the app wears, not its identity.
              "Spicy Edition" is kept unbreakable so the header wraps as
              "SPTARKY MOD MANAGER / SPICY EDITION" rather than splitting the two words
              across lines, which is what plain wrapping does at this width. */}
          <h1>
            SPTarky Mod Manager <span className="title-unit">Spicy Edition</span>
          </h1>
          <p>{t("empty.selectFolder")}</p>
          <button onClick={handleSelectFolder}>{t("empty.selectFolderButton")}</button>
          <button onClick={handleOpenModHub}>{t("empty.downloadModsButton")}</button>
        </div>
      ) : (
        <div
          className="app"
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {isDraggingFile && (
            <div className="drop-overlay">
              <div className="drop-overlay-box">{t("dropOverlay.text")}</div>
            </div>
          )}
          <header>
            <div>
              {/* Display name only. Deliberately NOT the package name, productName, or the
              executable filename - this is the title the app wears, not its identity.
              "Spicy Edition" is kept unbreakable so the header wraps as
              "SPTARKY MOD MANAGER / SPICY EDITION" rather than splitting the two words
              across lines, which is what plain wrapping does at this width. */}
          <h1>
            SPTarky Mod Manager <span className="title-unit">Spicy Edition</span>
          </h1>
              {isSplitInstance ? (
                <span className="instance-path" title={`Client: ${sptPath}\nServer: ${serverRoot}`}>
                  {t("header.splitInstance", { client: sptPath ?? "", server: serverRoot ?? "" })}
                </span>
              ) : (
                <span className="instance-path" title={sptPath ?? ""}>{sptPath}</span>
              )}
            </div>


            <div className="header-actions">
              <button onClick={handleOpenBrowse} className="primary" title={t("header.browseForgeTitle")}>
                {t("header.browseForge")}
              </button>
              <button onClick={handleOpenModHub} title={t("header.openHubTitle")}>{t("header.openHub")}</button>
              <button
                onClick={openUpdatePanel}
                className={appUpdate?.updateAvailable ? "primary" : ""}
                title={
                  appUpdate?.updateAvailable
                    ? `Version ${appUpdate.latestVersion} is available — you have ${appUpdate.currentVersion}`
                    : "Update the mod manager, or switch to another version"
                }
              >
                {appUpdate?.updateAvailable ? `Update to ${appUpdate.latestVersion}` : "App version"}
              </button>
              <button onClick={handleSelectFolder} title={t("header.changeInstanceTitle")}>{t("header.changeInstance")}</button>
              <button onClick={handleInstall} disabled={loading} className="primary" title={t("header.installButtonTitle")}>
                {loading ? t("header.installing") : t("header.installButton")}
              </button>
            </div>
            {/* Two rows, not one wrapping line. The actions come first because they are what
                gets used constantly; the two boxes below are context — what the companion is
                doing, and which other instances are tracked. Boxed things and bare buttons on
                the same line staggered their baselines and read as clutter. */}
            <div className="header-controls">
              <div className="header-row-boxes">
              <CompanionStatus
                local={companionState}
                server={readServerCompanion(serverSync, serverUrl)}
                busy={companionBusy}
                onInstall={handleInstallCompanion}
                onRemove={handleRemoveCompanion}
              />
            {/* The OTHER instances, boxed and labelled away from the mod actions to their
                right. They belong together and belong apart from everything else: these two
                choose WHICH install you are looking at, while every button after them acts on
                the one already selected. Mixing them in one row made "Add server" read as
                another thing to install. */}
            <div className="header-group instances-group">
              <span className="header-group-label" title="Other installs this manager can compare against. Neither is written to by the buttons on the right.">
                Instances
              </span>
              <div className="header-group-row">
                {/* Two distinct things, so two buttons. A remote server is on ANOTHER machine
                    and is reached over the network; a headless client is realistically always
                    on this one, since it is a folder the app has to read and write. Hiding
                    both behind one "Instances" button implied they were interchangeable. */}
                {multiMode ? (
                  <button onClick={() => setMultiMode(false)} className="primary" title="Back to the single mod list">
                    Single view
                  </button>
                ) : (
                  <>
                    <button
                      onClick={handleServerButton}
                      title={
                        serverUrl
                          ? `Compare against the remote server at ${serverUrl}`
                          : "Track a live SPT server running on another machine (read only)"
                      }
                    >
                      {serverUrl ? "Remote Server" : "Add Remote Server"}
                      <span className="btn-scope">remote</span>
                    </button>
                    <button
                      onClick={handleHeadlessButton}
                      title={
                        headlessPath
                          ? "Compare against the Fika headless client on this machine"
                          : "Track a Fika headless client installed on this machine"
                      }
                    >
                      {headlessPath ? "Headless Client" : "Add Headless Client"}
                      <span className="btn-scope">local</span>
                    </button>
                  </>
                )}
              </div>
            </div>
            </div>
            </div>
          </header>

          <div className="summary-bar">
            <span className="summary-item">
              <strong>{summary.total}</strong> {t("summary.total")}
            </span>
            <span className="summary-item">Server: <strong>{summary.server}</strong></span>
            <span className="summary-item">Client: <strong>{summary.client}</strong></span>
            <span className="summary-item summary-active">{t("summary.active")} <strong>{summary.active}</strong></span>
            <span className="summary-item summary-disabled">{t("summary.disabled")} <strong>{summary.disabled}</strong></span>
            {sptVersion && (
              <span className="summary-item" title={t("summary.versionTooltip")}>
                {sptVersion}
              </span>
            )}
            <span className="summary-item summary-valid" title={t("summary.validInstanceTitle")}>✔ {t("summary.validInstance")}</span>
          </div>

          {/* Search, filters, sorting and the Forge tools stay on screen in EVERY mode.
              An earlier version swapped them out when the split view opened, on the theory
              that they only applied to the main instance — which turned "show me both
              installs" into "lose the ability to search". They now apply to every pane. */}
          <input
            className="search-bar"
            type="text"
            placeholder={t("filters.searchPlaceholder")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          <div className="filter-bar">
            <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as TypeFilter)} title={t("filters.typeFilterTitle")}>
              <option value="all">{t("filters.typeAll")}</option>
              <option value="server">Server</option>
              <option value="client">Client</option>
              <option value="hybrid">Hybrid</option>
              <option value="unknown">Unknown</option>
            </select>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)} title={t("filters.statusFilterTitle")}>
              <option value="all">{t("filters.statusAll")}</option>
              <option value="enabled">{t("filters.statusEnabled")}</option>
              <option value="disabled">{t("filters.statusDisabled")}</option>
            </select>
            <select value={originFilter} onChange={(e) => setOriginFilter(e.target.value as OriginFilter)} title={t("filters.originFilterTitle")}>
              <option value="all">{t("filters.originAll")}</option>
              <option value="manual">{t("filters.originManual")}</option>
              <option value="manager">{t("filters.originManager")}</option>
            </select>

            <span className="filter-separator" />

            <select value={sortField} onChange={(e) => setSortField(e.target.value as SortField)} title={t("filters.sortFieldTitle")}>
              <option value="name">{t("filters.sortByName")}</option>
              <option value="status">{t("filters.sortByStatus")}</option>
              <option value="origin">{t("filters.sortByOrigin")}</option>
              <option value="installedAt">{t("filters.sortByInstalledAt")}</option>
              <option value="forge">{t("filters.sortByForge")}</option>
            </select>
            <button onClick={() => setSortDirection((d) => (d === "asc" ? "desc" : "asc"))} title={t("filters.sortDirectionTitle")}>
              {t(
                sortField === "installedAt"
                  ? sortDirection === "asc"
                    ? "filters.sortOldestFirst"
                    : "filters.sortNewestFirst"
                  : sortField === "name"
                    ? sortDirection === "asc"
                      ? "filters.sortAZ"
                      : "filters.sortZA"
                    : sortDirection === "asc"
                      ? "filters.sortAsc"
                      : "filters.sortDesc"
              )}
            </button>

            <span className="filter-separator" />

            <button onClick={selectAllVisible} title={t("filters.selectAllVisibleTitle")}>{t("filters.selectAllVisible")}</button>
            {selectedKeys.size > 0 && <button onClick={clearSelection}>{t("filters.clearSelection")}</button>}

            <span className="filter-separator" />

            <button
              onClick={presetsOpen ? () => setPresetsOpen(false) : openPresets}
              className={presetsOpen ? "primary" : ""}
              title="Save this setup as a preset, or compare against one you have saved"
            >
              {presetsOpen ? "Hide presets" : "Presets"}
            </button>
            <button
              onClick={addonsOpen ? () => setAddonsOpen(false) : openAddons}
              className={addonsOpen ? "primary" : ""}
              title="Compatibility and companion mods for what you have installed"
            >
              {addonsOpen ? "Hide addons" : "Addons"}
            </button>
            <button onClick={openBulkReinstall} title="Re-download every installed mod at its latest version">
              Reinstall all
            </button>
            <button onClick={handleExportList} title={t("filters.exportListTitle")}>{t("filters.exportList")}</button>
            <button onClick={handleImportList} title={t("filters.importCompareTitle")}>{t("filters.importCompare")}</button>
            <button onClick={handleDetectConflicts} disabled={checkingConflicts} title={t("filters.checkConflictsTitle")}>
              {checkingConflicts ? t("filters.checkingConflicts") : t("filters.checkConflicts")}
            </button>
            <button onClick={handleCheckAllDependencies} disabled={depBusy} title={t("filters.checkDepsTitle")}>
              {depBusy ? t("filters.checkingDeps") : t("filters.checkDeps")}
            </button>
            <span className="filter-separator"></span>
            <select
              className={`version-input${detectedSptVersion && sptVersionInput !== detectedSptVersion ? " version-overridden" : ""}`}
              value={sptVersionInput}
              onChange={(e) => handleSptVersionChange(e.target.value)}
              title={
                detectedSptVersion
                  ? sptVersionInput === detectedSptVersion
                    ? t("filters.sptVersionLockedTitle", { version: detectedSptVersion })
                    : t("filters.sptVersionOverriddenTitle", { version: detectedSptVersion })
                  : t("filters.sptVersionTitle")
              }
            >
              <option value="">{t("filters.sptVersionPlaceholder")}</option>
              {forgeSptVersions.map((v) => (
                <option key={v.version} value={v.version}>
                  {v.version} ({v.modCount} mods)
                </option>
              ))}
              {sptVersionInput && !forgeSptVersions.some((v) => v.version === sptVersionInput) && (
                <option value={sptVersionInput}>{sptVersionInput} {t("filters.sptVersionNotListed")}</option>
              )}
            </select>
            <button
              onClick={handleCheckForgeUpdates}
              disabled={checkingForgeUpdates}
              title={t("filters.forgeCheckTitle", { host: registryHost })}
            >
              {checkingForgeUpdates
                ? forgeProgress && forgeProgress.total > 0
                  ? t("filters.forgeCheckingProgress", { done: forgeProgress.done, total: forgeProgress.total })
                  : t("filters.forgeChecking")
                : t("filters.forgeCheckButton")}
            </button>
          </div>

          {forgeCheckedAt && (
            <p className="sort-hint">
              {t("hint.forgeLastChecked", { date: new Date(forgeCheckedAt).toLocaleString(lang) })}
            </p>
          )}


          {compareResult && (
            <div className="compare-panel">
              <div className="compare-header">
                <strong>{t("compare.title")}</strong>
                <button onClick={() => setCompareResult(null)}>{t("common.close")}</button>
              </div>
              {compareResult.missing.length === 0 && compareResult.extra.length === 0 ? (
                <p>{t("compare.identical")}</p>
              ) : (
                <>
                  {compareResult.missing.length > 0 && (
                    <p>
                      <strong>{t("compare.missing", { count: compareResult.missing.length })}</strong> {compareResult.missing.join(", ")}
                    </p>
                  )}
                  {compareResult.extra.length > 0 && (
                    <p>
                      <strong>{t("compare.extra", { count: compareResult.extra.length })}</strong> {compareResult.extra.join(", ")}
                    </p>
                  )}
                </>
              )}
              <p className="compare-note">{t("compare.note")}</p>
            </div>
          )}

          {conflictReport && (
            <div className="compare-panel">
              <div className="compare-header">
                <strong>{t("conflicts.title")}</strong>
                <button onClick={() => setConflictReport(null)}>{t("common.close")}</button>
              </div>
              {conflictReport.clientFileConflicts.length === 0 &&
              conflictReport.duplicateServerNames.length === 0 &&
              (conflictReport.duplicateClientMods?.length ?? 0) === 0 ? (
                <p>{t("toast.noConflictsFound")}</p>
              ) : (
                <>
                  {conflictReport.clientFileConflicts.map((c) => (
                    <p key={`dll-${c.fileName}`}>
                      <strong>DLL "{c.fileName}"</strong> {t("conflicts.appearsIn")} {c.mods.join(", ")}
                    </p>
                  ))}
                  {(conflictReport.duplicateClientMods ?? []).map((d) => (
                    <p key={`client-dup-${d.declaredName}`}>
                      <strong>{t("conflicts.sameModTwice")}</strong> {d.mods.join(", ")}
                    </p>
                  ))}
                  {conflictReport.duplicateServerNames.map((d) => (
                    <p key={`name-${d.declaredName}`}>
                      <strong>{t("conflicts.nameLabel")} "{d.declaredName}"</strong> {t("conflicts.declaredInMultiple")} {d.mods.join(", ")}
                    </p>
                  ))}
                </>
              )}
              <p className="compare-note">{t("conflicts.note")}</p>
            </div>
          )}

          {forgeError && (
            <div className="compare-panel">
              <div className="compare-header">
                <strong>{t("forge.checkTitle")}</strong>
                <button onClick={() => setForgeError(null)}>{t("common.close")}</button>
              </div>
              <p>{forgeError}</p>
            </div>
          )}

          {forgeResult && (
            <div className="compare-panel">
              <div className="compare-header">
                <strong>{t("forge.checkTitle")} — SPT {forgeResult.sptVersionUsed}</strong>
                <button onClick={() => setForgeResult(null)}>{t("common.close")}</button>
              </div>
              {forgeResult.updates.length > 0 && (
                <>
                  <p className="update-all-row">
                    <strong>{t("forge.updatesAvailable")}</strong>
                    {/* Only while more than one is outstanding — with a single update left it
                        would just duplicate the button already on that row. */}
                    {pendingUpdates.length > 1 && (
                      <>
                        {" "}
                        <button
                          className="primary inline-update-button"
                          disabled={updatingAll || updatingModName !== null}
                          title={t("forge.updateAllTitle")}
                          onClick={handleUpdateAll}
                        >
                          {updatingAll
                            ? t("forge.updatingAll", { done: updatedMods.size, total: updatedMods.size + pendingUpdates.length })
                            : t("forge.updateAll", { count: pendingUpdates.length })}
                        </button>
                      </>
                    )}
                  </p>
                  {forgeResult.updates.map((u) => {
                    const doneVersion = updatedMods.get(u.name);
                    // Settled: this one was installed since the check ran. Showing the old
                    // version with a live Update button would invite doing it twice.
                    if (doneVersion !== undefined) {
                      return (
                        <p key={`update-${u.name}`} className="update-row-done">
                          {u.name}: <strong>{doneVersion || u.recommendedVersion}</strong>{" "}
                          <span className="meta-chip forge-chip-update">{t("forge.updatedChip")}</span>
                        </p>
                      );
                    }
                    const busy = updatingModName === u.name;
                    return (
                      <p key={`update-${u.name}`}>
                        {u.name}: {u.currentVersion} → <strong>{u.recommendedVersion}</strong>
                        {u.downloadLink && (
                          <>
                            {" "}
                            <button
                              className="primary inline-update-button"
                              disabled={busy || updatingAll}
                              onClick={() => handleInstallUpdate(u.name, u.downloadLink!, u.recommendedVersion, u.guid)}
                            >
                              {busy ? t("forge.updating") : t("forge.updateNow")}
                            </button>
                          </>
                        )}
                        {u.originalName && u.recommendedVersion && (
                          <>
                            {" "}
                            <button
                              className="inline-update-button"
                              disabled={busy || updatingAll}
                              title={t("forge.dismissTitle")}
                              onClick={() => dismissUpdate(u.originalName!, u.recommendedVersion!, u.name)}
                            >
                              {t("forge.dismiss")}
                            </button>
                          </>
                        )}
                      </p>
                    );
                  })}
                </>
              )}
              {forgeResult.blocked.length > 0 && (
                <>
                  <p><strong>{t("forge.blockedTitle")}</strong></p>
                  {forgeResult.blocked.map((b) => (
                    <p key={`blocked-${b.name}`}>
                      {b.name}: {b.currentVersion} — {b.reason}
                    </p>
                  ))}
                </>
              )}
              {forgeResult.incompatible.length > 0 && (
                <>
                  <p><strong>{t("forge.incompatibleTitle")}</strong></p>
                  {forgeResult.incompatible.map((i) => (
                    <div className="unconfirmed-row" key={`incompatible-${i.name}`}>
                      <span>{i.name} ({i.currentVersion})</span>
                      {i.originalName && i.currentVersion && (
                        <div className="unconfirmed-actions">
                          <button
                            onClick={() => acceptOnSpt(i, forgeResult.sptVersionUsed)}
                            title={t("forge.acceptTitle", { spt: forgeResult.sptVersionUsed })}
                          >
                            {t("forge.acceptButton", { spt: forgeResult.sptVersionUsed })}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </>
              )}
              {(forgeResult.acceptedOnSpt?.length ?? 0) > 0 && (
                <>
                  <p><strong>{t("forge.acceptedTitle", { spt: forgeResult.sptVersionUsed })}</strong></p>
                  {forgeResult.acceptedOnSpt!.map((i) => (
                    <div className="unconfirmed-row" key={`accepted-${i.name}`}>
                      <span>{i.name} ({i.currentVersion})</span>
                      <div className="unconfirmed-actions">
                        <button onClick={() => unacceptOnSpt(i)}>{t("forge.acceptUndo")}</button>
                      </div>
                    </div>
                  ))}
                </>
              )}
              {forgeResult.infoOnly.length > 0 && (
                <>
                  <p><strong>{t("forge.infoOnlyTitle")}</strong></p>
                  {forgeResult.infoOnly.map((info) => (
                    <p key={`info-${info.name}`}>
                      {info.name}:{" "}
                      {/* Two very different situations share this list. "No local version" means
                          nothing could be compared; a lower-numbered catalogue build means the
                          comparison HAPPENED and came out backwards. Saying "catalogue has
                          v0.1.3" for the second would read as reassurance. */}
                      {info.reason === "catalogue_version_lower"
                        ? t("forge.infoRenumbered", {
                            current: info.currentVersion ?? "?",
                            version: info.recommendedVersion ?? "?"
                          })
                        : t("forge.infoHasVersion", { version: info.recommendedVersion ?? "" })}
                    </p>
                  ))}
                </>
              )}
              {/* Addons, in the SAME sweep. They are checked separately because the question is
                  different — an addon is judged against its PARENT's version, not against SPT —
                  but "what do I need to update?" is one question to the person asking it, and
                  having half the answer behind another panel is how the addon half got ignored. */}
              {addonUpdatesActionable.length > 0 && (
                <>
                  <p><strong>{t("forge.addonUpdatesTitle", { count: addonUpdatesActionable.length })}</strong></p>
                  {addonUpdatesActionable.map((u) => (
                    <div key={`addonup-${u.forgeAddonId ?? u.name}`} className="forge-row">
                      <span>
                        {u.name} <span className="mod-addon-of">{t("forge.addonOf", { parent: u.parentName })}</span>{" "}
                        {u.installedVersion ?? "?"} → {u.availableVersion}
                      </span>
                      <button
                        className="primary"
                        disabled={addonBusy || typeof u.forgeAddonId !== "number"}
                        onClick={() => handleInstallForgeAddon(u.forgeAddonId!)}
                      >
                        {t("forge.updateNow")}
                      </button>
                    </div>
                  ))}
                </>
              )}
              {/* Named, never offered. A newer build exists but wants a PARENT you do not have,
                  and a button here would install something built for a mod version that is not
                  there — the same mistake as installing an update that cannot load. */}
              {addonUpdatesBlocked.length > 0 && (
                <>
                  <p><strong>{t("forge.addonBlockedTitle", { count: addonUpdatesBlocked.length })}</strong></p>
                  {addonUpdatesBlocked.map((u) => (
                    <p key={`addonblocked-${u.forgeAddonId ?? u.name}`}>
                      {u.name}: {u.blockedVersion ?? "a newer build"} needs {u.parentName}{" "}
                      {u.requiresParent ?? "a newer version"}; you have {u.parentVersion ?? "?"}.
                    </p>
                  ))}
                </>
              )}
              {forgeResult.updates.length === 0 &&
                forgeResult.blocked.length === 0 &&
                forgeResult.incompatible.length === 0 &&
                forgeResult.infoOnly.length === 0 &&
                addonUpdatesActionable.length === 0 &&
                addonUpdatesBlocked.length === 0 && (
                <p>{t("forge.allUpToDateDetailed")}</p>
              )}
              {(forgeResult.skippedByBudget?.length ?? 0) > 0 && (
                <p className="compare-note">
                  {t("forge.skippedByBudget", { count: forgeResult.skippedByBudget!.length })}
                </p>
              )}
              {forgeResult.unmatched.length > 0 && (
                <p className="compare-note">
                  {t("forge.unmatchedPrefix")} {forgeResult.unmatched.join(", ")}
                </p>
              )}
              {(forgeResult.unconfirmed?.length ?? 0) > 0 && (
                <div className="unconfirmed-block">
                  <p><strong>{t("forge.unconfirmedTitle")}</strong></p>
                  <p className="compare-note">{t("forge.unconfirmedExplain")}</p>
                  {forgeResult.unconfirmed!.map((u) => (
                    <div className="unconfirmed-row" key={`unconfirmed-${u.originalName}`}>
                      <div className="unconfirmed-info">
                        <span className="unconfirmed-mod">{u.name}</span>
                        <span className="unconfirmed-arrow">→</span>
                        {/* No link when the match carried no slug: catalogue pages are
                            addressed by slug, so an id alone cannot build a URL that
                            resolves. Showing the name unlinked beats a button that 404s. */}
                        {u.detailUrl ? (
                          <button
                            className="link-button"
                            onClick={() => window.modManagerAPI.openReleasePage(u.detailUrl!)}
                            title={t("forge.unconfirmedOpenTitle")}
                          >
                            {u.forgeName ?? `#${u.modId}`}
                          </button>
                        ) : (
                          <span className="unconfirmed-mod">{u.forgeName ?? `#${u.modId}`}</span>
                        )}
                        <span className="package-chip">{u.method}</span>
                      </div>
                      <div className="unconfirmed-actions">
                        <button onClick={() => confirmForgeMatch(u.originalName, u.modId, u.forgeName ?? String(u.modId))}>
                          {t("forge.unconfirmedConfirm")}
                        </button>
                        <button onClick={() => relinkForgeMatch(u.originalName, u.name)}>
                          {t("forge.unconfirmedRelink")}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <p className="compare-note">{t("forge.matchNote")}</p>
            </div>
          )}

          {selectedKeys.size > 0 && (
            <div className="bulk-bar">
              <span>{t("bulk.selectedCount", { count: selectedKeys.size })}</span>
              <div className="bulk-actions">
                <button onClick={() => runBulk("enable")} disabled={mutating}>{t("bulk.enable")}</button>
                <button onClick={() => runBulk("disable")} disabled={mutating}>{t("bulk.disable")}</button>
                <button onClick={() => runBulk("remove")} className="danger" disabled={mutating}>{t("bulk.remove")}</button>
                <button onClick={clearSelection}>{t("bulk.cancelSelection")}</button>
              </div>
            </div>
          )}

          {filtersActive && filteredMods.length === 0 && mods.length > 0 && (
            <div className="no-results">
              {t("noResults.text")}
              <button onClick={clearFilters}>{t("noResults.clearFilters")}</button>
            </div>
          )}

          {depPanel && (
            <DependencyPanel
              title={depPanel.title}
              note={depPanel.note}
              rows={depPanel.rows}
              wrongSpt={depPanel.wrongSpt}
              busy={depBusy}
              onInstall={handleInstallDependency}
              onInstallAll={handleInstallAllDependencies}
              onClose={() => setDepPanel(null)}
            />
          )}

          {addonsOpen && (
            <AddonsPanel
              suggestions={addonSuggestions}
              links={addonLinks}
              integrations={addonIntegrations}
              mods={mods}
              busy={addonBusy}
              scanned={addonsScanned}
              catalogueSize={addonCatalogueSize}
              catalogueLive={addonCatalogueLive}
              ledger={addonLedger}
              updates={addonUpdates}
              onForgetAddon={handleForgetAddon}
              onInstallForgeAddon={handleInstallForgeAddon}
              onReinstallAddon={handleReinstallAddon}
              onReinstallAll={handleReinstallAllAddons}
              reinstallProgress={addonReinstallProgress}
              onInstallFromFile={handleInstallAddonFromFile}
              onDetectLinks={handleDetectAddonLinks}
              onSetParent={handleSetAddonParent}
              onClose={() => setAddonsOpen(false)}
            />
          )}

          {presetsOpen && (
            <PresetsPanel
              presets={presets}
              selectedId={selectedPresetId}
              report={presetReport}
              busy={presetBusy}
              storeStatus={storeStatus}
              identity={presetIdentity}
              storeUsage={storeUsage}
              payloadProgress={payloadProgress}
              onSelect={handleSelectPreset}
              onSaveCurrent={handleSavePreset}
              onRecapture={handleRecapturePreset}
              onDelete={handleDeletePreset}
              onApplyState={handleApplyPresetState}
              onSync={handleSyncToPreset}
              syncProgress={syncProgress}
              onChooseStore={handleChooseStore}
              onCreateStore={handleCreateStore}
              onDisconnectStore={handleDisconnectStore}
              onSetIdentity={handleSetIdentity}
              onSetStorePolicy={handleSetStorePolicy}
              onPublish={handlePublishPreset}
              onUnpublish={handleUnpublishPreset}
              onImportFromStore={handleImportFromStore}
              onExportFile={handleExportPresetFile}
              onImportFile={handleImportPresetFile}
              onPublishWithPayloads={handlePublishWithPayloads}
              onInstallPayloads={handleInstallPayloads}
              onVerifyPayloads={handleVerifyPayloads}
              onCleanStore={handleCleanStore}
              onCancelPayloads={handleCancelPayloads}
              onClose={() => setPresetsOpen(false)}
            />
          )}

          {/* Only the mod LIST swaps between modes — everything above stays put. */}
          {multiMode ? (
            <InstancesView
              mainPath={sptPath}
              headlessPath={headlessData?.headlessPath ?? headlessPath}
              mainMods={applyFilterSort(headlessData?.mainMods ?? mods)}
              headlessMods={applyFilterSort(headlessData?.headlessMods ?? [])}
              parity={headlessData?.parity ?? null}
              server={serverSync}
              serverUrl={serverUrl}
              filtersActive={filtersActive}
              overrides={headlessOverrides}
              onOverride={handleHeadlessOverride}
              onToggle={handleInstanceToggle}
              onUninstall={handleInstanceUninstall}
              onOpenFolder={handleInstanceOpenFolder}
              onChangeHeadless={handleSelectHeadlessFolder}
              onChangeServer={() => setServerPrompt(true)}
              onClearServer={handleClearServer}
              onLockToServer={handleLockToServer}
              companion={companionState}
              onInstallCompanion={handleInstallCompanion}
              onExitMultiMode={() => setMultiMode(false)}
              onRefresh={() => void refreshMulti()}
              refreshing={multiRefreshing}
              searchQuery={searchQuery}
              onSyncMod={handleSyncMod}
              onSyncAll={handleSyncAll}
              onRemoveFromHeadless={handleRemoveFromHeadless}
              syncing={syncing}
              headlessConfigured={!!headlessPath}
              onInstallFromServer={handleInstallFromServer}
              installingFromServer={installingFromServer}
              preferServerSource={preferServerSource}
              onToggleServerSource={setPreferServerSource}
              showPrepatchers={showPrepatchers}
              onToggleShowPrepatchers={setShowPrepatchers}
              onSyncAllFromServer={handleSyncAllFromServer}
              syncingAllFromServer={syncingAllFromServer}
              onSyncBundles={handleBundleButton}
              bundleLabel={bundleLabel}
              bundleTitle={bundleTitle}
              bundleBusy={bundleBusy}
              bundleOutOfSync={bundleOutOfSync}
            />
          ) : (
            <>
              <Section title="Server Mods" mods={filteredMods.filter((m) => m.type === "server")} {...listProps} />
              <Section title="Client Mods" mods={filteredMods.filter((m) => m.type === "client")} {...listProps} />
              {mods.some((m) => m.type === "hybrid" || m.type === "unknown") && (
                <Section
                  title="Hybrid / Unknown"
                  mods={filteredMods.filter((m) => m.type === "hybrid" || m.type === "unknown")}
                  {...listProps}
                />
              )}
            </>
          )}
        </div>
      )}

      {browseOpen && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setBrowseOpen(false); }}>
          <div className="modal-box forge-browse-modal">
            <div className="modal-header">
              <strong>{t("browse.title")}</strong>
              <button onClick={() => setBrowseOpen(false)} title={t("common.close")}>✕</button>
            </div>

            <div className="forge-browse-controls">
              <input
                type="text"
                placeholder={t("browse.searchPlaceholder")}
                value={browseQuery}
                onChange={(e) => setBrowseQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") runForgeSearch(1); }}
              />
              <select value={browseCategory} onChange={(e) => setBrowseCategory(e.target.value)} title={t("browse.categoryFilterTitle")}>
                <option value="">{t("browse.allCategories")}</option>
                {browseCategories.map((c) => (
                  <option key={c.slug} value={c.slug}>{c.title}</option>
                ))}
              </select>
              <select value={browseSort} onChange={(e) => setBrowseSort(e.target.value)} title={t("browse.sortTitle")}>
                {BROWSE_SORTS.map((s) => (
                  <option key={s.value} value={s.value}>{t(s.labelKey)}</option>
                ))}
              </select>
              <label className="forge-browse-checkbox" title={t("browse.compatibleOnlyTitle")}>
                <input
                  type="checkbox"
                  checked={browseOnlyCompatible}
                  onChange={(e) => setBrowseOnlyCompatible(e.target.checked)}
                  disabled={!sptVersionInput.trim()}
                />
                {t("browse.compatibleOnlyLabel", { version: sptVersionInput.trim() || t("browse.selectVersionPlaceholder") })}
              </label>
              <button onClick={() => runForgeSearch(1)} disabled={browseLoading} className="primary">
                {browseLoading ? t("browse.searching") : t("browse.searchButton")}
              </button>
            </div>

            {browseError && <p className="compare-note">{browseError}</p>}

            <div className="forge-browse-results">
              {!browseLoading && browseResults.length === 0 && !browseError && (
                <p className="compare-note">{t("browse.noResults")}</p>
              )}
              {browseResults.map((mod) => {
                const selectedId = selectedVersionByModId.get(mod.id) ?? mod.versions[0]?.id;
                const selectedVersion = mod.versions.find((v) => v.id === selectedId)?.version;
                const state = browseInstallState(installedByCatalogueId.get(mod.id), selectedVersion);
                return (
                  <div key={mod.id} className="forge-mod-card">
                    <ModThumb src={mod.thumbnail} name={mod.name} />
                    <div className="forge-mod-info">
                      <div className="forge-mod-title-row">
                        {/* Opens THIS mod's page. It used to call openModHub(), which sent
                            every mod's link to the catalogue's front page regardless of
                            which one was clicked; detail_url comes from the API, so the
                            right page is already to hand. */}
                        <a
                          href={mod.detailUrl}
                          onClick={(e) => {
                            e.preventDefault();
                            if (mod.detailUrl) window.modManagerAPI.openReleasePage(mod.detailUrl);
                            else window.modManagerAPI.openModHub();
                          }}
                          title={t("browse.viewOnForgeTitle")}
                        >
                          {mod.name}
                        </a>
                        {mod.category && <span className="meta-chip">{mod.category}</span>}
                        {mod.fikaCompatible && <span className="meta-chip forge-chip-update" title={t("browse.fikaCompatibleTitle")}>Fika</span>}
                        {/* Says it once on the row, so the state is visible without having to
                            read the button — and stays true whichever version is selected. */}
                        {state.kind !== "install" && (
                          <span className="meta-chip" title={t("browse.installedTitle")}>
                            {state.kind === "installed-unknown"
                              ? t("browse.installedChip")
                              : t("browse.installedChipVersion", { version: state.installedVersion })}
                          </span>
                        )}
                      </div>
                      {mod.teaser && <p className="forge-mod-teaser">{mod.teaser}</p>}
                      <div className="forge-mod-meta">
                        {mod.author && <span>{t("browse.byAuthor", { author: mod.author })}</span>}
                        <span>{mod.downloads.toLocaleString(lang)} {t("browse.downloadsLabel")}</span>
                      </div>
                    </div>
                    <div className="forge-mod-install">
                      {mod.versions.length > 0 ? (
                        <>
                          <select
                            value={selectedId}
                            onChange={(e) => handleSelectVersion(mod.id, Number(e.target.value))}
                            title={t("browse.chooseVersionTitle")}
                          >
                            {mod.versions.map((v) => (
                              <option key={v.id} value={v.id}>
                                v{v.version}{v.sptConstraint ? ` (SPT ${v.sptConstraint})` : ""}
                              </option>
                            ))}
                          </select>
                          {/* Colour-coded because the label alone is easy to skim past, and
                              in a version dropdown an older build looks exactly like a newer
                              one: green forward, blue same, red backwards. */}
                          <button
                            onClick={() => handleInstallFromForge(mod)}
                            disabled={installingModId === mod.id}
                            className={
                              state.kind === "upgrade"
                                ? "primary browse-action-upgrade"
                                : state.kind === "downgrade"
                                  ? "primary browse-action-downgrade"
                                  : state.kind === "reinstall" || state.kind === "installed-unknown"
                                    ? "primary browse-action-reinstall"
                                    : "primary"
                            }
                            title={
                              state.kind === "install"
                                ? undefined
                                : t("browse.actionTitle", { installed: (state as any).installedVersion ?? "?" })
                            }
                          >
                            {installingModId === mod.id
                              ? t("browse.installing")
                              : state.kind === "install"
                                ? t("browse.installButton")
                                : state.kind === "reinstall"
                                  ? t("browse.reinstallButton")
                                  : state.kind === "upgrade"
                                    ? t("browse.upgradeButton", { version: selectedVersion ?? "" })
                                    : state.kind === "downgrade"
                                      ? t("browse.downgradeButton", { version: selectedVersion ?? "" })
                                      : t("browse.reinstallButton")}
                          </button>
                        </>
                      ) : (
                        <span className="forge-mod-no-version">{t("browse.noVersionPublishedShort")}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {browseLastPage > 1 && (
              <div className="forge-browse-pagination">
                <button onClick={() => runForgeSearch(browsePage - 1)} disabled={browsePage <= 1 || browseLoading}>{t("browse.prevPage")}</button>
                <span>{t("browse.pageOf", { page: browsePage, lastPage: browseLastPage })}</span>
                <button onClick={() => runForgeSearch(browsePage + 1)} disabled={browsePage >= browseLastPage || browseLoading}>{t("browse.nextPage")}</button>
              </div>
            )}

            <p className="compare-note">{t("browse.installNote")}</p>
          </div>
        </div>
      )}

      {pendingConfirm && (
        <div className="modal-backdrop">
          <div className="modal-box confirm-structure-modal">
            <div className="modal-header">
              <strong>{t("confirm.title")}</strong>
            </div>
            <p className="compare-note">
              {t("confirm.descriptionPrefix")} <code>package.json</code> {t("confirm.descriptionMid")} <code>user</code>/<code>BepInEx</code> {t("confirm.descriptionSuffix")}
            </p>
            <ul className="confirm-structure-list">
              {pendingConfirm.rootEntries.length > 0 ? (
                pendingConfirm.rootEntries.map((entry) => <li key={entry}>{entry}</li>)
              ) : (
                <li className="empty-list">{t("confirm.emptyArchive")}</li>
              )}
            </ul>
            <p className="compare-note">{t("confirm.explanation")}</p>
            <div className="confirm-structure-actions">
              <button onClick={handleConfirmAbort}>{t("confirm.abort")}</button>
              <button onClick={handleConfirmProceed} className="primary">{t("confirm.proceed")}</button>
            </div>
          </div>
        </div>
      )}

      {bulkOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !bulkRunning) setBulkOpen(false);
          }}
        >
          <div className="modal-box bulk-modal">
            <div className="modal-header">
              <strong>Reinstall every mod</strong>
              <button onClick={() => setBulkOpen(false)} disabled={bulkRunning} title={t("common.close")}>✕</button>
            </div>

            {bulkResult ? (
              <>
                <p className="compare-note">{bulkResult.message}</p>
                {bulkResult.counts && (
                  <ul className="bulk-counts">
                    <li className="ok">{bulkResult.counts.reinstalled} reinstalled</li>
                    {bulkResult.counts.notFound > 0 && <li className="warn">{bulkResult.counts.notFound} not found</li>}
                    {bulkResult.counts.failed > 0 && <li className="bad">{bulkResult.counts.failed} failed</li>}
                  </ul>
                )}
                {(bulkResult.outcomes ?? []).filter((o) => o.status !== "reinstalled").length > 0 && (
                  <ul className="bulk-outcomes">
                    {(bulkResult.outcomes ?? [])
                      .filter((o) => o.status !== "reinstalled")
                      .map((o) => (
                        <li key={o.name}>
                          <span className={`bulk-status bulk-${o.status}`}>{o.status === "not-found" ? "not found" : o.status}</span>
                          <span className="bulk-name">{o.name}</span>
                          {o.detail && <span className="bulk-detail">{o.detail}</span>}
                        </li>
                      ))}
                  </ul>
                )}
                <div className="confirm-structure-actions">
                  <button onClick={() => setBulkOpen(false)} className="primary">Done</button>
                </div>
              </>
            ) : !bulkPreview ? (
              <p className="empty-list">Checking the install…</p>
            ) : (
              <>
                <p className="bulk-warning">
                  This re-downloads and replaces <strong>all {bulkPreview.modCount} installed mods</strong> with the
                  latest version for SPT {bulkPreview.sptVersion ?? "?"}. It is the most destructive thing this app does.
                </p>

                {/* Forge dies on 2026-08-10; GitHub does not. Offering both is what keeps
                    this feature working afterwards. */}
                <div className="bulk-source">
                  <label className={bulkSource === "forge" ? "active" : ""}>
                    <input
                      type="radio"
                      checked={bulkSource === "forge"}
                      onChange={() => setBulkSource("forge")}
                      disabled={bulkRunning}
                    />
                    <span>
                      <strong>Forge</strong>
                      <em>Resolves all {bulkPreview.modCount} in one batched pass. Stops working after 10 August.</em>
                    </span>
                  </label>
                  <label className={bulkSource === "github" ? "active" : ""}>
                    <input
                      type="radio"
                      checked={bulkSource === "github"}
                      onChange={() => setBulkSource("github")}
                      disabled={bulkRunning}
                    />
                    <span>
                      <strong>GitHub</strong>
                      <em>
                        {bulkPreview.withRepo ?? 0} of {bulkPreview.modCount} have a known repository. Keeps working
                        after Forge closes, but GitHub allows only 60 requests an hour without a token — one run uses
                        most of that.
                      </em>
                    </span>
                  </label>
                </div>

                <ul className="bulk-facts">
                  <li>
                    <strong>Your configuration is protected.</strong> {bulkPreview.configDirs} config location(s) are
                    backed up first and restored afterwards — including presets kept inside a mod's own folder, like
                    SAIN's. The backup is left on disk either way.
                  </li>
                  <li>
                    <strong>Mods that can't be found are left alone</strong>, never removed.
                  </li>
                  <li>
                    <strong>{bulkPreview.withoutRecord} mod(s) currently have no recorded version</strong> — the app only
                    knows what they claim about themselves. Reinstalling records what was actually downloaded.
                  </li>
                  <li className="bulk-deadline">
                    <strong>Forge shuts down on 10 August 2026.</strong> After that this cannot re-download anything. If
                    a bulk run goes wrong afterwards, there is nowhere to fetch from — so do this while there is still
                    time to recover, or not at all.
                  </li>
                </ul>

                {bulkRunning ? (
                  <div className="bulk-progress">
                    <p className="compare-note">
                      {bulkProgress?.phase === "backup"
                        ? "Backing up configuration…"
                        : bulkProgress?.phase === "resolve"
                          ? `Looking mods up… ${bulkProgress.done}/${bulkProgress.total}`
                          : bulkProgress?.phase === "restore"
                            ? "Restoring configuration…"
                            : bulkProgress
                              ? `Installing ${bulkProgress.done}/${bulkProgress.total}${bulkProgress.current ? ` — ${bulkProgress.current}` : ""}`
                              : "Starting…"}
                    </p>
                    {bulkProgress && bulkProgress.total > 0 && (
                      <div className="bulk-progress-bar">
                        <div style={{ width: `${Math.round((100 * bulkProgress.done) / bulkProgress.total)}%` }} />
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <p className="compare-note">
                      Type <code>REINSTALL</code> to confirm.
                    </p>
                    <input
                      type="text"
                      value={bulkConfirmText}
                      placeholder="REINSTALL"
                      onChange={(e) => setBulkConfirmText(e.target.value)}
                    />
                  </>
                )}

                <div className="confirm-structure-actions">
                  <button onClick={() => setBulkOpen(false)} disabled={bulkRunning}>{t("common.cancel")}</button>
                  <button
                    onClick={runBulkReinstall}
                    className="primary"
                    disabled={bulkRunning || bulkConfirmText.trim().toUpperCase() !== "REINSTALL"}
                  >
                    {bulkRunning ? "Reinstalling…" : `Reinstall ${bulkPreview.modCount} mods`}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {updatePanelOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !installingApp) setUpdatePanelOpen(false);
          }}
        >
          <div className="modal-box update-modal">
            <div className="modal-header">
              <strong>Mod manager version</strong>
              <button onClick={() => setUpdatePanelOpen(false)} disabled={installingApp} title={t("common.close")}>
                ✕
              </button>
            </div>

            <p className="compare-note">
              Running <code>{appVersionRunning || "?"}</code>. Pick a version and it will be downloaded from the
              repository and swapped in. Your current copy is kept as a backup and put back automatically if the new one
              fails to start. Settings, mods and instance paths are untouched.
            </p>

            {loadingReleases ? (
              <p className="empty-list">Fetching releases…</p>
            ) : releasesError ? (
              <p className="hl-server-error">{releasesError}</p>
            ) : appReleases.length === 0 ? (
              <p className="empty-list">No releases found.</p>
            ) : (
              <>
                <select
                  className="version-input update-select"
                  value={selectedRelease}
                  onChange={(e) => setSelectedRelease(e.target.value)}
                  disabled={installingApp}
                >
                  {appReleases.map((r) => (
                    <option key={r.tag} value={r.tag} disabled={!r.assetUrl}>
                      {r.version}
                      {r.isCurrent ? "  (current)" : ""}
                      {r.prerelease ? "  (pre-release)" : ""}
                      {!r.assetUrl ? "  — no download attached" : r.assetSize ? `  — ${formatBytes(r.assetSize)}` : ""}
                    </option>
                  ))}
                </select>

                {(() => {
                  const r = appReleases.find((x) => x.tag === selectedRelease);
                  if (!r) return null;
                  const direction = r.isCurrent
                    ? "reinstall"
                    : compareSemver(r.version, appVersionRunning) < 0
                      ? "downgrade"
                      : "upgrade";
                  return (
                    <p className={`update-direction update-${direction}`}>
                      {direction === "downgrade"
                        ? `Going back from ${appVersionRunning} to ${r.version}.`
                        : direction === "reinstall"
                          ? `Reinstalling ${r.version}.`
                          : `Updating from ${appVersionRunning} to ${r.version}.`}
                      {r.publishedAt ? ` Published ${new Date(r.publishedAt).toLocaleDateString(lang)}.` : ""}
                    </p>
                  );
                })()}
              </>
            )}

            {updateProgress && updateProgress.total > 0 && (
              <p className="compare-note">
                Downloading… {formatBytes(updateProgress.received)} of {formatBytes(updateProgress.total)} (
                {Math.round((100 * updateProgress.received) / updateProgress.total)}%)
              </p>
            )}

            <div className="confirm-structure-actions">
              <button onClick={() => setUpdatePanelOpen(false)} disabled={installingApp}>
                {t("common.cancel")}
              </button>
              <button
                onClick={handleInstallAppRelease}
                className="primary"
                disabled={installingApp || !selectedRelease || !appReleases.find((r) => r.tag === selectedRelease)?.assetUrl}
              >
                {installingApp ? "Installing…" : "Install this version"}
              </button>
            </div>
          </div>
        </div>
      )}

      {serverPrompt && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setServerPrompt(false);
          }}
        >
          <div className="modal-box relink-modal">
            <div className="modal-header">
              <strong>Connect to an SPT server</strong>
              <button onClick={() => setServerPrompt(false)} title={t("common.close")}>✕</button>
            </div>
            <p className="compare-note">
              The address of a running SPT server. It is read only — the app compares your mods against it and never
              writes to it. SPT 4.x uses HTTPS on port 6969, and its certificate is self-signed, which is expected.
            </p>
            <input
              type="text"
              autoFocus
              value={serverInput}
              placeholder="192.168.1.78:6969"
              onChange={(e) => setServerInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitServerUrl();
                if (e.key === "Escape") setServerPrompt(false);
              }}
            />
            <div className="confirm-structure-actions">
              <button onClick={() => setServerPrompt(false)}>{t("common.cancel")}</button>
              <button onClick={() => void submitServerUrl()} className="primary" disabled={!serverInput.trim()}>
                Connect
              </button>
            </div>
          </div>
        </div>
      )}

      {relinkTarget && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setRelinkTarget(null);
          }}
        >
          <div className="modal-box relink-modal">
            <div className="modal-header">
              <strong>{t("forge.relinkTitle", { name: relinkTarget.displayName })}</strong>
              <button onClick={() => setRelinkTarget(null)} title={t("common.close")}>✕</button>
            </div>
            <p className="compare-note">{t("forge.relinkHelp")}</p>
            <input
              type="text"
              autoFocus
              value={relinkInput}
              placeholder={t("forge.relinkPlaceholder")}
              onChange={(e) => setRelinkInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitRelink();
                if (e.key === "Escape") setRelinkTarget(null);
              }}
            />
            <div className="confirm-structure-actions">
              <button onClick={() => setRelinkTarget(null)}>{t("common.cancel")}</button>
              <button onClick={submitRelink} className="primary" disabled={!relinkInput.trim()}>
                {t("forge.relinkSave")}
              </button>
            </div>
            {relinkAddonCandidates.length > 0 && (
              <div className="relink-addons">
                <p><strong>{t("forge.relinkAddonTitle")}</strong></p>
                <p className="compare-note">{t("forge.relinkAddonHelp", { name: relinkTarget.displayName })}</p>
                {relinkAddonCandidates.map((c) => (
                  <div className="unconfirmed-row" key={`addon-candidate-${c.forgeAddonId ?? `${c.name}|${c.parentName}`}`}>
                    <div className="unconfirmed-info">
                      <span className="unconfirmed-mod">
                        {c.name}
                        {c.version ? ` ${c.version}` : ""}
                      </span>
                      <span className="mod-addon-of">{t("forge.addonOf", { parent: c.parentName })}</span>
                    </div>
                    <div className="unconfirmed-actions">
                      <button
                        onClick={() =>
                          linkFolderAsAddon(
                            relinkTarget.originalName,
                            c.forgeAddonId !== undefined
                              ? { forgeAddonId: c.forgeAddonId }
                              : { name: c.name, parentName: c.parentName }
                          )
                        }
                      >
                        {t("forge.relinkAddonButton")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function Section({
  title,
  mods,
  ...listProps
}: { title: string; mods: ModInfo[] } & Omit<Parameters<typeof ModList>[0], "mods">) {
  return (
    <section>
      <h2>{title} ({mods.length})</h2>
      <ModList mods={mods} {...listProps} />
    </section>
  );
}

function ModList({
  mods,
  onToggle,
  onUninstall,
  onOpenFolder,
  onReinstall,
  onRenameStart,
  onRenameCancel,
  onRenameConfirm,
  editingKey,
  editingValue,
  onEditingValueChange,
  selectedKeys,
  onToggleSelect,
  onRangeSelect,
  openMenuKey,
  onSetOpenMenuKey,
  disabled = false,
  forgeStatusByName,
  packagePartsById,
  t
}: {
  mods: ModInfo[];
  onToggle: (mod: ModInfo) => void;
  onUninstall: (mod: ModInfo) => void;
  onOpenFolder: (mod: ModInfo) => void;
  onReinstall: (mod: ModInfo) => void;
  onRenameStart: (mod: ModInfo) => void;
  onRenameCancel: () => void;
  onRenameConfirm: (mod: ModInfo) => void;
  editingKey: string | null;
  editingValue: string;
  onEditingValueChange: (value: string) => void;
  selectedKeys: Set<string>;
  onToggleSelect: (mod: ModInfo) => void;
  onRangeSelect: (keys: string[]) => void;
  openMenuKey: string | null;
  onSetOpenMenuKey: (key: string | null) => void;
  disabled?: boolean;
  forgeStatusByName?: Map<string, { status: "update" | "blocked" | "incompatible" | "info"; version?: string }>;
  packagePartsById?: Map<string, ModInfo[]>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const [lastClickedIndex, setLastClickedIndex] = useState<number | null>(null);

  if (mods.length === 0) {
    return <p className="empty-list">{t("modlist.emptyCategory")}</p>;
  }

  function handleCheckboxClick(e: ReactMouseEvent<HTMLInputElement>, mod: ModInfo, index: number) {
    if (e.shiftKey && lastClickedIndex !== null) {
      const [start, end] = lastClickedIndex < index ? [lastClickedIndex, index] : [index, lastClickedIndex];
      onRangeSelect(mods.slice(start, end + 1).map(selectionKey));
    } else {
      onToggleSelect(mod);
    }
    setLastClickedIndex(index);
  }

  return (
    <ul className="mod-list">
      {mods.map((mod, index) => {
        const key = selectionKey(mod);
        const isEditing = editingKey === key;
        const isMenuOpen = openMenuKey === key;
        const forgeStatus = forgeStatusByName?.get(mod.name);
        return (
          <li key={key} className={`mod-item ${mod.enabled ? "" : "disabled"}`}>
            <input
              type="checkbox"
              checked={selectedKeys.has(key)}
              onClick={(e) => handleCheckboxClick(e, mod, index)}
              onChange={() => {}}
              className="mod-checkbox"
              disabled={disabled}
              title={t("modlist.checkboxTitle")}
            />
            <span className="mod-number">{String(index + 1).padStart(2, "0")}</span>
            <div className="mod-info">
              {isEditing ? (
                <input
                  className="rename-input"
                  autoFocus
                  value={editingValue}
                  onChange={(e) => onEditingValueChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") onRenameConfirm(mod);
                    if (e.key === "Escape") onRenameCancel();
                  }}
                  onBlur={() => onRenameConfirm(mod)}
                />
              ) : (
                <span className="mod-name" title={t("modlist.renameTitle", { name: mod.originalName })} onDoubleClick={() => onRenameStart(mod)}>
                  {mod.name}
                </span>
              )}
              <div className="mod-meta">
                <span className={`type-badge type-${mod.type}`}>{mod.type}</span>
                {/* An addon that installed its own folder is otherwise indistinguishable from a
                    mod in this list, and that is how ORBIT's Fika addon came to be treated as
                    one. What it attaches to travels with it. It is also left out of the mod
                    update check on purpose: an addon is judged against its PARENT's version,
                    not against SPT, so the mod catalogue has no answer for it. */}
                {mod.addonOf && (
                  <span className="mod-addon-of" title={`An addon of ${mod.addonOf}. Its updates are checked against that parent, in the Addons panel.`}>
                    addon of {mod.addonOf}
                  </span>
                )}
                <span className={`status-chip ${mod.enabled ? "status-chip-on" : "status-chip-off"}`}>
                  {mod.enabled ? t("modlist.statusActive") : t("modlist.statusDisabled")}
                </span>
                <span className="origin-chip">{mod.installedManually ? "Manual" : "Manager"}</span>
                {/* Where the version came from is worth showing, because they are not
                    equally trustworthy. A recorded version is what the app installed; a mod
                    that never updates its own version string cannot contradict it. */}
                {mod.version && (
                  <span
                    className={`meta-chip${mod.versionSource === "recorded" ? " version-recorded" : ""}${
                      mod.versionSource === "stale-record" ? " version-stale" : ""
                    }`}
                    title={
                      mod.versionSource === "recorded"
                        ? `Installed by this app${mod.versionEvidence ? ` — ${mod.versionEvidence}` : ""}.` +
                          (mod.declaredVersion ? `\n\nThe mod itself still claims ${mod.declaredVersion}; its author does not maintain that field.` : "")
                        : mod.versionSource === "stale-record"
                          ? "The files have changed since this app installed the mod, so its own declared version is shown instead."
                          : mod.versionSource === "sibling"
                            ? "Taken from another part of the same package."
                            : mod.versionSource === "assembly"
                              ? "Read from the compiled assembly — may be stale."
                              : "Declared by the mod."
                    }
                  >
                    v{mod.version}
                    {mod.declaredVersion && <em className="version-disputed"> ≠ {mod.declaredVersion}</em>}
                  </span>
                )}
                {mod.author && <span className="meta-chip">{t("browse.byAuthor", { author: mod.author })}</span>}
                {forgeStatus?.status === "update" && (
                  <span className="meta-chip forge-chip-update" title={t("modlist.forgeUpdateAvailableTitle")}>
                    {t("modlist.forgeUpdateAvailable", { version: forgeStatus.version ?? "" })}
                  </span>
                )}
                {forgeStatus?.status === "blocked" && (
                  <span className="meta-chip forge-chip-blocked" title={t("modlist.forgeBlockedTitle")}>
                    {t("modlist.forgeBlocked")}
                  </span>
                )}
                {forgeStatus?.status === "incompatible" && (
                  <span className="meta-chip forge-chip-incompatible" title={t("modlist.forgeIncompatibleTitle")}>
                    {t("modlist.forgeIncompatible")}
                  </span>
                )}
                {forgeStatus?.status === "info" && (
                  <span className="meta-chip forge-chip-info" title={t("modlist.forgeInfoTitle")}>
                    {t("modlist.forgeInfo", { version: forgeStatus.version ?? "" })}
                  </span>
                )}
                {mod.sptCompatibility === "incompatible" && (
                  <span
                    className="meta-chip forge-chip-incompatible"
                    title={
                      mod.builtForSpt && mod.builtForSpt !== mod.sptVersion
                        ? t("modlist.sptWrongBuildTitle", { builtFor: mod.builtForSpt })
                        : t("modlist.sptIncompatibleTitle", { declared: mod.sptVersion ?? "" })
                    }
                  >
                    {t("modlist.sptIncompatible")}
                  </span>
                )}
                {(() => {
                  const parts = mod.packageId ? packagePartsById?.get(mod.packageId) : undefined;
                  if (!parts || parts.length < 2) return null;
                  const others = parts.filter((x) => selectionKey(x) !== key).map((x) => `${x.name} (${x.type})`);
                  return (
                    <span
                      className="meta-chip package-chip"
                      title={t(
                        mod.packageId?.startsWith("inferred:") ? "modlist.packageTooltipInferred" : "modlist.packageTooltip",
                        { others: others.join(", ") }
                      )}
                    >
                      {t("modlist.packagePart", { count: parts.length })}
                    </span>
                  );
                })()}
                {mod.manifestOnly && (
                  <span className="meta-chip" title={t("modlist.orphanTitle")}>
                    {t("modlist.orphan")}
                  </span>
                )}
              </div>
            </div>
            <div className="action-menu-wrapper">
              <button className="menu-trigger" onClick={() => onSetOpenMenuKey(isMenuOpen ? null : key)} title={t("modlist.actionsTitle")} disabled={disabled}>
                ⋮
              </button>
              {isMenuOpen && (
                <div className="action-menu">
                  {!mod.manifestOnly && (
                    <button onClick={() => { onToggle(mod); onSetOpenMenuKey(null); }}>
                      {mod.enabled ? t("bulk.disable") : t("bulk.enable")}
                    </button>
                  )}
                  {!mod.manifestOnly && (
                    <button onClick={() => { onOpenFolder(mod); onSetOpenMenuKey(null); }}>{t("modlist.openFolder")}</button>
                  )}
                  <button onClick={() => onRenameStart(mod)}>{t("modlist.rename")}</button>
                  <button onClick={() => { onReinstall(mod); onSetOpenMenuKey(null); }}>{t("modlist.reinstall")}</button>
                  <button className="danger" onClick={() => { onUninstall(mod); onSetOpenMenuKey(null); }}>{t("bulk.remove")}</button>
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}