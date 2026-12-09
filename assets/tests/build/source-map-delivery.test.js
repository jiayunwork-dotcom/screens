/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, __dirname, process, Buffer, jest */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} = require("@jest/globals");

const {
  CHANNEL_WEB,
  CHANNEL_DUP,
  getSentrySettings,
  getReleaseName,
  stripSourceMappingReference,
  cleanupOutputDirectory,
  SourceMapDeliveryPlugin,
} = require("../../build/source-map-delivery");

// Mock the Sentry webpack plugin before the webpack config is loaded so the
// wiring tests can inspect the options each channel passes to it.
const sentryMock = jest.fn((options) => ({
  apply() {},
  __sentryOptions: options,
}));
jest.mock("@sentry/webpack-plugin", () => ({
  sentryWebpackPlugin: sentryMock,
}));

const webpackConfig = require("../../webpack.config.js");

const SENTRY_ENV_KEYS = [
  "SENTRY_AUTH_TOKEN",
  "SENTRY_ORG",
  "SENTRY_PROJECT",
  "SENTRY_URL",
  "SENTRY_RELEASE",
];

describe("getSentrySettings", () => {
  beforeEach(() => {
    for (const key of SENTRY_ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of SENTRY_ENV_KEYS) delete process.env[key];
  });

  test("is disabled when no Sentry variables are configured", () => {
    expect(getSentrySettings({})).toMatchObject({ enabled: false });
    expect(getSentrySettings(process.env).enabled).toBe(false);
  });

  test("is disabled unless auth token, org and project are all present", () => {
    expect(
      getSentrySettings({ SENTRY_AUTH_TOKEN: "token", SENTRY_ORG: "org" }),
    ).toMatchObject({ enabled: false });
    expect(
      getSentrySettings({ SENTRY_ORG: "org", SENTRY_PROJECT: "proj" }),
    ).toMatchObject({ enabled: false });
    expect(
      getSentrySettings({
        SENTRY_AUTH_TOKEN: "token",
        SENTRY_ORG: "org",
        SENTRY_PROJECT: "",
      }),
    ).toMatchObject({ enabled: false });
  });

  test("is enabled with the resolved connection settings when fully configured", () => {
    const settings = getSentrySettings({
      SENTRY_AUTH_TOKEN: "mock-token",
      SENTRY_ORG: "mock-org",
      SENTRY_PROJECT: "mock-project",
      SENTRY_URL: "http://127.0.0.1:18790",
    });
    expect(settings).toEqual({
      enabled: true,
      authToken: "mock-token",
      org: "mock-org",
      project: "mock-project",
      url: "http://127.0.0.1:18790",
    });
  });

  test("defaults the Sentry URL to sentry.io", () => {
    expect(
      getSentrySettings({
        SENTRY_AUTH_TOKEN: "t",
        SENTRY_ORG: "o",
        SENTRY_PROJECT: "p",
      }).url,
    ).toBe("https://sentry.io");
  });
});

describe("getReleaseName", () => {
  test("gives the web and DUP channels distinct releases for the same revision", () => {
    const web = getReleaseName(CHANNEL_WEB, {}, "a0ee4c0");
    const dup = getReleaseName(CHANNEL_DUP, {}, "a0ee4c0");
    expect(web).toBe("screens-web-a0ee4c0");
    expect(dup).toBe("screens-dup-a0ee4c0");
    expect(web).not.toBe(dup);
  });

  test("tags a release with SENTRY_RELEASE when provided", () => {
    expect(getReleaseName(CHANNEL_DUP, { SENTRY_RELEASE: "ci-build-42" })).toBe(
      "screens-dup-ci-build-42",
    );
  });
});

describe("stripSourceMappingReference", () => {
  test("removes the JS sourceMappingURL trailer without touching code", () => {
    const bundle = "var x=1;console.log(x);\n//# sourceMappingURL=dup.js.map";
    expect(stripSourceMappingReference(bundle, "js")).toBe(
      "var x=1;console.log(x);\n",
    );
  });

  test("removes indented and repeated JS mapping comments", () => {
    const bundle =
      "code();\n  //# sourceMappingURL=js/chunk.js.map\nother();\n//# sourceMappingURL=chunk.js.map";
    const stripped = stripSourceMappingReference(bundle, "js");
    expect(stripped).not.toContain("sourceMappingURL");
    expect(stripped).toContain("code();");
    expect(stripped).toContain("other();");
  });

  test("removes the CSS sourceMappingURL comment", () => {
    const css = ".dup{color:red}\n/*# sourceMappingURL=packaged_dup.css.map*/";
    expect(stripSourceMappingReference(css, "css")).toBe(".dup{color:red}\n");
  });

  test("leaves content without mapping references unchanged", () => {
    const css = ".dup{font-family:Inter}";
    expect(stripSourceMappingReference(css, "css")).toBe(css);
    const js = "const answer = 42;";
    expect(stripSourceMappingReference(js, "js")).toBe(js);
  });
});

describe("cleanupOutputDirectory", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "smd-cleanup-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("deletes maps and strips mapping URLs while preserving other assets", async () => {
    fs.mkdirSync(path.join(tmpDir, "js"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "css"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "images"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "fonts"), { recursive: true });

    const jsBundle =
      "function app(){return 1}\n//# sourceMappingURL=dup.js.map";
    const cssBundle = ".app{display:flex}\n/*# sourceMappingURL=dup.css.map*/";
    const svgBytes = Buffer.from("<svg>GL-B</svg>");
    const fontBytes = Buffer.from("FONT-BYTES");

    fs.writeFileSync(path.join(tmpDir, "js", "dup.js"), jsBundle);
    fs.writeFileSync(path.join(tmpDir, "js", "dup.js.map"), "{}");
    fs.writeFileSync(path.join(tmpDir, "css", "dup.css"), cssBundle);
    fs.writeFileSync(path.join(tmpDir, "css", "dup.css.map"), "{}");
    fs.writeFileSync(path.join(tmpDir, "images", "GL-B.svg"), svgBytes);
    fs.writeFileSync(
      path.join(tmpDir, "fonts", "Inter-Regular.woff2"),
      fontBytes,
    );

    const stats = await cleanupOutputDirectory(tmpDir);

    expect(stats).toEqual({
      mapsDeleted: 2,
      filesStripped: 2,
      jsCssChecked: 2,
    });
    expect(fs.existsSync(path.join(tmpDir, "js", "dup.js.map"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "css", "dup.css.map"))).toBe(false);
    expect(
      fs.readFileSync(path.join(tmpDir, "js", "dup.js"), "utf8"),
    ).not.toContain("sourceMappingURL");
    expect(
      fs.readFileSync(path.join(tmpDir, "css", "dup.css"), "utf8"),
    ).not.toContain("sourceMappingURL");
    // Non-map deliverables are untouched, byte for byte.
    expect(fs.readFileSync(path.join(tmpDir, "images", "GL-B.svg"))).toEqual(
      svgBytes,
    );
    expect(
      fs.readFileSync(path.join(tmpDir, "fonts", "Inter-Regular.woff2")),
    ).toEqual(fontBytes);
  });

  test("is a no-op success on an empty directory", async () => {
    await expect(cleanupOutputDirectory(tmpDir)).resolves.toEqual({
      mapsDeleted: 0,
      filesStripped: 0,
      jsCssChecked: 0,
    });
  });
});

describe("SourceMapDeliveryPlugin", () => {
  test("runs cleanup on the compilation output path after emit", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "smd-plugin-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "app.js"),
        "code\n//# sourceMappingURL=app.js.map",
      );
      fs.writeFileSync(path.join(tmpDir, "app.js.map"), "{}");

      let handler;
      const compiler = {
        hooks: {
          afterEmit: {
            tapPromise: (_name, fn) => {
              handler = fn;
            },
          },
        },
      };
      const plugin = new SourceMapDeliveryPlugin();
      plugin.apply(compiler);
      expect(typeof handler).toBe("function");

      await handler({ outputOptions: { path: tmpDir } });

      expect(fs.existsSync(path.join(tmpDir, "app.js.map"))).toBe(false);
      expect(
        fs.readFileSync(path.join(tmpDir, "app.js"), "utf8"),
      ).not.toContain("sourceMappingURL");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("webpack.config delivery wiring", () => {
  beforeEach(() => {
    for (const key of SENTRY_ENV_KEYS) delete process.env[key];
    sentryMock.mockClear();
  });

  afterEach(() => {
    for (const key of SENTRY_ENV_KEYS) delete process.env[key];
  });

  test("builds the web channel into priv/static and the DUP channel into priv/dup_static", () => {
    const webConfig = webpackConfig({}, { mode: "production" });
    const dupConfig = webpackConfig({ package: "dup" }, { mode: "production" });

    expect(webConfig.output.path).toBe(
      path.resolve(__dirname, "../../../priv/static"),
    );
    expect(dupConfig.output.path).toBe(
      path.resolve(__dirname, "../../../priv/dup_static"),
    );
    // Clean the channel output so a renamed/removed static asset cannot linger.
    expect(webConfig.output.clean).toBe(true);
    expect(dupConfig.output.clean).toBe(true);
    expect(webConfig.devtool).toBe("source-map");
    expect(dupConfig.devtool).toBe("source-map");
  });

  test("always registers the delivery cleanup plugin for production builds", () => {
    const webConfig = webpackConfig({}, { mode: "production" });
    const dupConfig = webpackConfig({ package: "dup" }, { mode: "production" });
    for (const config of [webConfig, dupConfig]) {
      expect(
        config.plugins.some(
          (plugin) => plugin.constructor.name === "SourceMapDeliveryPlugin",
        ),
      ).toBe(true);
    }
  });

  test("does not instantiate the Sentry upload plugin when Sentry is unconfigured", () => {
    webpackConfig({}, { mode: "production" });
    webpackConfig({ package: "dup" }, { mode: "production" });
    expect(sentryMock).not.toHaveBeenCalled();
  });

  test("configures the Sentry plugin with isolated per-channel release names", () => {
    process.env.SENTRY_AUTH_TOKEN = "token";
    process.env.SENTRY_ORG = "org";
    process.env.SENTRY_PROJECT = "project";
    sentryMock.mockImplementation((options) => ({
      apply() {},
      __sentryOptions: options,
    }));

    const webConfig = webpackConfig({}, { mode: "production" });
    const dupConfig = webpackConfig({ package: "dup" }, { mode: "production" });

    expect(sentryMock).toHaveBeenCalledTimes(2);
    const webOptions = sentryMock.mock.calls[0][0];
    const dupOptions = sentryMock.mock.calls[1][0];

    expect(webOptions.authToken).toBe("token");
    expect(webOptions.org).toBe("org");
    expect(webOptions.project).toBe("project");
    expect(webOptions.telemetry).toBe(false);
    expect(webOptions.release.name).toMatch(/^screens-web-/);
    expect(dupOptions.release.name).toMatch(/^screens-dup-/);
    expect(webOptions.release.name).not.toBe(dupOptions.release.name);
    // Both channels describe the same commit, with only the channel prefix differing.
    expect(webOptions.release.name.replace("screens-web-", "")).toBe(
      dupOptions.release.name.replace("screens-dup-", ""),
    );

    // The mocked plugin objects are the ones placed in each config.
    expect(webConfig.plugins).toContain(sentryMock.mock.results[0].value);
    expect(dupConfig.plugins).toContain(sentryMock.mock.results[1].value);
  });

  test("registers neither cleanup nor Sentry upload for development/watch builds", () => {
    process.env.SENTRY_AUTH_TOKEN = "token";
    process.env.SENTRY_ORG = "org";
    process.env.SENTRY_PROJECT = "project";
    const config = webpackConfig({}, { mode: "development" });
    expect(
      config.plugins.some(
        (plugin) => plugin.constructor.name === "SourceMapDeliveryPlugin",
      ),
    ).toBe(false);
    expect(sentryMock).not.toHaveBeenCalled();
  });
});

describe("build_dup_client_package.sh", () => {
  test("passes POSIX sh syntax checks (dash)", () => {
    const scriptPath = path.resolve(
      __dirname,
      "../../../scripts/build_dup_client_package.sh",
    );
    expect(fs.existsSync(scriptPath)).toBe(true);
    expect(() =>
      execFileSync("sh", ["-n", scriptPath], { stdio: "pipe" }),
    ).not.toThrow();
  });
});
