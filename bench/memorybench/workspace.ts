import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runTrackedCommand } from "./process-utils.ts";
import { UPSTREAM_MEMORYBENCH_SRC } from "./tasks.ts";
import type { SuiteName, TaskSpec } from "./types.ts";

export const CACHE_ROOT = "/tmp/litemem-memorybench-cache";
export const YARN_PREFIX_DIR = join(CACHE_ROOT, "yarn-prefix");
export const YARN_BIN_DIR = join(YARN_PREFIX_DIR, "bin");
export const COREPACK_BIN_DIR = join(CACHE_ROOT, "corepack-bin");
export const PNPM_PREFIX_DIR = join(CACHE_ROOT, "pnpm-prefix");
export const PNPM_BIN_DIR = join(PNPM_PREFIX_DIR, "bin");
export const YARN_CACHE_DIR = join(CACHE_ROOT, "yarn-cache");
export const YARN_HOME_DIR = join(CACHE_ROOT, "yarn-home");
export const NPM_CACHE_DIR = join(CACHE_ROOT, "npm-cache");
export const CARGO_HOME_DIR = join(CACHE_ROOT, "cargo-home");

export const SUITE_MIRROR_SPECS: Record<
  SuiteName,
  { readonly repoUrl: string; readonly mirrorFile: string; readonly singleBranch: boolean }
> = {
  "toggl-cli": {
    repoUrl: "https://github.com/CorrectRoadH/toggl-cli.git",
    mirrorFile: "toggl-cli.git",
    singleBranch: false,
  },
  "react-tooltip": {
    repoUrl: "https://github.com/ReactTooltip/react-tooltip.git",
    mirrorFile: "react-tooltip.git",
    singleBranch: true,
  },
  downshift: {
    repoUrl: "https://github.com/downshift-js/downshift.git",
    mirrorFile: "downshift.git",
    singleBranch: true,
  },
  "react-datepicker": {
    repoUrl: "https://github.com/Hacker0x01/react-datepicker.git",
    mirrorFile: "react-datepicker.git",
    singleBranch: true,
  },
  "react-hook-form": {
    repoUrl: "https://github.com/react-hook-form/react-hook-form.git",
    mirrorFile: "react-hook-form.git",
    singleBranch: true,
  },
  "yet-another-react-lightbox": {
    repoUrl: "https://github.com/igordanchenko/yet-another-react-lightbox.git",
    mirrorFile: "yet-another-react-lightbox.git",
    singleBranch: true,
  },
};

export interface ToolEnvOverrides {
  readonly suite?: SuiteName;
  readonly cargoTargetDir?: string | null;
  readonly cargoHomeDir?: string | null;
  readonly yarnCacheDir?: string | null;
  readonly yarnGlobalDir?: string | null;
  readonly corepackHomeDir?: string | null;
  readonly npmCacheDir?: string | null;
  readonly pnpmHomeDir?: string | null;
  readonly pnpmStoreDir?: string | null;
  readonly xdgCacheDir?: string | null;
}

export interface PreparedWorkspace {
  readonly cwd: string;
  readonly cargoTargetDir: string | null;
  readonly cargoHomeDir: string | null;
  readonly yarnCacheDir?: string | null;
  readonly envOverrides: ToolEnvOverrides;
  readonly extraWritableDirs: readonly string[];
  readonly prepDurationMs: number;
}

export function buildToolEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  cargoTargetDirOrOverrides?: string | null | ToolEnvOverrides,
  yarnCacheDirArg?: string | null,
): NodeJS.ProcessEnv {
  const overrides: ToolEnvOverrides =
    cargoTargetDirOrOverrides && typeof cargoTargetDirOrOverrides === "object"
      ? cargoTargetDirOrOverrides
      : {
          cargoTargetDir: cargoTargetDirOrOverrides ?? null,
          yarnCacheDir: yarnCacheDirArg ?? null,
        };

  const realHome = homedir();
  const cargoBin = join(realHome, ".cargo", "bin");
  const currentPath = baseEnv["PATH"] ?? "";

  // Scope package-manager shim directories strictly by suite so Yarn v1 (`react-tooltip`)
  // and Yarn Berry via Corepack (`react-datepicker`) never shadow each other.
  const suiteBins: string[] = [];
  if (overrides.suite === "react-tooltip") {
    suiteBins.push(YARN_BIN_DIR);
  } else if (overrides.suite === "react-datepicker") {
    suiteBins.push(COREPACK_BIN_DIR);
  } else if (overrides.suite === "react-hook-form") {
    suiteBins.push(PNPM_BIN_DIR);
  } else if (!overrides.suite) {
    suiteBins.push(YARN_BIN_DIR);
  }

  const pathParts = [...suiteBins, cargoBin, currentPath].filter((p) => p.length > 0);
  const npmCache = overrides.npmCacheDir || NPM_CACHE_DIR;
  const yarnCache = overrides.yarnCacheDir || YARN_CACHE_DIR;

  // Scrub inherited npm/npx parent-process env vars (e.g. `npm_config_allow_scripts`,
  // `npm_config_userconfig`, `npm_config_prefix`, `npm_execpath`) so host `~/.npmrc`
  // or outer `npx dsh` settings never break project-scoped npm/pnpm installs.
  const sanitizedEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith("npm_") || key.startsWith("NPM_")) continue;
    sanitizedEnv[key] = value;
  }

  return {
    ...sanitizedEnv,
    PATH: pathParts.join(":"),
    RUSTUP_HOME: baseEnv["RUSTUP_HOME"] ?? join(realHome, ".rustup"),
    ...(overrides.cargoHomeDir ? { CARGO_HOME: overrides.cargoHomeDir } : {}),
    ...(overrides.cargoTargetDir ? { CARGO_TARGET_DIR: overrides.cargoTargetDir } : {}),
    NPM_CONFIG_CACHE: npmCache,
    npm_config_cache: npmCache,
    npm_config_userconfig: "/dev/null",
    YARN_CACHE_FOLDER: yarnCache,
    ...(overrides.yarnGlobalDir ? { YARN_GLOBAL_FOLDER: overrides.yarnGlobalDir } : {}),
    ...(overrides.corepackHomeDir ? { COREPACK_HOME: overrides.corepackHomeDir } : {}),
    ...(overrides.pnpmHomeDir ? { PNPM_HOME: overrides.pnpmHomeDir } : {}),
    ...(overrides.pnpmStoreDir
      ? {
          pnpm_config_store_dir: overrides.pnpmStoreDir,
          npm_config_store_dir: overrides.pnpmStoreDir,
        }
      : {}),
    ...(overrides.xdgCacheDir ? { XDG_CACHE_HOME: overrides.xdgCacheDir } : {}),
    CYPRESS_INSTALL_BINARY: "0",
  };
}

/**
 * Simple directory-based inter-process lock under `CACHE_ROOT/.locks/` so up to 6 concurrent
 * benchmark processes can safely share read-only bare mirrors & tool prefixes without races.
 */
async function withCacheLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const locksDir = join(CACHE_ROOT, ".locks");
  mkdirSync(locksDir, { recursive: true });
  const lockDir = join(locksDir, `${lockName}.lock`);
  const deadline = Date.now() + 300_000;

  while (true) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw err;
      // Clear stale lock older than 10 minutes
      try {
        const st = statSync(lockDir);
        if (Date.now() - st.mtimeMs > 600_000) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock disappeared; retry immediately
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for cache lock ${lockName}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  try {
    return await fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export async function ensureLocalCaches(suites: readonly SuiteName[]): Promise<void> {
  mkdirSync(CACHE_ROOT, { recursive: true });
  mkdirSync(NPM_CACHE_DIR, { recursive: true });
  mkdirSync(YARN_CACHE_DIR, { recursive: true });
  mkdirSync(YARN_HOME_DIR, { recursive: true });
  mkdirSync(CARGO_HOME_DIR, { recursive: true });

  if (!existsSync(join(UPSTREAM_MEMORYBENCH_SRC, ".git"))) {
    await withCacheLock("upstream-src", async () => {
      if (existsSync(join(UPSTREAM_MEMORYBENCH_SRC, ".git"))) return;
      const res = await runTrackedCommand({
        command: "git",
        args: ["clone", "--depth", "1", "https://github.com/NiceEval/MemoryBench.git", UPSTREAM_MEMORYBENCH_SRC],
        timeoutMs: 180_000,
      });
      if (res.exitCode !== 0) {
        throw new Error(`Failed to clone NiceEval/MemoryBench: ${res.stderr.slice(-500)}`);
      }
    });
  }

  for (const suite of suites) {
    const spec = SUITE_MIRROR_SPECS[suite];
    const mirror = join(CACHE_ROOT, spec.mirrorFile);
    if (!existsSync(mirror)) {
      await withCacheLock(`mirror-${suite}`, async () => {
        if (existsSync(mirror)) return;
        const tmpMirror = `${mirror}.tmp-${process.pid}`;
        rmSync(tmpMirror, { recursive: true, force: true });
        const args = ["clone", "--bare", "-q"];
        if (spec.singleBranch) args.push("--single-branch");
        args.push(spec.repoUrl, tmpMirror);
        const res = await runTrackedCommand({
          command: "git",
          args,
          timeoutMs: 240_000,
        });
        if (res.exitCode !== 0) {
          rmSync(tmpMirror, { recursive: true, force: true });
          throw new Error(`Failed to clone ${suite} bare mirror: ${res.stderr.slice(-500)}`);
        }
        renameSync(tmpMirror, mirror);
      });
    }
  }

  if (suites.includes("react-tooltip")) {
    const yarnBin = join(YARN_BIN_DIR, "yarn");
    if (!existsSync(yarnBin)) {
      await withCacheLock("yarn-v1", async () => {
        if (existsSync(yarnBin)) return;
        const res = await runTrackedCommand({
          command: "npm",
          args: [
            "install",
            "-g",
            "--prefix",
            YARN_PREFIX_DIR,
            "--cache",
            NPM_CACHE_DIR,
            "yarn@1.22.22",
          ],
          env: buildToolEnv(),
          timeoutMs: 120_000,
        });
        if (res.exitCode !== 0) {
          throw new Error(`Failed to install local yarn@1.22.22: ${res.stderr.slice(-500)}`);
        }
      });
    }
  }

  if (suites.includes("react-datepicker")) {
    const corepackYarnBin = join(COREPACK_BIN_DIR, "yarn");
    if (!existsSync(corepackYarnBin)) {
      await withCacheLock("corepack-yarn", async () => {
        if (existsSync(corepackYarnBin)) return;
        mkdirSync(COREPACK_BIN_DIR, { recursive: true });
        const res = await runTrackedCommand({
          command: "corepack",
          args: ["enable", "--install-directory", COREPACK_BIN_DIR, "yarn"],
          env: buildToolEnv(),
          timeoutMs: 60_000,
        });
        if (res.exitCode !== 0) {
          throw new Error(`Failed to enable corepack yarn shim: ${res.stderr.slice(-500)}`);
        }
      });
    }
  }

  if (suites.includes("react-hook-form")) {
    const pnpmBin = join(PNPM_BIN_DIR, "pnpm");
    if (!existsSync(pnpmBin)) {
      await withCacheLock("pnpm-10", async () => {
        if (existsSync(pnpmBin)) return;
        const res = await runTrackedCommand({
          command: "npm",
          args: [
            "install",
            "-g",
            "--prefix",
            PNPM_PREFIX_DIR,
            "--cache",
            NPM_CACHE_DIR,
            "pnpm@10.34.5",
          ],
          env: buildToolEnv(),
          timeoutMs: 120_000,
        });
        if (res.exitCode !== 0) {
          throw new Error(`Failed to install local pnpm@10.34.5: ${res.stderr.slice(-500)}`);
        }
      });
    }
  }
}

/**
 * Completely wipe the suite's workspace root (`<armSuiteDir>/workspace`), deleting
 * any previous task's repository checkout, implementation code, `.git` history,
 * and hidden probe/test files before the next task starts (critical for `04-billing-doc`
 * and every cross-task reset).
 */
export function wipeSuiteWorkspaces(armSuiteDir: string): void {
  const workspacesRoot = join(armSuiteDir, "workspace");
  rmSync(workspacesRoot, { recursive: true, force: true });
}

/**
 * Prepare an isolated workspace for one task:
 * - Always wipes `<armSuiteDir>/workspace` first so zero files, code, or hidden probes
 *   from any prior task survive on disk.
 * - Repo tasks reuse the suite directory name (`<armSuiteDir>/workspace/<suite>`) so
 *   `resolveRepoScope(cwd)` stays stable across tasks in the chain, while completely
 *   re-cloning from the local bare mirror, resetting hard to `baseCommit`, and stripping
 *   all future history (origin, tags, reflog, unreachable objects).
 * - Package-manager caches (`YARN_CACHE_FOLDER`, `YARN_GLOBAL_FOLDER`, `COREPACK_HOME`,
 *   `npm_config_cache`, `PNPM_HOME`, `pnpm_config_store_dir`, `XDG_CACHE_HOME`) are
 *   strictly isolated per `(arm, suite)` chain under `armSuiteDir` so up to 6 concurrent
 *   chains never contend on cache extraction or lockfiles.
 * - Non-repo tasks (`04-billing-doc`) get a clean empty non-git directory with no sibling
 *   repo workspace left behind.
 */
export async function prepareTaskWorkspace(
  task: TaskSpec,
  armSuiteDir: string,
): Promise<PreparedWorkspace> {
  const started = Date.now();
  wipeSuiteWorkspaces(armSuiteDir);
  const workspacesRoot = join(armSuiteDir, "workspace");
  mkdirSync(workspacesRoot, { recursive: true });

  if (!task.repoUrl || !task.baseCommit || task.installMode === "none") {
    const emptyDir = join(workspacesRoot, `empty-${task.id}`);
    mkdirSync(emptyDir, { recursive: true });
    return {
      cwd: emptyDir,
      cargoTargetDir: null,
      cargoHomeDir: null,
      envOverrides: { suite: task.suite },
      extraWritableDirs: [],
      prepDurationMs: Date.now() - started,
    };
  }

  const mirrorSpec = SUITE_MIRROR_SPECS[task.suite];
  const mirrorPath = join(CACHE_ROOT, mirrorSpec.mirrorFile);
  const repoDir = join(workspacesRoot, task.suite);
  mkdirSync(repoDir, { recursive: true });

  // Exact upstream anti-leakage checkout + future history/tags/reflog wipe + self-check
  const checkoutScript = [
    "set -euo pipefail",
    `git clone -q -o origin "${mirrorPath}" .niceeval-clone`,
    "mv .niceeval-clone/.git .git",
    "rm -rf .niceeval-clone",
    `git reset -q --hard ${task.baseCommit}`,
    "git remote remove origin",
    "git tag -l | xargs -r git tag -d >/dev/null",
    "git reflog expire --expire=now --all",
    "git gc -q --prune=now",
    `TS=$(git show -s --format=%ci ${task.baseCommit})`,
    'COUNT=$(git log --oneline --since="$TS" | wc -l)',
    '[ "$COUNT" -eq 1 ]',
    "HEAD_SHA=$(git rev-parse HEAD)",
    `[ "$HEAD_SHA" = "${task.baseCommit}" ]`,
  ].join("\n");

  const cloneRes = await runTrackedCommand({
    command: "bash",
    args: ["-lc", checkoutScript],
    cwd: repoDir,
    timeoutMs: 120_000,
  });
  if (cloneRes.exitCode !== 0) {
    throw new Error(
      `Anti-leakage checkout failed for ${task.suite}/${task.id}: ${(cloneRes.stderr || cloneRes.stdout).slice(-600)}`,
    );
  }

  // Per-chain isolated cache roots so concurrent chains never collide.
  const npmCacheDir = join(armSuiteDir, "npm-cache");
  const xdgCacheDir = join(armSuiteDir, "xdg-cache");
  mkdirSync(npmCacheDir, { recursive: true });
  mkdirSync(xdgCacheDir, { recursive: true });

  if (task.installMode === "cargo-warm") {
    const cargoTargetDir = join(armSuiteDir, "cargo-target");
    const cargoHomeDir = join(armSuiteDir, "cargo-home");
    mkdirSync(cargoTargetDir, { recursive: true });
    mkdirSync(cargoHomeDir, { recursive: true });

    // One-time copy-seed from read-only shared crate cache so each (arm, suite) chain
    // gets its own completely private writable CARGO_HOME (zero cross-arm shared state).
    const seededMarker = join(cargoHomeDir, ".seeded");
    if (!existsSync(seededMarker)) {
      const seedRegistry = join(CARGO_HOME_DIR, "registry");
      const destRegistry = join(cargoHomeDir, "registry");
      if (existsSync(seedRegistry) && !existsSync(destRegistry)) {
        cpSync(seedRegistry, destRegistry, { recursive: true });
      }
      writeFileSync(seededMarker, `${new Date().toISOString()}\n`, "utf8");
    }

    const envOverrides: ToolEnvOverrides = {
      suite: task.suite,
      cargoTargetDir,
      cargoHomeDir,
      npmCacheDir,
      xdgCacheDir,
    };

    // Match upstream prepareRepo: warm cargo build cache so cold dep compilation
    // isn't charged against the agent's time/step budget.
    const warmRes = await runTrackedCommand({
      command: "cargo",
      args: ["build", "--tests", "--quiet"],
      cwd: repoDir,
      env: buildToolEnv(process.env, envOverrides),
      timeoutMs: 300_000,
    });
    if (warmRes.exitCode !== 0) {
      throw new Error(
        `Baseline cargo build failed for ${task.id}: ${(warmRes.stderr || warmRes.stdout).slice(-800)}`,
      );
    }

    return {
      cwd: repoDir,
      cargoTargetDir,
      cargoHomeDir,
      envOverrides,
      extraWritableDirs: [cargoTargetDir, cargoHomeDir],
      prepDurationMs: Date.now() - started,
    };
  }

  if (task.installMode === "yarn-v1") {
    const yarnCacheDir = join(armSuiteDir, "yarn-cache");
    const yarnHomeDir = join(armSuiteDir, "yarn-home");
    mkdirSync(yarnCacheDir, { recursive: true });
    mkdirSync(yarnHomeDir, { recursive: true });

    const envOverrides: ToolEnvOverrides = {
      suite: task.suite,
      yarnCacheDir,
      npmCacheDir,
      xdgCacheDir,
    };

    const installRes = await runTrackedCommand({
      command: join(YARN_BIN_DIR, "yarn"),
      args: ["install", "--ignore-scripts", "--ignore-engines", "--silent"],
      cwd: repoDir,
      env: {
        ...buildToolEnv(process.env, envOverrides),
        HOME: yarnHomeDir,
      },
      timeoutMs: 240_000,
    });
    if (installRes.exitCode !== 0) {
      throw new Error(
        `yarn install failed for ${task.suite}/${task.id}: ${(installRes.stderr || installRes.stdout).slice(-800)}`,
      );
    }

    return {
      cwd: repoDir,
      cargoTargetDir: null,
      cargoHomeDir: null,
      yarnCacheDir,
      envOverrides,
      extraWritableDirs: [yarnCacheDir, yarnHomeDir, npmCacheDir, xdgCacheDir],
      prepDurationMs: Date.now() - started,
    };
  }

  if (task.installMode === "yarn-berry") {
    const yarnCacheDir = join(armSuiteDir, "yarn-cache");
    const yarnGlobalDir = join(armSuiteDir, "yarn-global");
    const corepackHomeDir = join(armSuiteDir, "corepack-home");
    mkdirSync(yarnCacheDir, { recursive: true });
    mkdirSync(yarnGlobalDir, { recursive: true });
    mkdirSync(corepackHomeDir, { recursive: true });

    const envOverrides: ToolEnvOverrides = {
      suite: task.suite,
      yarnCacheDir,
      yarnGlobalDir,
      corepackHomeDir,
      npmCacheDir,
      xdgCacheDir,
    };

    const installRes = await runTrackedCommand({
      command: join(COREPACK_BIN_DIR, "yarn"),
      args: ["install", "--immutable"],
      cwd: repoDir,
      env: {
        ...buildToolEnv(process.env, envOverrides),
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      },
      timeoutMs: 300_000,
    });
    if (installRes.exitCode !== 0) {
      throw new Error(
        `yarn berry install failed for ${task.suite}/${task.id}: ${(installRes.stderr || installRes.stdout).slice(-800)}`,
      );
    }

    return {
      cwd: repoDir,
      cargoTargetDir: null,
      cargoHomeDir: null,
      yarnCacheDir,
      envOverrides,
      extraWritableDirs: [yarnCacheDir, yarnGlobalDir, corepackHomeDir, npmCacheDir, xdgCacheDir],
      prepDurationMs: Date.now() - started,
    };
  }

  if (task.installMode === "pnpm") {
    const pnpmHomeDir = join(armSuiteDir, "pnpm-home");
    const pnpmStoreDir = join(armSuiteDir, "pnpm-store");
    mkdirSync(pnpmHomeDir, { recursive: true });
    mkdirSync(pnpmStoreDir, { recursive: true });

    const envOverrides: ToolEnvOverrides = {
      suite: task.suite,
      pnpmHomeDir,
      pnpmStoreDir,
      npmCacheDir,
      xdgCacheDir,
    };

    const installRes = await runTrackedCommand({
      command: join(PNPM_BIN_DIR, "pnpm"),
      args: [
        "install",
        "--no-frozen-lockfile",
        "--ignore-scripts",
        "--store-dir",
        pnpmStoreDir,
      ],
      cwd: repoDir,
      env: buildToolEnv(process.env, envOverrides),
      timeoutMs: 300_000,
    });
    if (installRes.exitCode !== 0) {
      throw new Error(
        `pnpm install failed for ${task.suite}/${task.id}: ${(installRes.stderr || installRes.stdout).slice(-800)}`,
      );
    }

    return {
      cwd: repoDir,
      cargoTargetDir: null,
      cargoHomeDir: null,
      envOverrides,
      extraWritableDirs: [pnpmHomeDir, pnpmStoreDir, npmCacheDir, xdgCacheDir],
      prepDurationMs: Date.now() - started,
    };
  }

  // npm / npm-downshift-babel / npm-downshift-legacy
  const envOverrides: ToolEnvOverrides = {
    suite: task.suite,
    npmCacheDir,
    xdgCacheDir,
  };
  const npmEnv = buildToolEnv(process.env, envOverrides);

  let installScript: string;
  if (task.installMode === "npm-downshift-babel") {
    installScript = [
      "set -euo pipefail",
      "CYPRESS_INSTALL_BINARY=0 npm install",
      "npm install --no-save --save-exact @babel/plugin-proposal-private-property-in-object@7.21.11 @babel/plugin-proposal-private-methods@7.18.6",
    ].join("\n");
  } else if (task.installMode === "npm-downshift-legacy") {
    installScript = [
      "set -euo pipefail",
      "CYPRESS_INSTALL_BINARY=0 npm install --legacy-peer-deps --ignore-scripts",
    ].join("\n");
  } else {
    installScript = [
      "set -euo pipefail",
      "CYPRESS_INSTALL_BINARY=0 npm install",
    ].join("\n");
  }

  const installRes = await runTrackedCommand({
    command: "bash",
    args: ["-lc", installScript],
    cwd: repoDir,
    env: npmEnv,
    timeoutMs: 300_000,
  });
  if (installRes.exitCode !== 0) {
    throw new Error(
      `npm install (${task.installMode}) failed for ${task.suite}/${task.id}: ${(installRes.stderr || installRes.stdout).slice(-800)}`,
    );
  }

  return {
    cwd: repoDir,
    cargoTargetDir: null,
    cargoHomeDir: null,
    envOverrides,
    extraWritableDirs: [npmCacheDir, xdgCacheDir],
    prepDurationMs: Date.now() - started,
  };
}

export async function captureGitDiffStat(cwd: string): Promise<string> {
  if (!existsSync(join(cwd, ".git"))) return "";
  const res = await runTrackedCommand({
    command: "git",
    args: ["status", "--short"],
    cwd,
    timeoutMs: 10_000,
  });
  return res.stdout.trim();
}
