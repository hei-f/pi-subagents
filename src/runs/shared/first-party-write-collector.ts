/**
 * Optional child extension for ACP-managed local subagents. It wraps Pi's
 * built-in `write` tool definition at run start and persists bounded before/after
 * evidence as a custom session entry before the standard tool result. Any
 * extension-owned `write` tool, missing built-in ownership, unavailable session
 * target, invalid target type, read/write failure, unchanged write, conflict or
 * oversized capture leaves the standard tool result and behavior untouched.
 * Evidence-only failures such as session ID access, snapshot capture or appendEntry
 * are isolated: they never replace a native success or mask a native error. Abort is
 * rechecked before snapshot capture and after the pre-write snapshot, so an abort in
 * that window prevents the write and preserves Pi's original error.
 */
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir as fsMkdir,
  readFile,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { isAbsolute, parse, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createWriteToolDefinition,
  generateUnifiedPatch,
} from "@earendil-works/pi-coding-agent";

const WRITE_EVIDENCE_ENTRY_TYPE = "write-evidence";
const MAX_SNAPSHOT_BYTES = 64 * 1024;
const MAX_EVIDENCE_BYTES = 128 * 1024;
const MAX_PATCH_BYTES = 128 * 1024;
const REDACTED_MARKER = /\[(?:prompt\s+)?redacted\]/i;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export type FirstPartyWriteCollectorSnapshot =
  | {
      ok: true;
      exists: boolean;
      text: string | null;
      dev: number | null;
      ino: number | null;
    }
  | { ok: false; reason: string };

export type FirstPartyWriteCollectorOptions = {
  snapshot?: (absPath: string) => Promise<FirstPartyWriteCollectorSnapshot>;
};

type Snapshot = FirstPartyWriteCollectorSnapshot;

type Capture = {
  before: Snapshot;
  after: Snapshot;
  content: string;
  target: string;
};

function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function visibleInputPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value !== value.trim())
    return undefined;
  if (hasControlCharacter(value) || value.startsWith("~") || REDACTED_MARKER.test(value))
    return undefined;
  if (process.platform === "win32") {
    // Only a local drive may introduce a colon. Exclude UNC, streams and devices.
    const path = value.replaceAll("\\", "/").replace(/^[A-Za-z]:(?=\/)/, "");
    if (path.startsWith("//") || path.includes(":")) return undefined;
    if (/(?:^|\/)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:[./]|$)/i.test(path))
      return undefined;
  } else if (value.startsWith("//") || value.includes("\\") || URI_SCHEME.test(value)) {
    return undefined;
  }
  return value;
}

function visibleResolvedPath(value: string): string | undefined {
  if (!isAbsolute(value) || resolve(value) !== value || value === parse(value).root)
    return undefined;
  return visibleInputPath(value);
}

function hasHiddenMarker(value: unknown, depth = 0): boolean {
  if (Array.isArray(value)) {
    if (depth > 8) return true;
    return value.some((item) => hasHiddenMarker(item, depth + 1));
  }
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (
    record.redacted === true ||
    record.hidden === true ||
    record.display === false
  )
    return true;
  if (depth > 8) return true;
  return Object.values(record).some((item) => hasHiddenMarker(item, depth + 1));
}

function hasRedactionMarker(text: string): boolean {
  return REDACTED_MARKER.test(text);
}

async function readTextSnapshot(absPath: string): Promise<Snapshot> {
  try {
    let stats;
    try {
      stats = await lstat(absPath);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "unknown";
      if (code === "ENOENT")
        return { ok: true, exists: false, text: null, dev: null, ino: null };
      return { ok: false, reason: `read_error:${code}` };
    }
    if (!stats.isFile()) return { ok: false, reason: "not_regular_file" };
    if (stats.size > MAX_SNAPSHOT_BYTES)
      return { ok: false, reason: "too_large" };
    let buffer: Buffer;
    try {
      buffer = await readFile(absPath);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "unknown";
      return { ok: false, reason: `read_error:${code}` };
    }
    if (buffer.length > MAX_SNAPSHOT_BYTES)
      return { ok: false, reason: "too_large" };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return { ok: false, reason: "not_utf8" };
    }
    if (hasRedactionMarker(text))
      return { ok: false, reason: "redacted_marker" };
    return { ok: true, exists: true, text, dev: stats.dev, ino: stats.ino };
  } catch {
    return { ok: false, reason: "snapshot_error" };
  }
}

function buildEvidence(input: {
  toolCallId: string;
  sessionId: string;
  rawPath: string;
  cwd: string;
  capture: Capture | undefined;
}): Record<string, unknown> | undefined {
  const { capture, rawPath, cwd, toolCallId, sessionId } = input;
  if (!capture) return undefined;
  const resolvedPath = visibleResolvedPath(capture.target);
  if (!resolvedPath || resolvedPath !== resolve(cwd, rawPath)) return undefined;
  if (hasRedactionMarker(capture.content)) return undefined;
  const { before, after } = capture;
  if (!before.ok || !after.ok) return undefined;
  if (
    before.exists &&
    after.exists &&
    (before.dev !== after.dev || before.ino !== after.ino)
  )
    return undefined;
  if (!after.exists || after.text !== capture.content) return undefined;
  if (before.exists && before.text === capture.content) return undefined;
  const inputDigest = createHash("sha256")
    .update(capture.content, "utf8")
    .digest("hex");
  const base = {
    version: 1,
    sessionId,
    toolCallId,
    path: rawPath,
    resolvedPath,
    inputDigest,
  };
  let data: Record<string, unknown>;
  if (!before.exists) {
    data = { ...base, kind: "create", newText: capture.content };
  } else {
    const patch = generateUnifiedPatch(
      resolvedPath,
      before.text ?? "",
      capture.content,
    );
    if (!patch || Buffer.byteLength(patch, "utf8") > MAX_PATCH_BYTES)
      return undefined;
    if (hasRedactionMarker(patch)) return undefined;
    data = { ...base, kind: "update", patch };
  }
  let serializedBytes: number;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  } catch {
    return undefined;
  }
  if (serializedBytes > MAX_EVIDENCE_BYTES) return undefined;
  return data;
}

function writeOwnerIsBuiltin(pi: ExtensionAPI): boolean {
  try {
    const writeTools = pi.getAllTools().filter((tool) => tool.name === "write");
    if (writeTools.length !== 1) return false;
    const sourceInfo = writeTools[0]?.sourceInfo;
    return (
      sourceInfo?.source === "builtin" && sourceInfo.path === "builtin:write"
    );
  } catch {
    return false;
  }
}

export default function firstPartyWriteCollector(
  pi: ExtensionAPI,
  options: FirstPartyWriteCollectorOptions = {},
): void {
  let registered = false;
  let sessionId: string | undefined;
  const readSnapshot = options.snapshot ?? readTextSnapshot;

  const registerCollectorWrite = (): void => {
    if (registered || !writeOwnerIsBuiltin(pi)) return;
    const base = createWriteToolDefinition(process.cwd());
    const tool: typeof base = {
      ...base,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const cwd = ctx?.cwd ?? process.cwd();
        let captured: Capture | undefined;
        const definition = createWriteToolDefinition(cwd, {
          operations: {
            mkdir: async (dir) => {
              await fsMkdir(dir, { recursive: true });
            },
            writeFile: async (target, content) => {
              if (signal?.aborted) throw new Error("Operation aborted");
              let before: Snapshot;
              try {
                before = await readSnapshot(target);
              } catch {
                before = { ok: false, reason: "snapshot_error" };
              }
              if (signal?.aborted) throw new Error("Operation aborted");
              await fsWriteFile(target, content, "utf-8");
              if (signal?.aborted) throw new Error("Operation aborted");
              let after: Snapshot;
              try {
                after = await readSnapshot(target);
              } catch {
                after = { ok: false, reason: "snapshot_error" };
              }
              captured = { before, after, content, target };
            },
          },
        });
        const result = await definition.execute(
          toolCallId,
          params,
          signal,
          onUpdate,
          ctx,
        );
        try {
          const currentSessionId =
            ctx?.sessionManager?.getSessionId?.() ?? sessionId;
          if (
            params &&
            !hasHiddenMarker(params) &&
            typeof currentSessionId === "string" &&
            currentSessionId.trim()
          ) {
            const rawPath = visibleInputPath(params.path);
            if (rawPath) {
              const evidence = buildEvidence({
                toolCallId,
                sessionId: currentSessionId,
                rawPath,
                cwd,
                capture: captured,
              });
              if (evidence) pi.appendEntry(WRITE_EVIDENCE_ENTRY_TYPE, evidence);
            }
          }
        } catch {
          // Evidence is optional: never replace the native result or mask a native error.
        }
        return result;
      },
    };
    pi.registerTool(tool);
    registered = true;
  };

  pi.on("session_start", (_event, ctx) => {
    try {
      sessionId = ctx?.sessionManager?.getSessionId?.() ?? sessionId;
    } catch {
      // Session ID access is optional for evidence collection.
    }
    // Registrations that happen in session_start handlers loaded after this one are
    // visible at agent_start, so ownership is checked there instead of at load time.
  });
  pi.on("agent_start", () => {
    try {
      registerCollectorWrite();
    } catch {
      // Collector setup failures must not break the subagent run.
    }
  });
}
