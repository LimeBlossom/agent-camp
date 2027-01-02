import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { resolve, dirname } from 'node:path';
import { readFileSync, copyFileSync, mkdirSync, statSync } from 'node:fs';

// Single source of truth for the displayed app version: package.json.
const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8'));
const define = { __APP_VERSION__: JSON.stringify(pkg.version) };

// Anonymous product analytics (src/main/analytics.ts, contract in TELEMETRY.md).
// The PostHog project key is a PUBLIC write-only token, but it is still injected
// at BUILD time from the environment (release CI sets it from a repo secret)
// rather than committed: local dev builds and forks compile with '' and the
// whole analytics module no-ops for them. Main-process only.
const defineMain = {
  ...define,
  __POSTHOG_KEY__: JSON.stringify(process.env.POSTHOG_KEY ?? ''),
  __POSTHOG_HOST__: JSON.stringify(process.env.POSTHOG_HOST ?? 'https://us.i.posthog.com')
};

// Copy raw .cjs main-process sidecars into out/main after the main bundle is
// written. electron-vite/rollup neither bundles nor copies require()'d .cjs
// sidecars, so without this the boot-time `require('./slack-trigger.cjs')` is
// missing from out/main — which crashed the packaged app (#66) AND `npm run
// dev` (#67). A writeBundle hook runs after the main build in BOTH dev and
// build, so the sidecar is emitted from a single place for every path.
function copyMainSidecars() {
  const ASSETS: Array<[string, string]> = [
    ['src/main/slack-trigger.cjs', 'out/main/slack-trigger.cjs'],
    // Knowledge Graph core: required by knowledge.ts at runtime (pure-JS, no
    // native deps), so it must be emitted next to the main bundle like the
    // Slack sidecar above.
    ['src/main/kg-core.cjs', 'out/main/kg-core.cjs']
  ];
  return {
    name: 'copy-main-cjs-sidecars',
    writeBundle() {
      for (const [fromRel, toRel] of ASSETS) {
        const from = resolve(__dirname, fromRel);
        const to = resolve(__dirname, toRel);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
        const copied = statSync(to);
        if (!copied.isFile() || copied.size === 0) {
          throw new Error(`Failed to copy main-process sidecar: ${fromRel} -> ${toRel}`);
        }
      }
    }
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), copyMainSidecars()],
    define: defineMain,
    build: {
      // reviewVerdictRules.cjs is bundled into each chunk that imports it (card 1953): a require() would
      // resolve beside the chunk that makes it, and the MCP server chunks live in chunks/ with no copy.
      commonjsOptions: { include: [/node_modules/, /reviewVerdictRules\.cjs$/] },
      rollupOptions: {
        output: {
          // index and hiveHost (card task-20261213-hive-utility-process) share most of main, so rollup moves it out of
          // index.js into shared chunks. Keep every chunk beside index.js: their __dirname paths (sidecar .cjs files,
          // MCP server entries, ../preload, ../renderer) were written for out/main.
          chunkFileNames: '[name]-[hash].js',
          manualChunks(id) {
            // The watchdog runs under ELECTRON_RUN_AS_NODE. Keep its shared
            // code out of chunks that load Electron's application APIs.
            if (/\/camp(?:Restart|Activity)\.ts$/.test(id)) return 'campRestartCore';
          }
        },
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          // The hive backend's utilityProcess (card task-20261213-hive-utility-process).
          hiveHost: resolve(__dirname, 'src/main/hiveHost.ts'),
          // The Boss's camp-tools MCP server: a separate process, so its own entry.
          campMcpServer: resolve(__dirname, 'src/main/campMcpServer.ts'),
          campRestartWatchdog: resolve(__dirname, 'src/main/campRestartWatchdog.ts'),
          // The hourly standup's scan: forked under ELECTRON_RUN_AS_NODE, so no electron imports.
          standupScanChild: resolve(__dirname, 'src/main/standupScanChild.ts'),
          // The jail proxies: spawned under ELECTRON_RUN_AS_NODE, off the main thread, so no electron imports.
          jailProxyChild: resolve(__dirname, 'src/main/jailProxyChild.ts'),
          // The router's merge evaluation (card 3045): forked under ELECTRON_RUN_AS_NODE, so no electron imports.
          mergeEvalChild: resolve(__dirname, 'src/main/mergeEvalChild.ts'),
          // hive-rename-agent and the search after a rename: forked under ELECTRON_RUN_AS_NODE, so no electron imports.
          agentRenameCli: resolve(__dirname, 'src/main/agentRenameCli.ts'),
          // hive-old-value: under plain node, so no electron imports.
          oldValueCli: resolve(__dirname, 'src/main/oldValueCommand.ts'),
          // Outside sessions' propose-only MCP; runs under plain node, so no electron imports.
          campProposeMcpServer: resolve(__dirname, 'src/main/campProposeMcpServer.ts'),
          // Opportunity alerts, run by a timer outside Camp under plain node, so no electron imports.
          opportunityAlertRunner: resolve(__dirname, 'src/main/opportunityAlertRunner.ts'),
          // A Codex agent's Claude helper (camp_helper in its config.toml).
          claudeHelperMcpServer: resolve(__dirname, 'src/main/claudeHelperMcpServer.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    define,
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    define,
    root: resolve(__dirname, 'src/renderer'),
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') }
      }
    },
    plugins: [react()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        '@brand': resolve(__dirname, 'docs'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    }
  }
});
