// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { tool } from "ai";
import { z } from "zod";
import { native } from "@/modules/ai/lib/native";
import { checkShellCommand } from "@/modules/ai/lib/security";
import type { ToolContext } from "@/modules/ai/tools/context";
import { approvalPayload, consumeApproval } from "@/modules/ai/lib/approvals";
import { redactSensitive } from "@/modules/ai/lib/redact";
import { usePlanStore } from "@/modules/ai/store/planStore";
import {
  currentWorkspaceEnv,
  workspaceScopeKey,
  type WorkspaceEnv,
} from "@/modules/workspace";

/**
 * Per-session lazy shell-session id. The agent gets one persistent shell per
 * chat session, so cwd survives across tool calls (cd, mkdir+cd, etc).
 */
const sessionShells = new Map<string, Promise<number>>();

type PendingBackground = { sessionId: string; deleted: boolean };
const pendingBackgrounds = new Set<PendingBackground>();
const backgroundOwners = new Map<number, string>();

async function getSessionShell(
  sessionId: string,
  cwd: string | null,
  workspace: WorkspaceEnv,
): Promise<number> {
  const key = workspaceSessionKey(sessionId, workspace);
  let pending = sessionShells.get(key);
  if (!pending) {
    pending = native.shellSessionOpen(cwd, workspace);
    sessionShells.set(key, pending);
    void pending.catch(() => {
      if (sessionShells.get(key) === pending) sessionShells.delete(key);
    });
  }
  return pending;
}

function workspaceSessionKey(
  sessionId: string,
  workspace: WorkspaceEnv,
): string {
  return `${sessionId}:${workspaceScopeKey(workspace)}`;
}

export async function shellApprovalCwd(
  sessionId: string,
  cwd: string | null,
  workspace: WorkspaceEnv,
): Promise<string | null> {
  const shell = sessionShells.get(workspaceSessionKey(sessionId, workspace));
  if (!shell) return cwd ? native.canonicalize(cwd, workspace) : null;
  const tracked = await native.shellSessionCwd(await shell);
  // Pin a deleted folder as is: running there is refused, and that refusal is
  // what moves the session back to a usable folder.
  return native.canonicalize(tracked, workspace).catch(() => tracked);
}

export function closeSessionShells(sessionId: string): void {
  for (const [key, pending] of sessionShells) {
    if (!key.startsWith(`${sessionId}:`)) continue;
    sessionShells.delete(key);
    void pending.then((id) => native.shellSessionClose(id)).catch(() => {});
  }
}

export async function closeSessionBackgrounds(
  sessionId: string,
): Promise<void> {
  for (const pending of pendingBackgrounds) {
    if (pending.sessionId === sessionId) pending.deleted = true;
  }
  const kills: Promise<void>[] = [];
  for (const [handle, owner] of backgroundOwners) {
    if (owner !== sessionId) continue;
    backgroundOwners.delete(handle);
    kills.push(native.shellBgKill(handle));
  }
  await Promise.all(kills);
}

async function spawnOwnedBackground(
  sessionId: string,
  command: string,
  cwd: string | null,
  workspace: WorkspaceEnv | undefined,
  pinned: boolean,
): Promise<number> {
  const pending = { sessionId, deleted: false };
  pendingBackgrounds.add(pending);
  try {
    const handle = await native.shellBgSpawn(command, cwd, workspace, pinned);
    if (pending.deleted) {
      await native.shellBgKill(handle);
      throw new Error(
        "Chat session deleted before the background process started",
      );
    }
    backgroundOwners.set(handle, sessionId);
    return handle;
  } finally {
    pendingBackgrounds.delete(pending);
  }
}

export function buildShellTools(ctx: ToolContext) {
  return {
    bash_run: tool({
      description:
        "Run a foreground shell command in this session's persistent agent shell. cwd persists across calls (so `cd foo` then `bash_run pwd` works). Use for short-lived commands (lint, test, search, build). For long-running or daemon processes (dev servers, watch tasks), use `bash_background`. NEVER invoke interactive tools (vim, less, top) - they will hang. Asks for user approval.",
      inputSchema: z.object({
        command: z.string(),
        timeout_secs: z.number().int().min(1).max(300).optional(),
      }),
      needsApproval: true,
      execute: async (
        { command, timeout_secs },
        { toolCallId, abortSignal },
      ) => {
        const safety = checkShellCommand(command);
        if (!safety.ok) return { error: safety.reason };
        const sid = ctx.getSessionId();
        if (!sid) return { error: "no active chat session" };
        try {
          if (usePlanStore.getState().active)
            return { error: "Shell commands are unavailable in plan mode" };
          const target = consumeApproval(
            ctx,
            toolCallId,
            approvalPayload({ command, timeout_secs }),
          );
          const cwd = target ? (target.cwd ?? null) : ctx.getCwd();
          const workspace = target?.workspace ?? currentWorkspaceEnv();
          abortSignal?.throwIfAborted();
          const shellId = await getSessionShell(sid, cwd, workspace);
          const r = await native.shellSessionRun(
            shellId,
            command,
            cwd,
            timeout_secs,
            { signal: abortSignal, workspace, pinnedCwd: Boolean(target) },
          );
          return {
            command,
            stdout: redactSensitive(r.stdout),
            stderr: redactSensitive(r.stderr),
            exit_code: r.exit_code,
            timed_out: r.timed_out,
            truncated: r.truncated,
            cwd_after: r.cwd_after,
          };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    bash_background: tool({
      description:
        "Spawn a long-running background process (e.g. `pnpm dev`, `cargo watch`, log tailers). Returns a handle; use `bash_logs` to read its output and `bash_kill` to stop it. Output is captured into a 4MB ring buffer. Asks for user approval.",
      inputSchema: z.object({
        command: z.string(),
        cwd: z.string().nullable().optional(),
      }),
      needsApproval: true,
      execute: async ({ command, cwd }, { toolCallId, abortSignal }) => {
        const safety = checkShellCommand(command);
        if (!safety.ok) return { error: safety.reason };
        try {
          if (usePlanStore.getState().active)
            return { error: "Shell commands are unavailable in plan mode" };
          const sessionId = ctx.getSessionId();
          if (!sessionId) return { error: "no active chat session" };
          const target = consumeApproval(
            ctx,
            toolCallId,
            approvalPayload({ command }),
          );
          const effectiveCwd = target
            ? (target.cwd ?? null)
            : (cwd ?? ctx.getCwd());
          abortSignal?.throwIfAborted();
          const handle = await spawnOwnedBackground(
            sessionId,
            command,
            effectiveCwd,
            target?.workspace,
            Boolean(target),
          );
          if (backgroundOwners.size > 32) {
            const live = new Set(
              (await native.shellBgList()).map((process) => process.handle),
            );
            for (const id of backgroundOwners.keys())
              if (!live.has(id)) backgroundOwners.delete(id);
          }
          return { handle, command, cwd: effectiveCwd, ok: true };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    bash_logs: tool({
      description:
        "Read accumulated logs from a `bash_background` process. Pass `since_offset` from the previous response's `next_offset` to tail incrementally. `dropped` reports bytes evicted by the ring buffer.",
      inputSchema: z.object({
        handle: z.number().int(),
        since_offset: z.number().int().optional(),
      }),
      execute: async ({ handle, since_offset }) => {
        try {
          if (backgroundOwners.get(handle) !== ctx.getSessionId())
            return { error: "Background process belongs to another session" };
          const r = await native.shellBgLogs(handle, since_offset);
          return { ...r, bytes: redactSensitive(r.bytes) };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    bash_list: tool({
      description:
        "List running and exited background processes owned by this chat session. **Always call this BEFORE spawning a new long-running process** (especially dev servers like `pnpm dev`, `next dev`, `vite`) to avoid duplicates. If a matching process is already running, reuse it (call `open_preview` again instead of respawning). Auto-executes.",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const list = await native.shellBgList();
          return {
            processes: list.filter(
              (process) =>
                backgroundOwners.get(process.handle) === ctx.getSessionId(),
            ),
          };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),

    bash_kill: tool({
      description:
        "Terminate a `bash_background` process by handle. Idempotent - kills nothing if the handle is unknown or already exited.",
      inputSchema: z.object({ handle: z.number().int() }),
      execute: async ({ handle }) => {
        try {
          if (backgroundOwners.get(handle) !== ctx.getSessionId())
            return { error: "Background process belongs to another session" };
          await native.shellBgKill(handle);
          return { handle, ok: true };
        } catch (e) {
          return { error: String(e) };
        }
      },
    }),
  } as const;
}
