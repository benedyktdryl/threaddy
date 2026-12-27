import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createThreadPack, defaultPackOutputPath, retainPacks } from "../archive/pack";
import { PackScheduler } from "../archive/schedule";
import { unpackThreadPack } from "../archive/unpack";
import { verifyThreadPack } from "../archive/verify";
import { assertSafeArchivePath, createZipFromDirectory } from "../archive/zip";
import { buildThreadHandoff } from "../archive/handoff";
import { openDatabase } from "../db/client";
import { createTempDb, testConfig } from "./helpers";

async function seedIndexedThread(db: Database, dir: string) {
  const rawDir = join(dir, ".codex", "sessions");
  await mkdir(rawDir, { recursive: true });
  const rawPath = join(rawDir, "session.jsonl");
  const rawBody = [
    JSON.stringify({ type: "user", text: "portable pack secret marker ALPHA" }),
    JSON.stringify({ type: "assistant", text: "acknowledged ALPHA" }),
  ].join("\n");
  await writeFile(rawPath, `${rawBody}\n`, "utf8");

  db.query(
    `INSERT INTO providers (id, name, is_enabled) VALUES ('codex', 'Codex', 1)`,
  ).run();
  db.query(
    `INSERT INTO sources (
      source_path, provider_id, source_root_path, source_type, size, mtime_ms, content_hash, last_indexed_at, status
    ) VALUES (?, 'codex', ?, 'jsonl', ?, ?, ?, ?, 'ok')`,
  ).run(rawPath, rawDir, Buffer.byteLength(rawBody), Date.now(), createHash("sha256").update(rawBody).digest("hex"), new Date().toISOString());

  db.query(
    `INSERT INTO threads (
      id, provider_id, provider_thread_id, source_root_path, title, project_name, repo_path, cwd, created_at, updated_at,
      message_count, user_message_count, assistant_message_count, tool_call_count, error_count, status, is_archived,
      summary, first_user_snippet, last_assistant_snippet, tags_json, capabilities_json, thread_flags_json, metadata_json,
      parser_version, last_indexed_at, initial_prompt, initial_prompt_preview
    ) VALUES (
      'thread-1', 'codex', 'prov-1', ?, 'Pack Test', 'demo', '/tmp/demo', '/tmp/demo',
      '2026-04-22T09:00:00Z', '2026-04-22T09:01:00Z',
      2, 1, 1, 0, 0, 'ok', 0,
      'summary', 'portable pack', 'acknowledged', '[]', '{}', '{}', '{}',
      1, '2026-04-22T09:01:00Z', 'portable pack secret marker ALPHA', 'portable pack'
    )`,
  ).run(rawDir);

  db.query(
    `INSERT INTO thread_sources (thread_id, source_path, source_role) VALUES ('thread-1', ?, 'primary')`,
  ).run(rawPath);

  db.query(
    `INSERT INTO messages (
      id, thread_id, ordinal, role, kind, created_at, content_text, content_preview,
      tool_name, tool_call_id, source_message_id, source_path, source_offset, parse_status
    ) VALUES
      ('m1', 'thread-1', 1, 'user', 'message', '2026-04-22T09:00:00Z', 'portable pack secret marker ALPHA', 'portable pack', NULL, NULL, NULL, ?, 0, 'ok'),
      ('m2', 'thread-1', 2, 'assistant', 'message', '2026-04-22T09:00:01Z', 'acknowledged ALPHA', 'acknowledged', NULL, NULL, NULL, ?, 1, 'ok')`,
  ).run(rawPath, rawPath);

  // Host DB that must be omitted from the pack.
  const hostDb = join(dir, "state.vscdb");
  await writeFile(hostDb, "not-a-real-db");
  db.query(
    `INSERT INTO sources (
      source_path, provider_id, source_root_path, source_type, size, mtime_ms, content_hash, last_indexed_at, status
    ) VALUES (?, 'cursor', ?, 'sqlite', 12, ?, NULL, ?, 'ok')`,
  ).run(hostDb, dir, Date.now(), new Date().toISOString());

  return { rawPath, rawBody, hostDb };
}

describe("portable thread packs", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    while (cleanup.length) {
      const path = cleanup.pop();
      if (path) await rm(path, { recursive: true, force: true });
    }
  });

  test("round-trip pack → verify → unpack preserves searchable content and raw hashes", async () => {
    const { db, dbPath, dir } = await createTempDb();
    cleanup.push(dir);
    const { rawPath, rawBody } = await seedIndexedThread(db, dir);

    const outDir = await mkdtemp(join(tmpdir(), "threaddy-pack-out-"));
    cleanup.push(outDir);
    const archivePath = join(outDir, "demo.threaddy.zip");

    const packed = await createThreadPack({ db, sourceDbPath: dbPath, outputPath: archivePath });
    expect(packed.manifest.format).toBe("threaddy-pack");
    expect(packed.manifest.counts.threads).toBe(1);
    expect(packed.manifest.counts.messages).toBe(2);
    expect(packed.manifest.omissions.some((o) => o.reason === "skipped-host-db")).toBe(true);

    const verified = await verifyThreadPack(archivePath);
    expect(verified.ok).toBe(true);
    expect(verified.errors).toEqual([]);

    const unpackDir = join(outDir, "unpacked");
    const unpacked = await unpackThreadPack({ archivePath, targetDir: unpackDir });
    expect(unpacked.dbPath.endsWith("index.sqlite")).toBe(true);

    const restored = await openDatabase(unpacked.dbPath);
    try {
      const threadCount = Number((restored.query("SELECT COUNT(*) AS c FROM threads").get() as { c: number }).c);
      const messageCount = Number((restored.query("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c);
      expect(threadCount).toBe(1);
      expect(messageCount).toBe(2);

      const text = (
        restored.query("SELECT content_text AS t FROM messages WHERE ordinal = 1").get() as { t: string }
      ).t;
      expect(text).toContain("portable pack secret marker ALPHA");

      const handoff = buildThreadHandoff(restored, "thread-1");
      expect(handoff.markdown).toContain("portable pack secret marker ALPHA");
      expect(handoff.provenance.note).toContain("not supported");
    } finally {
      restored.close();
    }

    // Raw transcript bytes must match source.
    const rawEntries = packed.manifest.files.filter((f) => f.role === "raw");
    expect(rawEntries.length).toBe(1);
    const extractedRaw = join(unpackDir, rawEntries[0]!.archivePath);
    const extractedBody = await readFile(extractedRaw, "utf8");
    expect(extractedBody).toBe(`${rawBody}\n`);
    expect(createHash("sha256").update(extractedBody).digest("hex")).toBe(
      createHash("sha256").update(`${rawBody}\n`).digest("hex"),
    );
    expect(rawPath).toContain(".codex");
    db.close();
  });

  test("unpack refuses existing destination without --force", async () => {
    const { db, dbPath, dir } = await createTempDb();
    cleanup.push(dir);
    await seedIndexedThread(db, dir);
    const outDir = await mkdtemp(join(tmpdir(), "threaddy-pack-force-"));
    cleanup.push(outDir);
    const archivePath = join(outDir, "demo.threaddy.zip");
    await createThreadPack({ db, sourceDbPath: dbPath, outputPath: archivePath });
    const target = join(outDir, "exists");
    await mkdir(target);
    await expect(unpackThreadPack({ archivePath, targetDir: target })).rejects.toThrow(/already exists/);
    db.close();
  });

  test("rejects zip-slip and unsupported format versions", async () => {
    expect(() => assertSafeArchivePath("../etc/passwd")).toThrow(/Unsafe/);
    expect(() => assertSafeArchivePath("/absolute")).toThrow(/Unsafe/);

    const staging = await mkdtemp(join(tmpdir(), "threaddy-hostile-"));
    cleanup.push(staging);
    await writeFile(
      join(staging, "manifest.json"),
      JSON.stringify({
        format: "threaddy-pack",
        formatVersion: 999,
        createdAt: new Date().toISOString(),
        threaddyVersion: "0.0.0",
        parserVersion: 1,
        schemaMigrations: [],
        sourceDbPath: "/tmp",
        host: { hostname: null, platform: process.platform, arch: process.arch },
        counts: { threads: 0, messages: 0, sources: 0, providers: {} },
        files: [{ archivePath: "manifest.json", sha256: "x", size: 1, role: "manifest" }],
        omissions: [],
        notes: [],
      }),
      "utf8",
    );
    // Minimal sqlite placeholder so unzip succeeds; verify should still fail version check.
    await writeFile(join(staging, "index.sqlite"), "not-sqlite");
    const archivePath = join(staging, "bad.threaddy.zip");
    await createZipFromDirectory(staging, archivePath);

    const result = await verifyThreadPack(archivePath);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("Unsupported formatVersion"))).toBe(true);
  });

  test("retainPacks keeps bounded history and refreshes latest", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "threaddy-retain-"));
    cleanup.push(outDir);
    const paths: string[] = [];
    for (let i = 0; i < 4; i++) {
      const path = join(outDir, `threaddy-2026-01-0${i + 1}.threaddy.zip`);
      await writeFile(path, `pack-${i}`);
      // Ensure distinct mtimes.
      await Bun.sleep(15);
      paths.push(path);
    }
    const removed = await retainPacks(outDir, 2);
    expect(removed.length).toBe(2);
    const latest = await readFile(join(outDir, "latest.threaddy.zip"), "utf8");
    expect(latest).toBe("pack-3");
  });

  test("PackScheduler debounces and coalesces concurrent requests", async () => {
    const { db, dbPath, dir } = await createTempDb();
    cleanup.push(dir);
    await seedIndexedThread(db, dir);
    const outDir = await mkdtemp(join(tmpdir(), "threaddy-sched-"));
    cleanup.push(outDir);

    const config = testConfig(dbPath);
    config.packing = { enabled: true, outputDir: outDir, debounceMs: 40, retain: 3 };
    const scheduler = new PackScheduler(db, config);
    scheduler.requestPack("a");
    scheduler.requestPack("b");
    scheduler.requestPack("c");
    await Bun.sleep(200);
    // Force a second flush after the first finishes to ensure no throw.
    await scheduler.flush("manual");

    const { readdir } = await import("node:fs/promises");
    const archives = (await readdir(outDir)).filter((n) => n.endsWith(".threaddy.zip") && n !== "latest.threaddy.zip");
    expect(archives.length).toBeGreaterThanOrEqual(1);
    expect(archives.length).toBeLessThanOrEqual(3);
    db.close();
  });

  test("defaultPackOutputPath uses .threaddy.zip suffix", () => {
    const path = defaultPackOutputPath("/tmp/packs", new Date("2026-04-22T09:00:00.000Z"));
    expect(path.endsWith(".threaddy.zip")).toBe(true);
    expect(path).toContain("threaddy-2026-04-22");
  });

  test("corrupt checksum fails verify", async () => {
    const { db, dbPath, dir } = await createTempDb();
    cleanup.push(dir);
    await seedIndexedThread(db, dir);
    const outDir = await mkdtemp(join(tmpdir(), "threaddy-corrupt-"));
    cleanup.push(outDir);
    const archivePath = join(outDir, "demo.threaddy.zip");
    await createThreadPack({ db, sourceDbPath: dbPath, outputPath: archivePath });

    // Rebuild zip with tampered index while keeping old manifest checksums.
    const staging = await mkdtemp(join(tmpdir(), "threaddy-tamper-"));
    cleanup.push(staging);
    await Bun.spawn(["unzip", "-q", "-o", archivePath, "-d", staging]).exited;
    await writeFile(join(staging, "index.sqlite"), "tampered-bytes");
    const badArchive = join(outDir, "tampered.threaddy.zip");
    await createZipFromDirectory(staging, badArchive);

    const verified = await verifyThreadPack(badArchive);
    expect(verified.ok).toBe(false);
    expect(verified.errors.some((e) => /Checksum mismatch|Size mismatch/.test(e))).toBe(true);
    db.close();
  });
});
