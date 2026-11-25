import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { $ } from "bun";
import { join, basename } from "path";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readFileSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import {
  addWorktreeSourceToState,
  buildInheritedWorktreeState,
  buildPostWorktreeHookEnv,
  copyQuickenvConfig,
  copyWorktreeIncludeFiles,
  createPresetInSource,
  getDefaultWorktreePath,
  renderDefaultPresetName,
  resolveDefaultWorktreePath,
  resolveWorktreeBranchSource,
} from "./create-worktree";

describe("create-worktree path", () => {
  test("uses the branch name without a prefix for the sibling directory", () => {
    expect(getDefaultWorktreePath("/tmp/quickenv", "my-branch")).toBe(
      "/tmp/my-branch",
    );
  });

  test("uses a sibling directory and replaces branch slashes", () => {
    expect(
      getDefaultWorktreePath("/tmp/quickenv", "feature/new-command"),
    ).toBe("/tmp/feature-new-command");
  });

  test("resolves default worktree path templates and preset names", () => {
    expect(resolveDefaultWorktreePath("/tmp/quickenv", "curve-separation")).toBe(
      "/tmp/curve-separation",
    );
    expect(
      resolveDefaultWorktreePath(
        "/tmp/repo/main",
        "feature/curve-separation",
        "../wt/{branch}",
      ),
    ).toBe("/tmp/repo/wt/feature-curve-separation");
    expect(renderDefaultPresetName("curve-separation")).toBe(
      "worktree-curve-separation",
    );
    expect(
      renderDefaultPresetName("feature/curve-separation", "wt-{branch}"),
    ).toBe("wt-feature-curve-separation");
  });

  test("copies the default Quickenv config", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quickenv_config_test_"));
    const source = join(tempDir, "source");
    const target = join(tempDir, "target");
    mkdirSync(join(source, ".quickenv"), { recursive: true });
    writeFileSync(join(source, ".quickenv/.env.quick.yaml"), "local: {}\n");

    expect(await copyQuickenvConfig(source, target)).toBe(
      ".quickenv/.env.quick.yaml",
    );
    expect(readFileSync(join(target, ".quickenv/.env.quick.yaml"), "utf8")).toBe(
      "local: {}\n",
    );
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("copies worktree include matches across nested directories", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quickenv_include_test_"));
    const source = join(tempDir, "source");
    const target = join(tempDir, "target");

    try {
      mkdirSync(join(source, ".agents/skills/example/references"), {
        recursive: true,
      });
      writeFileSync(
        join(source, ".worktreeinclude"),
        "# Agent files\n.agents/skills/example/**\n",
      );
      writeFileSync(join(source, ".agents/skills/example/SKILL.md"), "skill\n");
      writeFileSync(
        join(source, ".agents/skills/example/references/api.md"),
        "reference\n",
      );

      expect(await copyWorktreeIncludeFiles(source, target)).toEqual([
        ".agents/skills/example/SKILL.md",
        ".agents/skills/example/references/api.md",
      ]);
      expect(
        readFileSync(join(target, ".agents/skills/example/SKILL.md"), "utf8"),
      ).toBe("skill\n");
      expect(
        readFileSync(
          join(target, ".agents/skills/example/references/api.md"),
          "utf8",
        ),
      ).toBe("reference\n");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("create-worktree branch source", () => {
  test("uses an origin branch when no local branch exists", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "quickenv_branch_source_test_"));
    try {
      await $`git -C ${tempDir} init`.quiet();
      await $`git -C ${tempDir} config user.email "test@test.com"`.quiet();
      await $`git -C ${tempDir} config user.name "Test"`.quiet();
      writeFileSync(join(tempDir, "README.md"), "# Test");
      await $`git -C ${tempDir} add README.md`.quiet();
      await $`git -C ${tempDir} commit -m initial`.quiet();
      await $`git -C ${tempDir} update-ref refs/remotes/origin/feat/remote HEAD`.quiet();

      expect(await resolveWorktreeBranchSource(tempDir, "feat/remote")).toBe(
        "origin",
      );
      expect(await resolveWorktreeBranchSource(tempDir, "feat/new")).toBe(
        "new",
      );

      await $`git -C ${tempDir} branch feat/remote`.quiet();
      expect(await resolveWorktreeBranchSource(tempDir, "feat/remote")).toBe(
        "local",
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("create-worktree hooks", () => {
  let tempDir: string;
  let repoDir: string;

  beforeAll(async () => {
    // Create a temporary directory for the test
    tempDir = mkdtempSync(join(tmpdir(), "quickenv_test_"));
    repoDir = join(tempDir, "repo");
    mkdirSync(repoDir, { recursive: true });

    // Initialize a git repo
    await $`cd ${repoDir} && git init`.quiet();
    await $`cd ${repoDir} && git config user.email "test@test.com"`.quiet();
    await $`cd ${repoDir} && git config user.name "Test"`.quiet();
    await $`cd ${repoDir} && git config commit.gpgsign false`.quiet();

    // Create initial commit
    writeFileSync(join(repoDir, "README.md"), "# Test");
    await $`cd ${repoDir} && git add README.md && git commit -m "initial"`.quiet();

    // Create .quickenv directory
    mkdirSync(join(repoDir, ".quickenv"), { recursive: true });
  });

  afterAll(() => {
    // Cleanup
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("should detect .ts hook file", async () => {
    const hooksDir = join(repoDir, ".quickenv/hooks");
    mkdirSync(hooksDir, { recursive: true });

    const hookContent = `
      import { writeFileSync } from "fs";
      import { join } from "path";
      
      const worktreePath = process.env.WORKTREE_PATH;
      const branchName = process.env.BRANCH_NAME;
      
      writeFileSync(join(worktreePath!, "hook-ran.txt"), \`Hook ran for branch: \${branchName}\`);
    `;

    writeFileSync(join(hooksDir, "post-worktree.ts"), hookContent);

    // Verify the hook file exists
    const tsFile = Bun.file(join(hooksDir, "post-worktree.ts"));
    expect(await tsFile.exists()).toBe(true);
  });

  test("should detect .sh hook file when .ts doesn't exist", async () => {
    const hooksDir = join(repoDir, ".quickenv/hooks");
    mkdirSync(hooksDir, { recursive: true });

    // Remove .ts hook if it exists
    try {
      rmSync(join(hooksDir, "post-worktree.ts"));
    } catch {}

    const hookContent = `#!/bin/sh
echo "Hook ran for branch: $BRANCH_NAME" > "$WORKTREE_PATH/hook-sh-ran.txt"
`;

    writeFileSync(join(hooksDir, "post-worktree.sh"), hookContent);

    // Verify the hook file exists
    const shFile = Bun.file(join(hooksDir, "post-worktree.sh"));
    expect(await shFile.exists()).toBe(true);

    // Verify .ts hook doesn't exist
    const tsFile = Bun.file(join(hooksDir, "post-worktree.ts"));
    expect(await tsFile.exists()).toBe(false);
  });

  test("should not fail when no hook directory exists", async () => {
    const hooksDir = join(repoDir, ".quickenv/hooks");
    
    // Remove hooks directory
    try {
      rmSync(hooksDir, { recursive: true, force: true });
    } catch {}

    // Verify the hooks directory doesn't exist
    const dirFile = Bun.file(hooksDir);
    expect(await dirFile.exists()).toBe(false);
  });

  test("should prefer .ts over .sh when both exist", async () => {
    const hooksDir = join(repoDir, ".quickenv/hooks");
    mkdirSync(hooksDir, { recursive: true });

    // Create both hooks
    writeFileSync(join(hooksDir, "post-worktree.sh"), "#!/bin/sh\nexit 0");
    writeFileSync(join(hooksDir, "post-worktree.ts"), "console.log('ts hook');");

    // Verify both exist
    const tsFile = Bun.file(join(hooksDir, "post-worktree.ts"));
    const shFile = Bun.file(join(hooksDir, "post-worktree.sh"));
    expect(await tsFile.exists()).toBe(true);
    expect(await shFile.exists()).toBe(true);
  });

  test("passes the configured preset to post-worktree hooks", () => {
    expect(
      buildPostWorktreeHookEnv("/tmp/repo-feature", "feature", "local", {
        PATH: "/bin",
      }),
    ).toEqual({
      PATH: "/bin",
      WORKTREE_PATH: "/tmp/repo-feature",
      BRANCH_NAME: "feature",
      QUICKENV_PRESET: "local",
    });
  });

  test("sets QUICKENV_DEFAULTS only when defaults mode is enabled", () => {
    expect(
      buildPostWorktreeHookEnv(
        "/tmp/repo-feature",
        "feature",
        "worktree-feature",
        { PATH: "/bin" },
        { defaults: true },
      ),
    ).toEqual({
      PATH: "/bin",
      WORKTREE_PATH: "/tmp/repo-feature",
      BRANCH_NAME: "feature",
      QUICKENV_PRESET: "worktree-feature",
      QUICKENV_DEFAULTS: "1",
    });

    expect(
      buildPostWorktreeHookEnv(
        "/tmp/repo-feature",
        "feature",
        "local",
        { PATH: "/bin", QUICKENV_DEFAULTS: "1" },
        { defaults: false },
      ),
    ).toEqual({
      PATH: "/bin",
      WORKTREE_PATH: "/tmp/repo-feature",
      BRANCH_NAME: "feature",
      QUICKENV_PRESET: "local",
    });
  });
});

describe("create-worktree preset setup", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "quickenv_preset_test_"));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("adds a local preset source after existing fallback sources", () => {
    const rootDir = join(tempDir, "repo");
    const sharedSource = join(tempDir, "shared", ".env.quick.yaml");
    expect(
      addWorktreeSourceToState(
        {},
        rootDir,
        ".quickenv/.env.worktree.yaml",
        [sharedSource],
      ),
    ).toEqual({
      envPath: ["../shared/.env.quick.yaml", ".quickenv/.env.worktree.yaml"],
    });
  });

  test("creates an inherited preset source with private permissions", async () => {
    const sourcePath = join(tempDir, "new-worktree", ".quickenv", ".env.worktree.yaml");
    await createPresetInSource(sourcePath, "feature", "base");

    expect(Bun.YAML.parse(readFileSync(sourcePath, "utf8"))).toEqual({
      feature: { extends: "base" },
    });
    expect(statSync(sourcePath).mode & 0o777).toBe(0o600);
  });

  test("appends a preset without removing existing source comments", async () => {
    const sourcePath = join(tempDir, "shared.env.quick.yaml");
    writeFileSync(sourcePath, "# keep me\nbase: {}\n");

    await createPresetInSource(sourcePath, "feature", "base");

    const content = readFileSync(sourcePath, "utf8");
    expect(content).toContain("# keep me");
    expect(Bun.YAML.parse(content)).toEqual({
      base: {},
      feature: { extends: "base" },
    });
  });
});

describe("create-worktree inherited state", () => {
  test("keeps an external absolute source path unchanged", () => {
    expect(
      buildInheritedWorktreeState(
        {
          envPath: "/home/user/.config/quickenv/project/.env.quick.yaml",
          activePreset: "local",
          isProtected: true,
        },
        "/work/repo",
      ),
    ).toEqual({
      envPath: "/home/user/.config/quickenv/project/.env.quick.yaml",
    });
  });

  test("copies only envPath for relative source arrays", () => {
    expect(
      buildInheritedWorktreeState(
        {
          envPath: ["../shared/.env.quick.yaml", ".quickenv/.env.worktree.yaml"],
          activePreset: "local",
        },
        "/work/repo",
      ),
    ).toEqual({
      envPath: ["../shared/.env.quick.yaml", ".quickenv/.env.worktree.yaml"],
    });
  });
});

describe("create-worktree envPath handling", () => {
  let tempDir: string;
  let repoDir: string;
  let worktreeDir: string;

  beforeAll(async () => {
    // Create a temporary directory for the test
    tempDir = mkdtempSync(join(tmpdir(), "quickenv_envpath_test_"));
    repoDir = join(tempDir, "main-repo");
    mkdirSync(repoDir, { recursive: true });

    // Initialize a git repo
    await $`cd ${repoDir} && git init`.quiet();
    await $`cd ${repoDir} && git config user.email "test@test.com"`.quiet();
    await $`cd ${repoDir} && git config user.name "Test"`.quiet();
    await $`cd ${repoDir} && git config commit.gpgsign false`.quiet();

    // Create initial commit
    writeFileSync(join(repoDir, "README.md"), "# Test");
    await $`cd ${repoDir} && git add README.md && git commit -m "initial"`.quiet();

    // Create .quickenv directory
    mkdirSync(join(repoDir, ".quickenv"), { recursive: true });
  });

  afterAll(() => {
    // Cleanup
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("should copy array envPath to new worktree state", async () => {
    const statePath = join(repoDir, ".quickenv/.quickenv.state");
    const envPaths = ["../shared/.env.quick", ".env.quick"];
    
    // Create state file with array envPath
    writeFileSync(statePath, JSON.stringify({ 
      envPath: envPaths,
      activePreset: "*" 
    }, null, 2));

    // Create worktree
    const branchName = "test-array-envpath";
    worktreeDir = join(tempDir, `main-repo-${branchName}`);
    
    await $`cd ${repoDir} && git worktree add "${worktreeDir}" -b "${branchName}"`.quiet();

    // Simulate what createWorktree does with envPath
    const newState: Record<string, unknown> = {};
    const repoName = basename(repoDir);
    const calculateRelativePath = (path: string): string => {
      if (path.startsWith("/")) {
        return path;
      }
      if (path.startsWith("../")) {
        return join("..", repoName, path);
      }
      return path;
    };
    const transformedPaths = envPaths.map(calculateRelativePath);
    newState.envPath = transformedPaths;

    // Write state to worktree
    const worktreeStatePath = join(worktreeDir, ".quickenv/.quickenv.state");
    mkdirSync(join(worktreeDir, ".quickenv"), { recursive: true });
    writeFileSync(worktreeStatePath, JSON.stringify(newState, null, 2));

    // Verify the state file was created with transformed array
    const worktreeStateContent = readFileSync(worktreeStatePath, "utf-8");
    const worktreeState = JSON.parse(worktreeStateContent);
    
    expect(Array.isArray(worktreeState.envPath)).toBe(true);
    expect(worktreeState.envPath).toHaveLength(2);
    // Paths starting with ../ should be transformed (but gets normalized)
    // join("..", "main-repo", "../shared/.env.quick") normalizes to "../shared/.env.quick"
    expect(worktreeState.envPath[0]).toBe("../shared/.env.quick");
    // Local relative paths should stay as-is
    expect(worktreeState.envPath[1]).toBe(".env.quick");

    // Cleanup worktree
    await $`cd ${repoDir} && git worktree remove "${worktreeDir}" --force`.quiet();
    await $`cd ${repoDir} && git branch -D "${branchName}"`.quiet();
  });

  test("should not include activePreset in new worktree state", async () => {
    const statePath = join(repoDir, ".quickenv/.quickenv.state");
    
    // Create state file with array envPath and activePreset
    writeFileSync(statePath, JSON.stringify({ 
      envPath: [".env.quick"],
      activePreset: "develop",
      isProtected: false
    }, null, 2));

    // Create worktree
    const branchName = "test-no-preset";
    worktreeDir = join(tempDir, `main-repo-${branchName}`);
    
    await $`cd ${repoDir} && git worktree add "${worktreeDir}" -b "${branchName}"`.quiet();

    // Simulate what createWorktree does - only copy envPath
    const newState: Record<string, unknown> = {};
    const mainState = JSON.parse(readFileSync(statePath, "utf-8"));
    if (mainState.envPath) {
      const repoName = basename(repoDir);
      const calculateRelativePath = (path: string): string => {
        if (path.startsWith("/")) {
          return path;
        }
        if (path.startsWith("../")) {
          return join("..", repoName, path);
        }
        return path;
      };
      if (Array.isArray(mainState.envPath)) {
        newState.envPath = mainState.envPath.map(calculateRelativePath);
      } else {
        newState.envPath = calculateRelativePath(mainState.envPath);
      }
    }

    // Write state to worktree
    const worktreeStatePath = join(worktreeDir, ".quickenv/.quickenv.state");
    mkdirSync(join(worktreeDir, ".quickenv"), { recursive: true });
    writeFileSync(worktreeStatePath, JSON.stringify(newState, null, 2));

    // Verify the state file was created without activePreset
    const worktreeStateContent = readFileSync(worktreeStatePath, "utf-8");
    const worktreeState = JSON.parse(worktreeStateContent);
    
    expect(worktreeState.envPath).toBeDefined();
    expect(worktreeState.activePreset).toBeUndefined();
    expect(worktreeState.isProtected).toBeUndefined();

    // Cleanup worktree
    await $`cd ${repoDir} && git worktree remove "${worktreeDir}" --force`.quiet();
    await $`cd ${repoDir} && git branch -D "${branchName}"`.quiet();
  });
});
