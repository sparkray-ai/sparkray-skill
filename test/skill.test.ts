import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MANIFEST_FILE,
  SparkRaySkillInstallError,
  getDefaultAgentSkillPath,
  getHostSkillPath,
  installSparkRaySkill,
} from "../src/skill/index.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function withTemp(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "sparkray-skill-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function installError(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(
      error instanceof SparkRaySkillInstallError,
      `expected SparkRaySkillInstallError, got ${String(error)}`,
    );
    assert.equal(error.code, code);
    return true;
  };
}

void test("fresh install writes the packaged Skill and a manifest of file hashes", async () => {
  await withTemp(async (root) => {
    const destination = path.join(root, "skills", "sparkray");
    const result = await installSparkRaySkill({ destination });
    assert.equal(result.destination, destination);
    assert.equal(result.action, "create");
    assert.equal(result.replaced, false);
    assert.equal(result.dryRun, false);
    assert.deepEqual(result.modified, []);
    assert.ok(result.files.includes("SKILL.md"));
    assert.ok(result.files.includes("references/api-workflows.md"));
    assert.ok(result.files.includes("references/safety.md"));
    assert.ok(result.files.includes("agents/openai.yaml"));

    assert.match(
      await readFile(path.join(destination, "SKILL.md"), "utf8"),
      /^---\nname: sparkray\n/,
    );
    const manifest = JSON.parse(await readFile(path.join(destination, MANIFEST_FILE), "utf8")) as {
      name: string;
      version: string;
      files: Record<string, string>;
    };
    assert.equal(manifest.name, "sparkray");
    assert.match(manifest.version, /^\d+\.\d+\.\d+/);
    assert.deepEqual(Object.keys(manifest.files).sort(), [...result.files].sort());
    for (const hash of Object.values(manifest.files)) assert.match(hash, /^[0-9a-f]{64}$/);

    // No staging or backup directory is left next to the Skill.
    assert.deepEqual(await readdir(path.dirname(destination)), ["sparkray"]);
  });
});

void test("re-installing an untouched copy is a no-op, and an untouched older copy is updated", async () => {
  await withTemp(async (root) => {
    const destination = path.join(root, "sparkray");
    await installSparkRaySkill({ destination });
    const again = await installSparkRaySkill({ destination });
    assert.equal(again.action, "unchanged");
    assert.equal(again.replaced, true);

    // Simulate an older release: a file differs, but the manifest records exactly that content,
    // so the user did not edit it and the installer may update it without --force.
    const skillPath = path.join(destination, "SKILL.md");
    await writeFile(skillPath, "---\nname: sparkray\ndescription: old\n---\nold body\n", "utf8");
    const manifestPath = path.join(destination, MANIFEST_FILE);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      files: Record<string, string>;
    };
    const { createHash } = await import("node:crypto");
    manifest.files["SKILL.md"] = createHash("sha256")
      .update(await readFile(skillPath))
      .digest("hex");
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    const updated = await installSparkRaySkill({ destination });
    assert.equal(updated.action, "update");
    assert.doesNotMatch(await readFile(skillPath, "utf8"), /old body/);
  });
});

void test("files the user edited or added are never overwritten without --force", async () => {
  await withTemp(async (root) => {
    const destination = path.join(root, "sparkray");
    await installSparkRaySkill({ destination });
    const safety = path.join(destination, "references", "safety.md");
    await writeFile(safety, "my notes\n", "utf8");
    await writeFile(path.join(destination, "local-marker"), "mine", "utf8");

    await assert.rejects(installSparkRaySkill({ destination }), (error: unknown) => {
      installError("MODIFIED_FILES")(error);
      assert.deepEqual((error as SparkRaySkillInstallError).modified, [
        "local-marker",
        "references/safety.md",
      ]);
      assert.match((error as Error).message, /--force/);
      return true;
    });
    assert.equal(await readFile(safety, "utf8"), "my notes\n");

    // A dry run with --force reports the overwrite and still writes nothing.
    const plan = await installSparkRaySkill({ destination, force: true, dryRun: true });
    assert.equal(plan.action, "replace");
    assert.deepEqual(plan.modified, ["local-marker", "references/safety.md"]);
    assert.equal(await readFile(safety, "utf8"), "my notes\n");

    const replaced = await installSparkRaySkill({ destination, force: true });
    assert.equal(replaced.action, "replace");
    assert.notEqual(await readFile(safety, "utf8"), "my notes\n");
    await assert.rejects(access(path.join(destination, "local-marker")), { code: "ENOENT" });
  });
});

void test("a copy without a manifest counts every differing file as edited", async () => {
  await withTemp(async (root) => {
    const destination = path.join(root, "sparkray");
    await installSparkRaySkill({ destination });
    await rm(path.join(destination, MANIFEST_FILE));
    assert.equal((await installSparkRaySkill({ destination })).action, "unchanged");

    await writeFile(
      path.join(destination, "SKILL.md"),
      "---\nname: sparkray\n---\nolder\n",
      "utf8",
    );
    await assert.rejects(installSparkRaySkill({ destination }), installError("MODIFIED_FILES"));
  });
});

void test("dry run of a fresh install reports the plan and writes nothing", async () => {
  await withTemp(async (root) => {
    const destination = path.join(root, "skills", "sparkray");
    const plan = await installSparkRaySkill({ destination, dryRun: true });
    assert.equal(plan.action, "create");
    assert.equal(plan.dryRun, true);
    assert.ok(plan.files.length >= 4);
    await assert.rejects(access(path.join(root, "skills")), { code: "ENOENT" });
  });
});

void test("the target must be the Skill's own directory, even with --force", async () => {
  await withTemp(async (root) => {
    const skillsRoot = path.join(root, "skills");
    const otherSkill = path.join(skillsRoot, "someone-else", "SKILL.md");
    await mkdir(path.dirname(otherSkill), { recursive: true });
    await writeFile(otherSkill, "---\nname: someone-else\n---\n", "utf8");

    // The trailing sparkray segment is missing, so the target is the whole skills directory.
    await assert.rejects(
      installSparkRaySkill({ destination: skillsRoot, force: true }),
      (error: unknown) => {
        installError("BAD_TARGET")(error);
        assert.match((error as Error).message, /named "sparkray"/);
        return true;
      },
    );
    await assert.rejects(
      installSparkRaySkill({ destination: path.dirname(otherSkill), force: true }),
      installError("BAD_TARGET"),
    );
    assert.match(await readFile(otherSkill, "utf8"), /name: someone-else/);

    // A directory named sparkray that holds something else is not replaced.
    const impostor = path.join(skillsRoot, "sparkray");
    await mkdir(impostor);
    await writeFile(path.join(impostor, "SKILL.md"), "---\nname: other\n---\n", "utf8");
    await assert.rejects(
      installSparkRaySkill({ destination: impostor, force: true }),
      installError("NOT_A_SKILL_DIRECTORY"),
    );
    assert.match(await readFile(path.join(impostor, "SKILL.md"), "utf8"), /name: other/);

    // A file at the target is refused too.
    const fileTarget = path.join(root, "file", "sparkray");
    await mkdir(path.dirname(fileTarget));
    await writeFile(fileTarget, "x", "utf8");
    await assert.rejects(
      installSparkRaySkill({ destination: fileTarget, force: true }),
      installError("NOT_A_SKILL_DIRECTORY"),
    );

    // An empty directory the user created ahead of time is filled without --force.
    const empty = path.join(root, "empty", "sparkray");
    await mkdir(empty, { recursive: true });
    const filled = await installSparkRaySkill({ destination: empty });
    assert.equal(filled.action, "create");
    assert.equal(filled.replaced, true);
    await access(path.join(empty, "SKILL.md"));
  });
});

void test("a symbolic link at the target is refused", async (t) => {
  await withTemp(async (root) => {
    const real = path.join(root, "elsewhere", "sparkray");
    await installSparkRaySkill({ destination: real });
    const link = path.join(root, "skills", "sparkray");
    await mkdir(path.dirname(link));
    try {
      await symlink(real, link, "dir");
    } catch {
      t.skip("symbolic links are not available on this machine");
      return;
    }
    await assert.rejects(
      installSparkRaySkill({ destination: link, force: true }),
      installError("SYMLINK"),
    );
  });
});

void test("host directories and home expansion", () => {
  const home = path.resolve("/home/dev");
  assert.equal(
    getDefaultAgentSkillPath({ AGENTS_SKILLS_DIR: "/tmp/shared-agent-skills" }, home),
    path.resolve("/tmp/shared-agent-skills/sparkray"),
  );
  assert.equal(
    getDefaultAgentSkillPath({}, home),
    path.join(home, ".agents", "skills", "sparkray"),
  );
  assert.equal(
    getDefaultAgentSkillPath({ AGENTS_SKILLS_DIR: "~/shared" }, home),
    path.join(home, "shared", "sparkray"),
  );
  assert.equal(
    getHostSkillPath("claude-code", {}, home),
    path.join(home, ".claude", "skills", "sparkray"),
  );
  assert.equal(
    getHostSkillPath("cursor", {}, home),
    path.join(home, ".cursor", "skills", "sparkray"),
  );
  assert.equal(
    getHostSkillPath("cline", {}, home),
    path.join(home, ".cline", "skills", "sparkray"),
  );
  assert.equal(
    getHostSkillPath("agents", {}, home),
    path.join(home, ".agents", "skills", "sparkray"),
  );
});

void test("host install and ~ in --target resolve against the given home directory", async () => {
  await withTemp(async (root) => {
    const viaHost = await installSparkRaySkill({ host: "claude-code", home: root, env: {} });
    assert.equal(viaHost.destination, path.join(root, ".claude", "skills", "sparkray"));
    await access(path.join(viaHost.destination, "SKILL.md"));

    const viaTilde = await installSparkRaySkill({
      destination: "~/custom/sparkray",
      home: root,
      env: {},
    });
    assert.equal(viaTilde.destination, path.join(root, "custom", "sparkray"));
  });
});

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home },
  });
}

void test("CLI: dry run, install, refusal and usage errors use distinct exit codes", async () => {
  await withTemp(async (root) => {
    const destination = path.join(root, ".agents", "skills", "sparkray");

    const dry = runCli(["install", "--dry-run"], root);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /^Dry run: Would install the SparkRay Skill \(\d+ files\) into /);
    await assert.rejects(access(destination), { code: "ENOENT" });

    const install = runCli([], root);
    assert.equal(install.status, 0, install.stderr);
    assert.match(install.stdout, /^Installed the SparkRay Skill/);
    await access(path.join(destination, "SKILL.md"));

    const json = runCli(["install", "--json"], root);
    assert.equal(json.status, 0, json.stderr);
    assert.equal((JSON.parse(json.stdout) as { action: string }).action, "unchanged");

    await writeFile(
      path.join(destination, "SKILL.md"),
      "---\nname: sparkray\n---\nedited\n",
      "utf8",
    );
    const refused = runCli(["install"], root);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /\[MODIFIED_FILES\].*SKILL\.md/);

    const host = runCli(["install", "--host", "cursor", "--dry-run", "--json"], root);
    assert.equal(host.status, 0, host.stderr);
    assert.equal(
      (JSON.parse(host.stdout) as { destination: string }).destination,
      path.join(root, ".cursor", "skills", "sparkray"),
    );

    for (const args of [
      ["install", "--host", "nope"],
      ["install", "--bogus"],
      ["frobnicate"],
      ["install", "--target"],
      ["install", "--host", "cline", "--target", "x/sparkray"],
    ]) {
      const bad = runCli(args, root);
      assert.equal(bad.status, 2, `${args.join(" ")}: ${bad.stderr}`);
      assert.match(bad.stderr, /Usage: sparkray-skill/);
    }

    const help = runCli(["--help"], root);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Exit codes/);
  });
});
