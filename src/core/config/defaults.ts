import type { AppConfig } from "../types/domain";

export const DEFAULT_CONFIG: AppConfig = {
  dbPath: "~/.local/share/agent-index/index.sqlite",
  server: {
    host: "127.0.0.1",
    port: 4821,
  },
  providers: {
    codex: { enabled: true, roots: [] },
    claudeCode: { enabled: true, roots: [] },
    cursor: { enabled: true, roots: [] },
  },
  indexing: {
    messageFts: false,
    batchSize: 250,
    maxPreviewLength: 600,
  },
  watch: {
    enabled: true,
    debounceMs: 1000,
  },
  excludes: ["**/node_modules/**", "**/.git/**"],
  semanticSearch: {
    enabled: true,
    model: "Xenova/all-MiniLM-L6-v2",
    chunkSize: 800,
    chunkOverlap: 120,
    enableFts: true,
    mode: "hybrid",
  },
  packing: {
    enabled: true,
    outputDir: "~/.local/share/agent-index/packs",
    debounceMs: 30000,
    retain: 5,
  },
};

