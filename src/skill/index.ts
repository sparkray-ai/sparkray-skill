import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The Skill's name. It is also the required last segment of every install directory. */
export const SKILL_NAME = "sparkray";

/**
 * Written next to the installed files. It records the SHA-256 of every file this installer wrote,
 * so a later install can tell an untouched copy (safe to update) from one the user edited.
 */
export const MANIFEST_FILE = ".sparkray-skill.json";

/**
 * Hosts with a documented user-level skills directory. `agents` is the shared Agent Skills
 * directory, which Cursor and Cline both read; Claude Code reads only its own directory.
 */
export const SKILL_HOSTS = {
  agents: [".agents", "skills"],
  "claude-code": [".claude", "skills"],
  cursor: [".cursor", "skills"],
  cline: [".cline", "skills"],
} as const satisfies Record<string, readonly string[]>;

export type SkillHost = keyof typeof SKILL_HOSTS;

export function isSkillHost(value: string): value is SkillHost {
  return Object.hasOwn(SKILL_HOSTS, value);
}

export interface InstallSparkRaySkillOptions {
  /** The Skill's own directory; its last path segment must be `sparkray`. A leading `~` is expanded. */
  destination?: string;
  /** Install into this host's user-level skills directory. Ignored when `destination` is set. */
  host?: SkillHost;
  /** Overwrite files the user changed inside an existing SparkRay Skill directory. */
  force?: boolean;
  /** Work out what would happen and report it without writing anything. */
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Home directory used for `~` and host directories (defaults to the OS home directory). */
  home?: string;
}

/**
 * - `create`: nothing was installed there yet (or the directory was empty).
 * - `update`: an earlier copy was replaced; none of its files had been edited.
 * - `unchanged`: the installed files already match this package; nothing was written.
 * - `replace`: an edited copy was overwritten because `force` was set; see `modified`.
 */
export type SkillInstallAction = "create" | "update" | "unchanged" | "replace";

export interface InstalledSparkRaySkill {
  destination: string;
  action: SkillInstallAction;
  /** True when a directory already existed at `destination`. */
  replaced: boolean;
  dryRun: boolean;
  /** Files the package installs, relative to `destination`, with `/` separators. */
  files: string[];
  /** Files at `destination` that differ from what this installer wrote (or cannot be verified). */
  modified: string[];
}

export type SkillInstallErrorCode =
  "BAD_TARGET" | "NOT_A_SKILL_DIRECTORY" | "SYMLINK" | "MODIFIED_FILES";

export class SparkRaySkillInstallError extends Error {
  readonly code: SkillInstallErrorCode;
  readonly destination: string;
  readonly modified: string[];

  constructor(
    code: SkillInstallErrorCode,
    destination: string,
    message: string,
    modified: string[] = [],
  ) {
    super(message);
    this.name = "SparkRaySkillInstallError";
    this.code = code;
    this.destination = destination;
    this.modified = modified;
  }
}

interface Manifest {
  name: string;
  version: string;
  files: Record<string, string>;
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function firstExisting(candidates: URL[], probe: string): Promise<string | undefined> {
  for (const candidate of candidates) {
    const location = fileURLToPath(candidate);
    if (await exists(path.join(location, probe))) return location;
  }
  return undefined;
}

export async function getBundledSkillPath(): Promise<string> {
  // Compiled: dist/src/skill/index.js. Source (ts loaders): src/skill/index.ts.
  const directory = await firstExisting(
    [
      new URL("../../../skills/sparkray/", import.meta.url),
      new URL("../../skills/sparkray/", import.meta.url),
    ],
    "SKILL.md",
  );
  if (directory === undefined) throw new Error("the packaged SparkRay Skill could not be found");
  return directory;
}

export async function getPackageVersion(): Promise<string> {
  const root = await firstExisting(
    [new URL("../../../", import.meta.url), new URL("../../", import.meta.url)],
    "package.json",
  );
  if (root === undefined) return "unknown";
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
    version?: unknown;
  };
  return typeof manifest.version === "string" ? manifest.version : "unknown";
}

function expandHome(target: string, home: string): string {
  if (target === "~") return home;
  if (target.startsWith("~/") || target.startsWith("~\\")) return path.join(home, target.slice(2));
  return target;
}

export function getDefaultAgentSkillPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const skillsRoot = env.AGENTS_SKILLS_DIR?.trim() || path.join(home, ...SKILL_HOSTS.agents);
  return path.resolve(expandHome(skillsRoot, home), SKILL_NAME);
}

/** User-level install directory for a host. `agents` honors `AGENTS_SKILLS_DIR`. */
export function getHostSkillPath(
  host: SkillHost,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (host === "agents") return getDefaultAgentSkillPath(env, home);
  return path.resolve(home, ...SKILL_HOSTS[host], SKILL_NAME);
}

/** Every regular file below `root`, relative, `/`-separated, sorted. Symbolic links are listed too. */
async function listFiles(root: string, relative = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await listFiles(root, name)));
    else files.push(name);
  }
  return files.sort();
}

async function hashFile(file: string): Promise<string> {
  const info = await lstat(file);
  // A link or special file is never something this installer wrote; give it a hash nothing matches.
  if (!info.isFile()) return `not-a-file:${info.mode}`;
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function hashTree(root: string): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const file of await listFiles(root)) {
    if (file === MANIFEST_FILE) continue;
    hashes.set(file, await hashFile(path.join(root, ...file.split("/"))));
  }
  return hashes;
}

async function readManifest(directory: string): Promise<Manifest | undefined> {
  try {
    const parsed = JSON.parse(
      await readFile(path.join(directory, MANIFEST_FILE), "utf8"),
    ) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { name, version, files } = parsed as Record<string, unknown>;
    if (name !== SKILL_NAME || typeof files !== "object" || files === null) return undefined;
    const entries = Object.entries(files as Record<string, unknown>);
    if (!entries.every(([, hash]) => typeof hash === "string")) return undefined;
    return {
      name,
      version: typeof version === "string" ? version : "unknown",
      files: Object.fromEntries(entries) as Record<string, string>,
    };
  } catch {
    return undefined;
  }
}

async function isSparkRaySkillDirectory(directory: string): Promise<boolean> {
  let skill: string;
  try {
    skill = await readFile(path.join(directory, "SKILL.md"), "utf8");
  } catch {
    return false;
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(skill)?.[1];
  return frontmatter !== undefined && /^name:\s*["']?sparkray["']?\s*$/m.test(frontmatter);
}

/**
 * Files in an existing copy that must not be overwritten silently. With a manifest: anything whose
 * hash differs from what was installed, plus files the user added. Without one (an older release,
 * or a copy made by another tool) an edit cannot be told apart from an older version, so every file
 * that differs from this package counts.
 */
function findModified(
  installed: Map<string, string>,
  bundled: Map<string, string>,
  manifest: Manifest | undefined,
): string[] {
  const reference = manifest === undefined ? bundled : new Map(Object.entries(manifest.files));
  const modified: string[] = [];
  for (const [file, hash] of installed) {
    if (reference.get(file) !== hash) modified.push(file);
  }
  return modified.sort();
}

function sameTree(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [file, hash] of a) if (b.get(file) !== hash) return false;
  return true;
}

export async function installSparkRaySkill(
  options: InstallSparkRaySkillOptions = {},
): Promise<InstalledSparkRaySkill> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const destination =
    options.destination !== undefined
      ? path.resolve(expandHome(options.destination, home))
      : getHostSkillPath(options.host ?? "agents", env, home);
  const dryRun = options.dryRun === true;

  if (path.basename(destination) !== SKILL_NAME) {
    throw new SparkRaySkillInstallError(
      "BAD_TARGET",
      destination,
      `refusing to install into ${destination}: the target must be the Skill's own directory, named "${SKILL_NAME}" ` +
        `(agents match the directory name to the Skill name), for example ${path.join(destination, SKILL_NAME)}`,
    );
  }

  const source = await getBundledSkillPath();
  const bundled = await hashTree(source);
  const files = [...bundled.keys()];

  let action: SkillInstallAction = "create";
  let replaced = false;
  let modified: string[] = [];

  let info: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    info = await lstat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (info !== undefined) {
    replaced = true;
    if (info.isSymbolicLink()) {
      throw new SparkRaySkillInstallError(
        "SYMLINK",
        destination,
        `refusing to replace ${destination}: it is a symbolic link, so another tool manages it. ` +
          `Update it with that tool, or remove the link and install again.`,
      );
    }
    if (!info.isDirectory()) {
      throw new SparkRaySkillInstallError(
        "NOT_A_SKILL_DIRECTORY",
        destination,
        `refusing to replace ${destination}: it is a file, not a SparkRay Skill directory`,
      );
    }
    const isEmpty = (await readdir(destination)).length === 0;
    if (!isEmpty) {
      if (!(await isSparkRaySkillDirectory(destination))) {
        throw new SparkRaySkillInstallError(
          "NOT_A_SKILL_DIRECTORY",
          destination,
          `refusing to replace ${destination}: it is not a SparkRay Skill directory (no SKILL.md with name: ${SKILL_NAME}), even with --force`,
        );
      }
      const installed = await hashTree(destination);
      if (sameTree(installed, bundled)) {
        action = "unchanged";
      } else {
        modified = findModified(installed, bundled, await readManifest(destination));
        if (modified.length === 0) {
          action = "update";
        } else if (options.force === true) {
          action = "replace";
        } else {
          throw new SparkRaySkillInstallError(
            "MODIFIED_FILES",
            destination,
            `refusing to overwrite ${destination}: these files differ from what this installer wrote ` +
              `(edited, added, or from an install this tool cannot verify): ${modified.join(", ")}. ` +
              `Copy anything you want to keep, then pass --force to overwrite them.`,
            modified,
          );
        }
      }
    }
  }

  const result: InstalledSparkRaySkill = { destination, action, replaced, dryRun, files, modified };
  if (dryRun || action === "unchanged") return result;

  const manifest: Manifest = {
    name: SKILL_NAME,
    version: await getPackageVersion(),
    files: Object.fromEntries(bundled),
  };
  const parent = path.dirname(destination);
  const nonce = randomUUID();
  const staging = path.join(parent, `.sparkray-install-${nonce}`);
  const backup = path.join(parent, `.sparkray-backup-${nonce}`);
  await mkdir(parent, { recursive: true });
  try {
    await cp(source, staging, { recursive: true, errorOnExist: true, force: false });
    await writeFile(
      path.join(staging, MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    if (replaced) await rename(destination, backup);
    try {
      await rename(staging, destination);
    } catch (error) {
      if (replaced && (await exists(backup))) await rename(backup, destination);
      throw error;
    }
    if (replaced) await rm(backup, { recursive: true, force: true });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return result;
}
