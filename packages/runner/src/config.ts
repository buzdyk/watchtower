import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// When the runner queues a merge run on an open PR that is behind origin/<prBase> (ADR 0013).
// never: no merge run. conflicts: only when a merge of origin/<prBase> has conflicts. always: on each new
// commit of origin/<prBase>. A merge run that the user starts runs in each mode.
export const MERGE_MAIN = ["never", "conflicts", "always"] as const;
export type MergeMain = (typeof MERGE_MAIN)[number];

// Whether the runner queues a handoff run on the watch when an implementation run ends done with a PR.
// auto: the runner queues it. manual: the user starts it from the watch page.
export const HANDOFF_AFTER_DEV = ["auto", "manual"] as const;
export type HandoffAfterDev = (typeof HANDOFF_AFTER_DEV)[number];

export type Config = { mergeMain: MergeMain; handoffAfterDev: HandoffAfterDev };

export const DEFAULT_CONFIG: Config = { mergeMain: "conflicts", handoffAfterDev: "auto" };

// The values of each setting of watchtower.yaml.
const SETTINGS = { merge_main: MERGE_MAIN, handoff_after_dev: HANDOFF_AFTER_DEV } as const;

// watchtower.yaml at the root of this checkout, not of the target repo of the runner.
export const CONFIG_PATH = fileURLToPath(new URL("../../../watchtower.yaml", import.meta.url));

// The config of the runner, from the file at path. A file that does not exist gives DEFAULT_CONFIG, with read
// false. Throws on a key or a value that the runner does not know.
export async function loadConfig(path: string): Promise<{ config: Config; read: boolean }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return { config: DEFAULT_CONFIG, read: false };
    throw err;
  }
  return { config: parseConfig(text, path), read: true };
}

// The lines of the start log: each setting, its value and its source.
export function configLog({ config, read }: { config: Config; read: boolean }, path = CONFIG_PATH): string[] {
  const source = read ? path : `default: ${path} does not exist`;
  return [`merge_main: ${config.mergeMain} (${source})`, `handoff_after_dev: ${config.handoffAfterDev} (${source})`];
}

export function parseConfig(text: string, path = "watchtower.yaml"): Config {
  let doc: unknown;
  try {
    doc = parse(text) ?? {};
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${path} must be a map of settings.`);
  const config = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    if (!Object.hasOwn(SETTINGS, key)) throw new Error(`${path}: unknown setting ${key}.`);
    const values: readonly string[] = SETTINGS[key as keyof typeof SETTINGS];
    if (!values.includes(value as string)) throw new Error(`${path}: ${key} must be one of ${values.join(", ")}.`);
    if (key === "merge_main") config.mergeMain = value as MergeMain;
    else config.handoffAfterDev = value as HandoffAfterDev;
  }
  return config;
}
