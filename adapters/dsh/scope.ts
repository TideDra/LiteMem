import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface ResolveRepoScopeOptions {
  /**
   * Directories whose sessions are ephemeral/read-only and always map to `"global"`.
   * Defaults to `getDefaultReadOnlyDirectories(env)`.
   */
  readonly readOnlyDirectories?: readonly string[];
  /** Environment variables used when resolving default read-only directories. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional home directory override (primarily for deterministic unit tests). */
  readonly homeDir?: string;
  /** Optional OS temp directory override (primarily for deterministic unit tests). */
  readonly tempDir?: string;
}

function expandLeadingTilde(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function tryRealpath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    // Walk up to the deepest existing ancestor so symlinks in parent directories
    // still canonicalize cleanly even when the leaf directory does not exist yet.
    const missingSegments: string[] = [];
    let current = absPath;
    while (true) {
      const parent = dirname(current);
      if (parent === current) {
        return absPath;
      }
      missingSegments.push(basename(current));
      current = parent;
      try {
        const resolvedParent = realpathSync(current);
        return resolve(resolvedParent, ...missingSegments.reverse());
      } catch {
        // Continue walking toward root.
      }
    }
  }
}

function toCanonicalPosixPath(rawPath: string, homeDir: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const expanded = expandLeadingTilde(trimmed, homeDir);
  const abs = resolve(expanded);
  const real = tryRealpath(abs);
  const posix = real.replace(/\\/gu, "/");
  if (posix === "/") return "/";
  if (/^[a-zA-Z]:\/$/u.test(posix)) return posix;
  return posix.replace(/\/+$/u, "") || "/";
}

function isRootPath(posixPath: string): boolean {
  return posixPath === "/" || /^[a-zA-Z]:\/$/u.test(posixPath);
}

function isPathEqualOrInside(candidatePosix: string, rootPosix: string): boolean {
  if (!candidatePosix || !rootPosix) return false;
  if (rootPosix === "/") return candidatePosix.startsWith("/");
  if (/^[a-zA-Z]:\/$/u.test(rootPosix)) {
    return candidatePosix.toLowerCase().startsWith(rootPosix.toLowerCase());
  }
  if (candidatePosix === rootPosix) return true;
  return candidatePosix.startsWith(`${rootPosix}/`);
}

/**
 * Default read-only temporary workspace directories for DSH sessions.
 * Resolves to `[join(DSH_HOME || ~/.dsh, "temp-workspaces")]`.
 */
export function getDefaultReadOnlyDirectories(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string[] {
  const rawDshHome = env["DSH_HOME"]?.trim();
  const dshHome = rawDshHome
    ? expandLeadingTilde(rawDshHome, homeDir)
    : join(homeDir, ".dsh");
  return [join(dshHome, "temp-workspaces")];
}

/**
 * Check whether `cwd` equals or lies inside any configured read-only directory.
 * Canonicalizes both paths via `realpathSync` (with safe fallback) and enforces a
 * strict path-boundary check so `/tmp/foo` never falsely matches `/tmp/foobar`.
 */
export function isReadOnlyDirectory(
  cwd: string | undefined,
  readOnlyDirectories: readonly string[] = getDefaultReadOnlyDirectories(),
  options?: { readonly homeDir?: string },
): boolean {
  if (!cwd || cwd.trim().length === 0) return false;
  if (!Array.isArray(readOnlyDirectories) || readOnlyDirectories.length === 0) return false;

  const home = options?.homeDir ?? homedir();
  const canonicalCwd = toCanonicalPosixPath(cwd, home);
  if (!canonicalCwd) return false;

  for (const dir of readOnlyDirectories) {
    if (typeof dir !== "string" || dir.trim().length === 0) continue;
    const canonicalRoot = toCanonicalPosixPath(dir, home);
    if (canonicalRoot && isPathEqualOrInside(canonicalCwd, canonicalRoot)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize a git remote URL into a canonical host/owner/repo identifier without
 * credentials, protocol prefixes, or trailing `.git`.
 *
 * Retained as a pure utility helper; `resolveRepoScope` resolves canonical local
 * project paths independent of `git remote`.
 */
export function canonicalizeGitRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // SCP-style SSH URL: git@host:owner/repo.git
  const scpMatch = /^(?:[^@\s/]+@)?([a-zA-Z0-9._-]+):(.+)$/u.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[1]!.toLowerCase();
    const repoPath = scpMatch[2]!.replace(/^\/+/u, "").replace(/\.git$/u, "").replace(/\/+$/u, "");
    if (!repoPath) return null;
    return `${host}/${repoPath}`;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const repoPath = parsed.pathname.replace(/^\/+/u, "").replace(/\.git$/u, "").replace(/\/+$/u, "");
    if (!host || !repoPath) return null;
    return `${host}/${repoPath}`;
  } catch {
    return null;
  }
}

function resolveGitPrimaryRoot(canonicalCwd: string, homeDir: string): string | null {
  if (!existsSync(canonicalCwd)) return null;

  try {
    const raw = execFileSync(
      "git",
      ["-C", canonicalCwd, "rev-parse", "--git-common-dir", "--git-dir", "--is-bare-repository"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      },
    );
    const lines = raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const rawCommonDir = lines[0];
    const rawGitDir = lines[1];
    const isBare = lines[2] === "true";

    if (rawCommonDir) {
      const absCommon = toCanonicalPosixPath(resolve(canonicalCwd, rawCommonDir), homeDir);
      const absGitDir = rawGitDir
        ? toCanonicalPosixPath(resolve(canonicalCwd, rawGitDir), homeDir)
        : "";

      // Standard repository or linked worktree whose common dir is `<main-root>/.git`.
      if (absCommon.endsWith("/.git") && absCommon !== "/.git") {
        return toCanonicalPosixPath(dirname(absCommon), homeDir);
      }

      // Bare repository directly: its common dir is the canonical repo root.
      if (isBare) {
        return absCommon;
      }

      // Linked worktree attached to a bare repository (`<bare-root>/worktrees/<name>`).
      if (
        absGitDir &&
        absGitDir !== absCommon &&
        isPathEqualOrInside(absGitDir, `${absCommon}/worktrees`)
      ) {
        return absCommon;
      }
    }
  } catch {
    return null;
  }

  // Fallback for submodules, `--separate-git-dir`, or unconventional git layouts.
  try {
    const topLevel = execFileSync("git", ["-C", canonicalCwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    if (topLevel) {
      return toCanonicalPosixPath(topLevel, homeDir);
    }
  } catch {
    // Not inside a git work tree.
  }

  return null;
}

/**
 * Resolve the canonical LiteMem scope for a session working directory using local
 * canonical POSIX paths (independent of `git remote`):
 * - Missing/empty, `/`, `~`/`homedir()`, OS `tmpdir()` and subpaths, or any configured
 *   `readOnlyDirectories` (default `[join(DSH_HOME || ~/.dsh, "temp-workspaces")]`) -> `"global"`
 * - Inside a Git repository (main checkout, subdirectory, or linked worktree) ->
 *   `repo:<canonical-main-repo-path>` via `git rev-parse --git-common-dir`
 * - Persistent non-git directory -> `repo:<canonical-abs-path>`
 */
export function resolveRepoScope(cwd?: string, options?: ResolveRepoScopeOptions): string {
  if (!cwd || cwd.trim().length === 0) return "global";

  const home = options?.homeDir ?? homedir();
  const temp = options?.tempDir ?? tmpdir();
  const readOnlyDirs =
    options?.readOnlyDirectories ?? getDefaultReadOnlyDirectories(options?.env, home);

  const canonicalCwd = toCanonicalPosixPath(cwd, home);
  if (!canonicalCwd) return "global";

  const canonicalHome = home ? toCanonicalPosixPath(home, home) : "";
  const canonicalTmp = temp ? toCanonicalPosixPath(temp, home) : "";
  const canonicalReadOnlyDirs = readOnlyDirs
    .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
    .map((d) => toCanonicalPosixPath(d, home))
    .filter((d) => d.length > 0);

  const isEphemeral = (posixPath: string): boolean => {
    if (canonicalTmp && isPathEqualOrInside(posixPath, canonicalTmp)) return true;
    for (const roRoot of canonicalReadOnlyDirs) {
      if (isPathEqualOrInside(posixPath, roRoot)) return true;
    }
    return false;
  };

  if (
    isRootPath(canonicalCwd) ||
    (canonicalHome.length > 0 && canonicalCwd === canonicalHome) ||
    isEphemeral(canonicalCwd)
  ) {
    return "global";
  }

  const gitRoot = resolveGitPrimaryRoot(canonicalCwd, home);
  if (gitRoot) {
    if (isEphemeral(gitRoot)) {
      return "global";
    }
    // Avoid collapsing persistent project dirs into `repo:/` or `repo:<home>` when a
    // dotfiles repo happens to exist directly at `/` or `~`.
    if (!isRootPath(gitRoot) && (canonicalHome.length === 0 || gitRoot !== canonicalHome)) {
      return `repo:${gitRoot}`;
    }
  }

  return `repo:${canonicalCwd}`;
}
