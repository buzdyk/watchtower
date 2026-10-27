import { readFile } from "node:fs/promises";
import { parse } from "yaml";

// When the runner queues a merge run on an open PR that is behind origin/<prBase> (ADR 0013).
// never: no merge run. conflicts: only when a merge of origin/<prBase> has conflicts. always: on each new
// commit of origin/<prBase>. A merge run that the user starts runs in each mode.
export const MERGE_MAIN = ["never", "conflicts", "always"] as const;
export type MergeMain = (typeof MERGE_MAIN)[number];

export type Config = { mergeMain: MergeMain };

export const DEFAULT_CONFIG: Config = { mergeMain: "conflicts" };

// The config of the runner, from watchtower.yaml at the root of the Watch Tower checkout. A file that does not
// exist gives DEFAULT_CONFIG. Throws on a key or a value that the runner does not know.
export async function loadConfig(path: string): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return DEFAULT_CONFIG;
    throw err;
  }
  return parseConfig(text, path);
}

export function parseConfig(text: string, path = "watchtower.yaml"): Config {
  const doc: unknown = parse(text) ?? {};
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${path} must be a map of settings.`);
  const config = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    if (key !== "merge_main") throw new Error(`${path}: unknown setting ${key}.`);
    if (!MERGE_MAIN.includes(value as MergeMain)) {
      throw new Error(`${path}: merge_main must be one of ${MERGE_MAIN.join(", ")}.`);
    }
    config.mergeMain = value as MergeMain;
  }
  return config;
}
