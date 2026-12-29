import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import {
  BrowserSession,
  EmbeddedBroker,
  ExternalBroker,
  Pacer,
  type ResumeOutcome,
  emptyPacingState,
  humanCheckUrl,
  portInUse,
  sanitizeBounds,
  type Broker,
  type CallLimits,
  type PacingState,
  type PageContext,
  type WindowBounds,
} from "@rainforest/browser";
import { classifyInterstitial } from "@rainforest/parsers";
import { RfError } from "@rainforest/core";
import { pacingOverrides, type DaemonConfig } from "./config.ts";
import { atomicWriteJson } from "./fsutil.ts";
import type { BrowserController, BrowserStatus } from "./interfaces.ts";
import type { Logger } from "./log.ts";
import { createPageArchive } from "./page-archive.ts";
import type { AppPaths } from "./paths.ts";
import { loadSecrets } from "./secrets.ts";

/** How many 1.5 s polls to give a running browser before launching it again. */
const RUNNING_GRACE_POLLS = 12;

/** Is the browser process running? Unknown counts as running (wait before launching). */
export async function browserRunning(platform: NodeJS.Platform): Promise<boolean> {
  const { execFile } = await import("node:child_process");
  const run = (file: string, args: string[]): Promise<{ code: number; stdout: string }> =>
    new Promise((resolve) => {
      execFile(file, args, { windowsHide: true, timeout: 8000 }, (error, stdout) => {
        const code = error ? (error as { code?: unknown }).code : 0;
        resolve({ code: typeof code === "number" ? code : 127, stdout: String(stdout ?? "") });
      });
    });
  try {
    if (platform === "darwin") {
      const result = await run("/usr/bin/pgrep", ["-x", "Google Chrome"]);
      return result.code !== 1; // 1 = no match
    }
    if (platform === "win32") {
      const result = await run("tasklist", ["/FI", "IMAGENAME eq chrome.exe", "/NH"]);
      return result.code !== 0 || /chrome\.exe/i.test(result.stdout);
    }
    return (await run("pgrep", ["-f", "chrome"])).code !== 1;
  } catch {
    return true;
  }
}

/**
 * Owns the broker connection, the pacer and the single browser session of this computer.
 * Attach is on demand; the session detaches after `idle_detach_s` without a call.
 */

const INSTANCE_WAIT_MS = 45_000;

/** What a flow uses of the browser session: one unit of work at a time, with the tab. */
export interface FlowSession {
  run<T>(
    work: (ctx: PageContext) => Promise<T>,
    maxQueue?: number,
    limits?: CallLimits,
  ): Promise<T>;
}

export interface SessionProvider {
  /** The session, created on first use. Throws a structured error when not set up. */
  session(): Promise<FlowSession>;
  pacer(): Pacer;
  setSignedIn(value: boolean | null): void;
  /** Hand a page to the human: a normal, non-automation tab brought to the front. */
  showOnScreen(url: string): void;
  /** The owner says the soft check is cleared: end its cool-down (see Pacer.resume). */
  resumeAfterCheck(): ResumeOutcome;
}

export interface ControllerDeps {
  config: DaemonConfig;
  paths: AppPaths;
  log: Logger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Starts the browser for a hand-off. Tests pass a recorder: none of them opens a tab. */
  spawn?: typeof spawn;
  fileExists?: (path: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

/** The store's check is opened for the owner at most once in this long. */
export const HUMAN_CHECK_OPEN_GAP_MS = 10 * 60_000;

/** Where Chrome is installed on Windows when the config does not name a binary. */
export function windowsChromeCandidates(env: NodeJS.ProcessEnv): string[] {
  return [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
    .filter((root): root is string => typeof root === "string" && root !== "")
    .map((root) => win32.join(root, "Google", "Chrome", "Application", "chrome.exe"));
}

/**
 * The command that opens the store's check page in a NORMAL tab, or null when that cannot
 * be done without a shell. Unlike a typed hand-off target, this address is whatever the
 * store redirected to and may hold any character, so it is only ever one argument of the
 * browser binary itself. It never goes through cmd.exe, where "&" starts a second command:
 * on Windows the binary must be found as an absolute path that exists, or nothing is opened.
 */
export function chromeOpenCheckCommand(
  platform: NodeJS.Platform,
  chrome: DaemonConfig["chrome"],
  url: string,
  deps: { exists: (path: string) => boolean; env: NodeJS.ProcessEnv },
): { file: string; args: string[] } | null {
  const profile = `--profile-directory=${chrome.profile_directory}`;
  const extra = chrome.user_data_dir ? [`--user-data-dir=${chrome.user_data_dir}`] : [];
  const args = [profile, ...extra, url];
  if (platform === "win32") {
    const binary = chrome.executable_path
      ? [chrome.executable_path].filter((path) => win32.isAbsolute(path)).find(deps.exists)
      : windowsChromeCandidates(deps.env).find(deps.exists);
    return binary ? { file: binary, args } : null;
  }
  if (platform === "darwin") {
    const binary =
      chrome.executable_path ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    return deps.exists(binary) ? { file: binary, args } : null;
  }
  return { file: chrome.executable_path ?? "google-chrome", args };
}

export function chromeLaunchCommand(
  platform: NodeJS.Platform,
  chrome: DaemonConfig["chrome"],
): { file: string; args: string[] } {
  const profile = `--profile-directory=${chrome.profile_directory}`;
  const extra = chrome.user_data_dir ? [`--user-data-dir=${chrome.user_data_dir}`] : [];
  if (platform === "darwin") {
    // -g: do not bring to the foreground; -j: launch hidden. With Chrome already
    // running this hands the arguments to it without activating the app.
    const app = chrome.executable_path ?? "Google Chrome";
    return {
      file: "/usr/bin/open",
      args: ["-g", "-j", "-n", "-a", app, "--args", profile, ...extra, "--no-first-run"],
    };
  }
  if (platform === "win32") {
    const exe = chrome.executable_path ?? "chrome.exe";
    // `start /min` launches minimized and does not take the foreground.
    return {
      file: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        "start",
        '""',
        "/min",
        exe,
        profile,
        ...extra,
        "--no-first-run",
        "--start-minimized",
      ],
    };
  }
  return {
    file: chrome.executable_path ?? "google-chrome",
    args: [profile, ...extra, "--no-first-run"],
  };
}

/** Open a URL in a NORMAL tab of the configured profile and bring the browser forward. */
export function chromeOpenUrlCommand(
  platform: NodeJS.Platform,
  chrome: DaemonConfig["chrome"],
  url: string,
): { file: string; args: string[] } {
  const profile = `--profile-directory=${chrome.profile_directory}`;
  const extra = chrome.user_data_dir ? [`--user-data-dir=${chrome.user_data_dir}`] : [];
  if (platform === "darwin") {
    const binary =
      chrome.executable_path ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    return { file: binary, args: [profile, ...extra, url] };
  }
  if (platform === "win32") {
    const exe = chrome.executable_path ?? "chrome.exe";
    return {
      file: "cmd.exe",
      args: ["/d", "/s", "/c", "start", '""', exe, profile, ...extra, url],
    };
  }
  return { file: chrome.executable_path ?? "google-chrome", args: [profile, ...extra, url] };
}

export function createBrowserController(
  deps: ControllerDeps,
): BrowserController & SessionProvider & { openHumanCheck(url: string): boolean } {
  const { config, paths } = deps;
  const log = deps.log.child({ part: "browser" });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const spawnFn = deps.spawn ?? spawn;

  /**
   * Start the browser for a hand-off and report whether it started. A start that fails
   * says so later, as an "error" event: with no listener that event would end the daemon.
   */
  const startBrowser = (command: { file: string; args: string[] }, hide: boolean): boolean => {
    try {
      const child = spawnFn(command.file, command.args, {
        detached: true,
        stdio: "ignore",
        ...(hide ? { windowsHide: true } : {}),
      });
      child.on("error", (error) => {
        log.warn("could not start the browser for a hand-off", {
          error: String((error as Error).message).slice(0, 200),
        });
      });
      child.unref();
      return child.pid !== undefined;
    } catch (error) {
      log.warn("could not start the browser for a hand-off", {
        error: String((error as Error).message).slice(0, 200),
      });
      return false;
    }
  };

  let lastHumanCheckOpenAt = Number.NEGATIVE_INFINITY;
  /**
   * Put the store's "continue shopping" check in a normal tab for the owner. The address
   * is checked again here, whoever asks. True only if the browser really was started.
   */
  const openHumanCheck = (url: string): boolean => {
    const check = humanCheckUrl(url);
    if (!check) return false;
    if (now() - lastHumanCheckOpenAt < HUMAN_CHECK_OPEN_GAP_MS) return false;
    const command = chromeOpenCheckCommand(paths.platform, config.chrome, check, {
      exists: deps.fileExists ?? existsSync,
      env: deps.env ?? process.env,
    });
    if (!command) {
      log.warn("human check not opened", { reason: "no browser binary found to start" });
      return false;
    }
    if (!startBrowser(command, false)) return false;
    lastHumanCheckOpenAt = now();
    // The path only: the rest of the address belongs to the store and the owner.
    log.info("human check opened in a normal tab", { path: new URL(check).pathname });
    return true;
  };
  const pacingFile = join(paths.root, "pacing.json");
  let state: PacingState = emptyPacingState();
  if (existsSync(pacingFile)) {
    try {
      state = {
        ...emptyPacingState(),
        ...(JSON.parse(readFileSync(pacingFile, "utf8")) as PacingState),
      };
    } catch {
      state = emptyPacingState();
    }
  }
  const pacer = new Pacer({ state, ...pacingOverrides(config.pacing) });
  log.info("pacing limits", {
    burst_loads: pacer.limits.burst.loads,
    burst_window_s: pacer.limits.burst.windowMs / 1000,
    per_hour: pacer.limits.global.perHour,
    per_day: pacer.limits.global.perDay,
    from_config: config.pacing !== undefined,
  });
  const archive = config.page_archive.enabled
    ? createPageArchive({
        dir: paths.pagesDir,
        maxPages: config.page_archive.max_pages,
        maxBytes: config.page_archive.max_mb * 1024 * 1024,
        log,
      })
    : null;
  log.info("page archive", {
    enabled: archive !== null,
    max_pages: config.page_archive.max_pages,
    max_mb: config.page_archive.max_mb,
  });
  // What the session did lately, kept in memory so a failed call can be explained from
  // the log without turning debug logging on for everything.
  const TRACE_LINES = 400;
  const traceLines: { at: number; line: string }[] = [];
  const sessionLog = (line: string): void => {
    traceLines.push({ at: Date.now(), line });
    if (traceLines.length > TRACE_LINES) traceLines.splice(0, traceLines.length - TRACE_LINES);
    log.debug(line);
  };
  // The usable area of this computer's screen, as the browser last reported it. Kept on
  // disk so the automation window opens at that size at once after a restart.
  const screenFile = join(paths.root, "screen.json");
  let screenArea: WindowBounds | null = null;
  if (config.window.fit_screen && existsSync(screenFile)) {
    try {
      screenArea = sanitizeBounds(JSON.parse(readFileSync(screenFile, "utf8")));
    } catch {
      screenArea = null;
    }
  }
  log.info("automation window", {
    fit_screen: config.window.fit_screen,
    ...(screenArea ? { screen: screenArea } : {}),
  });
  let broker: Broker | null = null;
  let embedded: EmbeddedBroker | null = null;
  let session: BrowserSession | null = null;
  let profileConnected = false;
  let signedIn: boolean | null = null;

  const savePacing = (): void => {
    try {
      atomicWriteJson(pacingFile, pacer.state, 0o600);
    } catch (error) {
      log.warn("could not persist pacing state", { error: String((error as Error).message) });
    }
  };

  const token = (): string => {
    const secrets = loadSecrets(paths);
    if (!secrets)
      throw new RfError(
        "browser_offline",
        "this computer is not set up yet: run `rainforestd setup`",
      );
    return secrets.extension_token;
  };

  const getBroker = async (): Promise<Broker> => {
    if (broker) return broker;
    if (config.broker.mode === "embedded") {
      embedded = new EmbeddedBroker({
        port: config.broker.port,
        allowedExtensionIds: [config.chrome.extension_id],
        log: (line) => log.debug(line),
      });
      await embedded.listen();
      broker = embedded;
      return broker;
    }
    if (!(await portInUse(config.broker.port)) && config.broker.start_command) {
      // Start the operator-configured broker. Never kill or restart a running one.
      const [file, ...args] = config.broker.start_command;
      spawn(file!, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
      for (let i = 0; i < 40 && !(await portInUse(config.broker.port)); i++) await sleep(100);
    }
    broker = new ExternalBroker(config.broker.port);
    return broker;
  };

  const refreshConnected = async (): Promise<boolean> => {
    try {
      profileConnected = await (await getBroker()).hasInstance(token());
    } catch {
      profileConnected = false;
    }
    return profileConnected;
  };

  const ensureInstance = async (): Promise<void> => {
    if (await refreshConnected()) return;
    // A browser that is already running usually just needs a moment for its extension
    // to reconnect. Launching again can disturb other tools that share it, so wait first
    // and only fall back to a launch (which opens the configured profile) after that.
    if (await browserRunning(paths.platform)) {
      log.info("the browser is running but its extension is not connected; waiting for it");
      for (let i = 0; i < RUNNING_GRACE_POLLS; i++) {
        await sleep(1500);
        if (await refreshConnected()) return;
      }
    }
    const command = chromeLaunchCommand(paths.platform, config.chrome);
    log.info("the browser profile is not connected; starting the browser quietly");
    spawn(command.file, command.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    const deadline = Date.now() + INSTANCE_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(1500);
      if (await refreshConnected()) return;
    }
    throw new RfError(
      "browser_offline",
      "the browser did not come up with the automation extension connected",
    );
  };

  const getSession = async (): Promise<BrowserSession> => {
    if (session) return session;
    const b = await getBroker();
    session = new BrowserSession({
      broker: b,
      token: token(),
      extensionId: config.chrome.extension_id,
      name: "rainforest",
      pacer,
      idleDetachMs: config.idle_detach_s * 1000,
      ensureInstance,
      classify: (capture) => {
        const hit = classifyInterstitial(capture);
        return hit ? { kind: hit.kind, evidence: hit.evidence } : null;
      },
      onPacingChange: savePacing,
      // One line per wait, so the log shows how often a call waited for the budget where
      // it used to be refused, and for how long.
      onPacingWait: (wait) => {
        log.info("pacing wait", { wait_s: Math.ceil(wait.ms / 1000), for: wait.why });
      },
      // The store's "continue shopping" check goes to the owner in a normal tab; the
      // automation tab never loads it and nothing here clicks it.
      onHumanCheck: openHumanCheck,
      ...(archive ? { onPage: (seen) => archive.save(seen) } : {}),
      ...(config.window.fit_screen
        ? {
            fitScreen: {
              known: () => screenArea,
              onOpened: (opened: { outerWidth: number; outerHeight: number }) => {
                log.info("automation window opened", {
                  outer_width: opened.outerWidth,
                  outer_height: opened.outerHeight,
                  ...(screenArea ? { screen: screenArea } : {}),
                });
              },
              onChange: (area: WindowBounds) => {
                screenArea = area;
                log.info("automation window sized to the screen", { screen: area });
                try {
                  atomicWriteJson(screenFile, area, 0o600);
                } catch (error) {
                  log.warn("could not persist the screen size", {
                    error: String((error as Error).message),
                  });
                }
              },
            },
          }
        : {}),
      log: sessionLog,
    });
    return session;
  };

  return {
    async start() {
      if (config.broker.mode === "embedded") await getBroker();
      void refreshConnected();
    },
    async stop() {
      await session?.detach().catch(() => {});
      await embedded?.close().catch(() => {});
      broker = null;
      session = null;
    },
    async detach() {
      await session?.detach().catch(() => {});
    },
    status(): BrowserStatus {
      void refreshConnected();
      const until = pacer.state.coolingDownUntil;
      return {
        profile_connected: profileConnected,
        amazon_signed_in: signedIn,
        cooling_down_until: until > Date.now() ? until : null,
        budget: pacer.budget(),
        burst: pacer.burst(),
      };
    },
    pacingSummary: () => pacer.summary(),
    trace: (sinceMs) =>
      traceLines
        .filter((entry) => entry.at >= sinceMs)
        .map((entry) => `${new Date(entry.at).toISOString().slice(11, 23)} ${entry.line}`),
    session: getSession,
    pacer: () => pacer,
    setSignedIn(value) {
      signedIn = value;
    },
    resumeAfterCheck() {
      const outcome = pacer.resume();
      if (outcome.resumed) savePacing();
      log.info("resume after a check", { ...outcome });
      return outcome;
    },
    showOnScreen(url) {
      startBrowser(chromeOpenUrlCommand(paths.platform, config.chrome, url), true);
    },
    openHumanCheck,
  };
}
