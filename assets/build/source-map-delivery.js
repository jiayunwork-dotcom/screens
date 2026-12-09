/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/* global require, module, process, __dirname */

/*
 * Build-time helpers for keeping source maps out of the artifacts that are
 * delivered to the web directory (`priv/static`) and the DUP device packages
 * (`priv/packaged`).
 *
 * Source maps are only useful for Sentry troubleshooting. The Sentry webpack
 * plugin uploads them during `afterEmit`; `SourceMapDeliveryPlugin` runs its
 * own `afterEmit` tap afterwards (plugins are registered in array order and
 * `Compiler.hooks.afterEmit` is an `AsyncSeriesHook`), so every map has already
 * been uploaded before the maps are deleted and the `sourceMappingURL`
 * references are stripped from the emitted JS/CSS.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const CHANNEL_WEB = "web";
const CHANNEL_DUP = "dup";

const SENTRY_AUTH_TOKEN_ENV = "SENTRY_AUTH_TOKEN";
const SENTRY_ORG_ENV = "SENTRY_ORG";
const SENTRY_PROJECT_ENV = "SENTRY_PROJECT";
const SENTRY_URL_ENV = "SENTRY_URL";
const SENTRY_RELEASE_ENV = "SENTRY_RELEASE";

const DEFAULT_SENTRY_URL = "https://sentry.io";

// Matches the trailing `//# sourceMappingURL=<url>` comment webpack appends to
// JS bundles when `devtool` emits an external source map. The comment is always
// the final line of the asset; matching the whole comment (but not the preceding
// newline) keeps every generated column/line position intact.
const JS_SOURCE_MAPPING_RE = /[ \t]*\/\/#\s*sourceMappingURL=[^\r\n]*/g;

// Matches the `/*# sourceMappingURL=<url> */` comment MiniCssExtractPlugin
// appends to extracted CSS.
const CSS_SOURCE_MAPPING_RE = /[ \t]*\/\*#\s*sourceMappingURL=[\s\S]*?\*\//g;

/**
 * Resolve the short SHA of the current commit. The two channels of a single
 * build run share the same commit but must be uploaded as distinct Sentry
 * releases so their diagnostic material can never be cross-used.
 *
 * @param {string} [repoRoot]
 * @returns {string}
 */
function readGitShortSha(repoRoot) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot || path.resolve(__dirname, "..", ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "local";
  }
}

/**
 * Sentry uploads are only configured when all three required variables are
 * present. When they are missing the webpack config does not instantiate the
 * Sentry plugin at all, so no release is created and no diagnostic material is
 * delivered.
 *
 * @param {NodeJS.ProcessEnv & Record<string, string|undefined>} [env]
 * @returns {{
 *   enabled: boolean,
 *   authToken: string,
 *   org: string,
 *   project: string,
 *   url: string,
 * }}
 */
function getSentrySettings(env = process.env) {
  const authToken = env[SENTRY_AUTH_TOKEN_ENV] || "";
  const org = env[SENTRY_ORG_ENV] || "";
  const project = env[SENTRY_PROJECT_ENV] || "";
  return {
    enabled: Boolean(authToken && org && project),
    authToken,
    org,
    project,
    url: env[SENTRY_URL_ENV] || DEFAULT_SENTRY_URL,
  };
}

/**
 * Build the Sentry release name for one delivery channel. The web build
 * (`js/dup.js` and the other screen entrypoints) and the DUP device build
 * (`packaged_dup.js`) are separate webpack compilations with separate output
 * directories; giving them distinct release names keeps their uploaded source
 * maps isolated even though they are produced from the same commit.
 *
 * @param {string} channel `CHANNEL_WEB` or `CHANNEL_DUP`
 * @param {NodeJS.ProcessEnv & Record<string, string|undefined>} [env]
 * @param {string} [revision] explicit revision (mostly for tests)
 * @returns {string}
 */
function getReleaseName(channel, env = process.env, revision) {
  const resolvedRevision =
    revision || env[SENTRY_RELEASE_ENV] || readGitShortSha();
  return `screens-${channel}-${resolvedRevision}`;
}

/**
 * Remove a `sourceMappingURL` reference from bundle text.
 *
 * @param {string} content
 * @param {"js"|"css"} kind
 * @returns {string}
 */
function stripSourceMappingReference(content, kind) {
  const pattern = kind === "css" ? CSS_SOURCE_MAPPING_RE : JS_SOURCE_MAPPING_RE;
  return content.replace(pattern, "");
}

/**
 * Recursively remove every `*.map` file from an output directory and strip
 * `sourceMappingURL` references from the emitted JS/CSS. Other assets
 * (images, fonts, HTML, ...) are left byte-for-byte untouched.
 *
 * @param {string} directory
 * @returns {Promise<{ mapsDeleted: number, filesStripped: number, jsCssChecked: number }>}
 */
async function cleanupOutputDirectory(directory) {
  const stats = { mapsDeleted: 0, filesStripped: 0, jsCssChecked: 0 };

  async function walk(current) {
    const entries = await fs.promises.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      if (entry.name.endsWith(".map")) {
        await fs.promises.rm(fullPath, { force: true });
        stats.mapsDeleted += 1;
        continue;
      }

      const extension = path.extname(entry.name).toLowerCase();
      if (extension !== ".js" && extension !== ".css") {
        continue;
      }

      stats.jsCssChecked += 1;
      const original = await fs.promises.readFile(fullPath, "utf8");
      const stripped = stripSourceMappingReference(
        original,
        extension === ".css" ? "css" : "js",
      );
      if (stripped !== original) {
        await fs.promises.writeFile(fullPath, stripped, "utf8");
        stats.filesStripped += 1;
      }
    }
  }

  await walk(directory);
  return stats;
}

/**
 * Webpack plugin that performs the delivery cleanup after the Sentry plugin
 * (registered earlier in the plugins array) has finished uploading.
 */
class SourceMapDeliveryPlugin {
  /**
   * @param {{ outputDir?: string, log?: (...args: unknown[]) => void }} [options]
   */
  constructor(options = {}) {
    this.outputDir = options.outputDir;
    this.log = options.log;
  }

  /**
   * @param {import("webpack").Compiler} compiler
   */
  apply(compiler) {
    compiler.hooks.afterEmit.tapPromise(
      "SourceMapDeliveryPlugin",
      async (compilation) => {
        const outputPath = this.outputDir || compilation.outputOptions.path;
        const stats = await cleanupOutputDirectory(outputPath);
        if (this.log) {
          this.log(
            `[source-map-delivery] removed ${stats.mapsDeleted} source map(s) and ` +
              `stripped sourceMappingURL from ${stats.filesStripped} of ` +
              `${stats.jsCssChecked} JS/CSS file(s) in ${outputPath}`,
          );
        }
      },
    );
  }
}

module.exports = {
  CHANNEL_WEB,
  CHANNEL_DUP,
  SENTRY_AUTH_TOKEN_ENV,
  SENTRY_ORG_ENV,
  SENTRY_PROJECT_ENV,
  getSentrySettings,
  getReleaseName,
  readGitShortSha,
  stripSourceMappingReference,
  cleanupOutputDirectory,
  SourceMapDeliveryPlugin,
};
