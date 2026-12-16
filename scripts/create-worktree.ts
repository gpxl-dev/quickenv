#!/usr/bin/env bun
import { Command } from "commander";
import * as p from "@clack/prompts";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import { $ } from "bun";
import {
  loadConfig,
  loadEnvQuickSections,
  loadState,
  resolveEnvQuickPath,
  saveState,
} from "../src/core/config";
import {
  createYamlPresetContent,
  getPresetNames,
  getYamlPresetNames,
  isEnvQuickYamlPath,
} from "../src/core/parser";
import { performSwitch } from "../src/commands/switch";
import { writePrivateFileAtomic } from "../src/core/files";
import {
  expandHome,
  getUserConfigPath,
  loadUserConfig,
  resolveWorktreeDefaults,
  type WorktreeDefaults,
  type WorktreeNewPresetDefaults,
} from "../src/core/user-config";

const WORKTREE_PRESET_SOURCE = ".quickenv/.env.worktree.yaml";
const NO_PARENT_PRESET = "__no_parent_preset__";

interface WorktreeOptions {
  branch?: string;
  path?: string;
  from?: string;
  existing?: boolean;
  skipHook?: boolean;
  switch?: boolean;
  switchExplicit?: boolean;
  preset?: string;
  skipPreset?: boolean;
  defaults?: boolean;
  nonInteractive?: boolean;
  verbose?: boolean;
  hookArgs?: string[];
}

type WorktreeState = {
  activePreset?: string;
  envPath?: string | string[];
  isProtected?: boolean;
};

type PresetSource = {
  path: string;
  label: string;
  presetNames: string[];
};

function sanitizeName(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 255);
}

function resolveFromRoot(rootDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(rootDir, path);
}

export function addWorktreeSourceToState(
  state: WorktreeState,
  rootDir: string,
  sourcePath: string,
  fallbackSourcePaths: string[] = [],
): WorktreeState {
  const configuredPaths = state.envPath
    ? Array.isArray(state.envPath)
      ? [...state.envPath]
      : [state.envPath]
    : fallbackSourcePaths.map((path) => relative(rootDir, path));
  const sourceAbsolutePath = resolveFromRoot(rootDir, sourcePath);

  if (
    !configuredPaths.some(
      (path) => resolveFromRoot(rootDir, path) === sourceAbsolutePath,
    )
  ) {
    configuredPaths.push(sourcePath);
  }

  return { ...state, envPath: configuredPaths };
}

export async function createPresetInSource(
  sourcePath: string,
  presetName: string,
  parentPreset?: string,
): Promise<void> {
  const file = Bun.file(sourcePath);
  const exists = await file.exists();
  const content = exists ? await file.text() : "";
  const updatedContent = createYamlPresetContent(
    content,
    presetName,
    parentPreset,
  );

  await mkdir(dirname(sourcePath), { recursive: true });
  await writePrivateFileAtomic(sourcePath, updatedContent);
}

async function validateSelectedPreset(
  rootDir: string,
  preset: string,
  nonInteractive: boolean,
): Promise<void> {
  const config = await loadConfig(join(rootDir, "quickenv.yaml"));
  if (!config) throw new Error("quickenv.yaml not found. Run 'quickenv init'.");
  if (nonInteractive && config.presets[preset]?.protected) {
    throw new Error(`Preset '${preset}' is protected and requires interactive confirmation.`);
  }
  const envResult = await resolveEnvQuickPath(join(rootDir, ".quickenv/.quickenv.state"));
  if (!(await Bun.file(envResult.path).exists())) {
    throw new Error(`Environment source not found at ${envResult.path}`);
  }
  const names = getPresetNames(await loadEnvQuickSections(envResult));
  if (!names.includes(preset)) {
    throw new Error(`Preset '${preset}' not found. Available presets: ${names.join(", ")}`);
  }
}

export function renderDefaultPresetName(
  branch: string,
  template = "worktree-{branch}",
): string {
  return sanitizeName(template.replaceAll("{branch}", branch));
}

async function resolveNewPresetFromDefaults(
  rootDir: string,
  branch: string,
  presetDefaults: WorktreeNewPresetDefaults,
  nonInteractive: boolean,
): Promise<{
  presetName: string;
  sourcePath: string;
  isWorktreeLocalSource: boolean;
  parentPreset?: string;
  existingPaths: string[];
}> {
  const config = await loadConfig(join(rootDir, "quickenv.yaml"));
  if (!config) {
    throw new Error("quickenv.yaml not found. Run 'quickenv init'.");
  }

  const presetName = renderDefaultPresetName(branch, presetDefaults.name);
  if (!presetName) {
    throw new Error("Resolved default preset name is empty.");
  }
  if (nonInteractive && config.presets[presetName]?.protected) {
    throw new Error(
      `Preset '${presetName}' is protected and requires interactive confirmation.`,
    );
  }

  const statePath = join(rootDir, ".quickenv/.quickenv.state");
  const envResult = await resolveEnvQuickPath(statePath);
  const existingPaths: string[] = [];
  for (const path of envResult.paths) {
    if (await Bun.file(path).exists()) existingPaths.push(path);
  }

  const sections =
    existingPaths.length > 0
      ? await loadEnvQuickSections({
          ...envResult,
          path: existingPaths[existingPaths.length - 1]!,
          paths: existingPaths,
        })
      : [];
  const presetNames = getPresetNames(sections);
  if (presetNames.includes(presetName)) {
    throw new Error(`Preset '${presetName}' already exists.`);
  }

  const localSourcePath = join(rootDir, WORKTREE_PRESET_SOURCE);
  const yamlSources: PresetSource[] = [];
  for (const path of existingPaths) {
    if (!isEnvQuickYamlPath(path)) continue;
    yamlSources.push({
      path,
      label: relative(rootDir, path) || basename(path),
      presetNames: getYamlPresetNames(await Bun.file(path).text()),
    });
  }

  const requestedSource = presetDefaults.source ?? "worktree";
  let sourcePath: string;
  let isWorktreeLocalSource = false;
  let selectedSourcePresetNames: string[] = [];

  if (
    requestedSource === "worktree" ||
    resolveFromRoot(rootDir, expandHome(requestedSource)) === resolve(localSourcePath)
  ) {
    sourcePath = localSourcePath;
    isWorktreeLocalSource = true;
    if (await Bun.file(localSourcePath).exists()) {
      selectedSourcePresetNames = getYamlPresetNames(
        await Bun.file(localSourcePath).text(),
      );
    }
  } else {
    const resolvedRequested = resolveFromRoot(rootDir, expandHome(requestedSource));
    const matched = yamlSources.find(
      (source) =>
        resolve(source.path) === resolvedRequested ||
        source.label === requestedSource,
    );
    if (!matched) {
      const available = yamlSources.map((source) => source.label);
      throw new Error(
        `Default preset source '${requestedSource}' not found among active YAML sources. Use 'worktree'${available.length > 0 ? ` or one of: ${available.join(", ")}` : ""}.`,
      );
    }
    sourcePath = matched.path;
    selectedSourcePresetNames = matched.presetNames;
  }

  const parentPreset = presetDefaults.extends ?? undefined;
  if (parentPreset) {
    const allSourcesAreYaml =
      existingPaths.length > 0 && existingPaths.every(isEnvQuickYamlPath);
    const availableParents = allSourcesAreYaml
      ? presetNames
      : selectedSourcePresetNames;
    if (!availableParents.includes(parentPreset)) {
      throw new Error(
        `Default parent preset '${parentPreset}' not found.${availableParents.length > 0 ? ` Available presets: ${availableParents.join(", ")}` : ""}`,
      );
    }
  }

  return {
    presetName,
    sourcePath,
    isWorktreeLocalSource,
    parentPreset,
    existingPaths,
  };
}

async function configureWorktreePreset(
  worktreePath: string,
  branch: string,
  options: WorktreeOptions,
  defaultNewPreset?: WorktreeNewPresetDefaults,
): Promise<string | undefined> {
  if (options.skipPreset) {
    p.log.info("Skipped Quickenv preset setup");
    return undefined;
  }
  if (options.preset) {
    await validateSelectedPreset(worktreePath, options.preset, !!options.nonInteractive);
    await performSwitch(options.preset, worktreePath);
    const state = await loadState(join(worktreePath, ".quickenv/.quickenv.state"));
    if (state.activePreset !== options.preset) {
      throw new Error(`Quickenv preset '${options.preset}' was not activated`);
    }
    return options.preset;
  }
  const statePath = join(worktreePath, ".quickenv/.quickenv.state");
  const state = (await loadState(statePath)) as WorktreeState;
  if (defaultNewPreset) {
    const resolved = await resolveNewPresetFromDefaults(
      worktreePath,
      branch,
      defaultNewPreset,
      !!options.nonInteractive,
    );
    await createPresetInSource(
      resolved.sourcePath,
      resolved.presetName,
      resolved.parentPreset,
    );
    if (resolved.isWorktreeLocalSource) {
      await saveState(
        addWorktreeSourceToState(
          state,
          worktreePath,
          WORKTREE_PRESET_SOURCE,
          resolved.existingPaths,
        ),
        statePath,
      );
    }
    await performSwitch(resolved.presetName, worktreePath);
    const activeState = await loadState(statePath);
    if (activeState.activePreset !== resolved.presetName) {
      throw new Error(`Quickenv preset '${resolved.presetName}' was not activated`);
    }
    p.log.success(`Configured Quickenv preset '${resolved.presetName}'`);
    return resolved.presetName;
  }
  const envResult = await resolveEnvQuickPath(statePath);
  const existingPaths: string[] = [];
  for (const path of envResult.paths) {
    if (await Bun.file(path).exists()) existingPaths.push(path);
  }

  const sections =
    existingPaths.length > 0
      ? await loadEnvQuickSections({
          ...envResult,
          path: existingPaths[existingPaths.length - 1]!,
          paths: existingPaths,
        })
      : [];
  const presetNames = getPresetNames(sections);
  const mode = await p.select({
    message: "How should Quickenv configure this worktree?",
    options: [
      ...(presetNames.length > 0
        ? [{ value: "existing", label: "Use an existing preset" }]
        : []),
      { value: "new", label: "Create a new preset" },
      { value: "skip", label: "Skip Quickenv preset setup" },
    ],
  });

  if (p.isCancel(mode) || mode === "skip") {
    p.log.info("Skipped Quickenv preset setup");
    return undefined;
  }

  let presetName: string;
  if (mode === "existing") {
    const selected = await p.select({
      message: "Which preset should this worktree use?",
      options: presetNames.map((name) => ({ value: name, label: name })),
    });
    if (p.isCancel(selected)) {
      p.log.info("Skipped Quickenv preset setup");
      return undefined;
    }
    presetName = selected;
  } else {
    const enteredName = await p.text({
      message: "Name for the new preset:",
      initialValue: sanitizeName(`worktree-${branch}`),
      validate: (value) => {
        const name = value.trim();
        if (!name) return "Enter a preset name.";
        if (presetNames.includes(name)) {
          return "That preset already exists. Choose another name.";
        }
      },
    });
    if (p.isCancel(enteredName)) {
      p.log.info("Skipped Quickenv preset setup");
      return undefined;
    }
    presetName = enteredName.trim();

    const localSourcePath = join(worktreePath, WORKTREE_PRESET_SOURCE);
    const yamlSources: PresetSource[] = [];
    for (const path of existingPaths) {
      if (!isEnvQuickYamlPath(path)) continue;
      yamlSources.push({
        path,
        label: relative(worktreePath, path) || basename(path),
        presetNames: getYamlPresetNames(await Bun.file(path).text()),
      });
    }

    const sourceSelection = await p.select({
      message: "Which source file should contain the new preset?",
      options: [
        ...yamlSources
          .filter((source) => resolve(source.path) !== resolve(localSourcePath))
          .map((source) => ({
            value: source.path,
            label: `${source.label} (${source.presetNames.length} preset${source.presetNames.length === 1 ? "" : "s"})`,
          })),
        {
          value: localSourcePath,
          label: `${(await Bun.file(localSourcePath).exists()) ? "Use" : "Create"} ${WORKTREE_PRESET_SOURCE} for this worktree only`,
        },
      ],
    });
    if (p.isCancel(sourceSelection)) {
      p.log.info("Skipped Quickenv preset setup");
      return undefined;
    }

    const selectedSource =
      yamlSources.find(
        (source) => resolve(source.path) === resolve(sourceSelection),
      ) ?? {
        path: sourceSelection,
        label: WORKTREE_PRESET_SOURCE,
        presetNames: [],
      };
    const allSourcesAreYaml = existingPaths.every(isEnvQuickYamlPath);
    const availableParents = allSourcesAreYaml
      ? presetNames
      : selectedSource.presetNames;
    const parentSelection = await p.select({
      message: "Which preset should the new preset extend?",
      options: [
        ...availableParents.map((name) => ({ value: name, label: name })),
        { value: NO_PARENT_PRESET, label: "Do not extend a preset" },
      ],
    });
    if (p.isCancel(parentSelection)) {
      p.log.info("Skipped Quickenv preset setup");
      return undefined;
    }

    await createPresetInSource(
      selectedSource.path,
      presetName,
      parentSelection === NO_PARENT_PRESET ? undefined : parentSelection,
    );

    if (resolve(selectedSource.path) === resolve(localSourcePath)) {
      await saveState(
        addWorktreeSourceToState(
          state,
          worktreePath,
          WORKTREE_PRESET_SOURCE,
          existingPaths,
        ),
        statePath,
      );
    }
  }

  await performSwitch(presetName, worktreePath);
  const activeState = await loadState(statePath);
  if (activeState.activePreset !== presetName) {
    p.log.warn(`Quickenv preset '${presetName}' was not activated`);
    return undefined;
  }

  p.log.success(`Configured Quickenv preset '${presetName}'`);
  return presetName;
}

async function findGitRoot(cwd: string): Promise<string> {
  const result = await $`cd ${cwd} && git rev-parse --show-toplevel`.quiet();
  return result.text().trim();
}

async function worktreeExists(cwd: string, branch: string): Promise<boolean> {
  try {
    const result = await $`cd ${cwd} && git worktree list --porcelain`.quiet();
    const lines = result.text().split("\n");
    for (const line of lines) {
      if (line.startsWith("branch ") && line.includes(`/refs/heads/${branch}`)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export type WorktreeBranchSource = "local" | "origin" | "new";

export async function resolveWorktreeBranchSource(
  cwd: string,
  branch: string,
): Promise<WorktreeBranchSource> {
  try {
    await $`cd ${cwd} && git show-ref --verify --quiet ${`refs/heads/${branch}`}`;
    return "local";
  } catch {
    // The branch may only exist as a remote-tracking branch.
  }

  try {
    await $`cd ${cwd} && git show-ref --verify --quiet ${`refs/remotes/origin/${branch}`}`;
    return "origin";
  } catch {
    return "new";
  }
}

export async function copyWorktreeIncludeFiles(
  mainWorktree: string,
  targetWorktree: string,
  includeFile: string = ".worktreeinclude",
  { overwrite = true }: { overwrite?: boolean } = {},
): Promise<string[]> {
  const includePath = join(mainWorktree, includeFile);
  const file = Bun.file(includePath);

  if (!(await file.exists())) {
    return [];
  }

  const content = await file.text();
  const patterns = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

  if (patterns.length === 0) {
    return [];
  }

  const copied: string[] = [];
  const copies: Array<{ source: string; target: string }> = [];
  const targetDirectories = new Set<string>();

  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern);
    // dot: true so entries under dot-directories (.agents, .quickenv, ...) match.
    for await (const filePath of glob.scan({ cwd: mainWorktree, dot: true })) {
      const source = join(mainWorktree, filePath);
      const target = join(targetWorktree, filePath);
      if (!overwrite && (await Bun.file(target).exists())) continue;

      copies.push({ source, target });
      targetDirectories.add(dirname(target));
      copied.push(filePath);
    }
  }

  for (const targetDirectory of targetDirectories) {
    await mkdir(targetDirectory, { recursive: true });
  }
  for (const { source, target } of copies) {
    await copyFile(source, target);
  }

  return copied;
}

async function getQuickenvConfigPath(worktree: string): Promise<string | undefined> {
  if (await Bun.file(join(worktree, ".quickenv/.env.quick.yaml")).exists()) {
    return ".quickenv/.env.quick.yaml";
  }
  if (await Bun.file(join(worktree, ".quickenv/.env.quick")).exists()) {
    return ".quickenv/.env.quick";
  }
}

export async function copyQuickenvConfig(
  sourceWorktree: string,
  targetWorktree: string,
): Promise<string | undefined> {
  const relativePath = await getQuickenvConfigPath(sourceWorktree);
  if (!relativePath || await Bun.file(join(targetWorktree, relativePath)).exists()) {
    return undefined;
  }

  await mkdir(dirname(join(targetWorktree, relativePath)), { recursive: true });
  await copyFile(join(sourceWorktree, relativePath), join(targetWorktree, relativePath));
  return relativePath;
}

export function buildInheritedWorktreeState(
  mainState: WorktreeState,
  mainWorktree: string,
): WorktreeState {
  if (!mainState.envPath) return {};

  const inheritPath = (path: string): string => {
    if (isAbsolute(path)) return path;
    if (path.startsWith("../")) {
      return join("..", basename(mainWorktree), path);
    }
    return path;
  };

  return {
    envPath: Array.isArray(mainState.envPath)
      ? mainState.envPath.map(inheritPath)
      : inheritPath(mainState.envPath),
  };
}

export function getDefaultWorktreePath(
  mainWorktree: string,
  branch: string,
): string {
  return join(
    dirname(mainWorktree),
    branch.replace(/\//g, "-"),
  );
}

export function resolveDefaultWorktreePath(
  mainWorktree: string,
  branch: string,
  pathTemplate?: string,
): string {
  if (!pathTemplate) {
    return getDefaultWorktreePath(mainWorktree, branch);
  }
  const branchSlug = branch.replace(/\//g, "-");
  const rendered = expandHome(pathTemplate.replaceAll("{branch}", branchSlug));
  return resolve(mainWorktree, rendered);
}

export function buildPostWorktreeHookEnv(
  worktreePath: string,
  branch: string,
  preset?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { defaults?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    WORKTREE_PATH: worktreePath,
    BRANCH_NAME: branch,
    ...(preset ? { QUICKENV_PRESET: preset } : {}),
  };
  if (options.defaults) {
    env.QUICKENV_DEFAULTS = "1";
  } else {
    delete env.QUICKENV_DEFAULTS;
  }
  return env;
}

async function runPostWorktreeHook(
  mainWorktree: string,
  worktreePath: string,
  branch: string,
  preset?: string,
  hookArgs: string[] = [],
  options: { defaults?: boolean } = {},
): Promise<void> {
  const hooksDir = join(mainWorktree, ".quickenv/hooks");
  const tsHook = join(hooksDir, "post-worktree.ts");
  const shHook = join(hooksDir, "post-worktree.sh");

  let hookPath: string | null = null;
  let hookType: "ts" | "sh" | null = null;

  // Check for .ts hook first, then .sh
  const tsFile = Bun.file(tsHook);
  if (await tsFile.exists()) {
    hookPath = tsHook;
    hookType = "ts";
  } else {
    const shFile = Bun.file(shHook);
    if (await shFile.exists()) {
      hookPath = shHook;
      hookType = "sh";
    }
  }

  if (!hookPath || !hookType) {
    return;
  }

  p.log.step("Running post-worktree hook...");

  try {
    const env = buildPostWorktreeHookEnv(
      worktreePath,
      branch,
      preset,
      process.env,
      options,
    );

    if (hookType === "ts") {
      // Run TypeScript hook with bun from the new worktree directory
      const proc = Bun.spawn(["bun", hookPath, ...hookArgs], {
        cwd: worktreePath,
        env,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        p.log.warn(`Post-worktree hook exited with code ${exitCode}`);
      } else {
        p.log.success("Post-worktree hook completed");
      }
    } else {
      // Run shell hook
      const proc = Bun.spawn(["sh", hookPath, ...hookArgs], {
        cwd: worktreePath,
        env,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        p.log.warn(`Post-worktree hook exited with code ${exitCode}`);
      } else {
        p.log.success("Post-worktree hook completed");
      }
    }
  } catch (error) {
    p.log.warn(`Failed to run post-worktree hook: ${error}`);
  }
}

async function findPrimaryWorktree(cwd: string): Promise<string> {
  const output = await $`git -C ${cwd} worktree list --porcelain`.quiet().text();
  const primary = output.match(/^worktree (.+)$/m)?.[1];
  if (!primary) throw new Error("Could not find the repository's primary worktree.");
  return primary;
}

async function findGitCommonDir(cwd: string): Promise<string> {
  const output = await $`git -C ${cwd} rev-parse --path-format=absolute --git-common-dir`
    .quiet()
    .text();
  return realpath(output.trim());
}

// Sets up a worktree that another tool already created. Safe to run again: files
// and Quickenv state that the worktree already has are kept.
async function setupExistingWorktree(options: WorktreeOptions): Promise<void> {
  if (options.branch) {
    throw new Error("--existing sets up the current worktree and does not take a branch name.");
  }
  if (options.path || options.defaults) {
    throw new Error("--existing cannot be used with --path or --defaults.");
  }
  if (options.preset !== undefined && options.skipPreset) {
    throw new Error("--preset and --skip-preset cannot be used together.");
  }
  const nonInteractive = options.nonInteractive || !process.stdin.isTTY;

  p.intro("quickenv worktree --existing");

  const target = await realpath(await findGitRoot(process.cwd()));
  const source = await realpath(
    options.from ? await findGitRoot(resolve(options.from)) : await findPrimaryWorktree(target),
  );
  if (source === target) {
    throw new Error("This is the source worktree. Run --existing inside the worktree to set up.");
  }
  if ((await findGitCommonDir(source)) !== (await findGitCommonDir(target))) {
    throw new Error(`${source} is not a worktree of the same repository.`);
  }

  const sourceState = (await loadState(join(source, ".quickenv/.quickenv.state"))) as WorktreeState;
  const statePath = join(target, ".quickenv/.quickenv.state");
  const currentState = (await loadState(statePath)) as WorktreeState;
  const preset = options.skipPreset
    ? undefined
    : (options.preset ?? currentState.activePreset ?? sourceState.activePreset);
  if (!preset && !options.skipPreset) {
    throw new Error(`${source} has no active preset. Pass --preset <name> or --skip-preset.`);
  }

  p.log.step(`Setting up ${target} from ${source}`);

  const copiedFiles = await copyWorktreeIncludeFiles(source, target, undefined, {
    overwrite: false,
  });
  p.log.success(`Copied ${copiedFiles.length} file(s) from .worktreeinclude`);
  if (options.verbose) {
    for (const file of copiedFiles) console.log(`  • ${file}`);
  }
  await copyQuickenvConfig(source, target);

  if (!currentState.envPath && sourceState.envPath) {
    // The worktree can be anywhere, so paths that leave the source must be absolute.
    const inheritPath = (path: string) =>
      path.startsWith("../") ? resolve(source, path) : path;
    await saveState(
      {
        ...currentState,
        envPath: Array.isArray(sourceState.envPath)
          ? sourceState.envPath.map(inheritPath)
          : inheritPath(sourceState.envPath),
      },
      statePath,
    );
  }

  const branch = (await $`git -C ${target} branch --show-current`.quiet().text()).trim();
  await configureWorktreePreset(target, branch, {
    ...options,
    preset,
    nonInteractive,
  });

  if (!options.skipHook) {
    await runPostWorktreeHook(source, target, branch, preset, options.hookArgs);
  }

  p.outro("Worktree set up successfully!");
}

async function createWorktree(branchArg: string | WorktreeOptions, opts?: WorktreeOptions) {
  // Handle both standalone CLI (options only) and subcommand (branch, options) signatures
  const options: WorktreeOptions = { ...opts || (typeof branchArg === 'object' ? branchArg : {}) };
  options.nonInteractive = options.nonInteractive || !process.stdin.isTTY;
  if (options.preset !== undefined && options.skipPreset) {
    throw new Error("--preset and --skip-preset cannot be used together.");
  }
  if (options.nonInteractive && !options.preset && !options.skipPreset && !options.defaults) {
    throw new Error("Noninteractive worktree setup requires --preset <name>, --skip-preset, or --defaults.");
  }
  const branchFromArg = typeof branchArg === 'string' ? branchArg : undefined;

  p.intro("quickenv worktree");

  const mainWorktree = await findGitRoot(process.cwd());

  let worktreeDefaults: WorktreeDefaults | undefined;
  if (options.defaults) {
    const configPath = getUserConfigPath();
    const loaded = await loadUserConfig(configPath);
    if (!loaded) {
      throw new Error(
        `No quickenv user config found at ${configPath}. Create it with a 'worktree' section to use --defaults.`,
      );
    }
    const resolvedDefaults = resolveWorktreeDefaults(loaded.config, mainWorktree);
    if (!resolvedDefaults) {
      throw new Error(
        `No worktree defaults configured in ${loaded.path}. Add a 'worktree' section or a matching 'repos' entry.`,
      );
    }
    worktreeDefaults = resolvedDefaults;
    p.log.info(`Using defaults from ${loaded.path}`);
  }

  const effectivePreset =
    options.preset ??
    (!options.skipPreset && worktreeDefaults?.preset?.mode === "existing"
      ? worktreeDefaults.preset.name
      : undefined);
  const effectiveSkipPreset = Boolean(
    options.skipPreset ||
      (!options.preset && worktreeDefaults?.preset?.mode === "skip"),
  );
  const defaultNewPreset =
    !options.preset &&
    !options.skipPreset &&
    worktreeDefaults?.preset?.mode === "new"
      ? worktreeDefaults.preset
      : undefined;

  if (
    options.nonInteractive &&
    !effectivePreset &&
    !effectiveSkipPreset &&
    !defaultNewPreset
  ) {
    throw new Error(
      "Noninteractive worktree setup requires --preset <name>, --skip-preset, or a worktree.preset default.",
    );
  }

  // Get or prompt for branch name
  let branch = branchFromArg || options.branch;
  if (!branch && options.nonInteractive) {
    throw new Error("A branch name is required for noninteractive worktree setup.");
  }
  if (!branch) {
    const input = await p.text({
      message: "Enter a branch name:",
      placeholder: "feature/my-feature",
    });

    if (p.isCancel(input)) {
      p.outro("Cancelled");
      process.exit(0);
    }
    branch = input;
  }

  // Determine worktree path
  let worktreePath = options.path;
  if (!worktreePath && options.defaults) {
    worktreePath = resolveDefaultWorktreePath(mainWorktree, branch, worktreeDefaults?.path);
  } else if (!worktreePath && options.nonInteractive) {
    worktreePath = getDefaultWorktreePath(mainWorktree, branch);
  }
  if (!worktreePath) {
    const defaultPath = getDefaultWorktreePath(mainWorktree, branch);
    const input = await p.text({
      message: "Worktree directory:",
      initialValue: defaultPath,
      validate: (value) => {
        if (!value.trim()) return "Enter a worktree directory.";
      },
    });

    if (p.isCancel(input)) {
      p.outro("Cancelled");
      process.exit(0);
    }
    worktreePath = input.trim();
  }

  worktreePath = resolve(mainWorktree, worktreePath);

  // Reject invalid or protected unattended selections before creating a worktree.
  if (effectivePreset) {
    await validateSelectedPreset(mainWorktree, effectivePreset, !!options.nonInteractive);
  } else if (defaultNewPreset) {
    await resolveNewPresetFromDefaults(
      mainWorktree,
      branch,
      defaultNewPreset,
      !!options.nonInteractive,
    );
  }

  // Check if worktree already exists
  if (await worktreeExists(mainWorktree, branch)) {
    p.log.error(`Worktree for branch '${branch}' already exists.`);
    process.exit(1);
  }

  // Create the worktree
  p.log.step(`Creating worktree for branch '${branch}'...`);

  try {
    const branchSource = await resolveWorktreeBranchSource(mainWorktree, branch);

    if (branchSource === "local") {
      // Branch exists locally, so create the worktree from it.
      await $`cd ${mainWorktree} && git worktree add "${worktreePath}" "${branch}"`;
    } else if (branchSource === "origin") {
      // Start from origin's branch and set the new local branch to track it.
      await $`cd ${mainWorktree} && git worktree add --track -b "${branch}" "${worktreePath}" "origin/${branch}"`;
    } else {
      // No local or origin branch exists, so create a new branch from HEAD.
      await $`cd ${mainWorktree} && git worktree add "${worktreePath}" -b "${branch}"`;
    }
  } catch (error) {
    p.log.error(`Failed to create worktree: ${error}`);
    process.exit(1);
  }

  p.log.success(`Created worktree at ${worktreePath}`);

  // Copy files from .worktreeinclude
  p.log.step("Copying files from .worktreeinclude...");
  const copiedFiles = await copyWorktreeIncludeFiles(
    mainWorktree,
    worktreePath,
    options.from ? join(options.from, ".worktreeinclude") : undefined
  );

  const verbose = options.verbose ?? worktreeDefaults?.verbose ?? false;
  if (copiedFiles.length > 0) {
    p.log.success(`Copied ${copiedFiles.length} file(s)`);
    if (verbose) {
      for (const file of copiedFiles) {
        console.log(`  • ${file}`);
      }
    }
  } else {
    p.log.info("No files to copy from .worktreeinclude");
  }

  const sourceConfig = await getQuickenvConfigPath(mainWorktree);
  if (sourceConfig && !(await Bun.file(join(worktreePath, sourceConfig)).exists())) {
    const shouldCopyConfig = options.defaults
      ? (worktreeDefaults?.copyConfig ?? true)
      : options.nonInteractive || effectivePreset !== undefined || await p.confirm({
          message: `Copy ${sourceConfig} to the new worktree?`,
          initialValue: true,
        });
    if (p.isCancel(shouldCopyConfig) || !shouldCopyConfig) {
      p.log.info("Skipped Quickenv config copy");
    } else {
      await copyQuickenvConfig(mainWorktree, worktreePath);
      p.log.success(`Copied ${sourceConfig}`);
    }
  }

  // Initialize quickenv in the new worktree
  p.log.step("Setting up quickenv...");

  const statePath = join(worktreePath, ".quickenv/.quickenv.state");
  const mainStatePath = join(mainWorktree, ".quickenv/.quickenv.state");
  const mainState = await loadState(mainStatePath);
  const newState = buildInheritedWorktreeState(mainState, mainWorktree);
  if (newState.envPath) {
    const envPaths = Array.isArray(newState.envPath)
      ? newState.envPath
      : [newState.envPath];
    p.log.success(
      `${envPaths.length === 1 ? "Linked to shared env file" : "Linked to shared env files"}: ${envPaths.join(", ")}`,
    );
  }

  // Create the state file (may be empty if no envPath was configured).
  await saveState(newState, statePath);
  p.log.success("Created .quickenv.state");

  const preset = await configureWorktreePreset(
    worktreePath,
    branch,
    { ...options, preset: effectivePreset, skipPreset: effectiveSkipPreset },
    defaultNewPreset,
  );

  // Run post-worktree hook if it exists
  const effectiveHookArgs = [
    ...(worktreeDefaults?.hookArgs ?? []),
    ...(options.hookArgs ?? []),
  ];
  if (!options.skipHook) {
    await runPostWorktreeHook(
      mainWorktree,
      worktreePath,
      branch,
      preset,
      effectiveHookArgs,
      { defaults: Boolean(options.defaults) },
    );
  }

  // Summary
  p.outro("Worktree created successfully!");

  const shouldSwitch = options.switchExplicit
    ? options.switch !== false
    : options.switch === false
      ? false
      : (worktreeDefaults?.switch ?? true);
  if (shouldSwitch && !options.nonInteractive) {
    const shell = process.env.SHELL || "sh";
    p.log.info(`Opening ${shell} in ${worktreePath}. Exit the shell to return.`);
    await Bun.spawn([shell], {
      cwd: resolve(mainWorktree, worktreePath),
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exited;
  }
}

function buildWorktreeCommand(name: string): Command {
  return new Command(name)
    .description("Create a new git worktree with quickenv support")
    .argument("[branch]", "Branch name to create")
    .argument("[hookArgs...]", "Arguments after -- passed to the post-worktree hook")
    .option("-p, --path <path>", "Path for the new worktree")
    .option("-f, --from <path>", "Source worktree path (defaults to current)")
    .option("--preset <name>", "Activate an existing preset without the setup prompts")
    .option("--skip-preset", "Skip preset setup")
    .option("--existing", "Set up the current worktree, which another tool created, instead of creating one")
    .option("--skip-hook", "Do not run the post-worktree hook")
    .option("--defaults", "Use configured defaults from user config without prompting")
    .option("--non-interactive", "Never prompt or open a shell (automatic without a terminal)")
    .option("--verbose", "Print each copied file path")
    .option("--no-switch", "Do not open a shell in the new worktree")
    .action(async (branch, hookArgs, options, command) => {
      try {
        if (options.existing) {
          // Without a branch, the first argument after -- lands in `branch`.
          const isHookArg = branch?.startsWith("-");
          await setupExistingWorktree({
            ...options,
            branch: isHookArg ? undefined : branch,
            hookArgs: isHookArg ? [branch, ...hookArgs] : hookArgs,
          });
          return;
        }
        const switchExplicit = command.getOptionValueSource("switch") === "cli";
        await createWorktree(branch, { ...options, switchExplicit, hookArgs });
      } catch (error) {
        p.log.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
}

export const worktreeCommand = buildWorktreeCommand("worktree");

// Only parse if this file is run directly (not imported)
if (import.meta.main) {
  await buildWorktreeCommand("create-worktree").parseAsync();
}
