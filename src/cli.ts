#!/usr/bin/env node

import process from "node:process";

import {
  type InstalledSparkRaySkill,
  SKILL_HOSTS,
  SparkRaySkillInstallError,
  getBundledSkillPath,
  installSparkRaySkill,
  isSkillHost,
} from "./skill/index.js";

/** Exit codes: 0 success, 1 the install was refused or failed, 2 the command line is wrong. */
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

class UsageError extends Error {}

function usage(): string {
  const hosts = Object.keys(SKILL_HOSTS).join(" | ");
  return [
    "Usage: sparkray-skill [install] [--host <host>] [--target <directory>] [--dry-run] [--force] [--json]",
    "       sparkray-skill path [--json]",
    "",
    "Commands:",
    "  install    Install the SparkRay Skill (default command)",
    "  path       Show the packaged Skill directory",
    "",
    "Options:",
    `  --host <host>        ${hosts} (default: agents = ~/.agents/skills, or AGENTS_SKILLS_DIR)`,
    "  --target <directory> Install into this exact directory; its last segment must be `sparkray`",
    "  --dry-run            Report what would happen without writing anything",
    "  --force              Overwrite files you edited inside an existing SparkRay Skill directory",
    "  --json               Print the result as JSON",
    "",
    "Exit codes: 0 success, 1 refused or failed, 2 invalid command line.",
  ].join("\n");
}

const FLAGS = new Set(["--dry-run", "--force", "--json", "--help", "-h"]);
const VALUED = new Set(["--host", "--target"]);

interface ParsedArgs {
  command: string;
  flags: Set<string>;
  values: Map<string, string>;
}

function parseArgs(args: string[]): ParsedArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (FLAGS.has(arg)) {
      flags.add(arg);
    } else if (VALUED.has(arg)) {
      const value = args[index + 1];
      if (value === undefined || value === "" || value.startsWith("--")) {
        throw new UsageError(`${arg} requires a value`);
      }
      if (values.has(arg)) throw new UsageError(`${arg} was given more than once`);
      values.set(arg, value);
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) throw new UsageError(`unexpected argument: ${positional[1]}`);
  return { command: positional[0] ?? "install", flags, values };
}

function describe(result: InstalledSparkRaySkill): string {
  const count = `${result.files.length} files`;
  const lines: string[] = [];
  if (result.dryRun) {
    const plan = {
      create: `Would install the SparkRay Skill (${count}) into ${result.destination}`,
      update: `Would update the SparkRay Skill at ${result.destination} (${count}); no edited files found`,
      unchanged: `The SparkRay Skill at ${result.destination} is already up to date; nothing would change`,
      replace: `Would overwrite the SparkRay Skill at ${result.destination} (--force), discarding edits to:`,
    }[result.action];
    lines.push(`Dry run: ${plan}`);
  } else {
    const done = {
      create: `Installed the SparkRay Skill (${count}) into ${result.destination}`,
      update: `Updated the SparkRay Skill at ${result.destination} (${count})`,
      unchanged: `The SparkRay Skill at ${result.destination} is already up to date; nothing was written`,
      replace: `Overwrote the SparkRay Skill at ${result.destination} (--force), discarding edits to:`,
    }[result.action];
    lines.push(done);
  }
  if (result.action === "replace") for (const file of result.modified) lines.push(`  ${file}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { command, flags, values } = parseArgs(process.argv.slice(2));
  if (flags.has("--help") || flags.has("-h")) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const json = flags.has("--json");
  if (command === "path") {
    const location = await getBundledSkillPath();
    process.stdout.write(json ? `${JSON.stringify({ path: location })}\n` : `${location}\n`);
    return;
  }
  if (command !== "install") throw new UsageError(`unknown command: ${command}`);

  const host = values.get("--host");
  if (host !== undefined && !isSkillHost(host)) {
    throw new UsageError(
      `unknown host: ${host} (expected one of ${Object.keys(SKILL_HOSTS).join(", ")})`,
    );
  }
  const target = values.get("--target");
  if (host !== undefined && target !== undefined) {
    throw new UsageError("pass either --host or --target, not both");
  }
  const result = await installSparkRaySkill({
    ...(target === undefined ? {} : { destination: target }),
    ...(host === undefined ? {} : { host }),
    force: flags.has("--force"),
    dryRun: flags.has("--dry-run"),
  });
  process.stdout.write(json ? `${JSON.stringify(result)}\n` : `${describe(result)}\n`);
}

main().catch((error: unknown) => {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n\n${usage()}\n`);
    process.exitCode = EXIT_USAGE;
    return;
  }
  const message = error instanceof Error ? error.message : "unknown error";
  const code = error instanceof SparkRaySkillInstallError ? ` [${error.code}]` : "";
  process.stderr.write(`sparkray-skill${code}: ${message}\n`);
  process.exitCode = EXIT_FAILURE;
});
