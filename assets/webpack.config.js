/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, module, __dirname, process */

const fs = require("fs");
const path = require("path");
const MiniCssExtractPlugin = require("mini-css-extract-plugin");
const TerserPlugin = require("terser-webpack-plugin");
const CssMinimizerPlugin = require("css-minimizer-webpack-plugin");
const CopyWebpackPlugin = require("copy-webpack-plugin");
const sentryWebpackPluginModule = require("@sentry/webpack-plugin");
const {
  CHANNEL_WEB,
  CHANNEL_DUP,
  getSentrySettings,
  getReleaseName,
  SourceMapDeliveryPlugin,
} = require("./build/source-map-delivery");

const ALIASES = {
  // See also `paths` in `tsconfig.json`!
  CSS: path.resolve(__dirname, "css"),
  Components: path.resolve(__dirname, "src/components"),
  Context: path.resolve(__dirname, "src/context"),
  Hooks: path.resolve(__dirname, "src/hooks"),
  Images: path.resolve(__dirname, "images"),
  Util: path.resolve(__dirname, "src/util"),
};

const ENTRYPOINTS = {
  admin: "./src/apps/admin.tsx",
  bus_eink: "./src/apps/bus_eink.tsx",
  bus_shelter: "./src/apps/bus_shelter.tsx",
  busway: "./src/apps/busway.tsx",
  dup: "./src/apps/dup.tsx",
  gl_eink: "./src/apps/gl_eink.tsx",
  pre_fare: "./src/apps/pre_fare.tsx",
};

const STATIC_PATH = path.resolve(__dirname, "../priv/static");
// The DUP device build has its own output directory. The packaging script stages
// the three device ZIPs from here, so rebuilding the device packages never mutates
// the web publish directory (`priv/static`), and the two channels' source maps
// (and Sentry releases) can never be mixed up.
const DUP_STATIC_PATH = path.resolve(__dirname, "../priv/dup_static");

/**
 * Replace absolute paths (/fonts/) with relative paths (./fonts/) in CSS.
 * Processes packaged_dup.css after it's emitted by css-loader, which generates
 * absolute URL paths. These paths cause issues on DUP hardware for an unknown reason
 */
const FixDupFontPathsPlugin = (outputPath) => {
  return {
    apply(compiler) {
      compiler.hooks.afterEmit.tap("FixDupFontPaths", () => {
        const cssFile = path.join(outputPath, "packaged_dup.css");
        if (fs.existsSync(cssFile)) {
          let css = fs.readFileSync(cssFile, "utf8");
          css = css.replace(/\/fonts\//g, "./fonts/");
          fs.writeFileSync(cssFile, css, "utf8");
        }
      });
    },
  };
};

// Though this is normally not recommended, we transpile the dependencies we
// ship to screens, because many libraries no longer support the old browser
// versions we have to support. This should be reevaluated with future shifts
// in the screens browser landscape.

module.exports = (env, argv) => {
  const isOutfrontPackage = env.package === "dup";
  const isProduction = argv.mode === "production";

  // `--env` values and real environment variables are both considered so the
  // Sentry configuration works whether it is passed to webpack or exported by
  // the calling shell/CI.
  const buildEnv = { ...process.env, ...env };
  const channel = isOutfrontPackage ? CHANNEL_DUP : CHANNEL_WEB;
  const outputPath = isOutfrontPackage ? DUP_STATIC_PATH : STATIC_PATH;
  const sentry = getSentrySettings(buildEnv);
  // Only attach the Sentry upload plugin when the upload is fully configured.
  // Without credentials/org/project the builds must still succeed and must not
  // perform any Sentry delivery.
  const uploadSourceMaps = isProduction && sentry.enabled;

  return {
    // Full source maps with `sourcesContent` are generated in every mode so the
    // Sentry plugin has accurate maps to upload. `SourceMapDeliveryPlugin` removes
    // the emitted maps and their `sourceMappingURL` references after upload, so
    // no map data or mapping address reaches `priv/static` or the device ZIPs.
    devtool: "source-map",
    entry: isOutfrontPackage
      ? { packaged_dup: "./src/apps/dup.tsx" }
      : ENTRYPOINTS,
    optimization: {
      minimizer: [new CssMinimizerPlugin(), new TerserPlugin()],
    },
    output: {
      filename: "js/[name].js",
      path: outputPath,
      // Each channel owns its output directory; clean stale assets (e.g. an
      // image renamed in `assets/static/images`) so a repackaged directory only
      // contains the current build's files.
      clean: true,
    },
    module: {
      rules: [
        {
          test: /\.m?[jt]sx?$/,
          // As noted in webpack documentation, core-js will cause errors if transpiled
          // https://webpack.js.org/loaders/babel-loader/#exclude-libraries-that-should-not-be-transpiled
          exclude: /node_modules\/core-js/,
          use: {
            loader: "babel-loader",
            options: {
              presets: [
                [
                  "@babel/preset-env",
                  {
                    useBuiltIns: "usage",
                    corejs: require("core-js/package.json").version,
                  },
                ],
                // "automatic" will be the default in Babel 8
                ["@babel/preset-react", { runtime: "automatic" }],
                "@babel/preset-typescript",
              ],
              plugins: [
                // Chrome 51 (on DUPs) fails to parse some destructuring assignments e.g. `((f()), [a] = b)`,
                // a shape Terser minifying can produce (just from SWR dependency at time of fix).
                // Babel considers destructuring supported in Chrome 51, so force it to be transpiled.
                "@babel/plugin-transform-destructuring",
              ],
              // Removing comments is needed b/c of webpackIgnore comments in react-router
              // See: https://github.com/remix-run/react-router/issues/12751
              comments: false,
              // only needed as long as we are transpiling dependencies
              sourceType: "unambiguous",
            },
          },
        },
        {
          test: /\.js$/,
          enforce: "pre",
          loader: "source-map-loader",
        },
        {
          test: /\.s?css$/,
          use: [
            MiniCssExtractPlugin.loader,
            { loader: "css-loader" },
            { loader: "sass-loader" },
          ],
        },
        {
          test: /\.svg$/i,
          issuer: /\.[jt]sx?$/,
          use: ["@svgr/webpack"],
        },
        {
          test: /\.(woff(2)?|ttf|eot)(\?v=\d+\.\d+\.\d+)?$/,
          type: "asset/resource",
          generator: {
            filename: "[base]",
            outputPath: "fonts/",
            // The DUP app packaging process moves the bundled CSS up a
            // directory level, which breaks references to font files.
            // See FixDupFontPathsPlugin for more info.
            publicPath: isOutfrontPackage ? "/fonts/" : "../fonts/",
          },
        },
      ],
    },
    plugins: [
      new MiniCssExtractPlugin({
        filename: isOutfrontPackage ? "[name].css" : "css/[name].css",
      }),
      new CopyWebpackPlugin({ patterns: [{ from: "static/", to: "./" }] }),
      // The DUP app packaging process moves the bundled CSS up a level. Also see FixDupFontPathsPlugin
      ...(isOutfrontPackage ? [FixDupFontPathsPlugin(outputPath)] : []),
      // Upload source maps to Sentry for production builds, but only when the
      // upload is fully configured. Each channel gets its own release name so
      // the web (`js/dup.js`) and device (`packaged_dup.js`) builds never share
      // uploaded diagnostic material. Must be registered before
      // SourceMapDeliveryPlugin so maps are uploaded before being removed.
      ...(uploadSourceMaps
        ? [
            sentryWebpackPluginModule.sentryWebpackPlugin({
              authToken: sentry.authToken,
              org: sentry.org,
              project: sentry.project,
              url: sentry.url,
              // The plugin's own telemetry is unrelated to source-map delivery.
              telemetry: false,
              release: {
                name: getReleaseName(channel, buildEnv),
              },
            }),
          ]
        : []),
      // Remove the source maps and strip `sourceMappingURL` from the delivered
      // JS/CSS after the Sentry upload (when any) has completed. Production
      // `npm run deploy` and `deploy:dup` both run in production mode.
      ...(isProduction
        ? [new SourceMapDeliveryPlugin({ outputDir: outputPath })]
        : []),
    ],
    resolve: { alias: ALIASES, extensions: [".ts", ".tsx", "..."] },
  };
};
