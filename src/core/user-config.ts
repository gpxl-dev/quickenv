import { homedir } from "os";
import { isAbsolute, join, relative, resolve } from "path";
import YAML from "yaml";
import { z } from "zod";

const WorktreeNewPresetDefaultsSchema = z
  .object({
    mode: z.literal("new"),
    name: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    extends: z.string().min(1).nullable().optional(),
  })
  .strict();

const WorktreeExistingPresetDefaultsSchema = z
  .object({
    mode: z.literal("existing"),
    name: z.string().min(1),
  })
  .strict();

const WorktreeSkipPresetDefaultsSchema = z
  .object({
    mode: z.literal("skip"),
  })
  .strict();

const WorktreePresetDefaultsSchema = z.discriminatedUnion("mode", [
  WorktreeNewPresetDefaultsSchema,
  WorktreeExistingPresetDefaultsSchema,
  WorktreeSkipPresetDefaultsSchema,
]);

const WorktreeDefaultsSchema = z
  .object({
    path: z.string().min(1).optional(),
    copyConfig: z.boolean().optional(),
    switch: z.boolean().optional(),
    verbose: z.boolean().optional(),
    hookArgs: z.array(z.string()).optional(),
    preset: WorktreePresetDefaultsSchema.optional(),
  })
  .strict();

const RepoOverridesSchema = z
  .object({
    worktree: WorktreeDefaultsSchema.optional(),
  })
  .strict();

const UserConfigSchema = z
  .object({
    worktree: WorktreeDefaultsSchema.optional(),
    repos: z.record(z.string(), RepoOverridesSchema).optional(),
  })
  .strict();

export type WorktreeNewPresetDefaults = z.infer<typeof WorktreeNewPresetDefaultsSchema>;
export type WorktreeExistingPresetDefaults = z.infer<typeof WorktreeExistingPresetDefaultsSchema>;
export type WorktreeSkipPresetDefaults = z.infer<typeof WorktreeSkipPresetDefaultsSchema>;
export type WorktreePresetDefaults = z.infer<typeof WorktreePresetDefaultsSchema>;
export type WorktreeDefaults = z.infer<typeof WorktreeDefaultsSchema>;
export type UserConfig = z.infer<typeof UserConfigSchema>;

export interface LoadedUserConfig {
  path: string;
  config: UserConfig;
}

export function expandHome(filePath: string, home = homedir()): string {
  if (filePath === "~") return home;
  if (filePath.startsWith("~/")) return join(home, filePath.slice(2));
  return filePath;
}

export function getUserConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const explicit = env.QUICKENV_CONFIG?.trim();
  if (explicit) return resolve(expandHome(explicit, home));

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdgConfigHome
    ? resolve(expandHome(xdgConfigHome, home))
    : join(home, ".config");
  return join(baseDir, "quickenv", "config.yaml");
}

export async function loadUserConfig(
  configPath = getUserConfigPath(),
): Promise<LoadedUserConfig | null> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) return null;

  try {
    const parsed = YAML.parse(await file.text()) ?? {};
    return {
      path: configPath,
      config: UserConfigSchema.parse(parsed),
    };
  } catch (error) {
    if (error instanceof YAML.YAMLParseError) {
      throw new Error(`Invalid user configuration in ${configPath}:\n${error.message}`);
    }
    if (error instanceof z.ZodError) {
      const details = error.issues
        .map((issue) => {
          const issuePath = issue.path.join(".");
          return `  - ${issuePath ? `${issuePath}: ` : ""}${issue.message}`;
        })
        .join("\n");
      throw new Error(`Invalid user configuration in ${configPath}:\n${details}`);
    }
    throw error;
  }
}

function isSameOrParentDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveWorktreeDefaults(
  userConfig: UserConfig,
  repoDir: string,
  home = homedir(),
): WorktreeDefaults | null {
  const normalizedRepo = resolve(repoDir);
  let matchedRepoDefaults: WorktreeDefaults | undefined;
  let bestMatchLength = -1;

  if (userConfig.repos) {
    for (const [pattern, override] of Object.entries(userConfig.repos)) {
      const expanded = resolve(expandHome(pattern, home));
      if (
        isSameOrParentDir(expanded, normalizedRepo) &&
        expanded.length > bestMatchLength
      ) {
        bestMatchLength = expanded.length;
        matchedRepoDefaults = override.worktree;
      }
    }
  }

  const base = userConfig.worktree;
  if (!base && !matchedRepoDefaults) return null;
  if (!base) return matchedRepoDefaults!;
  if (!matchedRepoDefaults) return base;

  let mergedPreset = base.preset;
  if (matchedRepoDefaults.preset) {
    if (
      base.preset &&
      base.preset.mode === "new" &&
      matchedRepoDefaults.preset.mode === "new"
    ) {
      mergedPreset = { ...base.preset, ...matchedRepoDefaults.preset };
    } else {
      mergedPreset = matchedRepoDefaults.preset;
    }
  }

  return {
    ...base,
    ...matchedRepoDefaults,
    ...(mergedPreset ? { preset: mergedPreset } : {}),
  };
}
