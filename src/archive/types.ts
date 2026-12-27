export const PACK_FORMAT = "threaddy-pack" as const;
export const PACK_FORMAT_VERSION = 1 as const;

export type PackOmission = {
  path: string;
  reason: string;
};

export type PackFileEntry = {
  archivePath: string;
  sha256: string;
  size: number;
  role: "manifest" | "index" | "raw" | "other";
  providerId?: string;
};

export type PackManifest = {
  format: typeof PACK_FORMAT;
  formatVersion: typeof PACK_FORMAT_VERSION;
  createdAt: string;
  threaddyVersion: string;
  parserVersion: number;
  schemaMigrations: string[];
  sourceDbPath: string;
  host: {
    hostname: string | null;
    platform: string;
    arch: string;
  };
  counts: {
    threads: number;
    messages: number;
    sources: number;
    providers: Record<string, number>;
  };
  files: PackFileEntry[];
  omissions: PackOmission[];
  notes: string[];
};

export type PackResult = {
  archivePath: string;
  manifest: PackManifest;
  bytes: number;
};

export type VerifyResult = {
  ok: boolean;
  archivePath: string;
  manifest: PackManifest | null;
  errors: string[];
  warnings: string[];
};

export type UnpackResult = {
  targetDir: string;
  dbPath: string;
  manifest: PackManifest;
  filesExtracted: number;
};
