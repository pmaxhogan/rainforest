import { mkdirSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DaemonConfig } from "../config.ts";
import type { Exec } from "../exec.ts";
import type { ReleaseVia, UpdateOutcome, Updater, UpdateTrigger } from "../interfaces.ts";
import { readCurrent, readState, writeCurrent, writeState, markVersionBad } from "../layout.ts";
import type { Logger } from "../log.ts";
import { versionDir, type AppPaths } from "../paths.ts";
import { loadSecrets } from "../secrets.ts";
import { RELEASE_PUBLIC_KEYS } from "./release-key.ts";
import {
  UpdateRejected,
  checkUpgrade,
  readReleaseTarball,
  verifyManifest,
  verifyTarball,
  type Manifest,
} from "./verify.ts";

/**
 * Self-update from signed GitHub releases.
 *
 *   poll -> fetch manifest + signature -> verify against keys embedded in THIS build ->
 *   refuse anything not strictly newer -> download tarball -> verify size and hash ->
 *   unpack to a staging directory -> run the new version's selftest -> switch the
 *   pointer -> restart. After the restart the new version must report healthy within
 *   HEALTH_WINDOW_MS, otherwise the previous version is restored and the new one is
 *   marked bad. The launcher covers the case where the new version cannot even start.
 *
 * Where the bytes come from, and nothing else, depends on the configuration:
 *
 *   - no update token (a public repository): GitHub's ordinary release download links on
 *     github.com. They are not counted against the REST API's hourly limit, which is 60
 *     requests per network address without a token and is shared by every computer and
 *     every other program behind that address. If the links cannot be read, the API is
 *     tried instead, so one of two independent routes has to work.
 *   - an update token (a private repository): the REST API only, as the links answer 404.
 *
 * Verification is the same on both routes, and a release that fails it is refused
 * outright: the other route is never asked for a second opinion.
 *
 * A computer that has just woken up often runs a due check before its network is back, so
 * a scheduled check that cannot reach anything is not a fault: it is tried again a minute
 * later, and becomes a warning only when that goes on while the computer stays awake.
 */

export const HEALTH_WINDOW_MS = 60_000;
/** How soon a scheduled check that found no network at all is tried again. */
export const OFFLINE_RETRY_MS = 60_000;
/** Tries in a row without a network, on a computer that stayed awake, before a warning. */
export const OFFLINE_WARN_AFTER = 30;
const MAX_MANIFEST_BYTES = 4096;
const MAX_SIGNATURE_BYTES = 256;

export interface UpdaterDeps {
  config: DaemonConfig;
  paths: AppPaths;
  log: Logger;
  exec: Exec;
  /** Version of the running daemon. */
  version: string;
  requestRestart(reason: string): void;
  /** True once this process is connected to the hub (the health signal). */
  isHealthy(): boolean;
  fetchFn?: typeof fetch;
  publicKeys?: readonly string[];
  nodeVersion?: string;
  nodePath?: string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

/** One place a release can be read from. */
interface ReleaseSource {
  via: ReleaseVia;
  /** The release's tag, when the source learns it before anything is downloaded. */
  tag?: string;
  /** The bytes of one release file; null when the release has no such file. */
  read(name: string, maxBytes: number): Promise<Uint8Array | null>;
}

/** One line about an error, for a log: a refusal's code and text, else the message. */
function reasonOf(error: unknown): string {
  return error instanceof UpdateRejected
    ? `${error.code}: ${error.message}`
    : [String((error as Error)?.message ?? error).slice(0, 200), noAnswerCode(error)]
        .filter((part) => part !== null)
        .join(": ");
}

/**
 * The code of a request that got no answer at all (no name lookup, no route, a dropped
 * connection), or null for any other error. fetch reports every such failure as a
 * TypeError and keeps the real reason in its cause.
 */
export function noAnswerCode(error: unknown): string | null {
  if (!(error instanceof TypeError)) return null;
  if (error.message !== "fetch failed" && error.message !== "terminated") return null;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "no answer";
}

/** Neither route could be reached: the network is down, not the release. */
class NoNetwork extends Error {
  constructor(code: string) {
    super(`no network (${code})`);
    this.name = "NoNetwork";
  }
}

/** A source could not be read. Says nothing about the release itself. */
class SourceFailed extends Error {
  /** What the read threw, unchanged. */
  readonly original: unknown;
  constructor(original: unknown) {
    super(reasonOf(original));
    this.name = "SourceFailed";
    this.original = original;
  }
}

const WEB_ORIGIN = "https://github.com";
const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLAIN_HEADERS = { accept: "application/octet-stream", "user-agent": "rainforestd-updater" };

/**
 * The tag a "latest release" download link redirects to, or null. Only one shape is
 * accepted: https://github.com/<this repository>/releases/download/<tag>/manifest.json,
 * with no port, credentials, query or fragment. Anything else, including a missing
 * header, is null and the caller treats the links as unreadable.
 */
export function releaseTagOf(repo: string, location: string | null): string | null {
  if (typeof location !== "string" || location === "") return null;
  let url: URL;
  try {
    url = new URL(location, `${WEB_ORIGIN}/`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port !== "") return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    return null;
  const prefix = `/${repo}/releases/download/`;
  if (url.pathname.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return null;
  const rest = url.pathname.slice(prefix.length).split("/");
  if (rest.length !== 2 || rest[1] !== "manifest.json") return null;
  const tag = rest[0]!;
  return RELEASE_TAG.test(tag) ? tag : null;
}

/** Read a response body, giving up as soon as it is larger than allowed. */
async function readCapped(response: Response, name: string, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = (): UpdateRejected =>
    new UpdateRejected("too_large", `${name} is larger than allowed`);
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

function timer(fn: () => void, ms: number): { cancel(): void } {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return { cancel: () => clearTimeout(handle) };
}

export function createUpdater(
  deps: UpdaterDeps,
): Updater & { confirmOrRollback(): "confirmed" | "rolled_back" | "none" } {
  const log = deps.log.child({ part: "updater" });
  const fetchFn = deps.fetchFn ?? fetch;
  const keys = deps.publicKeys ?? RELEASE_PUBLIC_KEYS;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? timer;
  let poll: { cancel(): void } | null = null;
  let health: { cancel(): void } | null = null;
  let running = false;
  let stopped = true;
  /** Scheduled checks in a row that found no network, and when the next one is due. */
  let offline = { tries: 0, due: 0 };
  const online = (): void => {
    offline = { tries: 0, due: 0 };
  };
  /** Soon while the network has only just gone, on the ordinary interval otherwise. */
  const nextCheckIn = (): number => {
    const interval = deps.config.update.check_interval_s * 1000;
    const soon = offline.tries > 0 && offline.tries < OFFLINE_WARN_AFTER;
    return soon ? Math.min(interval, OFFLINE_RETRY_MS) : interval;
  };

  const headers = (accept: string): Record<string, string> => {
    const token = loadSecrets(deps.paths)?.update_token;
    return {
      accept,
      "user-agent": "rainforestd-updater",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  };

  /**
   * Fetch one file. The first request goes to GitHub (the API host with the token, or
   * github.com with none) and answers with a redirect to a storage host; that hop is
   * followed by hand, once, over https and never with the token. The storage host is
   * not pinned: what it serves is checked against the signed manifest, and a pinned name
   * would stop every update the day GitHub moves its storage.
   */
  const fetchFile = async (
    name: string,
    url: string,
    first: Record<string, string>,
  ): Promise<Response> => {
    let response = await fetchFn(url, { headers: first, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      const parse = (): URL | null => {
        try {
          return location ? new URL(location, url) : null;
        } catch {
          return null;
        }
      };
      const next = parse();
      if (!next || next.protocol !== "https:")
        throw new UpdateRejected("download_failed", `${name}: bad redirect`);
      response = await fetchFn(next.toString(), { headers: PLAIN_HEADERS, redirect: "error" });
    }
    return response;
  };

  const download = async (asset: ReleaseAsset, maxBytes: number): Promise<Uint8Array> => {
    if (asset.size > maxBytes)
      throw new UpdateRejected("too_large", `${asset.name} is larger than allowed`);
    const response = await fetchFile(asset.name, asset.url, headers("application/octet-stream"));
    if (!response.ok)
      throw new UpdateRejected("download_failed", `${asset.name}: HTTP ${response.status}`);
    return readCapped(response, asset.name, maxBytes);
  };

  const latestAssets = async (): Promise<Map<string, ReleaseAsset> | null> => {
    const url = `https://api.github.com/repos/${deps.config.update.repo}/releases/latest`;
    const response = await fetchFn(url, { headers: headers("application/vnd.github+json") });
    if (response.status === 404) return null;
    if (!response.ok)
      throw new UpdateRejected("list_failed", `release lookup failed: HTTP ${response.status}`);
    const body = (await response.json()) as {
      assets?: { name?: unknown; url?: unknown; size?: unknown }[];
    };
    const assets = new Map<string, ReleaseAsset>();
    for (const asset of body.assets ?? []) {
      if (
        typeof asset.name === "string" &&
        typeof asset.url === "string" &&
        typeof asset.size === "number"
      ) {
        // Asset downloads only ever go to the GitHub API host.
        if (new URL(asset.url).hostname === "api.github.com")
          assets.set(asset.name, { name: asset.name, url: asset.url, size: asset.size });
      }
    }
    return assets;
  };

  const fromApi = async (): Promise<ReleaseSource | null> => {
    const assets = await latestAssets();
    if (!assets) return null;
    return {
      via: "api",
      read: async (name, maxBytes) => {
        const asset = assets.get(name);
        return asset ? download(asset, maxBytes) : null;
      },
    };
  };

  /** The download links. Null: github.com says there is no release to be seen there. */
  const fromDownloadLinks = async (): Promise<ReleaseSource | null> => {
    const repo = deps.config.update.repo;
    const latest = `${WEB_ORIGIN}/${repo}/releases/latest/download/manifest.json`;
    const response = await fetchFn(latest, { headers: PLAIN_HEADERS, redirect: "manual" });
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) return null;
    const tag =
      response.status >= 300 && response.status < 400
        ? releaseTagOf(repo, response.headers.get("location"))
        : null;
    if (!tag)
      throw new UpdateRejected(
        "list_failed",
        `release lookup failed: unexpected answer (HTTP ${response.status})`,
      );
    // Every file comes from the one release the redirect named, so a release published
    // between two requests cannot mix its files with the previous one's.
    return {
      via: "download",
      tag,
      read: async (name, maxBytes) => {
        const url = `${WEB_ORIGIN}/${repo}/releases/download/${tag}/${encodeURIComponent(name)}`;
        const file = await fetchFile(name, url, PLAIN_HEADERS);
        if (file.status === 404) {
          await file.body?.cancel().catch(() => {});
          return null;
        }
        if (!file.ok) {
          await file.body?.cancel().catch(() => {});
          throw new UpdateRejected("download_failed", `${name}: HTTP ${file.status}`);
        }
        return readCapped(file, name, maxBytes);
      },
    };
  };

  const stage = (manifest: Manifest, tarball: Uint8Array): string => {
    const files = readReleaseTarball(tarball, `rainforestd-${manifest.version}`);
    const version = files.find((f) => f.path === "VERSION");
    if (!version || Buffer.from(version.data).toString("utf8").trim() !== manifest.version) {
      throw new UpdateRejected("bad_archive", "archive VERSION does not match the manifest");
    }
    const staging = join(deps.paths.versionsDir, `.staging-${manifest.version}-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    for (const file of files) {
      const target = join(staging, ...file.path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.data, { mode: 0o644 });
    }
    return staging;
  };

  /**
   * Everything after "where from": identical for both sources. A failure to READ from the
   * source surfaces as SourceFailed; anything the release itself gets wrong (signature,
   * version, size, hash, archive, selftest) surfaces as it always did.
   */
  const applyFrom = async (
    source: ReleaseSource,
    trigger: UpdateTrigger,
  ): Promise<UpdateOutcome> => {
    const upToDate: UpdateOutcome = {
      status: "up_to_date",
      version: deps.version,
      via: source.via,
    };
    // Nothing to do, known from the tag alone. Only ever a reason to do nothing: what
    // gets installed is decided by the signed manifest below, never by a tag.
    if (source.tag === `v${deps.version}`) return upToDate;
    const read = async (name: string, maxBytes: number): Promise<Uint8Array | null> => {
      try {
        return await source.read(name, maxBytes);
      } catch (error) {
        throw new SourceFailed(error);
      }
    };
    const manifestBytes = await read("manifest.json", MAX_MANIFEST_BYTES);
    const signatureBytes = manifestBytes ? await read("manifest.sig", MAX_SIGNATURE_BYTES) : null;
    if (!manifestBytes || !signatureBytes) return upToDate;
    const signature = Buffer.from(signatureBytes).toString("utf8");
    const manifest = verifyManifest(manifestBytes, signature, keys);
    const state = readState(deps.paths);
    try {
      checkUpgrade(
        manifest,
        deps.version,
        deps.nodeVersion ?? process.version,
        Object.keys(state.bad_versions),
      );
    } catch (error) {
      if (error instanceof UpdateRejected && error.code === "not_newer") return upToDate;
      throw error;
    }
    const tarball = await read(manifest.tarball, manifest.size);
    if (!tarball)
      throw new UpdateRejected("missing_asset", "the release has no tarball for its manifest");
    verifyTarball(tarball, manifest);

    const staging = stage(manifest, tarball);
    try {
      const selftest = await deps.exec(
        deps.nodePath ?? process.execPath,
        [join(staging, "rainforestd.mjs"), "selftest"],
        {
          timeout_ms: 60_000,
          env: { RAINFOREST_HOME: deps.paths.root },
        },
      );
      if (selftest.code !== 0)
        throw new UpdateRejected("selftest_failed", "the new version failed its selftest");
      const finalDir = versionDir(deps.paths, manifest.version);
      rmSync(finalDir, { recursive: true, force: true });
      renameSync(staging, finalDir);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      if (error instanceof UpdateRejected && error.code === "selftest_failed") {
        markVersionBad(deps.paths, manifest.version, "selftest failed before switching", now());
      }
      throw error;
    }
    const previous = readCurrent(deps.paths) ?? deps.version;
    writeState(deps.paths, {
      ...readState(deps.paths),
      previous_version: previous,
      pending: { version: manifest.version, previous, since: now(), boots: 0 },
    });
    writeCurrent(deps.paths, manifest.version);
    log.info("switched to a new version", {
      from: deps.version,
      to: manifest.version,
      trigger,
      via: source.via,
    });
    return {
      status: "updated",
      from: deps.version,
      to: manifest.version,
      restart_required: true,
      via: source.via,
    };
  };

  const apply = async (trigger: UpdateTrigger): Promise<UpdateOutcome> => {
    if (!deps.config.update.enabled && trigger !== "manual") return { status: "disabled" };
    const usingApi = (reason: string): void =>
      log.warn("release download links failed; using the API", { reason });
    // Set when the links answered 404, which is usual for a repository with no release
    // yet. Worth a line only if the API then turns out to have one: that would mean the
    // links no longer work the way they did.
    let linksShowNothing = false;
    // Set when github.com gave no answer at all. Whether that says something about the
    // links or only that there is no network is known once the API has been tried.
    const linksUnreachable: string[] = [];
    const linksFailed = (error: unknown, reason: string): void => {
      if (noAnswerCode(error) === null) usingApi(reason);
      else linksUnreachable.push(reason);
    };
    const noNetworkOr = (error: unknown): unknown => {
      const code = noAnswerCode(error);
      return code === null ? error : new NoNetwork(code);
    };
    // With a token the repository is private and the links answer 404: API only.
    if (!loadSecrets(deps.paths)?.update_token) {
      let links: ReleaseSource | null = null;
      try {
        links = await fromDownloadLinks();
        linksShowNothing = links === null;
      } catch (error) {
        linksFailed(error, reasonOf(error));
      }
      if (links) {
        try {
          return await applyFrom(links, trigger);
        } catch (error) {
          // Only a failure to READ leads on to the API. A release that was read and then
          // refused stays refused, and so does anything that went wrong on this computer.
          if (!(error instanceof SourceFailed)) throw error;
          linksFailed(error.original, error.message);
        }
      }
    }
    let api: ReleaseSource | null;
    try {
      api = await fromApi();
    } catch (error) {
      if (noAnswerCode(error) === null) for (const reason of linksUnreachable) usingApi(reason);
      throw noNetworkOr(error);
    }
    for (const reason of linksUnreachable) usingApi(reason);
    if (!api) return { status: "up_to_date", version: deps.version, via: "api" };
    if (linksShowNothing) usingApi("the links show no release (HTTP 404) but the API has one");
    try {
      return await applyFrom(api, trigger);
    } catch (error) {
      throw error instanceof SourceFailed ? noNetworkOr(error.original) : error;
    }
  };

  /** One quiet line when it starts, one warning if it lasts. */
  const noteOffline = (reason: string): void => {
    // Timers stand still while a computer sleeps, so a try that comes well after it was
    // due means it slept: count from the start again.
    const slept = offline.tries > 0 && now() - offline.due > OFFLINE_RETRY_MS;
    if (offline.tries === 0) log.info("no network for the update check; trying again", { reason });
    offline.tries = slept ? 1 : offline.tries + 1;
    offline.due = now() + nextCheckIn();
    if (offline.tries === OFFLINE_WARN_AFTER)
      log.warn("still no network for update checks", { reason, tries: offline.tries });
  };

  const checkNow = async (trigger: UpdateTrigger): Promise<UpdateOutcome> => {
    if (running) return { status: "failed", reason: "an update check is already running" };
    running = true;
    try {
      const outcome = await apply(trigger);
      online();
      return outcome;
    } catch (error) {
      if (error instanceof NoNetwork && trigger === "schedule") {
        noteOffline(error.message);
        return { status: "failed", reason: error.message };
      }
      online();
      const reason =
        error instanceof UpdateRejected || error instanceof NoNetwork
          ? reasonOf(error)
          : "update check failed";
      log.warn("update rejected", { reason });
      return { status: "failed", reason };
    } finally {
      running = false;
    }
  };

  /** Decide the fate of an update this process is the first run of. */
  const confirmOrRollback = (): "confirmed" | "rolled_back" | "none" => {
    const state = readState(deps.paths);
    const pending = state.pending;
    if (!pending || pending.version !== deps.version) return "none";
    if (deps.isHealthy()) {
      const next = { ...state };
      delete next.pending;
      writeState(deps.paths, next);
      log.info("update confirmed healthy", { version: deps.version });
      return "confirmed";
    }
    if (existsSync(versionDir(deps.paths, pending.previous))) {
      markVersionBad(
        deps.paths,
        pending.version,
        "did not connect to the hub after the update",
        now(),
      );
      const next = readState(deps.paths);
      delete next.pending;
      writeState(deps.paths, next);
      writeCurrent(deps.paths, pending.previous);
      log.error("update failed its health check; rolling back", {
        from: pending.version,
        to: pending.previous,
      });
      deps.requestRestart(`rollback to ${pending.previous}`);
      return "rolled_back";
    }
    return "none";
  };

  const schedule = (ms: number): void => {
    if (stopped) return;
    poll = setTimer(() => {
      void checkNow("schedule").then((outcome) => {
        if (outcome.status === "updated" && outcome.restart_required)
          deps.requestRestart(`updated to ${outcome.to}`);
        schedule(nextCheckIn());
      });
    }, ms);
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      const pending = readState(deps.paths).pending;
      if (pending && pending.version === deps.version) {
        // Confirm as soon as healthy; the deadline decides otherwise.
        const startedAt = now();
        const tick = (): void => {
          if (stopped) return;
          if (deps.isHealthy()) {
            confirmOrRollback();
            return;
          }
          if (now() - startedAt >= HEALTH_WINDOW_MS) {
            confirmOrRollback();
            return;
          }
          health = setTimer(tick, 2000);
        };
        health = setTimer(tick, 2000);
      }
      // First check soon after start, then on the interval.
      schedule(20_000);
    },
    stop() {
      stopped = true;
      poll?.cancel();
      health?.cancel();
    },
    checkNow,
    confirmOrRollback,
  };
}
