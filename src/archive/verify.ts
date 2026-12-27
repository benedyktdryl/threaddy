import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { pathExists, safeStat, sha256File } from "../core/utils/fs";
import { PACK_FORMAT, PACK_FORMAT_VERSION, type PackManifest, type VerifyResult } from "./types";
import { assertSafeArchivePath, unzipToDirectory } from "./zip";

function isManifest(value: unknown): value is PackManifest {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.format === PACK_FORMAT && typeof record.formatVersion === "number" && Array.isArray(record.files);
}

export async function verifyThreadPack(archivePath: string): Promise<VerifyResult> {
  const resolved = resolve(archivePath);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!pathExists(resolved)) {
    return { ok: false, archivePath: resolved, manifest: null, errors: ["Archive does not exist"], warnings };
  }

  const staging = await mkdtemp(join(tmpdir(), "threaddy-verify-"));
  try {
    await unzipToDirectory(resolved, staging);

    const manifestPath = join(staging, "manifest.json");
    if (!pathExists(manifestPath)) {
      return { ok: false, archivePath: resolved, manifest: null, errors: ["manifest.json missing"], warnings };
    }

    let manifest: PackManifest;
    try {
      const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
      if (!isManifest(parsed)) {
        return {
          ok: false,
          archivePath: resolved,
          manifest: null,
          errors: ["manifest.json is not a compatible threaddy pack"],
          warnings,
        };
      }
      manifest = parsed;
    } catch (error) {
      return {
        ok: false,
        archivePath: resolved,
        manifest: null,
        errors: [`manifest.json parse failed: ${error instanceof Error ? error.message : String(error)}`],
        warnings,
      };
    }

    if (manifest.formatVersion > PACK_FORMAT_VERSION) {
      errors.push(
        `Unsupported formatVersion ${manifest.formatVersion} (this threaddy supports <= ${PACK_FORMAT_VERSION})`,
      );
    }

    const seen = new Set<string>();
    for (const entry of manifest.files) {
      try {
        assertSafeArchivePath(entry.archivePath);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        continue;
      }

      if (seen.has(entry.archivePath)) {
        errors.push(`Duplicate archive path in manifest: ${entry.archivePath}`);
      }
      seen.add(entry.archivePath);

      if (entry.archivePath === "manifest.json") {
        const withoutSelf: PackManifest = {
          ...manifest,
          files: manifest.files.filter((file) => file.archivePath !== "manifest.json"),
        };
        const provisional = `${JSON.stringify(withoutSelf, null, 2)}\n`;
        const actual = createHash("sha256").update(provisional).digest("hex");
        const diskHash = await sha256File(manifestPath);
        if (actual !== entry.sha256 && diskHash !== entry.sha256) {
          warnings.push("manifest.json checksum did not match provisional self-hash; continuing with file checks");
        }
        continue;
      }

      const filePath = join(staging, entry.archivePath);
      if (!pathExists(filePath)) {
        errors.push(`Missing file from archive: ${entry.archivePath}`);
        continue;
      }
      const size = (await safeStat(filePath))?.size ?? 0;
      if (size !== entry.size) {
        errors.push(`Size mismatch for ${entry.archivePath}: expected ${entry.size}, got ${size}`);
      }
      const hash = await sha256File(filePath);
      if (hash !== entry.sha256) {
        errors.push(`Checksum mismatch for ${entry.archivePath}`);
      }
    }

    if (!seen.has("index.sqlite")) {
      errors.push("index.sqlite missing from manifest");
    }

    for (const omission of manifest.omissions ?? []) {
      warnings.push(`omitted ${omission.path}: ${omission.reason}`);
    }

    return { ok: errors.length === 0, archivePath: resolved, manifest, errors, warnings };
  } catch (error) {
    return {
      ok: false,
      archivePath: resolved,
      manifest: null,
      errors: [error instanceof Error ? error.message : String(error)],
      warnings,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
