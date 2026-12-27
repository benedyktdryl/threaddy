import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Soft limits to reject hostile/oversized archives before extraction. */
export const MAX_ARCHIVE_ENTRIES = 50_000;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB
export const MAX_SINGLE_ENTRY_BYTES = 1 * 1024 * 1024 * 1024; // 1 GiB

async function run(command: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(command, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed (${exitCode}): ${stderr.trim()}`);
  }
}

export async function createZipFromDirectory(sourceDir: string, zipPath: string): Promise<void> {
  await mkdir(dirname(zipPath), { recursive: true });
  const tempDir = await mkdtemp(join(tmpdir(), "threaddy-zip-"));
  const tempZip = join(tempDir, "pack.zip");
  try {
    await run(["zip", "-qr", tempZip, "."], sourceDir);
    await Bun.write(zipPath, Bun.file(tempZip));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export async function listZipEntries(zipPath: string): Promise<string[]> {
  const proc = Bun.spawn(["unzip", "-Z1", resolve(zipPath)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`Failed to list archive entries: ${stderr.trim() || `exit ${exitCode}`}`);
  }
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith("/"));
}

type ZipListingEntry = {
  path: string;
  uncompressedSize: number;
};

export async function listZipEntrySizes(zipPath: string): Promise<ZipListingEntry[]> {
  const proc = Bun.spawn(["unzip", "-l", resolve(zipPath)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`Failed to inspect archive: ${stderr.trim() || `exit ${exitCode}`}`);
  }

  const entries: ZipListingEntry[] = [];
  for (const line of stdout.split("\n")) {
    // Example: "      123  2026-04-22 09:00   path/to/file"
    const match = line.match(/^\s*(\d+)\s+\d{2,4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+?)\s*$/);
    if (!match) continue;
    const path = match[2]!.trim();
    if (!path || path.endsWith("/")) continue;
    entries.push({ path, uncompressedSize: Number(match[1]) });
  }
  return entries;
}

export async function assertSafeZipContents(zipPath: string): Promise<void> {
  const entries = await listZipEntrySizes(zipPath);
  if (entries.length === 0) {
    // Fallback to name-only listing when `unzip -l` parsing fails on exotic locales.
    const names = await listZipEntries(zipPath);
    if (names.length > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive has too many entries (${names.length} > ${MAX_ARCHIVE_ENTRIES})`);
    }
    for (const name of names) assertSafeArchivePath(name);
    return;
  }

  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`Archive has too many entries (${entries.length} > ${MAX_ARCHIVE_ENTRIES})`);
  }

  let total = 0;
  for (const entry of entries) {
    assertSafeArchivePath(entry.path);
    if (entry.uncompressedSize > MAX_SINGLE_ENTRY_BYTES) {
      throw new Error(`Archive entry too large: ${entry.path} (${entry.uncompressedSize} bytes)`);
    }
    total += entry.uncompressedSize;
    if (total > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(`Archive uncompressed size exceeds limit (${total} bytes)`);
    }
  }
}

export async function unzipToDirectory(zipPath: string, targetDir: string): Promise<void> {
  await assertSafeZipContents(zipPath);
  await mkdir(targetDir, { recursive: true });
  await run(["unzip", "-q", "-o", resolve(zipPath), "-d", resolve(targetDir)]);
}

export async function readZipEntryText(zipPath: string, entryName: string): Promise<string | null> {
  assertSafeArchivePath(entryName);
  const proc = Bun.spawn(["unzip", "-p", resolve(zipPath), entryName], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (exitCode !== 0) return null;
  return stdout;
}

export function assertSafeArchivePath(entryPath: string): string {
  const normalized = entryPath.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.includes("..") ||
    normalized.includes("\0") ||
    normalized.startsWith("~")
  ) {
    throw new Error(`Unsafe archive entry path: ${entryPath}`);
  }
  return normalized;
}
