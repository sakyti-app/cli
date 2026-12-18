/**
 * Where the CLI and the MCP server find their base URL and API key: the environment first
 * (`SAKYTI_BASE_URL`, `SAKYTI_API_KEY`), then the user's own config file
 * (`$XDG_CONFIG_HOME/sakyti/config.json`, by default `~/.config/sakyti/config.json`).
 *
 * A repository's `.sakyti.json` is never read for either: a cloned repository must not be able to
 * send the key to another host, and the key never belongs in a file that is committed.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { SakytiUsageError } from "./errors.js";

export const DEFAULT_BASE_URL = "https://app.sakyti.com";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface Credentials {
  baseUrl: string;
  apiKey: string;
}

export function configPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const root = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(root, "sakyti", "config.json");
}

interface UserConfig {
  base_url?: string;
  api_key?: string;
}

async function readUserConfig(path: string): Promise<UserConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new SakytiUsageError(`Cannot read ${path}: ${(error as Error).message}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new SakytiUsageError(`${path} is not valid JSON.`);
  }
  if (typeof body !== "object" || body === null) throw new SakytiUsageError(`${path} must hold a JSON object.`);
  const record = body as Record<string, unknown>;
  const config: UserConfig = {};
  if (typeof record.base_url === "string") config.base_url = record.base_url;
  if (typeof record.api_key === "string") config.api_key = record.api_key;
  return config;
}

/**
 * The base URL without a trailing slash. HTTPS only, except plain HTTP to this machine's
 * loopback address for local development; no credentials, query or fragment in the URL.
 */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SakytiUsageError(`The base URL ${JSON.stringify(raw)} is not a URL.`);
  }
  const local = url.protocol === "http:" && LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !local) {
    throw new SakytiUsageError(
      `The base URL must use https:// (plain http:// is allowed only for localhost); got ${url.protocol}//${url.host}.`,
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new SakytiUsageError("The base URL must not carry credentials, a query or a fragment.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function resolveCredentials(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<Credentials> {
  const path = configPath(env, home);
  const config = await readUserConfig(path);
  const apiKey = (env.SAKYTI_API_KEY ?? "").trim() || (config.api_key ?? "").trim();
  if (!apiKey) {
    throw new SakytiUsageError(
      "No API key. Create one on the portal's Usage page, then set SAKYTI_API_KEY " +
        `or write {"api_key": "..."} to ${path}.`,
    );
  }
  const baseUrl = normalizeBaseUrl((env.SAKYTI_BASE_URL ?? "").trim() || config.base_url || DEFAULT_BASE_URL);
  return { baseUrl, apiKey };
}
