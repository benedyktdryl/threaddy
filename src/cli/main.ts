import type { Database } from "bun:sqlite";

import { version } from "../../package.json";
import { initDefaultConfig, loadConfig } from "../core/config/load-config";
import { logger } from "../core/logging/logger";
import { openDatabase } from "../db/client";
import { getDashboardStats } from "../db/repos/query-service";
import { runIndex, runSemanticOnly, scanProviders } from "../indexer/pipeline/indexer";
import { SyncManager } from "../indexer/watcher";
import { warmupEmbedder } from "../semantic-search/embeddings/embedder";
import { hybridSearch } from "../semantic-search/retrieval/hybrid-search";
import type { SearchMode } from "../semantic-search/types/index";
import { createRouter } from "../app/server/router";

function printHelp(): void {
  process.stdout.write(`threaddy v${version}

Commands:
  init
  scan [--json]
  reindex [providerId] [--semantic]
  search "<query>" [--mode=hybrid|semantic|keyword] [--db=path]
  stats [--db=path]
  doctor [--json]
  serve
  mcp [--db=path]                  Run the MCP server over stdio (for agents)
  pack [--output=path]             Create a portable .threaddy.zip archive
  verify <archive>                 Verify archive checksums/manifest
  unpack <archive> <dir> [--force] Unpack a verified archive for search/MCP
  handoff <threadId> [--format=md|json] [--db=path]
                                   Export portable context for another agent

Global:
  --db=path                        Use an unpacked archive index (or other sqlite)
`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function getDbOverride(flags: string[]): string | null {
  const flag = flags.find((f) => f.startsWith("--db="));
  return flag ? flag.slice("--db=".length) : null;
}

async function withDb<T>(cwd: string, fn: (db: Database) => Promise<T>, dbOverride?: string | null): Promise<T> {
  const config = await loadConfig(cwd);
  const db = await openDatabase(dbOverride || config.dbPath);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

async function commandInit(cwd: string): Promise<void> {
  const path = await initDefaultConfig(cwd);
  process.stdout.write(`Created config at ${path}\n`);
}

async function commandScan(cwd: string, asJson: boolean): Promise<void> {
  const config = await loadConfig(cwd);
  const result = await scanProviders(config);
  if (asJson) {
    printJson(result);
    return;
  }

  const summary = result.map((provider) => ({
    providerId: provider.providerId,
    roots: provider.roots,
    candidateCount: provider.candidates.length,
    samplePaths: provider.candidates.slice(0, 5).map((candidate) => candidate.path),
  }));
  printJson(summary);
}

async function commandReindex(
  cwd: string,
  providerId?: "codex" | "claude-code" | "cursor",
  semanticOnly = false,
): Promise<void> {
  const config = await loadConfig(cwd);
  const db = await openDatabase(config.dbPath);
  try {
    if (semanticOnly) {
      const stats = await runSemanticOnly(db, config);
      printJson(stats);
    } else {
      const summary = await runIndex(db, config, providerId);
      printJson(summary);
    }
  } finally {
    db.close();
  }
}

async function commandSearch(cwd: string, query: string, mode: SearchMode, dbOverride?: string | null): Promise<void> {
  const config = await loadConfig(cwd);
  const db = await openDatabase(dbOverride || config.dbPath);
  try {
    const results = await hybridSearch(db, query, mode, config.semanticSearch.model, 20);
    printJson(results);
  } finally {
    db.close();
  }
}

async function commandStats(cwd: string, dbOverride?: string | null): Promise<void> {
  await withDb(cwd, async (db) => {
    printJson(getDashboardStats(db));
  }, dbOverride);
}

async function commandDoctor(cwd: string, asJson: boolean): Promise<void> {
  const config = await loadConfig(cwd);

  await withDb(cwd, async (db) => {
    const scan = await scanProviders(config);
    if (asJson) {
      const checks = {
        dbPath: config.dbPath,
        providers: scan,
        migrationsApplied: db
          .query("SELECT version, applied_at FROM schema_migrations ORDER BY version")
          .all() as Array<Record<string, unknown>>,
        counts: {
          threads: Number((db.query("SELECT COUNT(*) AS count FROM threads").get() as Record<string, unknown>).count),
          messages: Number((db.query("SELECT COUNT(*) AS count FROM messages").get() as Record<string, unknown>).count),
          issues: Number((db.query("SELECT COUNT(*) AS count FROM parse_issues").get() as Record<string, unknown>).count),
        },
      };
      printJson(checks);
      return;
    }

    const checks = {
      dbPath: config.dbPath,
      providers: scan.map((provider) => ({
        providerId: provider.providerId,
        roots: provider.roots,
        candidateCount: provider.candidates.length,
      })),
      migrationsApplied: db
        .query("SELECT version, applied_at FROM schema_migrations ORDER BY version")
        .all() as Array<Record<string, unknown>>,
      counts: {
        threads: Number((db.query("SELECT COUNT(*) AS count FROM threads").get() as Record<string, unknown>).count),
        messages: Number((db.query("SELECT COUNT(*) AS count FROM messages").get() as Record<string, unknown>).count),
        issues: Number((db.query("SELECT COUNT(*) AS count FROM parse_issues").get() as Record<string, unknown>).count),
      },
    };

    printJson(checks);
  });
}

// Run the Threaddy MCP server over stdio. Designed to be wired into an
// MCP-capable client (Claude Desktop, Codex, etc.) — the client spawns this
// process and talks JSON-RPC over its stdin/stdout. We intentionally do NOT
// log to stdout (which is the transport); the SDK handles framing.
async function commandMcp(cwd: string, dbOverride?: string | null): Promise<void> {
  const config = await loadConfig(cwd);
  const db = await openDatabase(dbOverride || config.dbPath);
  const { runMcpServer } = await import("../mcp/server");
  await runMcpServer(db, config);
}

async function commandPack(cwd: string, outputFlag?: string): Promise<void> {
  const config = await loadConfig(cwd);
  const db = await openDatabase(config.dbPath);
  try {
    const { mkdir } = await import("node:fs/promises");
    const { createThreadPack, defaultPackOutputPath, retainPacks } = await import("../archive/pack");
    const outputDir = config.packing.outputDir;
    await mkdir(outputDir, { recursive: true });
    const outputPath = outputFlag || defaultPackOutputPath(outputDir);
    const result = await createThreadPack({
      db,
      sourceDbPath: config.dbPath,
      outputPath,
    });
    const removed = await retainPacks(outputDir, config.packing.retain);
    printJson({
      archivePath: result.archivePath,
      bytes: result.bytes,
      counts: result.manifest.counts,
      omissions: result.manifest.omissions.length,
      removed,
    });
  } finally {
    db.close();
  }
}

async function commandVerify(archivePath: string): Promise<void> {
  const { verifyThreadPack } = await import("../archive/verify");
  const result = await verifyThreadPack(archivePath);
  printJson(result);
  if (!result.ok) process.exit(1);
}

async function commandUnpack(archivePath: string, targetDir: string, force: boolean): Promise<void> {
  const { unpackThreadPack } = await import("../archive/unpack");
  const result = await unpackThreadPack({ archivePath, targetDir, force });
  printJson(result);
}

async function commandHandoff(
  cwd: string,
  threadId: string,
  format: "md" | "json",
  dbOverride?: string | null,
): Promise<void> {
  await withDb(
    cwd,
    async (db) => {
      const { buildThreadHandoff } = await import("../archive/handoff");
      const payload = buildThreadHandoff(db, threadId);
      if (format === "json") {
        printJson(payload);
      } else {
        process.stdout.write(`${payload.markdown}\n`);
      }
    },
    dbOverride,
  );
}

async function commandServe(cwd: string): Promise<void> {
  const config = await loadConfig(cwd);
  const db = await openDatabase(config.dbPath);
  const syncManager = new SyncManager(db, config);
  const router = createRouter(db, config, cwd, syncManager);

  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    fetch: router,
    // Default 10 s is not enough when the embedding model hasn't been
    // downloaded/cached yet (first run can take 30 s+). 120 s covers even
    // slow connections while still catching genuinely stuck requests.
    idleTimeout: 120,
  });

  logger.info("server_started", { url: server.url.toString() });
  process.stdout.write(`Server running at ${server.url}\n`);

  // Run reindex in background so the server is immediately available
  syncManager.runSync().catch(() => {});

  // Pre-warm the embedding model in the background so the first search request
  // doesn't pay the cold-load penalty (download + ONNX init).
  if (config.semanticSearch.enabled) {
    warmupEmbedder(config.semanticSearch.model);
  }

  if (config.watch.enabled) {
    await syncManager.startWatcher();
  }
}

export async function runCli(args: string[], cwd: string): Promise<void> {
  const [command, ...rest] = args;
  const flags = rest.filter((a) => a.startsWith("--"));
  const positional = rest.filter((a) => !a.startsWith("--"));
  const asJson = flags.includes("--json");
  const semanticOnly = flags.includes("--semantic");
  const force = flags.includes("--force");
  const modeFlag = flags.find((f) => f.startsWith("--mode="));
  const mode = (modeFlag ? modeFlag.split("=")[1] : "hybrid") as SearchMode;
  const outputFlag = flags.find((f) => f.startsWith("--output="))?.slice("--output=".length);
  const formatFlag = flags.find((f) => f.startsWith("--format="))?.slice("--format=".length);
  const format = (formatFlag === "json" ? "json" : "md") as "md" | "json";
  const dbOverride = getDbOverride(flags);

  switch (command) {
    case "--version":
    case "-v":
      process.stdout.write(`threaddy v${version}\n`);
      return;
    case "init":
      await commandInit(cwd);
      return;
    case "scan":
      await commandScan(cwd, asJson);
      return;
    case "reindex":
      await commandReindex(
        cwd,
        positional[0] && !positional[0].startsWith("--") ? (positional[0] as "codex" | "claude-code" | "cursor") : undefined,
        semanticOnly,
      );
      return;
    case "search":
      if (!positional[0]) {
        process.stderr.write("Usage: threaddy search \"<query>\" [--mode=hybrid|semantic|keyword] [--db=path]\n");
        process.exit(1);
      }
      await commandSearch(cwd, positional[0], mode, dbOverride);
      return;
    case "stats":
      await commandStats(cwd, dbOverride);
      return;
    case "doctor":
      await commandDoctor(cwd, asJson);
      return;
    case "serve":
      await commandServe(cwd);
      return;
    case "mcp":
      await commandMcp(cwd, dbOverride);
      return;
    case "pack":
      await commandPack(cwd, outputFlag);
      return;
    case "verify":
      if (!positional[0]) {
        process.stderr.write("Usage: threaddy verify <archive.threaddy.zip>\n");
        process.exit(1);
      }
      await commandVerify(positional[0]);
      return;
    case "unpack":
      if (!positional[0] || !positional[1]) {
        process.stderr.write("Usage: threaddy unpack <archive.threaddy.zip> <targetDir> [--force]\n");
        process.exit(1);
      }
      await commandUnpack(positional[0], positional[1], force);
      return;
    case "handoff":
      if (!positional[0]) {
        process.stderr.write("Usage: threaddy handoff <threadId> [--format=md|json] [--db=path]\n");
        process.exit(1);
      }
      await commandHandoff(cwd, positional[0], format, dbOverride);
      return;
    default:
      printHelp();
  }
}
