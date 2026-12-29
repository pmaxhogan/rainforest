import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { parseConfig } from "../src/config.ts";
import { guardPendingUpdate, MAX_PENDING_BOOTS } from "../src/launcher.ts";
import { readCurrent, readState, writeCurrent, writeState } from "../src/layout.ts";
import { nullLogger, type Logger } from "../src/log.ts";
import { versionDir } from "../src/paths.ts";
import {
  createUpdater,
  HEALTH_WINDOW_MS,
  noAnswerCode,
  OFFLINE_RETRY_MS,
  OFFLINE_WARN_AFTER,
  releaseTagOf,
} from "../src/updater/index.ts";
import {
  UpdateRejected,
  checkUpgrade,
  readReleaseTarball,
  signatureValid,
  verifyManifest,
  verifyTarball,
} from "../src/updater/verify.ts";
import { fakeExec, tmpPaths } from "./helpers.ts";

// ---- helpers: a throwaway signing key and hand-built release archives

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const other = generateKeyPairSync("ed25519");
const OTHER_PUBLIC = other.publicKey.export({ format: "der", type: "spki" }).toString("base64");

function tarEntry(path: string, data: Buffer, type = "0", linkname = ""): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(type, 156);
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\0" + "00", 257);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding]);
}

function tarball(version: string, extra: Buffer[] = [], files?: Record<string, string>): Buffer {
  const top = `rainforestd-${version}`;
  const contents = files ?? {
    "rainforestd.mjs": "console.log('ok')\n",
    "launcher.mjs": "// launcher\n",
    "package.json": JSON.stringify({ name: "rainforestd", version, type: "module" }),
    VERSION: version,
  };
  const entries = Object.entries(contents).map(([name, body]) =>
    tarEntry(`${top}/${name}`, Buffer.from(body)),
  );
  return gzipSync(Buffer.concat([...entries, ...extra, Buffer.alloc(1024)]));
}

function release(version: string, tgz: Buffer = tarball(version), key = privateKey) {
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 1,
      version,
      tarball: `rainforestd-${version}.tgz`,
      sha256: createHash("sha256").update(tgz).digest("hex"),
      size: tgz.length,
      min_node: "22.0.0",
      created_at: "2026-01-01T00:00:00.000Z",
      commit: "a".repeat(40),
    }),
  );
  return { manifest, signature: sign(null, manifest, key).toString("base64"), tgz, version };
}

function githubFetch(
  rel: ReturnType<typeof release> | null,
  overrides: Record<string, Buffer> = {},
): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    // These tests are about the API path: the download links answer "unavailable", so
    // every check here goes through the fallback. The links have their own tests below.
    if (new URL(url).hostname === "github.com") return new Response("no", { status: 503 });
    if (url.endsWith("/releases/latest")) {
      if (!rel) return new Response("not found", { status: 404 });
      const asset = (name: string, body: Buffer) => ({
        name,
        url: `https://api.github.com/assets/${name}`,
        size: body.length,
      });
      return Response.json({
        assets: [
          asset("manifest.json", overrides["manifest.json"] ?? rel.manifest),
          asset("manifest.sig", Buffer.from(rel.signature)),
          asset(`rainforestd-${rel.version}.tgz`, overrides.tgz ?? rel.tgz),
        ],
      });
    }
    if (!rel) return new Response("not found", { status: 404 });
    if (url.endsWith("/manifest.json"))
      return new Response(new Uint8Array(overrides["manifest.json"] ?? rel.manifest));
    if (url.endsWith("/manifest.sig")) return new Response(rel.signature);
    if (url.endsWith(".tgz")) return new Response(new Uint8Array(overrides.tgz ?? rel.tgz));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const config = parseConfig({
  hub_url: "https://hub.example.com",
  device_id: "device-0001",
  device_name: "test",
  chrome: { profile_directory: "Default", extension_id: "a".repeat(32) },
  update: { repo: "example/rainforest" },
});

function setup(current = "0.1.5") {
  const paths = tmpPaths();
  mkdirSync(versionDir(paths, current), { recursive: true });
  writeCurrent(paths, current);
  const restarts: string[] = [];
  let healthy = false;
  const timers: { fn: () => void; ms: number }[] = [];
  let clock = 1_000_000;
  const exec = fakeExec();
  const make = (
    rel: ReturnType<typeof release> | null,
    version = current,
    overrides: Record<string, Buffer> = {},
    execReply?: () => { code: number },
    fetchFn?: typeof fetch,
    log: Logger = nullLogger(),
  ) =>
    createUpdater({
      config,
      paths,
      log,
      exec: execReply ? fakeExec(execReply).exec : exec.exec,
      version,
      requestRestart: (reason) => restarts.push(reason),
      isHealthy: () => healthy,
      fetchFn: fetchFn ?? githubFetch(rel, overrides),
      publicKeys: [PUBLIC],
      nodeVersion: "v26.0.0",
      now: () => clock,
      setTimer: (fn, ms) => {
        const entry = { fn, ms };
        timers.push(entry);
        return { cancel: () => timers.splice(timers.indexOf(entry), 1) };
      },
    });
  return {
    paths,
    restarts,
    timers,
    exec,
    make,
    setHealthy: (v: boolean) => (healthy = v),
    advance: (ms: number) => (clock += ms),
  };
}

describe("manifest verification", () => {
  test("accepts a correctly signed manifest", () => {
    const rel = release("0.1.9");
    expect(verifyManifest(rel.manifest, rel.signature, [PUBLIC]).version).toBe("0.1.9");
    expect(
      verifyManifest(rel.manifest, rel.signature, ["REPLACE_WITH_PUBLIC_KEY", PUBLIC]).version,
    ).toBe("0.1.9");
  });

  test("rejects a tampered manifest, a wrong key, a placeholder key and no keys", () => {
    const rel = release("0.1.9");
    const tampered = Buffer.from(rel.manifest.toString().replace("0.1.9", "0.1.8"));
    expect(() => verifyManifest(tampered, rel.signature, [PUBLIC])).toThrow(UpdateRejected);
    expect(() => verifyManifest(rel.manifest, rel.signature, [OTHER_PUBLIC])).toThrow(/signature/);
    expect(() => verifyManifest(rel.manifest, rel.signature, ["REPLACE_WITH_PUBLIC_KEY"])).toThrow(
      /signature/,
    );
    expect(() => verifyManifest(rel.manifest, rel.signature, [])).toThrow(/no release keys/);
    expect(() => verifyManifest(rel.manifest, "", [PUBLIC])).toThrow(UpdateRejected);
    expect(signatureValid(rel.manifest, "not base64 at all", [PUBLIC])).toBe(false);
  });

  test("a validly signed manifest with a mismatched tarball name is rejected", () => {
    const body = Buffer.from(
      JSON.stringify({
        schema: 1,
        version: "0.1.9",
        tarball: "rainforestd-9.9.9.tgz",
        sha256: "a".repeat(64),
        size: 10,
        min_node: "22.0.0",
        created_at: "x",
        commit: "a".repeat(40),
      }),
    );
    expect(() =>
      verifyManifest(body, sign(null, body, privateKey).toString("base64"), [PUBLIC]),
    ).toThrow(/tarball name/);
  });

  test("refuses downgrades, equal versions, bad versions and an old Node", () => {
    const manifest = verifyManifest(release("0.1.9").manifest, release("0.1.9").signature, [
      PUBLIC,
    ]);
    expect(() => checkUpgrade(manifest, "0.1.9", "v26.0.0", [])).toThrow(/not newer/);
    expect(() => checkUpgrade(manifest, "0.1.10", "v26.0.0", [])).toThrow(/not newer/);
    expect(() => checkUpgrade(manifest, "0.1.8", "v26.0.0", ["0.1.9"])).toThrow(/failed before/);
    expect(() => checkUpgrade(manifest, "0.1.8", "v20.1.0", [])).toThrow(/needs Node/);
    expect(() => checkUpgrade(manifest, "0.1.8", "v26.0.0", [])).not.toThrow();
  });
});

describe("tarball verification", () => {
  test("rejects a tampered tarball and a size mismatch", () => {
    const rel = release("0.1.9");
    const manifest = verifyManifest(rel.manifest, rel.signature, [PUBLIC]);
    expect(() => verifyTarball(rel.tgz, manifest)).not.toThrow();
    const flipped = Buffer.from(rel.tgz);
    flipped[flipped.length - 20] = flipped[flipped.length - 20]! ^ 0xff;
    expect(() => verifyTarball(flipped, manifest)).toThrow(/hash/);
    expect(() => verifyTarball(Buffer.concat([rel.tgz, Buffer.from([0])]), manifest)).toThrow(
      /size/,
    );
  });

  test("rejects links, traversal, absolute paths, foreign top-level entries and duplicates", () => {
    const top = "rainforestd-0.1.9";
    const cases: Buffer[][] = [
      [tarEntry(`${top}/evil`, Buffer.alloc(0), "2", "/etc/passwd")],
      [tarEntry(`${top}/hard`, Buffer.alloc(0), "1", `${top}/VERSION`)],
      [tarEntry(`${top}/../outside`, Buffer.from("x"))],
      [tarEntry("/abs/file", Buffer.from("x"))],
      [tarEntry("other-top/file", Buffer.from("x"))],
      [tarEntry(`${top}/a\\b`, Buffer.from("x"))],
      [tarEntry(`${top}/VERSION`, Buffer.from("0.1.9"))],
      [tarEntry("C:/windows/file", Buffer.from("x"))],
    ];
    for (const extra of cases) {
      expect(() => readReleaseTarball(tarball("0.1.9", extra), top)).toThrow(UpdateRejected);
    }
    expect(() => readReleaseTarball(Buffer.from("not gzip"), top)).toThrow(/gzip/);
    expect(() => readReleaseTarball(tarball("0.1.9", [], { "rainforestd.mjs": "x" }), top)).toThrow(
      /missing/,
    );
    expect(
      readReleaseTarball(tarball("0.1.9"), top)
        .map((f) => f.path)
        .sort(),
    ).toEqual(["VERSION", "launcher.mjs", "package.json", "rainforestd.mjs"].sort());
  });
});

describe("updater", () => {
  test("applies a newer signed release: stages, selftests, switches the pointer and records pending", async () => {
    const s = setup();
    const outcome = await s.make(release("0.1.9")).checkNow("manual");
    expect(outcome).toEqual({
      status: "updated",
      from: "0.1.5",
      to: "0.1.9",
      restart_required: true,
      via: "api",
    });
    expect(readCurrent(s.paths)).toBe("0.1.9");
    expect(readFileSync(join(versionDir(s.paths, "0.1.9"), "VERSION"), "utf8")).toBe("0.1.9");
    expect(readState(s.paths).pending).toMatchObject({
      version: "0.1.9",
      previous: "0.1.5",
      boots: 0,
    });
    expect(s.exec.calls.some((c) => c.args.includes("selftest"))).toBe(true);
  });

  test("up to date when there is no release, the same version or an older one", async () => {
    const s = setup();
    expect(await s.make(null).checkNow("manual")).toEqual({
      status: "up_to_date",
      version: "0.1.5",
      via: "api",
    });
    expect(await s.make(release("0.1.5")).checkNow("manual")).toEqual({
      status: "up_to_date",
      version: "0.1.5",
      via: "api",
    });
    expect(await s.make(release("0.1.4")).checkNow("manual")).toEqual({
      status: "up_to_date",
      version: "0.1.5",
      via: "api",
    });
    expect(readCurrent(s.paths)).toBe("0.1.5");
  });

  test("a tampered manifest, a tampered tarball and a foreign signature change nothing", async () => {
    const good = release("0.1.9");
    const tamperedManifest = Buffer.from(good.manifest.toString().replace('"size":', '"size" :'));
    const flipped = Buffer.from(good.tgz);
    flipped[100] = flipped[100]! ^ 0xff;
    const attempts = [
      setup().make(good, "0.1.5", { "manifest.json": tamperedManifest }),
      setup().make(good, "0.1.5", { tgz: flipped }),
      setup().make(release("0.1.9", tarball("0.1.9"), other.privateKey)),
    ];
    for (const updater of attempts) {
      const outcome = await updater.checkNow("manual");
      expect(outcome.status).toBe("failed");
    }
    const s = setup();
    await s.make(good, "0.1.5", { tgz: flipped }).checkNow("manual");
    expect(readCurrent(s.paths)).toBe("0.1.5");
    expect(existsSync(versionDir(s.paths, "0.1.9"))).toBe(false);
    expect(readState(s.paths).pending).toBeUndefined();
  });

  test("a failing selftest never switches and marks the version bad", async () => {
    const s = setup();
    const outcome = await s
      .make(release("0.1.9"), "0.1.5", {}, () => ({ code: 1 }))
      .checkNow("manual");
    expect(outcome.status).toBe("failed");
    expect(readCurrent(s.paths)).toBe("0.1.5");
    expect(Object.keys(readState(s.paths).bad_versions)).toEqual(["0.1.9"]);
    expect((await s.make(release("0.1.9")).checkNow("manual")).status).toBe("failed");
  });

  test("health check: confirms when connected, rolls back and marks bad when not", () => {
    const s = setup("0.1.9");
    mkdirSync(versionDir(s.paths, "0.1.5"), { recursive: true });
    writeState(s.paths, {
      bad_versions: {},
      pending: { version: "0.1.9", previous: "0.1.5", since: 1, boots: 1 },
    });
    const updater = s.make(null, "0.1.9");
    s.setHealthy(true);
    expect(updater.confirmOrRollback()).toBe("confirmed");
    expect(readState(s.paths).pending).toBeUndefined();
    expect(readCurrent(s.paths)).toBe("0.1.9");

    writeState(s.paths, {
      bad_versions: {},
      pending: { version: "0.1.9", previous: "0.1.5", since: 1, boots: 1 },
    });
    s.setHealthy(false);
    expect(updater.confirmOrRollback()).toBe("rolled_back");
    expect(readCurrent(s.paths)).toBe("0.1.5");
    expect(Object.keys(readState(s.paths).bad_versions)).toEqual(["0.1.9"]);
    expect(s.restarts).toEqual(["rollback to 0.1.5"]);
  });

  test("start() waits for health and rolls back once the window passes", () => {
    const s = setup("0.1.9");
    mkdirSync(versionDir(s.paths, "0.1.5"), { recursive: true });
    writeState(s.paths, {
      bad_versions: {},
      pending: { version: "0.1.9", previous: "0.1.5", since: 1, boots: 1 },
    });
    const updater = s.make(null, "0.1.9");
    updater.start();
    const healthTimer = () => s.timers.find((t) => t.ms === 2000)!;
    healthTimer().fn();
    expect(readCurrent(s.paths)).toBe("0.1.9");
    s.advance(HEALTH_WINDOW_MS + 1);
    healthTimer().fn();
    expect(readCurrent(s.paths)).toBe("0.1.5");
    updater.stop();
  });

  test("a pending entry for another version is left alone", () => {
    const s = setup("0.1.9");
    writeState(s.paths, {
      bad_versions: {},
      pending: { version: "0.2.0", previous: "0.1.9", since: 1, boots: 0 },
    });
    expect(s.make(null, "0.1.9").confirmOrRollback()).toBe("none");
  });
});

// ---- the download links: how a release is read when no token is configured

const REPO_WEB = "https://github.com/example/rainforest";
/** Stands in for the storage host GitHub redirects a download to. */
const STORAGE = "https://storage.example.net";

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

interface DownloadFetchOptions {
  overrides?: Record<string, Buffer>;
  /** Answers api.github.com. Left out, the API answers as it does when rate limited. */
  api?: typeof fetch;
  /** Looked at first: return a Response (or throw) to stand in for the real answer. */
  intercept?: (url: string) => Response | undefined;
}

/**
 * GitHub as the download links see it: github.com answers with redirects only and the
 * bytes come from a storage host. Every request is recorded with its authorization header.
 */
function downloadFetch(
  rel: ReturnType<typeof release> | null,
  options: DownloadFetchOptions = {},
): { fetchFn: typeof fetch; seen: { url: string; authorization: string | null }[] } {
  const seen: { url: string; authorization: string | null }[] = [];
  const body = (name: string): Buffer | null => {
    if (!rel) return null;
    if (name === "manifest.json") return options.overrides?.["manifest.json"] ?? rel.manifest;
    if (name === "manifest.sig") return Buffer.from(rel.signature);
    if (name === `rainforestd-${rel.version}.tgz`) return options.overrides?.tgz ?? rel.tgz;
    return null;
  };
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const custom = options.intercept?.(url);
    if (custom) return custom;
    const { hostname, pathname } = new URL(url);
    if (hostname === "api.github.com") {
      if (options.api) return options.api(input as string, init);
      return new Response("rate limit exceeded", { status: 403 });
    }
    if (hostname === "github.com") {
      if (!rel) return new Response("not found", { status: 404 });
      if (url === `${REPO_WEB}/releases/latest/download/manifest.json`)
        return redirectTo(`${REPO_WEB}/releases/download/v${rel.version}/manifest.json`);
      const prefix = `/example/rainforest/releases/download/v${rel.version}/`;
      const name = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
      if (body(name)) return redirectTo(`${STORAGE}/blob/${name}?key=abc`);
      return new Response("not found", { status: 404 });
    }
    if (url.startsWith(`${STORAGE}/blob/`)) {
      const bytes = body(pathname.slice("/blob/".length));
      if (bytes) return new Response(new Uint8Array(bytes));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, seen };
}

const hostsOf = (seen: { url: string }[]): string[] => seen.map((s) => new URL(s.url).hostname);

function recordingLogger(): { log: Logger; lines: { level: string; msg: string; text: string }[] } {
  const lines: { level: string; msg: string; text: string }[] = [];
  const at =
    (level: string) =>
    (msg: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, msg, text: JSON.stringify(fields ?? {}) });
    };
  const log: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: () => log,
  };
  return { log, lines };
}

describe("release download links", () => {
  test("a newer release is read from the download links; the API is never asked", async () => {
    const s = setup();
    const rel = release("0.1.9");
    const web = downloadFetch(rel);
    const recorded = recordingLogger();
    const outcome = await s
      .make(rel, "0.1.5", {}, undefined, web.fetchFn, recorded.log)
      .checkNow("schedule");
    expect(outcome).toEqual({
      status: "updated",
      from: "0.1.5",
      to: "0.1.9",
      restart_required: true,
      via: "download",
    });
    expect(readCurrent(s.paths)).toBe("0.1.9");
    // The whole conversation, in order: github.com redirects, the storage host answers.
    expect(web.seen.map((r) => r.url)).toEqual([
      "https://github.com/example/rainforest/releases/latest/download/manifest.json",
      "https://github.com/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://storage.example.net/blob/manifest.json?key=abc",
      "https://github.com/example/rainforest/releases/download/v0.1.9/manifest.sig",
      "https://storage.example.net/blob/manifest.sig?key=abc",
      "https://github.com/example/rainforest/releases/download/v0.1.9/rainforestd-0.1.9.tgz",
      "https://storage.example.net/blob/rainforestd-0.1.9.tgz?key=abc",
    ]);
    expect(hostsOf(web.seen)).not.toContain("api.github.com");
    expect(web.seen.every((r) => r.authorization === null)).toBe(true);
    // The line a live check is read for: only this path writes via "download".
    expect(recorded.lines).toContainEqual(
      expect.objectContaining({
        level: "info",
        msg: "switched to a new version",
        text: expect.stringContaining('"via":"download"'),
      }),
    );
  });

  test("the running version's tag ends the check after one request", async () => {
    const s = setup("0.1.9");
    const rel = release("0.1.9");
    const web = downloadFetch(rel);
    const outcome = await s.make(rel, "0.1.9", {}, undefined, web.fetchFn).checkNow("schedule");
    expect(outcome).toEqual({ status: "up_to_date", version: "0.1.9", via: "download" });
    expect(web.seen.map((r) => r.url)).toEqual([
      "https://github.com/example/rainforest/releases/latest/download/manifest.json",
    ]);
  });

  test("an older release is read, found not newer and nothing is downloaded or asked of the API", async () => {
    const s = setup();
    const rel = release("0.1.4");
    const web = downloadFetch(rel);
    const outcome = await s.make(rel, "0.1.5", {}, undefined, web.fetchFn).checkNow("schedule");
    expect(outcome).toEqual({ status: "up_to_date", version: "0.1.5", via: "download" });
    expect(web.seen.some((r) => r.url.endsWith(".tgz"))).toBe(false);
    expect(hostsOf(web.seen)).not.toContain("api.github.com");
    expect(readCurrent(s.paths)).toBe("0.1.5");
  });

  describe("falls back to the API when the links cannot be read", () => {
    const LATEST = `${REPO_WEB}/releases/latest/download/manifest.json`;
    const cases: [string, (url: string) => Response | undefined][] = [
      [
        "the request to github.com fails outright",
        (url) => {
          if (new URL(url).hostname === "github.com") throw new TypeError("fetch failed");
          return undefined;
        },
      ],
      [
        "github.com answers without a redirect",
        (url) => (url === LATEST ? new Response("<html>", { status: 200 }) : undefined),
      ],
      [
        "github.com answers with a server error",
        (url) => (url === LATEST ? new Response("oops", { status: 502 }) : undefined),
      ],
      [
        "github.com says there is no such release",
        (url) => (url === LATEST ? new Response("not found", { status: 404 }) : undefined),
      ],
      [
        "the redirect leaves github.com",
        (url) =>
          url === LATEST
            ? redirectTo(
                "https://github.example.net/example/rainforest/releases/download/v0.1.9/manifest.json",
              )
            : undefined,
      ],
      [
        "the redirect names another repository",
        (url) =>
          url === LATEST
            ? redirectTo("https://github.com/other/project/releases/download/v0.1.9/manifest.json")
            : undefined,
      ],
      [
        "the storage host fails while the signature is read",
        (url) =>
          url === `${STORAGE}/blob/manifest.sig?key=abc`
            ? new Response("oops", { status: 500 })
            : undefined,
      ],
      [
        "the connection drops while the tarball is read",
        (url) => {
          if (url === `${STORAGE}/blob/rainforestd-0.1.9.tgz?key=abc`)
            throw new TypeError("terminated");
          return undefined;
        },
      ],
      [
        "the storage redirect is not https",
        (url) =>
          url === `${REPO_WEB}/releases/download/v0.1.9/manifest.json`
            ? redirectTo("http://storage.example.net/blob/manifest.json")
            : undefined,
      ],
    ];
    expect(cases).toHaveLength(9);
    for (const [name, intercept] of cases) {
      test(name, async () => {
        const s = setup();
        const rel = release("0.1.9");
        const web = downloadFetch(rel, { intercept, api: githubFetch(rel) });
        const recorded = recordingLogger();
        const outcome = await s
          .make(rel, "0.1.5", {}, undefined, web.fetchFn, recorded.log)
          .checkNow("schedule");
        expect(outcome).toEqual({
          status: "updated",
          from: "0.1.5",
          to: "0.1.9",
          restart_required: true,
          via: "api",
        });
        expect(readCurrent(s.paths)).toBe("0.1.9");
        expect(hostsOf(web.seen)[0]).toBe("github.com");
        expect(hostsOf(web.seen)).toContain("api.github.com");
        expect(recorded.lines.filter((l) => l.level === "warn").map((l) => l.msg)).toEqual([
          "release download links failed; using the API",
        ]);
      });
    }
  });

  test("with no release anywhere the answer is up to date, not a failure", async () => {
    const s = setup();
    const web = downloadFetch(null, { api: githubFetch(null) });
    const outcome = await s.make(null, "0.1.5", {}, undefined, web.fetchFn).checkNow("schedule");
    expect(outcome).toEqual({ status: "up_to_date", version: "0.1.5", via: "api" });
  });

  test("a release that fails verification is refused: the API is not asked for a second opinion", async () => {
    const good = release("0.1.9");
    const foreign = release("0.1.9", tarball("0.1.9"), other.privateKey);
    const flipped = Buffer.from(good.tgz);
    flipped[100] = flipped[100]! ^ 0xff;
    const attempts: [string, ReturnType<typeof downloadFetch>][] = [
      ["a foreign signature", downloadFetch(foreign, { api: githubFetch(good) })],
      [
        "a tampered tarball",
        downloadFetch(good, { overrides: { tgz: flipped }, api: githubFetch(good) }),
      ],
    ];
    for (const [name, web] of attempts) {
      const s = setup();
      const outcome = await s.make(good, "0.1.5", {}, undefined, web.fetchFn).checkNow("schedule");
      expect(outcome.status, name).toBe("failed");
      expect(hostsOf(web.seen), name).not.toContain("api.github.com");
      expect(readCurrent(s.paths), name).toBe("0.1.5");
      expect(existsSync(versionDir(s.paths, "0.1.9")), name).toBe(false);
    }
  });

  test("a failing selftest is final too: one attempt, the version marked bad, no API", async () => {
    const s = setup();
    const rel = release("0.1.9");
    const web = downloadFetch(rel, { api: githubFetch(rel) });
    const exec = fakeExec(() => ({ code: 1 }));
    const updater = createUpdater({
      config,
      paths: s.paths,
      log: nullLogger(),
      exec: exec.exec,
      version: "0.1.5",
      requestRestart: () => {},
      isHealthy: () => false,
      fetchFn: web.fetchFn,
      publicKeys: [PUBLIC],
      nodeVersion: "v26.0.0",
    });
    expect((await updater.checkNow("schedule")).status).toBe("failed");
    expect(exec.calls.filter((c) => c.args.includes("selftest"))).toHaveLength(1);
    expect(hostsOf(web.seen)).not.toContain("api.github.com");
    expect(Object.keys(readState(s.paths).bad_versions)).toEqual(["0.1.9"]);
    expect(readCurrent(s.paths)).toBe("0.1.5");
  });

  test("something going wrong on this computer is not a reason to ask the API", async () => {
    const s = setup();
    const rel = release("0.1.9");
    const web = downloadFetch(rel, { api: githubFetch(rel) });
    const updater = createUpdater({
      config,
      paths: s.paths,
      log: nullLogger(),
      exec: async () => {
        throw new Error("spawn failed");
      },
      version: "0.1.5",
      requestRestart: () => {},
      isHealthy: () => false,
      fetchFn: web.fetchFn,
      publicKeys: [PUBLIC],
      nodeVersion: "v26.0.0",
    });
    expect(await updater.checkNow("schedule")).toEqual({
      status: "failed",
      reason: "update check failed",
    });
    expect(hostsOf(web.seen)).not.toContain("api.github.com");
    expect(readCurrent(s.paths)).toBe("0.1.5");
  });

  test("when both routes fail, the reason given is the API's own, worded as it always was", async () => {
    const rel = release("0.1.9");
    const api = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/manifest.json")) return new Response("oops", { status: 500 });
      return githubFetch(rel)(input as string, init);
    }) as typeof fetch;
    const web = downloadFetch(rel, {
      api,
      intercept: (url) =>
        new URL(url).hostname === "github.com" ? new Response("no", { status: 503 }) : undefined,
    });
    expect(
      await setup().make(rel, "0.1.5", {}, undefined, web.fetchFn).checkNow("schedule"),
    ).toEqual({ status: "failed", reason: "download_failed: manifest.json: HTTP 500" });
  });

  test("a body is cut off at the allowed size while it is read, and one that declares more is not read at all", async () => {
    const rel = release("0.1.9");
    const endless = (pulls: { n: number }, headers?: Record<string, string>): Response =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls.n++;
              controller.enqueue(new Uint8Array(1024));
            },
          },
          { highWaterMark: 0 },
        ),
        headers ? { headers } : undefined,
      );
    const manifestBlob = `${STORAGE}/blob/manifest.json?key=abc`;

    const streamed = { n: 0 };
    const first = downloadFetch(rel, {
      intercept: (url) => (url === manifestBlob ? endless(streamed) : undefined),
    });
    const recorded = recordingLogger();
    const outcome = await setup()
      .make(rel, "0.1.5", {}, undefined, first.fetchFn, recorded.log)
      .checkNow("schedule");
    // The API is "rate limited" in this fake, so the check as a whole fails.
    expect(outcome.status).toBe("failed");
    // A manifest may be 4096 bytes: five 1 KiB chunks cross it. A little slack for the
    // stream's own read-ahead, but nothing like an unbounded read.
    expect(streamed.n).toBeGreaterThanOrEqual(5);
    expect(streamed.n).toBeLessThanOrEqual(8);
    expect(recorded.lines.find((l) => l.level === "warn")?.text).toContain("too_large");

    const declared = { n: 0 };
    const second = downloadFetch(rel, {
      intercept: (url) =>
        url === manifestBlob ? endless(declared, { "content-length": "5000" }) : undefined,
    });
    expect(
      (await setup().make(rel, "0.1.5", {}, undefined, second.fetchFn).checkNow("schedule")).status,
    ).toBe("failed");
    expect(declared.n).toBe(0);
  });

  test("with a token only the API is asked, and the token goes to the API host alone", async () => {
    const s = setup();
    const rel = release("0.1.9");
    writeFileSync(
      s.paths.secretsFile,
      JSON.stringify({ extension_token: "e".repeat(32), update_token: "read-only-test-value" }),
    );
    const assetUrl = (name: string): string =>
      `https://api.github.com/repos/example/rainforest/releases/assets/${name}`;
    const names = ["manifest.json", "manifest.sig", `rainforestd-${rel.version}.tgz`];
    const sizes = [rel.manifest.length, Buffer.from(rel.signature).length, rel.tgz.length];
    const api = (async (input: unknown) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/example/rainforest/releases/latest")
        return Response.json({
          assets: names.map((name, i) => ({ name, url: assetUrl(name), size: sizes[i] })),
        });
      const name = names.find((n) => url === assetUrl(n));
      return name
        ? redirectTo(`${STORAGE}/blob/${name}?key=abc`)
        : new Response("", { status: 404 });
    }) as typeof fetch;
    const web = downloadFetch(rel, { api });
    const outcome = await s.make(rel, "0.1.5", {}, undefined, web.fetchFn).checkNow("schedule");
    expect(outcome).toMatchObject({ status: "updated", to: "0.1.9", via: "api" });
    expect([...new Set(hostsOf(web.seen))].sort()).toEqual([
      "api.github.com",
      "storage.example.net",
    ]);
    for (const request of web.seen) {
      const expected =
        new URL(request.url).hostname === "api.github.com" ? "Bearer read-only-test-value" : null;
      expect(request.authorization, request.url).toBe(expected);
    }
  });
});

describe("releaseTagOf: where a latest-release redirect may point", () => {
  const REPO = "example/rainforest";
  test("accepts only the release download path of this repository on github.com", () => {
    const accepted: [string, string][] = [
      ["https://github.com/example/rainforest/releases/download/v0.1.9/manifest.json", "v0.1.9"],
      ["/example/rainforest/releases/download/v0.1.9/manifest.json", "v0.1.9"],
      ["https://github.com/Example/Rainforest/releases/download/v12.0.3/manifest.json", "v12.0.3"],
      [
        "https://github.com/example/rainforest/releases/download/0.2.0-rc.1/manifest.json",
        "0.2.0-rc.1",
      ],
    ];
    expect(accepted).toHaveLength(4);
    for (const [location, tag] of accepted)
      expect(releaseTagOf(REPO, location), location).toBe(tag);
  });

  test("refuses everything else", () => {
    const refused: (string | null)[] = [
      null,
      "",
      "not a url",
      "http://github.com/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://github.com.example.net/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://www.github.com/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://storage.example.net/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://user@github.com/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://user:pw@github.com/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://github.com:8443/example/rainforest/releases/download/v0.1.9/manifest.json",
      "https://github.com/other/project/releases/download/v0.1.9/manifest.json",
      "https://github.com/example/rainforest-fork/releases/download/v0.1.9/manifest.json",
      "https://github.com/example/rainforest/releases/download/v0.1.9/other.json",
      "https://github.com/example/rainforest/releases/download/v0.1.9/x/manifest.json",
      "https://github.com/example/rainforest/releases/download//manifest.json",
      "https://github.com/example/rainforest/releases/download/v0.1.9/manifest.json?next=1",
      "https://github.com/example/rainforest/releases/download/v0.1.9/manifest.json#top",
      "https://github.com/example/rainforest/releases/download/v0.1.9/../../../x/manifest.json",
      "https://github.com/example/rainforest/releases/download/v0%2E1/manifest.json",
      "https://github.com/example/rainforest/releases/download/" +
        "v".repeat(65) +
        "/manifest.json",
      "https://github.com/example/rainforest/releases/tag/v0.1.9",
      "https://github.com/example/rainforest/releases/latest/download/manifest.json",
      "https://github.com/login?return_to=%2Fexample%2Frainforest",
    ];
    expect(refused).toHaveLength(23);
    for (const location of refused)
      expect(releaseTagOf(REPO, location), String(location)).toBeNull();
  });
});

describe("launcher rollback guard", () => {
  test("counts boots of a pending version, then restores the previous one", () => {
    const paths = tmpPaths();
    mkdirSync(versionDir(paths, "0.1.5"), { recursive: true });
    mkdirSync(versionDir(paths, "0.1.9"), { recursive: true });
    writeCurrent(paths, "0.1.9");
    writeState(paths, {
      bad_versions: {},
      pending: { version: "0.1.9", previous: "0.1.5", since: 1, boots: 0 },
    });
    for (let i = 1; i <= MAX_PENDING_BOOTS; i++) {
      expect(guardPendingUpdate(paths.root)).toBeNull();
      expect(readState(paths).pending?.boots).toBe(i);
    }
    expect(guardPendingUpdate(paths.root)).toBe("0.1.9");
    expect(readCurrent(paths)).toBe("0.1.5");
    expect(readState(paths).pending).toBeUndefined();
    expect(Object.keys(readState(paths).bad_versions)).toEqual(["0.1.9"]);
  });

  test("does nothing without a pending update or with a corrupt state file", () => {
    const paths = tmpPaths();
    mkdirSync(versionDir(paths, "0.1.5"), { recursive: true });
    writeCurrent(paths, "0.1.5");
    expect(guardPendingUpdate(paths.root)).toBeNull();
    writeFileSync(paths.stateFile, "{not json");
    expect(guardPendingUpdate(paths.root)).toBeNull();
    expect(readCurrent(paths)).toBe("0.1.5");
  });
});

describe("no network", () => {
  const unreachable = (code = "ENOTFOUND"): TypeError =>
    new TypeError("fetch failed", { cause: Object.assign(new Error("lookup"), { code }) });
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  function offlineSetup() {
    const s = setup();
    const recorded = recordingLogger();
    const net = { up: false };
    const rel = release("0.1.5");
    const web = downloadFetch(rel);
    const fetchFn = (async (input: unknown, init?: RequestInit) => {
      if (!net.up) throw unreachable();
      return web.fetchFn(input as string, init);
    }) as typeof fetch;
    const updater = s.make(rel, "0.1.5", {}, undefined, fetchFn, recorded.log);
    /** Run the pending timer as if it fired `late` ms after it was due. */
    const fire = async (late = 0): Promise<void> => {
      const timer = s.timers.pop()!;
      s.advance(timer.ms + late);
      timer.fn();
      await settled();
    };
    const at = (level: string) => recorded.lines.filter((l) => l.level === level);
    return { ...s, updater, net, fire, at };
  }
  const interval = config.update.check_interval_s * 1000;

  test("a scheduled check without a network is one quiet line and is tried again soon", async () => {
    const s = offlineSetup();
    s.updater.start();
    await s.fire();
    expect(s.at("warn")).toEqual([]);
    expect(s.at("info")).toHaveLength(1);
    expect(s.at("info")[0]!.text).toContain("no network (ENOTFOUND)");
    expect(s.timers.at(-1)!.ms).toBe(OFFLINE_RETRY_MS);
    await s.fire();
    expect(s.at("info")).toHaveLength(1);
    s.net.up = true;
    await s.fire();
    expect(s.at("warn")).toEqual([]);
    expect(s.timers.at(-1)!.ms).toBe(interval);
  });

  test("a lasting outage is one warning, then the ordinary interval", async () => {
    const s = offlineSetup();
    s.updater.start();
    for (let i = 1; i < OFFLINE_WARN_AFTER; i++) await s.fire();
    expect(s.at("warn")).toEqual([]);
    await s.fire();
    expect(s.at("warn").map((l) => l.msg)).toEqual(["still no network for update checks"]);
    expect(s.timers.at(-1)!.ms).toBe(interval);
    for (let i = 0; i < 40; i++) await s.fire();
    expect(s.at("warn")).toHaveLength(1);
  });

  test("a computer that keeps going back to sleep never gets to the warning", async () => {
    const s = offlineSetup();
    s.updater.start();
    for (let i = 0; i < 3 * OFFLINE_WARN_AFTER; i++) await s.fire(15 * 60_000);
    expect(s.at("warn")).toEqual([]);
  });

  test("a check somebody asked for says so at once", async () => {
    const s = offlineSetup();
    expect(await s.updater.checkNow("manual")).toEqual({
      status: "failed",
      reason: "no network (ENOTFOUND)",
    });
    expect(s.at("warn").map((l) => l.msg)).toEqual(["update rejected"]);
  });

  test("an answer that is an error is still a warning, not a missing network", async () => {
    const s = setup();
    const recorded = recordingLogger();
    const web = downloadFetch(release("0.1.9"), {
      intercept: (url) => {
        if (new URL(url).hostname === "github.com") throw unreachable("ECONNRESET");
        return undefined;
      },
    });
    const outcome = await s
      .make(null, "0.1.5", {}, undefined, web.fetchFn, recorded.log)
      .checkNow("schedule");
    expect(outcome).toEqual({
      status: "failed",
      reason: "list_failed: release lookup failed: HTTP 403",
    });
    expect(recorded.lines.filter((l) => l.level === "warn").map((l) => l.text)).toEqual([
      expect.stringContaining("fetch failed: ECONNRESET"),
      expect.stringContaining("HTTP 403"),
    ]);
  });

  test("only a request that got no answer counts as one", () => {
    expect(noAnswerCode(unreachable("EAI_AGAIN"))).toBe("EAI_AGAIN");
    expect(noAnswerCode(new TypeError("terminated"))).toBe("no answer");
    expect(noAnswerCode(unreachable("not a code"))).toBe("no answer");
    expect(noAnswerCode(new TypeError("x is not a function"))).toBeNull();
    expect(noAnswerCode(new Error("fetch failed"))).toBeNull();
    expect(noAnswerCode(new UpdateRejected("list_failed", "HTTP 403"))).toBeNull();
    expect(noAnswerCode(undefined)).toBeNull();
  });
});
