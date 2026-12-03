import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/** Builds the package once for every e2e file, which run in parallel and load the build. */
export default async function build(): Promise<void> {
  const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  await promisify(execFile)(path.join(packageDir, "node_modules/.bin/tsup"), [], { cwd: packageDir });
}
