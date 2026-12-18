/**
 * Path containment for every file Sakyti's tools read or write on the developer's machine.
 *
 * A relative path is a list of plain segments: no absolute path, no drive letter, no backslash,
 * no NUL, no empty, `.` or `..` segment. A path is judged by where it really is: each existing
 * component is resolved (`realpath`), so a symlink, at any depth, that leads outside the root is
 * refused. A file is written to a temporary name created exclusively in its canonical directory
 * and renamed over the destination, so a symlink planted at the destination is replaced, never
 * followed. Protected paths (the git directory, `.github/`, lockfiles, `package.json`, action
 * metadata, `.sakyti.json`) are judged on the canonical path, after every symlink is resolved.
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";

export class UnsafePathError extends Error {
  override readonly name = "UnsafePathError";

  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`Refused ${JSON.stringify(path)}: ${reason}.`);
  }
}

const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "go.sum",
  "pubspec.lock",
  "Podfile.lock",
  "packages.lock.json",
  "flake.lock",
]);
const PROTECTED_NAMES = new Map([
  ["package.json", "package.json"],
  ["action.yml", "action metadata"],
  ["action.yaml", "action metadata"],
  [".gitmodules", "git configuration"],
  [".gitattributes", "git configuration"],
  [".npmrc", "package manager configuration"],
  [".sakyti.json", "the Sakyti mapping file"],
]);

/** The plain segments of a relative POSIX path, or a refusal. */
export function relativeSegments(rel: string): string[] {
  if (typeof rel !== "string" || rel.length === 0) throw new UnsafePathError(String(rel), "empty path");
  if (rel.includes("\0")) throw new UnsafePathError(rel, "NUL byte in path");
  if (rel.includes("\\")) throw new UnsafePathError(rel, "backslash in path");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new UnsafePathError(rel, "absolute path");
  const segments = rel.split("/");
  for (const segment of segments) {
    if (segment === "") throw new UnsafePathError(rel, "empty path segment");
    if (segment === "." || segment === "..") throw new UnsafePathError(rel, "path traversal");
  }
  return segments;
}

/** Why a canonical repository-relative path may not be read or written, or null. */
export function protectedReason(rel: string): string | null {
  const segments = rel.split("/");
  if (segments.includes(".git")) return "inside the git directory";
  if (segments.includes(".github")) return "inside .github/ (workflows and repository settings)";
  const name = basename(rel);
  if (LOCKFILES.has(name)) return "a lockfile";
  const named = PROTECTED_NAMES.get(name);
  if (named) return named;
  if (name === ".env" || name.startsWith(".env.")) return "an environment file";
  return null;
}

export function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The repository-relative POSIX form of an absolute path inside `root`. */
export function toRel(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Where a file read from `abs` really is: its canonical path, which must be a regular file inside
 * `root` (itself canonical). Returns the canonical repository-relative path.
 */
export async function canonicalSource(root: string, abs: string): Promise<{ real: string; rel: string }> {
  let real: string;
  try {
    real = await realpath(abs);
  } catch (error) {
    throw new UnsafePathError(abs, errno(error) === "ENOENT" ? "no such file (or a dangling symlink)" : String(error));
  }
  if (!isInside(root, real) || real === root) {
    throw new UnsafePathError(toRel(root, abs) || abs, "it resolves outside the root directory");
  }
  const info = await lstat(real);
  if (!info.isFile()) throw new UnsafePathError(toRel(root, abs), "not a regular file");
  return { real, rel: toRel(root, real) };
}

export interface PlannedWrite {
  /** The canonical directory the file goes into, once missing directories are created. */
  dir: string;
  /** Path segments below `dir` still to be created (empty when `dir` exists). */
  missing: string[];
  name: string;
  /** The canonical repository-relative destination. */
  rel: string;
}

/**
 * Resolve where `segments` lands under `root` (canonical) without writing anything. Every
 * existing ancestor is resolved; a symlinked ancestor must lead to a directory inside `root`.
 * The destination itself must not be a symlink or a directory.
 */
export async function planWrite(root: string, segments: string[]): Promise<PlannedWrite> {
  const shown = segments.join("/");
  let dir = root;
  const parents = segments.slice(0, -1);
  const name = segments[segments.length - 1] as string;
  for (let index = 0; index < parents.length; index++) {
    const next = join(dir, parents[index] as string);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (errno(error) !== "ENOENT") throw error;
      const missing = parents.slice(index);
      return { dir, missing, name, rel: toRel(root, join(dir, ...missing, name)) };
    }
    if (info.isSymbolicLink()) {
      let real: string;
      try {
        real = await realpath(next);
      } catch {
        throw new UnsafePathError(shown, "an ancestor is a dangling symlink");
      }
      if (!isInside(root, real)) throw new UnsafePathError(shown, "an ancestor is a symlink leading outside the root");
      if (!(await lstat(real)).isDirectory()) throw new UnsafePathError(shown, "an ancestor is not a directory");
      dir = real;
    } else if (info.isDirectory()) {
      dir = next;
    } else {
      throw new UnsafePathError(shown, "an ancestor is not a directory");
    }
  }
  const destination = join(dir, name);
  try {
    const info = await lstat(destination);
    if (info.isSymbolicLink()) throw new UnsafePathError(shown, "the destination is a symlink");
    if (!info.isFile()) throw new UnsafePathError(shown, "the destination is not a regular file");
  } catch (error) {
    if (error instanceof UnsafePathError) throw error;
    if (errno(error) !== "ENOENT") throw error;
  }
  return { dir, missing: [], name, rel: toRel(root, destination) };
}

/** Write `bytes` where `plan` says, creating missing directories one at a time. */
export async function commitWrite(root: string, plan: PlannedWrite, bytes: Uint8Array): Promise<string> {
  let dir = plan.dir;
  for (const segment of plan.missing) {
    const next = join(dir, segment);
    try {
      await mkdir(next);
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
    }
    const info = await lstat(next);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new UnsafePathError(plan.rel, "a directory on the way was replaced while writing");
    }
    dir = next;
  }
  const real = await realpath(dir);
  if (!isInside(root, real)) throw new UnsafePathError(plan.rel, "the directory resolves outside the root");
  const destination = join(real, plan.name);
  const temporary = join(real, `.${plan.name}.sakyti-${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o644);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  try {
    const info = await lstat(destination).catch((error: unknown) => {
      if (errno(error) === "ENOENT") return null;
      throw error;
    });
    if (info && (info.isSymbolicLink() || !info.isFile())) {
      throw new UnsafePathError(plan.rel, "the destination became a symlink or a directory");
    }
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return destination;
}

/**
 * The canonical directory `rel` names under `root`, created when missing. An existing symlinked
 * component must lead to a directory inside `root`; "." names `root` itself.
 */
export async function ensureDirInside(root: string, rel: string): Promise<string> {
  if (rel === "." || rel === "") return root;
  const segments = relativeSegments(rel.replace(/\/+$/, ""));
  const refuse = (path: string) => {
    const reason = protectedReason(`${path}/_`);
    if (reason) throw new UnsafePathError(rel, reason);
  };
  refuse(segments.join("/"));
  let dir = root;
  for (const segment of segments) {
    const next = join(dir, segment);
    refuse(toRel(root, next));
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (errno(error) !== "ENOENT") throw error;
      await mkdir(next);
      info = await lstat(next);
    }
    if (info.isSymbolicLink()) {
      const real = await realpath(next).catch(() => {
        throw new UnsafePathError(rel, "a component is a dangling symlink");
      });
      if (!isInside(root, real)) throw new UnsafePathError(rel, "a component is a symlink leading outside the root");
      if (!(await lstat(real)).isDirectory()) throw new UnsafePathError(rel, "a component is not a directory");
      dir = real;
    } else if (info.isDirectory()) {
      dir = next;
    } else {
      throw new UnsafePathError(rel, "a component is not a directory");
    }
  }
  const reason = protectedReason(`${toRel(root, dir)}/_`);
  if (reason) throw new UnsafePathError(rel, reason);
  return dir;
}

/** Plan and write in one step. */
export async function writeInside(root: string, rel: string, bytes: Uint8Array): Promise<string> {
  const plan = await planWrite(root, relativeSegments(rel));
  return commitWrite(root, plan, bytes);
}
