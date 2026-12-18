/** The package's own version, read from its `package.json`, for the `User-Agent` it sends. */

import { readFileSync } from "node:fs";

export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;

export const USER_AGENT = `sakyti-cli/${VERSION}`;
