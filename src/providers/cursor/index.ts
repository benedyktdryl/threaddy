import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { Database } from "bun:sqlite";

import type {
  AppConfig,
  CandidateSource,
  DiscoveredRoot,
  ExistingSourceRecord,
  NormalizedMessage,
  NormalizedThreadBundle,
} from "../../core/types/domain";
import { listFilesRecursive, pathExists, safeStat } from "../../core/utils/fs";
import { safeJsonParse, toPreview } from "../../core/utils/text";
import {
  basicShouldReparse,
  buildPromptFields,
  buildSummary,
  emptyBundle,
  issue,
  providerEnabled,
  readJsonLines,
} from "../shared";
import type { ProviderAdapter } from "../base";

type CursorHeader = {
  composerId: string;
  name?: string;
  isDraft?: boolean;
  isArchived?: boolean;
  createdAt?: number;
  lastUpdatedAt?: number;
  unifiedMode?: string;
  forceMode?: string;
  subtitle?: string;
  workspaceIdentifier?: {
    id?: string;
    uri?: {
      fsPath?: string;
    };
  };
};

function getCursorAppSupportRoot(config: AppConfig): string {
  return config.providers.cursor.roots[0] ?? join(homedir(), "Library", "Application Support", "Cursor");
}

function getCursorProjectsRoot(): string {
  return join(homedir(), ".cursor", "projects");
}

/** Best-effort decode of Cursor project slug (`Users-foo-Projects-bar`) into a path. */
export function decodeCursorProjectSlug(slug: string): { cwd: string | null; projectName: string | null } {
  const naive = `/${slug.replaceAll("-", "/")}`;
  if (pathExists(naive)) {
    return { cwd: naive, projectName: basename(naive) };
  }

  const projectsMatch = /^Users-([^-]+)-Projects-(.+)$/.exec(slug);
  if (projectsMatch) {
    const candidate = join("/Users", projectsMatch[1], "Projects", projectsMatch[2]);
    if (pathExists(candidate)) {
      return { cwd: candidate, projectName: basename(candidate) };
    }
    return { cwd: null, projectName: projectsMatch[2] };
  }

  return { cwd: null, projectName: slug };
}

function extractUserQuery(text: string): string | null {
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  return match?.[1]?.trim() ? match[1].trim() : null;
}

function extractTimestamp(text: string): string | null {
  const match = text.match(/<timestamp>\s*([^<]+?)\s*<\/timestamp>/i);
  if (!match?.[1]) return null;
  const parsed = new Date(match[1].trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function threadIdFromTranscriptPath(path: string): string {
  return basename(path, ".jsonl");
}

function projectSlugFromTranscriptPath(path: string, projectsRoot: string): string | null {
  if (!path.startsWith(projectsRoot)) return null;
  const rest = path.slice(projectsRoot.length).replace(/^\//, "");
  return rest.split("/")[0] || null;
}

async function listTranscriptCandidates(root: DiscoveredRoot): Promise<CandidateSource[]> {
  if (root.status !== "ok") return [];

  const files = await listFilesRecursive(root.path);
  const candidates: CandidateSource[] = [];

  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    if (!file.includes("/agent-transcripts/")) continue;

    const fileStat = await safeStat(file);
    if (!fileStat) continue;

    candidates.push({
      providerId: "cursor",
      sourceRootPath: root.path,
      path: file,
      type: "jsonl",
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
    });
  }

  return candidates;
}

async function parseJsonlTranscript(candidate: CandidateSource): Promise<NormalizedThreadBundle[]> {
  const lines = await readJsonLines(candidate.path);
  const fileStat = await safeStat(candidate.path);
  const updatedAt = fileStat ? new Date(fileStat.mtimeMs).toISOString() : new Date().toISOString();
  const isSubagent = candidate.path.includes("/subagents/");
  const threadId = threadIdFromTranscriptPath(candidate.path);
  const projectsRoot = getCursorProjectsRoot();
  const projectSlug = projectSlugFromTranscriptPath(candidate.path, projectsRoot);
  const decoded = projectSlug ? decodeCursorProjectSlug(projectSlug) : { cwd: null, projectName: null };

  const parentDir = isSubagent ? dirname(dirname(candidate.path)) : dirname(candidate.path);
  const parentId = basename(parentDir);
  const parentTranscriptPath = join(parentDir, `${parentId}.jsonl`);

  const sourceArtifacts: Array<{ path: string; role: string }> = [{ path: candidate.path, role: "primary" }];
  if (isSubagent && pathExists(parentTranscriptPath)) {
    sourceArtifacts.push({ path: parentTranscriptPath, role: "parent-thread" });
  }

  if (!isSubagent) {
    const subagentsDir = join(dirname(candidate.path), "subagents");
    if (pathExists(subagentsDir)) {
      const subFiles = await listFilesRecursive(subagentsDir);
      for (const subFile of subFiles) {
        if (subFile.endsWith(".jsonl")) {
          sourceArtifacts.push({ path: subFile, role: "subagent-transcript" });
        }
      }
    }
  }

  const messages: NormalizedMessage[] = [];
  const issues = [];
  let ordinal = 0;
  let toolCallCount = 0;
  let initialPrompt: string | null = null;
  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;

  for (const line of lines) {
    if (!line.value || typeof line.value !== "object") {
      if (line.raw.trim()) {
        issues.push(issue("cursor", candidate.path, "warn", "invalid_json_line", `Invalid JSON at line ${line.line}`));
      }
      continue;
    }

    const record = line.value as Record<string, unknown>;
    const roleRaw = record.role;
    if (roleRaw !== "user" && roleRaw !== "assistant") {
      continue;
    }

    const message = (record.message as Record<string, unknown> | undefined) ?? {};
    const content = message.content;
    const blocks = Array.isArray(content)
      ? content
      : typeof content === "string"
        ? [{ type: "text", text: content }]
        : [];

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      const typed = block as Record<string, unknown>;
      const blockType = typed.type;

      if (blockType === "text" && typeof typed.text === "string") {
        const text = typed.text;
        const ts = extractTimestamp(text);
        if (ts) {
          firstTimestamp ??= ts;
          lastTimestamp = ts;
        }

        if (roleRaw === "user") {
          const query = extractUserQuery(text);
          initialPrompt ??= query ?? (text.trim() ? text : null);
        }

        messages.push({
          ordinal,
          role: roleRaw,
          kind: "chat",
          createdAt: ts ?? lastTimestamp ?? updatedAt,
          contentText: text,
          contentPreview: toPreview(text, 600),
          sourceMessageId: null,
          sourcePath: candidate.path,
          sourceOffset: line.line,
          parseStatus: "ok",
        });
        ordinal += 1;
        continue;
      }

      if (blockType === "tool_use") {
        toolCallCount += 1;
        const name = typeof typed.name === "string" ? typed.name : null;
        const toolCallId = typeof typed.id === "string" ? typed.id : null;
        const inputText = typed.input !== undefined ? JSON.stringify(typed.input, null, 2) : null;
        messages.push({
          ordinal,
          role: "tool",
          kind: "tool_call",
          createdAt: lastTimestamp ?? updatedAt,
          contentText: inputText,
          contentPreview: toPreview(inputText, 600),
          toolName: name,
          toolCallId,
          sourceMessageId: toolCallId,
          sourcePath: candidate.path,
          sourceOffset: line.line,
          parseStatus: "ok",
        });
        ordinal += 1;
      }
    }
  }

  const summary = buildSummary(messages, 600);
  const promptFields = buildPromptFields(initialPrompt, messages, 600);
  const title = promptFields.derivedTitle ?? (isSubagent ? `subagent:${threadId.slice(0, 8)}` : null);

  const bundle: NormalizedThreadBundle = {
    providerId: "cursor",
    providerThreadId: threadId,
    sourceRootPath: candidate.sourceRootPath,
    sourcePath: candidate.path,
    sourceType: candidate.type,
    title,
    titleSource: promptFields.derivedTitle ? "derived:initial_prompt" : isSubagent ? "cursor:subagent-id" : null,
    projectName: decoded.projectName ?? (decoded.cwd ? basename(decoded.cwd) : projectSlug),
    repoPath: decoded.cwd,
    cwd: decoded.cwd,
    createdAt: firstTimestamp ?? updatedAt,
    updatedAt: lastTimestamp ?? updatedAt,
    isArchived: false,
    status: issues.some((entry) => entry.severity === "error") ? "partial" : "ok",
    summary: summary.summary,
    initialPrompt: promptFields.initialPrompt,
    initialPromptPreview: promptFields.initialPromptPreview,
    initialPromptSource: promptFields.initialPrompt ? "cursor:agent-transcripts:user_query" : null,
    firstUserSnippet: promptFields.firstUserSnippet,
    lastAssistantSnippet: summary.lastAssistantSnippet,
    tags: [],
    capabilities: {
      messages: true,
      messageSearch: true,
      toolCalls: true,
    },
    flags: {
      hasToolCalls: toolCallCount > 0,
      hasOpaqueTranscript: false,
      hasSubagents: !isSubagent && sourceArtifacts.some((artifact) => artifact.role === "subagent-transcript"),
      isSubagent,
    },
    metadata: {
      transcriptFormat: "cursor-agent-transcripts-jsonl",
      projectSlug,
      isSubagent,
      parentThreadId: isSubagent ? parentId : null,
      subagentCount: sourceArtifacts.filter((artifact) => artifact.role === "subagent-transcript").length,
    },
    sourceArtifacts,
    messages,
    issues,
  };

  return [bundle];
}

function decodeValue(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }

  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value);
  }

  return null;
}

function readCursorInitialPrompt(db: Database, composerId: string): { prompt: string | null; source: string | null } {
  const composerRow = db
    .query("SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1")
    .get(`composerData:${composerId}`) as Record<string, unknown> | null;
  const composerValue = decodeValue(composerRow?.value);
  const composerData = safeJsonParse<Record<string, unknown>>(composerValue ?? "");
  const headers = Array.isArray(composerData?.fullConversationHeadersOnly) ? composerData.fullConversationHeadersOnly : [];
  const firstHeader = headers[0];

  if (!firstHeader || typeof firstHeader !== "object") {
    return { prompt: null, source: null };
  }

  const bubbleId = typeof (firstHeader as Record<string, unknown>).bubbleId === "string" ? String((firstHeader as Record<string, unknown>).bubbleId) : null;
  if (!bubbleId) {
    return { prompt: null, source: null };
  }

  const bubbleRow = db
    .query("SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1")
    .get(`bubbleId:${composerId}:${bubbleId}`) as Record<string, unknown> | null;
  const bubbleValue = decodeValue(bubbleRow?.value);
  const bubbleData = safeJsonParse<Record<string, unknown>>(bubbleValue ?? "");
  const prompt = typeof bubbleData?.text === "string" && bubbleData.text.trim() ? bubbleData.text : null;

  return {
    prompt,
    source: prompt ? "cursor:cursorDiskKV:first-bubble" : null,
  };
}

export const cursorAdapter: ProviderAdapter = {
  id: "cursor",
  displayName: "Cursor",
  async discover(config) {
    const configured = config.providers.cursor.roots;
    const roots =
      configured.length > 0 ? configured : [getCursorAppSupportRoot(config), getCursorProjectsRoot()];
    return roots.map((root) => providerEnabled(config.providers.cursor.enabled, root, "cursor"));
  },
  async listCandidates(root) {
    const candidates: CandidateSource[] = [];
    const vscdbPath = join(root.path, "User", "globalStorage", "state.vscdb");
    if (root.status === "ok" && pathExists(vscdbPath)) {
      const fileStat = await safeStat(vscdbPath);
      candidates.push({
        providerId: "cursor",
        sourceRootPath: root.path,
        path: vscdbPath,
        type: "sqlite",
        size: fileStat?.size ?? 0,
        mtimeMs: fileStat?.mtimeMs ?? Date.now(),
      });
    }

    candidates.push(...(await listTranscriptCandidates(root)));
    return candidates;
  },
  async shouldReparse(candidate, existing) {
    if (candidate.type === "sqlite") {
      return true;
    }
    return basicShouldReparse(candidate, existing);
  },
  async parse(candidate) {
    if (candidate.type === "jsonl" || candidate.path.endsWith(".jsonl")) {
      return parseJsonlTranscript(candidate);
    }

    const issues = [];
    const output: NormalizedThreadBundle[] = [];

    try {
      const db = new Database(candidate.path, { readonly: true });
      const headerRow = db
        .query("SELECT value FROM ItemTable WHERE key = 'composer.composerHeaders' LIMIT 1")
        .get() as Record<string, unknown> | null;

      const headerValue = decodeValue(headerRow?.value);
      const parsedHeaders = safeJsonParse<{ allComposers?: CursorHeader[] }>(headerValue ?? "");
      const headers = parsedHeaders?.allComposers ?? [];

      for (const header of headers) {
        const composerRow = db
          .query("SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1")
          .get(`composerData:${header.composerId}`) as Record<string, unknown> | null;
        const composerValue = decodeValue(composerRow?.value);
        const composerData = safeJsonParse<Record<string, unknown>>(composerValue ?? "");
        const prompt = readCursorInitialPrompt(db, header.composerId);
        const promptFields = buildPromptFields(prompt.prompt, [], 600);
        if (header.isDraft) {
          continue;
        }
        if (!header.name?.trim() && !header.subtitle?.trim() && !promptFields.initialPromptPreview) {
          continue;
        }
        const workspacePath = header.workspaceIdentifier?.uri?.fsPath ?? null;
        const subagentComposerIds = Array.isArray(composerData?.subagentComposerIds)
          ? (composerData?.subagentComposerIds as unknown[]).map((item) => String(item))
          : [];
        const originalFileStates =
          composerData?.originalFileStates && typeof composerData.originalFileStates === "object"
            ? Object.keys(composerData.originalFileStates as Record<string, unknown>)
            : [];
        const branchName =
          composerData?.activeBranch && typeof composerData.activeBranch === "object"
            ? ((composerData.activeBranch as Record<string, unknown>).branchName as string | undefined) ?? null
            : null;
        const sourceArtifacts = [
          { path: candidate.path, role: "primary" },
          ...(header.workspaceIdentifier?.id
            ? [
                {
                  path: join(
                    candidate.sourceRootPath,
                    "User",
                    "workspaceStorage",
                    header.workspaceIdentifier.id,
                    "workspace.json",
                  ),
                  role: "workspace",
                },
              ]
            : []),
          ...originalFileStates.slice(0, 25).map((path) => ({ path, role: "file-snapshot" })),
        ];

        output.push(
          emptyBundle({
            providerId: "cursor",
            providerThreadId: header.composerId,
            sourceRootPath: candidate.sourceRootPath,
            sourcePath: candidate.path,
            sourceType: candidate.type,
            title: header.name ?? promptFields.derivedTitle ?? null,
            titleSource: header.name ? "cursor:composerHeaders.name" : promptFields.derivedTitle ? "derived:initial_prompt" : null,
            cwd: workspacePath,
            createdAt: typeof header.createdAt === "number" ? new Date(header.createdAt).toISOString() : null,
            updatedAt:
              typeof header.lastUpdatedAt === "number" ? new Date(header.lastUpdatedAt).toISOString() : new Date().toISOString(),
            summary: header.subtitle ?? promptFields.initialPromptPreview ?? null,
            initialPrompt: promptFields.initialPrompt,
            initialPromptPreview: promptFields.initialPromptPreview,
            initialPromptSource: prompt.source,
            sourceArtifacts,
            metadata: {
              subtitle: header.subtitle ?? null,
              isArchived: header.isArchived ?? false,
              unifiedMode: header.unifiedMode ?? null,
              forceMode: header.forceMode ?? null,
              workspaceId: header.workspaceIdentifier?.id ?? null,
              filesChangedCount: composerData?.filesChangedCount ?? null,
              status: composerData?.status ?? null,
              branchName,
              subagentComposerIds,
              originalFileStates,
              conversationHeaderCount: Array.isArray(composerData?.fullConversationHeadersOnly)
                ? composerData.fullConversationHeadersOnly.length
                : 0,
            },
            capabilities: {
              messages: false,
              messageSearch: false,
              toolCalls: false,
            },
            flags: {
              hasOpaqueTranscript: true,
              hasSubagents: subagentComposerIds.length > 0,
            },
            issues: [
              issue(
                "cursor",
                candidate.path,
                "info",
                "partial_transcript_support",
                "Cursor transcript bodies are not fully decoded in v1; metadata indexing only.",
              ),
            ],
          }),
        );
      }

      db.close();
      return output;
    } catch (error) {
      issues.push(
        emptyBundle({
          providerId: "cursor",
          providerThreadId: candidate.path,
          sourceRootPath: candidate.sourceRootPath,
          sourcePath: candidate.path,
          sourceType: candidate.type,
          updatedAt: new Date().toISOString(),
          issues: [
            issue("cursor", candidate.path, "error", "cursor_db_read_failed", error instanceof Error ? error.message : String(error)),
          ],
          flags: {
            hasOpaqueTranscript: true,
          },
          capabilities: {
            messages: false,
            messageSearch: false,
            toolCalls: false,
          },
        }),
      );
      return issues;
    }
  },
};
