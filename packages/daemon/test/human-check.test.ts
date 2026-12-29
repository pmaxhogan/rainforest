import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { getTool } from "@rainforest/core";
import {
  HUMAN_CHECK_OPEN_GAP_MS,
  chromeOpenCheckCommand,
  createBrowserController,
  windowsChromeCandidates,
  type ControllerDeps,
} from "../src/browser-controller.ts";
import { createRouter } from "../src/flows/index.ts";
import type { Logger } from "../src/log.ts";
import { sampleConfig } from "./fakes.ts";
import { tmpPaths } from "./helpers.ts";

/**
 * The hand-off of the store's "continue shopping" check: the page is opened in a NORMAL
 * tab for the owner. These tests never start a browser: the spawn is a recording fake.
 */

const CHECK = "https://www.amazon.com/checkpoint/continue?return_to=%2Fgp%2Fcart&k=1";
const MAC_BINARY = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const WIN_BINARY = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const WIN_ENV = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
};

interface Spawned {
  file: string;
  args: string[];
  options: Record<string, unknown>;
  child: EventEmitter & { pid?: number; unref(): void };
}

function rig(
  platform: NodeJS.Platform,
  options: { exists?: (path: string) => boolean; pid?: number | undefined; throws?: boolean } = {},
) {
  const spawned: Spawned[] = [];
  const lines: { level: string; msg: string; fields: string }[] = [];
  const at =
    (level: string) =>
    (msg: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, msg, fields: JSON.stringify(fields ?? {}) });
    };
  const log: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: () => log,
  };
  let clock = 5_000_000;
  const pid = "pid" in options ? options.pid : 4242;
  const deps: ControllerDeps = {
    config: sampleConfig(),
    paths: tmpPaths(platform),
    log,
    now: () => clock,
    env: platform === "win32" ? WIN_ENV : {},
    fileExists: options.exists ?? ((path) => path === MAC_BINARY || path === WIN_BINARY),
    spawn: ((file: string, args: string[], spawnOptions: Record<string, unknown>) => {
      if (options.throws) throw new Error("spawn EACCES");
      const child = Object.assign(new EventEmitter(), { unref: () => {} }) as Spawned["child"];
      if (pid !== undefined) child.pid = pid;
      spawned.push({ file, args, options: spawnOptions, child });
      return child;
    }) as unknown as NonNullable<ControllerDeps["spawn"]>,
  };
  const controller = createBrowserController(deps);
  return { controller, paths: deps.paths, spawned, lines, advance: (ms: number) => (clock += ms) };
}

describe("opening the check for the owner", () => {
  test("macOS: the browser binary gets the profile and the exact address, with no shell", () => {
    const r = rig("darwin");
    expect(r.controller.openHumanCheck(CHECK)).toBe(true);
    expect(r.spawned).toHaveLength(1);
    expect(r.spawned[0]!.file).toBe(MAC_BINARY);
    expect(r.spawned[0]!.args).toEqual(["--profile-directory=Default", CHECK]);
    expect(r.spawned[0]!.options.shell).toBeUndefined();
    expect(r.spawned[0]!.options.detached).toBe(true);
  });

  test("Windows: chrome.exe is started directly and the address never goes through cmd.exe", () => {
    const r = rig("win32");
    expect(r.controller.openHumanCheck(CHECK)).toBe(true);
    expect(r.spawned).toHaveLength(1);
    // The address holds "&", which cmd.exe reads as "and then run this": it must arrive
    // as one argument of the browser itself.
    expect(CHECK).toContain("&");
    expect(r.spawned[0]!.file).toBe(WIN_BINARY);
    expect(r.spawned[0]!.args).toEqual(["--profile-directory=Default", CHECK]);
    expect(r.spawned[0]!.options.shell).toBeUndefined();
    const everything = [r.spawned[0]!.file, ...r.spawned[0]!.args].join(" ").toLowerCase();
    expect(everything).not.toContain("cmd");
    expect(everything).not.toContain("start");
  });

  test("Windows without a browser binary to start: nothing is opened and nothing is claimed", () => {
    const r = rig("win32", { exists: () => false });
    expect(r.controller.openHumanCheck(CHECK)).toBe(false);
    expect(r.spawned).toHaveLength(0);
    expect(r.lines.filter((l) => l.level === "warn").map((l) => l.msg)).toEqual([
      "human check not opened",
    ]);
  });

  test("macOS without the browser binary: nothing is opened", () => {
    const r = rig("darwin", { exists: () => false });
    expect(r.controller.openHumanCheck(CHECK)).toBe(false);
    expect(r.spawned).toHaveLength(0);
  });

  test("an address that is not the store's check page is never opened, whoever asks", () => {
    const refused = [
      "https://www.amazon.com/ap/signin",
      "https://www.amazon.com/gp/buy/spc/handlers/display.html",
      "https://www.example.com/checkpoint/continue",
      "http://www.amazon.com/checkpoint/continue",
      "https://www.amazon.com/errors/validateCaptcha",
      "",
    ];
    expect(refused).toHaveLength(6);
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const r = rig(platform);
      for (const url of refused) expect(r.controller.openHumanCheck(url), url).toBe(false);
      expect(r.spawned).toHaveLength(0);
    }
  });

  test("at most one check tab in ten minutes", () => {
    expect(HUMAN_CHECK_OPEN_GAP_MS).toBe(600_000);
    const r = rig("darwin");
    expect(r.controller.openHumanCheck(CHECK)).toBe(true);
    r.advance(599_000);
    expect(r.controller.openHumanCheck(CHECK)).toBe(false);
    expect(r.spawned).toHaveLength(1);
    r.advance(1_000);
    expect(r.controller.openHumanCheck(CHECK)).toBe(true);
    expect(r.spawned).toHaveLength(2);
  });

  test("a start that fails is not reported as an open tab and does not use up the ten minutes", () => {
    const noPid = rig("darwin", { pid: undefined });
    expect(noPid.controller.openHumanCheck(CHECK)).toBe(false);
    // The failure arrives later as an event; with nobody listening it would end the daemon.
    expect(() => noPid.spawned[0]!.child.emit("error", new Error("spawn ENOENT"))).not.toThrow();
    expect(noPid.controller.openHumanCheck(CHECK)).toBe(false);
    expect(noPid.spawned).toHaveLength(2);

    const throwing = rig("darwin", { throws: true });
    expect(throwing.controller.openHumanCheck(CHECK)).toBe(false);
  });

  test("the log names the path only, never the rest of the address", () => {
    const r = rig("darwin");
    r.controller.openHumanCheck(CHECK);
    const opened = r.lines.find((l) => l.msg === "human check opened in a normal tab");
    expect(opened?.fields).toBe('{"path":"/checkpoint/continue"}');
    expect(JSON.stringify(r.lines)).not.toContain("return_to");
  });

  test("the ordinary hand-off survives a browser that cannot be started", () => {
    const r = rig("darwin", { pid: undefined });
    r.controller.showOnScreen("https://www.amazon.com/gp/cart/view.html");
    expect(r.spawned).toHaveLength(1);
    expect(() => r.spawned[0]!.child.emit("error", new Error("spawn ENOENT"))).not.toThrow();
  });
});

describe("chromeOpenCheckCommand", () => {
  const chrome = sampleConfig().chrome;
  const deps = { exists: (path: string) => path === WIN_BINARY, env: WIN_ENV };

  test("Windows looks in the usual install folders, in this order", () => {
    expect(windowsChromeCandidates(WIN_ENV)).toEqual([
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Users\\someone\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
    ]);
    expect(windowsChromeCandidates({})).toEqual([]);
  });

  test("Windows: a configured binary is used only if it is an absolute path that exists", () => {
    const configured = { ...chrome, executable_path: "D:\\Apps\\chrome.exe" };
    expect(
      chromeOpenCheckCommand("win32", configured, CHECK, { ...deps, exists: () => true })?.file,
    ).toBe("D:\\Apps\\chrome.exe");
    expect(chromeOpenCheckCommand("win32", configured, CHECK, deps)).toBeNull();
    const relative = { ...chrome, executable_path: "chrome.exe" };
    expect(
      chromeOpenCheckCommand("win32", relative, CHECK, { ...deps, exists: () => true }),
    ).toBeNull();
  });

  test("a user data folder from the config is passed along", () => {
    const withDir = { ...chrome, user_data_dir: "C:\\Profiles\\main" };
    expect(chromeOpenCheckCommand("win32", withDir, CHECK, deps)?.args).toEqual([
      "--profile-directory=Default",
      "--user-data-dir=C:\\Profiles\\main",
      CHECK,
    ]);
  });

  test("Linux starts the browser by name, still without a shell", () => {
    expect(
      chromeOpenCheckCommand("linux", chrome, CHECK, { exists: () => false, env: {} }),
    ).toEqual({
      file: "google-chrome",
      args: ["--profile-directory=Default", CHECK],
    });
  });
});

describe("resuming once the owner cleared the check", () => {
  const call = (r: ReturnType<typeof rig>, args: Record<string, unknown>) =>
    createRouter(r.controller).call(getTool("resume_after_check")!, args, {
      id: "call-1",
      deadline_ms: 1000,
      signal: new AbortController().signal,
    });
  const said = { browser: "Desk", owner_cleared_it: true };

  test("ends the cool-down, saves that, and starts no browser", async () => {
    const r = rig("darwin");
    r.controller.pacer().coolDown("soft_challenge");
    expect(r.controller.status().cooling_down_until).not.toBeNull();
    expect((await call(r, said)).data).toMatchObject({ changed: true });
    expect(r.controller.status().cooling_down_until).toBeNull();
    const saved = JSON.parse(readFileSync(join(r.paths.root, "pacing.json"), "utf8"));
    expect(saved.coolingDownUntil).toBe(0);
    expect(r.spawned).toEqual([]);
    expect((await call(r, said)).data).toMatchObject({ changed: false });
  });

  test("refuses for a captcha, and without the owner's word", async () => {
    const r = rig("darwin");
    r.controller.pacer().coolDown("captcha");
    await expect(call(r, said)).rejects.toMatchObject({ payload: { code: "throttled" } });
    await expect(call(r, { browser: "Desk" })).rejects.toMatchObject({
      payload: { code: "invalid_arguments" },
    });
    expect(r.controller.status().cooling_down_until).not.toBeNull();
    const input = getTool("resume_after_check")!.input;
    expect(input.safeParse(said).success).toBe(true);
    expect(input.safeParse({ browser: "Desk", owner_cleared_it: false }).success).toBe(false);
    expect(input.safeParse({ owner_cleared_it: true }).success).toBe(false);
  });
});
