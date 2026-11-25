import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  expandHome,
  getUserConfigPath,
  loadUserConfig,
  resolveWorktreeDefaults,
} from "./user-config";

describe("user config path", () => {
  test("defaults to ~/.config/quickenv/config.yaml", () => {
    expect(getUserConfigPath({}, "/home/alice")).toBe(
      "/home/alice/.config/quickenv/config.yaml",
    );
  });

  test("respects XDG_CONFIG_HOME", () => {
    expect(
      getUserConfigPath({ XDG_CONFIG_HOME: "/home/alice/.xdg" }, "/home/alice"),
    ).toBe("/home/alice/.xdg/quickenv/config.yaml");
  });

  test("prefers QUICKENV_CONFIG and expands ~", () => {
    expect(
      getUserConfigPath(
        {
          QUICKENV_CONFIG: "~/custom/quickenv.yaml",
          XDG_CONFIG_HOME: "/home/alice/.xdg",
        },
        "/home/alice",
      ),
    ).toBe("/home/alice/custom/quickenv.yaml");
  });

  test("expands ~ and ~/ paths", () => {
    expect(expandHome("~", "/home/alice")).toBe("/home/alice");
    expect(expandHome("~/dev/app", "/home/alice")).toBe("/home/alice/dev/app");
    expect(expandHome("/tmp/app", "/home/alice")).toBe("/tmp/app");
  });
});

describe("loadUserConfig", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "quickenv-user-config-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("returns null when the config file does not exist", async () => {
    expect(await loadUserConfig(join(tempDir, "missing.yaml"))).toBeNull();
  });

  test("parses valid worktree defaults and repo overrides", async () => {
    const configPath = join(tempDir, "config.yaml");
    await writeFile(
      configPath,
      [
        "worktree:",
        "  switch: false",
        "  hookArgs:",
        "    - --clone-db",
        "  preset:",
        "    mode: new",
        "    source: worktree",
        "    extends: local",
        "repos:",
        "  ~/dev/blurry/canopy:",
        "    worktree:",
        "      preset:",
        "        mode: new",
        "        extends: local",
      ].join("\n"),
    );

    const loaded = await loadUserConfig(configPath);
    expect(loaded).toEqual({
      path: configPath,
      config: {
        worktree: {
          switch: false,
          hookArgs: ["--clone-db"],
          preset: {
            mode: "new",
            source: "worktree",
            extends: "local",
          },
        },
        repos: {
          "~/dev/blurry/canopy": {
            worktree: {
              preset: {
                mode: "new",
                extends: "local",
              },
            },
          },
        },
      },
    });
  });

  test("rejects unknown keys and invalid preset modes with helpful errors", async () => {
    const typoPath = join(tempDir, "typo.yaml");
    await writeFile(
      typoPath,
      "worktree:\n  preset:\n    mode: new\n    extend: local\n",
    );
    await expect(loadUserConfig(typoPath)).rejects.toThrow(
      `Invalid user configuration in ${typoPath}:`,
    );

    const badYamlPath = join(tempDir, "bad.yaml");
    await writeFile(badYamlPath, "worktree: [\n");
    await expect(loadUserConfig(badYamlPath)).rejects.toThrow(
      `Invalid user configuration in ${badYamlPath}:`,
    );
  });
});

describe("resolveWorktreeDefaults", () => {
  test("merges global defaults with the most specific matching repo path", () => {
    const resolved = resolveWorktreeDefaults(
      {
        worktree: {
          switch: true,
          copyConfig: true,
          preset: {
            mode: "new",
            source: "worktree",
            extends: "base",
          },
        },
        repos: {
          "~/dev/blurry": {
            worktree: {
              verbose: true,
            },
          },
          "~/dev/blurry/canopy": {
            worktree: {
              preset: {
                mode: "new",
                extends: "local",
              },
            },
          },
        },
      },
      "/home/alice/dev/blurry/canopy/worktrees/main",
      "/home/alice",
    );

    expect(resolved).toEqual({
      switch: true,
      copyConfig: true,
      preset: {
        mode: "new",
        source: "worktree",
        extends: "local",
      },
    });
  });

  test("replaces preset when repo override switches preset mode", () => {
    const resolved = resolveWorktreeDefaults(
      {
        worktree: {
          preset: {
            mode: "new",
            source: "worktree",
            extends: "local",
          },
        },
        repos: {
          "/work/other": {
            worktree: {
              preset: {
                mode: "existing",
                name: "dev",
              },
            },
          },
        },
      },
      "/work/other",
      "/home/alice",
    );

    expect(resolved).toEqual({
      preset: {
        mode: "existing",
        name: "dev",
      },
    });
  });

  test("does not match sibling paths sharing only a string prefix", () => {
    const resolved = resolveWorktreeDefaults(
      {
        repos: {
          "/work/canopy": {
            worktree: {
              preset: { mode: "skip" },
            },
          },
        },
      },
      "/work/canopy-extra",
      "/home/alice",
    );

    expect(resolved).toBeNull();
  });
});
