import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { pathExists } from "../core/utils/fs";
import type { UnpackResult } from "./types";
import { verifyThreadPack } from "./verify";
import { assertSafeArchivePath, unzipToDirectory } from "./zip";

export async function unpackThreadPack(options: {
  archivePath: string;
  targetDir: string;
  force?: boolean;
}): Promise<UnpackResult> {
  const archivePath = resolve(options.archivePath);
  const targetDir = resolve(options.targetDir);

  const verification = await verifyThreadPack(archivePath);
  if (!verification.ok || !verification.manifest) {
    throw new Error(`Pack verification failed:\n${verification.errors.join("\n")}`);
  }

  if (pathExists(targetDir)) {
    if (!options.force) {
      throw new Error(`Target directory already exists: ${targetDir} (pass --force to replace)`);
    }
    await rm(targetDir, { recursive: true, force: true });
  }

  await mkdir(targetDir, { recursive: true });
  for (const entry of verification.manifest.files) {
    assertSafeArchivePath(entry.archivePath);
  }

  await unzipToDirectory(archivePath, targetDir);

  const dbPath = join(targetDir, "index.sqlite");
  if (!pathExists(dbPath)) {
    throw new Error("Unpacked archive is missing index.sqlite");
  }

  return {
    targetDir,
    dbPath,
    manifest: verification.manifest,
    filesExtracted: verification.manifest.files.length,
  };
}
