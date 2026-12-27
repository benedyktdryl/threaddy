import { mkdir } from "node:fs/promises";
import type { Database } from "bun:sqlite";

import { logger } from "../core/logging/logger";
import type { AppConfig } from "../core/types/domain";
import { ensureParentDir, pathExists } from "../core/utils/fs";
import { createThreadPack, defaultPackOutputPath, retainPacks } from "./pack";

export class PackScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private pending = false;

  constructor(
    private db: Database,
    private config: AppConfig,
  ) {}

  requestPack(reason: string): void {
    if (!this.config.packing.enabled) return;
    this.pending = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.flush(reason);
    }, this.config.packing.debounceMs);
  }

  async flush(reason: string): Promise<void> {
    if (!this.config.packing.enabled) return;
    if (this.running) {
      this.pending = true;
      return;
    }

    this.running = true;
    this.pending = false;
    try {
      const outputDir = this.config.packing.outputDir;
      await mkdir(outputDir, { recursive: true });
      const outputPath = defaultPackOutputPath(outputDir);
      await ensureParentDir(outputPath);
      const result = await createThreadPack({
        db: this.db,
        sourceDbPath: this.config.dbPath,
        outputPath,
      });
      const removed = await retainPacks(outputDir, this.config.packing.retain);
      logger.info("pack_created", {
        reason,
        archivePath: result.archivePath,
        bytes: result.bytes,
        threads: result.manifest.counts.threads,
        messages: result.manifest.counts.messages,
        removed,
      });
    } catch (error) {
      logger.error("pack_failed", {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running = false;
      if (this.pending) {
        this.pending = false;
        this.requestPack("coalesced");
      }
    }
  }
}

export function packingConfigured(config: AppConfig): boolean {
  return Boolean(config.packing?.enabled) && pathExists(config.dbPath);
}
