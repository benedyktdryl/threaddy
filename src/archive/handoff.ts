import type { Database } from "bun:sqlite";

import { getThreadDetail } from "../db/repos/query-service";

export type HandoffOptions = {
  maxMessages?: number;
  includeTools?: boolean;
  maxChars?: number;
};

export type HandoffPayload = {
  format: "threaddy-handoff";
  formatVersion: 1;
  generatedAt: string;
  thread: {
    id: string;
    providerId: string;
    providerThreadId: string;
    title: string | null;
    projectName: string | null;
    repoPath: string | null;
    cwd: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    status: string;
    summary: string | null;
    initialPrompt: string | null;
  };
  provenance: {
    source: "threaddy";
    note: string;
  };
  truncated: boolean;
  messages: Array<{
    ordinal: number;
    role: string;
    kind: string;
    createdAt: string | null;
    content: string;
    toolName?: string | null;
    toolCallId?: string | null;
  }>;
  markdown: string;
};

function clip(text: string, maxChars: number): { text: string; clipped: boolean } {
  if (text.length <= maxChars) return { text, clipped: false };
  return { text: `${text.slice(0, Math.max(0, maxChars - 20))}\n…[truncated]…`, clipped: true };
}

export function buildThreadHandoff(db: Database, threadId: string, options: HandoffOptions = {}): HandoffPayload {
  const maxMessages = options.maxMessages ?? 80;
  const includeTools = options.includeTools ?? true;
  const maxChars = options.maxChars ?? 60_000;

  const detail = getThreadDetail(db, threadId);
  if (!detail) {
    throw new Error(`Thread not found: ${threadId}`);
  }

  let truncated = detail.messages.length >= 500;
  // query-service returns newest-first; handoff should be chronological.
  const chronological = [...detail.messages].sort((a, b) => a.ordinal - b.ordinal);
  const selected = [];
  for (const message of chronological) {
    if (!includeTools && (message.kind === "tool_call" || message.kind === "tool_result")) {
      truncated = true;
      continue;
    }
    selected.push(message);
  }

  if (selected.length > maxMessages) {
    truncated = true;
  }
  const windowed = selected.slice(Math.max(0, selected.length - maxMessages));

  const messages = [];
  let used = 0;
  for (const message of windowed) {
    const raw = message.contentText ?? message.contentPreview ?? "";
    const remaining = Math.max(0, maxChars - used);
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const clipped = clip(raw, remaining);
    used += clipped.text.length;
    if (clipped.clipped) truncated = true;
    messages.push({
      ordinal: message.ordinal,
      role: message.role,
      kind: message.kind,
      createdAt: message.createdAt,
      content: clipped.text,
      toolName: message.toolName,
      toolCallId: message.toolCallId,
    });
  }

  const title = detail.thread.title ?? detail.thread.initialPromptPreview ?? threadId;
  const lines = [
    `# Threaddy handoff: ${title}`,
    "",
    `Provider: ${detail.thread.providerId}`,
    `Provider thread id: ${detail.thread.providerThreadId}`,
    `Project: ${detail.thread.projectName ?? "(unknown)"}`,
    `CWD: ${detail.thread.cwd ?? "(unknown)"}`,
    `Updated: ${detail.thread.updatedAt ?? "(unknown)"}`,
    "",
    "This is archived context from Threaddy. It is NOT a native resumable session.",
    "Start a new conversation in your target agent and treat the transcript below as reference material.",
    truncated ? "Note: transcript was truncated for size." : null,
    "",
    "## Transcript",
    "",
  ].filter((line): line is string => line !== null);

  for (const message of messages) {
    const heading =
      message.kind === "tool_call"
        ? `### tool_call ${message.toolName ?? ""} (${message.toolCallId ?? ""})`.trim()
        : `### ${message.role}`;
    lines.push(heading);
    if (message.createdAt) lines.push(`_${message.createdAt}_`);
    lines.push("");
    lines.push(message.content || "(empty)");
    lines.push("");
  }

  return {
    format: "threaddy-handoff",
    formatVersion: 1,
    generatedAt: new Date().toISOString(),
    thread: {
      id: detail.thread.id,
      providerId: detail.thread.providerId,
      providerThreadId: detail.thread.providerThreadId,
      title: detail.thread.title,
      projectName: detail.thread.projectName,
      repoPath: detail.thread.repoPath,
      cwd: detail.thread.cwd,
      createdAt: detail.thread.createdAt,
      updatedAt: detail.thread.updatedAt,
      status: detail.thread.status,
      summary: detail.thread.summary,
      initialPrompt: detail.thread.initialPrompt,
    },
    provenance: {
      source: "threaddy",
      note: "Portable context only. Native Cursor/Claude/Codex resume/import is not supported.",
    },
    truncated,
    messages,
    markdown: lines.join("\n"),
  };
}
