import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { Database } from "bun:sqlite";

import { version as threaddyVersion } from "../../package.json";
import { ensureParentDir, pathExists, safeStat, sha256File } from "../core/utils/fs";
import { CURRENT_PARSER_VERSION } from "../providers/shared";
import {
  PACK_FORMAT,
  PACK_FORMAT_VERSION,
  type PackFileEntry,
  type PackManifest,
  type PackOmission,
  type PackResult,
} from "./types";
import { createZipFromDirectory } from "./zip";

const RAW_EXTENSIONS = new Set([".jsonl", ".json", ".txt", ".md", ".log"]);
const SKIP_EXTENSIONS = new Set([".vscdb", ".sqlite", ".db", ".sqlite3", ".wal", ".shm"]);

function sha256String(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function detectProvider(path: string, fallback: string | null): string {
  if (path.includes("/.codex/") || path.includes("/codex/")) return "codex";
  if (path.includes("/.claude/") || path.includes("/claude/")) return "claude-code";
  if (path.includes("/.cursor/") || path.includes("/Application Support/Cursor")) return "cursor";
  return fallback ?? "unknown";
}

function toArchiveRawPath(providerId: string, absolutePath: string): string {
  const cleaned = absolutePath.replace(/^\/+/, "").replaceAll("..", "_");
  return join("raw", providerId, cleaned);
}

async function snapshotDatabase(db: Database, targetPath: string): Promise<void> {
  await ensureParentDir(targetPath);
  const escaped = targetPath.replaceAll("'", "''");
  try {
    db.exec(`VACUUM INTO '${escaped}'`);
    return;
  } catch {
    await Bun.write(targetPath, db.serialize());
  }
}

function collectCounts(db: Database): PackManifest["counts"] {
  const threads = Number((db.query("SELECT COUNT(*) AS c FROM threads").get() as { c: number }).c);
  const messages = Number((db.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c);
  const sources = Number((db.query("SELECT COUNT(*) AS c FROM sources").get() as { c: number }).c);
  const providerRows = db
    .query("SELECT provider_id AS providerId, COUNT(*) AS c FROM threads GROUP BY provider_id")
    .all() as Array<{ providerId: string; c: number }>;
  const providers: Record<string, number> = {};
  for (const row of providerRows) providers[row.providerId] = Number(row.c);
  return { threads, messages, sources, providers };
}

function listSchemaMigrations(db: Database): string[] {
  try {
    return (db.query("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: string }>).map(
      (row) => row.version,
    );
  } catch {
    return [];
  }
}

function listRawSourcePaths(db: Database): Array<{ path: string; providerId: string | null }> {
  return db
    .query(
      `SELECT DISTINCT s.source_path AS path, s.provider_id AS providerId
       FROM sources s
       UNION
       SELECT DISTINCT ts.source_path AS path, t.provider_id AS providerId
       FROM thread_sources ts
       JOIN threads t ON t.id = ts.thread_id`,
    )
    .all() as Array<{ path: string; providerId: string | null }>;
}

export async function createThreadPack(options: {
  db: Database;
  sourceDbPath: string;
  outputPath: string;
}): Promise<PackResult> {
  const outputPath = resolve(options.outputPath);
  if (!outputPath.endsWith(".threaddy.zip") && !outputPath.endsWith(".zip")) {
    throw new Error("Pack output must end with .threaddy.zip");
  }

  const staging = await mkdtemp(join(tmpdir(), "threaddy-pack-"));
  const files: PackFileEntry[] = [];
  const omissions: PackOmission[] = [];
  const notes = [
    "Native provider re-import is unsupported across machines/providers.",
    "Search this pack via `threaddy search --db <unpacked>/index.sqlite` or `threaddy mcp --db ...`.",
    "Use `threaddy handoff <threadId>` to seed a new Claude/Codex/Cursor conversation.",
    "Raw Cursor state.vscdb files are omitted (large, host-specific, unsafe while Cursor runs).",
  ];

  try {
    const indexPath = join(staging, "index.sqlite");
    await snapshotDatabase(options.db, indexPath);
    files.push({
      archivePath: "index.sqlite",
      sha256: await sha256File(indexPath),
      size: (await safeStat(indexPath))?.size ?? 0,
      role: "index",
    });

    for (const source of listRawSourcePaths(options.db)) {
      const absolute = source.path;
      const ext = extname(absolute).toLowerCase();
      if (SKIP_EXTENSIONS.has(ext) || absolute.endsWith("state.vscdb")) {
        omissions.push({ path: absolute, reason: "skipped-host-db" });
        continue;
      }
      if (!RAW_EXTENSIONS.has(ext)) {
        omissions.push({ path: absolute, reason: "skipped-extension" });
        continue;
      }
      if (!pathExists(absolute)) {
        omissions.push({ path: absolute, reason: "missing-on-disk" });
        continue;
      }

      const providerId = detectProvider(absolute, source.providerId);
      const archivePath = toArchiveRawPath(providerId, absolute);
      const dest = join(staging, archivePath);
      await mkdir(dirname(dest), { recursive: true });
      try {
        await copyFile(absolute, dest);
      } catch (error) {
        omissions.push({
          path: absolute,
          reason: `copy-failed:${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      files.push({
        archivePath,
        sha256: await sha256File(dest),
        size: (await safeStat(dest))?.size ?? 0,
        role: "raw",
        providerId,
      });
    }

    const manifestBody: PackManifest = {
      format: PACK_FORMAT,
      formatVersion: PACK_FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      threaddyVersion,
      parserVersion: CURRENT_PARSER_VERSION,
      schemaMigrations: listSchemaMigrations(options.db),
      sourceDbPath: options.sourceDbPath,
      host: {
        hostname: hostname(),
        platform: process.platform,
        arch: process.arch,
      },
      counts: collectCounts(options.db),
      files: [...files],
      omissions,
      notes,
    };

    const provisional = `${JSON.stringify(manifestBody, null, 2)}\n`;
    const manifest: PackManifest = {
      ...manifestBody,
      files: [
        {
          archivePath: "manifest.json",
          sha256: sha256String(provisional),
          size: Buffer.byteLength(provisional),
          role: "manifest",
        },
        ...files,
      ],
    };
    await writeFile(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    await ensureParentDir(outputPath);
    const tempOutput = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
    await createZipFromDirectory(staging, tempOutput);
    try {
      await rename(tempOutput, outputPath);
    } catch {
      // Cross-device / Windows fallback: copy then remove temp.
      await Bun.write(outputPath, Bun.file(tempOutput));
      await rm(tempOutput, { force: true });
    }

    try {
      await Bun.spawn(["chmod", "600", outputPath]).exited;
    } catch {
      // best-effort
    }

    return {
      archivePath: outputPath,
      manifest,
      bytes: (await safeStat(outputPath))?.size ?? 0,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function defaultPackOutputPath(outputDir: string, now = new Date()): string {
  const stamp = now.toISOString().replaceAll(":", "-").replace(/\.\d{3}Z$/, "Z");
  return join(outputDir, `threaddy-${stamp}.threaddy.zip`);
}

export async function retainPacks(outputDir: string, keep: number): Promise<string[]> {
  if (keep < 1 || !pathExists(outputDir)) return [];
  const entries = (await readdir(outputDir))
    .filter((name) => name.endsWith(".threaddy.zip") && name !== "latest.threaddy.zip")
    .map((name) => join(outputDir, name));
  const scored = await Promise.all(
    entries.map(async (path) => ({ path, mtimeMs: (await safeStat(path))?.mtimeMs ?? 0 })),
  );
  scored.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const removed: string[] = [];
  for (const entry of scored.slice(keep)) {
    await rm(entry.path, { force: true });
    removed.push(entry.path);
  }
  if (scored[0]) {
    await Bun.write(join(outputDir, "latest.threaddy.zip"), Bun.file(scored[0].path));
  }
  return removed;
}
