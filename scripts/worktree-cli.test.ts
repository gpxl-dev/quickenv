import { expect, test } from "bun:test";
import { $ } from "bun";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(import.meta.dir, "../index.ts");
const standalone = resolve(import.meta.dir, "create-worktree.ts");

// Exercise closed stdin, preset activation, copy output, hooks, and failures
// before Git mutation. A timeout turns an accidental prompt into a test failure.
test("worktree CLI configures unattended worktrees and rejects unsafe requests", async () => {
  const temp = await mkdtemp(join(tmpdir(), "quickenv-worktree-cli-"));
  const repo = join(temp, "repo");
  const run = async (args: string[], entry = cli) => {
    const proc = Bun.spawn([process.execPath, entry, ...(entry === cli ? ["worktree"] : []), ...args], {
      cwd: repo, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      timeout: 10_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { code, output: stdout + stderr };
  };
  try {
    await mkdir(join(repo, ".quickenv/hooks"), { recursive: true });
    await Bun.write(join(repo, "quickenv.yaml"), 'projects: ["."]\npresets:\n  production:\n    protected: true\n');
    await Bun.write(join(repo, ".gitignore"), ".quickenv/\n.env\nreferences/\n");
    await Bun.write(join(repo, ".worktreeinclude"), "references/**\n");
    await Bun.write(join(repo, ".quickenv/.env.quick.yaml"), 'local:\n  "*":\n    MODE: development\nproduction:\n  "*":\n    MODE: production\n');
    await Bun.write(join(repo, "references/api.md"), "reference content\n");
    await Bun.write(join(repo, ".quickenv/hooks/post-worktree.sh"), 'printf "%s %s" "$QUICKENV_PRESET" "$*" > "$WORKTREE_PATH/hook-preset.txt"\n');
    await $`git -C ${repo} init`.quiet();
    await $`git -C ${repo} add .`.quiet();
    await $`git -C ${repo} -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false commit -m initial`.quiet();

    for (const [args, message] of [
      [["missing-choice"], "--preset"],
      [["--preset", "local"], "branch"],
      [["conflict", "--preset", "local", "--skip-preset"], "cannot"],
      [["unknown", "--preset", "absent"], "not found"],
      [["protected", "--preset", "production", "--non-interactive"], "protected"],
    ] as const) {
      const result = await run([...args]);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain(message);
      expect((await $`git -C ${repo} worktree list --porcelain`.quiet()).text().match(/^worktree /gm)).toHaveLength(1);
    }

    const target = join(temp, "nested/feature");
    const result = await run(["feature", "--path", target, "--preset", "local", "--no-switch", "--", "--hook-flag", "value"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("Copied 1 file(s)");
    expect(result.output).not.toContain("references/api.md");
    expect(await Bun.file(join(target, "references/api.md")).text()).toBe("reference content\n");
    expect(await Bun.file(join(target, ".env")).text()).toContain("MODE=development");
    expect((await Bun.file(join(target, ".quickenv/.quickenv.state")).json()).activePreset).toBe("local");
    expect(await Bun.file(join(target, "hook-preset.txt")).text()).toBe("local --hook-flag value");

    const skipped = await run(["skip", "--skip-preset", "--verbose", "--non-interactive"], standalone);
    expect(skipped.code).toBe(0);
    expect(skipped.output).toContain("references/api.md");
    const skipTarget = join(temp, "skip");
    expect((await Bun.file(join(skipTarget, ".quickenv/.quickenv.state")).json()).activePreset).toBeUndefined();
    expect(await Bun.file(join(skipTarget, ".env")).exists()).toBe(false);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

test("worktree CLI --defaults applies user config and notifies post-worktree hooks", async () => {
  const temp = await mkdtemp(join(tmpdir(), "quickenv-worktree-defaults-"));
  const sharedDir = join(temp, "shared");
  const worktreesDir = join(temp, "worktrees");
  const repo = join(worktreesDir, "main");
  const sharedSource = join(sharedDir, "app.env.quick.yaml");
  const userConfigPath = join(temp, "user-config.yaml");

  const run = async (
    args: string[],
    envOverrides: Record<string, string | undefined> = {},
    entry = cli,
  ) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      QUICKENV_CONFIG: userConfigPath,
    };
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const proc = Bun.spawn(
      [process.execPath, entry, ...(entry === cli ? ["worktree"] : []), ...args],
      {
        cwd: repo,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, output: stdout + stderr };
  };

  try {
    await mkdir(sharedDir, { recursive: true });
    await mkdir(join(repo, ".quickenv/hooks"), { recursive: true });
    await Bun.write(join(repo, "quickenv.yaml"), 'projects: ["."]\n');
    await Bun.write(join(repo, ".gitignore"), ".quickenv/\n.env\n");
    await Bun.write(
      sharedSource,
      'local:\n  "*":\n    MODE: development\n    DB_NAME: app_local\n',
    );
    await Bun.write(
      join(repo, ".quickenv/.quickenv.state"),
      JSON.stringify({ envPath: sharedSource }, null, 2),
    );
    await Bun.write(
      join(repo, ".quickenv/hooks/post-worktree.sh"),
      'printf "defaults=%s preset=%s args=%s" "${QUICKENV_DEFAULTS:-unset}" "${QUICKENV_PRESET:-unset}" "$*" > "$WORKTREE_PATH/hook-info.txt"\n',
    );
    await $`git -C ${repo} init`.quiet();
    await $`git -C ${repo} add .`.quiet();
    await $`git -C ${repo} -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false commit -m initial`.quiet();

    // Missing config fails before mutating git worktrees.
    const missing = await run(["curve-separation", "--defaults"]);
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain(userConfigPath);
    expect(
      (await $`git -C ${repo} worktree list --porcelain`.quiet())
        .text()
        .match(/^worktree /gm),
    ).toHaveLength(1);

    // Invalid parent preset fails before mutating git worktrees.
    await Bun.write(
      userConfigPath,
      [
        "worktree:",
        "  preset:",
        "    mode: new",
        "    source: worktree",
        "    extends: nonexistent",
      ].join("\n"),
    );
    const badParent = await run(["curve-separation", "--defaults"]);
    expect(badParent.code).not.toBe(0);
    expect(badParent.output).toContain("nonexistent");
    expect(
      (await $`git -C ${repo} worktree list --porcelain`.quiet())
        .text()
        .match(/^worktree /gm),
    ).toHaveLength(1);

    // Valid defaults create a worktree-local preset extending local and notify the hook.
    await Bun.write(
      userConfigPath,
      [
        "worktree:",
        "  hookArgs:",
        "    - --from-config",
        "  preset:",
        "    mode: new",
        "    source: worktree",
        "    extends: local",
      ].join("\n"),
    );
    const created = await run(["curve-separation", "--defaults", "--", "--extra"]);
    expect(created.code).toBe(0);

    const target = join(worktreesDir, "curve-separation");
    expect(
      Bun.YAML.parse(
        await Bun.file(join(target, ".quickenv/.env.worktree.yaml")).text(),
      ),
    ).toEqual({
      "worktree-curve-separation": {
        extends: "local",
      },
    });
    expect(await Bun.file(join(target, ".quickenv/.quickenv.state")).json()).toEqual({
      envPath: [sharedSource, ".quickenv/.env.worktree.yaml"],
      activePreset: "worktree-curve-separation",
      isProtected: false,
    });
    expect(await Bun.file(join(target, ".env")).text()).toContain("MODE=development");
    expect(await Bun.file(join(target, "hook-info.txt")).text()).toBe(
      "defaults=1 preset=worktree-curve-separation args=--from-config --extra",
    );

    // Without --defaults, QUICKENV_DEFAULTS is not set even if leaked from parent env.
    const withoutDefaults = await run(
      ["no-defaults", "--preset", "local"],
      { QUICKENV_DEFAULTS: "1" },
    );
    expect(withoutDefaults.code).toBe(0);
    expect(
      await Bun.file(join(worktreesDir, "no-defaults/hook-info.txt")).text(),
    ).toBe("defaults=unset preset=local args=");

    // Repo overrides and CLI overrides work together cleanly.
    await Bun.write(
      userConfigPath,
      [
        "worktree:",
        "  preset:",
        "    mode: skip",
        "repos:",
        `  ${JSON.stringify(temp)}:`,
        "    worktree:",
        "      preset:",
        "        mode: existing",
        "        name: local",
      ].join("\n"),
    );
    const repoOverride = await run(["repo-override", "--defaults"], {}, standalone);
    expect(repoOverride.code).toBe(0);
    expect(
      (await Bun.file(join(worktreesDir, "repo-override/.quickenv/.quickenv.state")).json())
        .activePreset,
    ).toBe("local");
    expect(
      await Bun.file(join(worktreesDir, "repo-override/hook-info.txt")).text(),
    ).toBe("defaults=1 preset=local args=");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

test("worktree CLI --existing sets up a worktree that git created elsewhere", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "quickenv-worktree-existing-")));
  const repo = join(temp, "repos/main");
  const target = join(temp, "elsewhere/feature");
  const run = async (cwd: string, args: string[]) => {
    const proc = Bun.spawn([process.execPath, cli, "worktree", "--existing", ...args], {
      cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { code, output: stdout + stderr };
  };
  const state = () => Bun.file(join(target, ".quickenv/.quickenv.state")).json();
  try {
    await mkdir(join(repo, ".quickenv/hooks"), { recursive: true });
    await Bun.write(join(repo, "quickenv.yaml"), 'projects: ["."]\npresets:\n  production:\n    protected: true\n');
    await Bun.write(join(repo, ".gitignore"), ".quickenv/\n.env\nlocal.json\nhook.txt\n");
    await Bun.write(join(repo, ".worktreeinclude"), "local.json\n");
    await Bun.write(join(repo, "local.json"), "from main\n");
    await Bun.write(join(temp, "repos/shared.yaml"), 'local:\n  "*":\n    MODE: development\nother:\n  "*":\n    MODE: other\nproduction:\n  "*":\n    MODE: production\n');
    await Bun.write(join(repo, ".quickenv/.quickenv.state"), JSON.stringify({ activePreset: "local", envPath: "../shared.yaml" }));
    await Bun.write(join(repo, ".quickenv/hooks/post-worktree.sh"), 'printf "%s %s" "$BRANCH_NAME" "$*" > "$WORKTREE_PATH/hook.txt"\n');
    await $`git -C ${repo} init`.quiet();
    await $`git -C ${repo} add .`.quiet();
    await $`git -C ${repo} -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false commit -m initial`.quiet();
    await $`git -C ${repo} worktree add ${target} -b feature`.quiet();

    for (const [cwd, args, message] of [
      [repo, [], "source worktree"],
      [target, ["some-branch"], "branch name"],
      [target, ["--preset", "production"], "protected"],
    ] as const) {
      const result = await run(cwd, [...args]);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain(message);
    }

    // Inherits the source's active preset and resolves its relative source path.
    expect((await run(target, ["--skip-hook"])).code).toBe(0);
    expect(await Bun.file(join(target, ".env")).text()).toContain("MODE=development");
    expect(await Bun.file(join(target, "local.json")).text()).toBe("from main\n");
    expect(await state()).toMatchObject({ activePreset: "local", envPath: join(temp, "repos/shared.yaml") });
    expect(await Bun.file(join(target, "hook.txt")).exists()).toBe(false);

    // A second run keeps the worktree's own files and preset.
    await Bun.write(join(target, "local.json"), "edited\n");
    expect((await run(target, ["--preset", "other", "--skip-hook"])).code).toBe(0);
    expect((await run(target, ["--", "--flag", "value"])).code).toBe(0);
    expect((await state()).activePreset).toBe("other");
    expect(await Bun.file(join(target, ".env")).text()).toContain("MODE=other");
    expect(await Bun.file(join(target, "local.json")).text()).toBe("edited\n");
    expect(await Bun.file(join(target, "hook.txt")).text()).toBe("feature --flag value");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);
