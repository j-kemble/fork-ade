// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
import { presentableDiff } from "@codemirror/merge";
import { Text } from "@codemirror/state";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  ArrowDown01Icon,
  Cancel01Icon,
  FileEditIcon,
  FilePlusIcon,
  FolderAddIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { usePlanStore, type QueuedEdit } from "@/modules/ai/store/planStore";

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i >= 0 ? p.slice(i + 1) : p;
}

function changedLines(original: string, proposed: string) {
  const lines: { id: string; kind: "add" | "del"; text: string }[] = [];
  const before = Text.of(original.split("\n"));
  const after = Text.of(proposed.split("\n"));
  const seen = new Set<string>();
  for (const change of presentableDiff(original, proposed)) {
    for (const { kind, from, to, doc } of [
      { kind: "del" as const, from: change.fromA, to: change.toA, doc: before },
      { kind: "add" as const, from: change.fromB, to: change.toB, doc: after },
    ]) {
      if (from === to) continue;
      const last = doc.lineAt(to - 1).number;
      for (let number = doc.lineAt(from).number; number <= last; number++) {
        const id = `${kind}:${number}`;
        if (seen.has(id)) continue;
        seen.add(id);
        lines.push({ id, kind, text: doc.line(number).text });
      }
    }
  }
  return lines;
}

async function applyPlan(): Promise<void> {
  try {
    const results = await usePlanStore.getState().applyAll();
    const failed = results.filter((result) => !result.ok).length;
    if (failed)
      toast.error(
        `Could not apply ${failed} of ${results.length} planned changes.`,
      );
  } catch (error) {
    toast.error(`Could not apply the plan: ${String(error)}`);
  }
}

export function PlanDiffReview() {
  const queue = usePlanStore((s) => s.queue);
  const removeOne = usePlanStore((s) => s.removeOne);
  const clear = usePlanStore((s) => s.clear);
  const busy = usePlanStore((s) => s.applying);

  if (queue.length === 0) return null;

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-background/85 backdrop-blur-xl">
      <div className="flex items-center justify-between border-b border-border/40 px-3 py-2">
        <div className="flex flex-col">
          <span className="text-[13px] font-semibold tracking-tight">
            Plan review
          </span>
          <span className="text-[10.5px] text-muted-foreground">
            {queue.length} pending change{queue.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 text-[11px] hover:bg-destructive/10 hover:text-destructive"
            onClick={() => clear()}
            disabled={busy}
          >
            <HugeiconsIcon icon={Cancel01Icon} size={12} strokeWidth={2} />
            Discard all
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 text-[11px]"
            onClick={() => void applyPlan()}
            disabled={busy}
          >
            <HugeiconsIcon icon={Tick02Icon} size={12} strokeWidth={2} />
            Apply {queue.length}
          </Button>
        </div>
      </div>
      <ul className="flex flex-1 flex-col gap-1.5 overflow-auto p-3">
        {queue.map((q) => (
          <PlanRow
            key={q.id}
            item={q}
            busy={busy}
            onReject={() => removeOne(q.id)}
          />
        ))}
      </ul>
    </div>
  );
}

function PlanRow({
  item,
  busy,
  onReject,
}: {
  item: QueuedEdit;
  busy: boolean;
  onReject: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isDir = item.kind === "create_directory";
  const isNew = item.isNewFile && !isDir;
  const lines = useMemo(
    () =>
      isDir ? [] : changedLines(item.originalContent, item.proposedContent),
    [isDir, item.originalContent, item.proposedContent],
  );
  const added = lines.filter((line) => line.kind === "add").length;
  const removed = lines.length - added;
  const Icon = isDir ? FolderAddIcon : isNew ? FilePlusIcon : FileEditIcon;

  return (
    <li className="group/row overflow-hidden rounded-md border border-border/50 bg-card">
      <div className="flex items-start gap-2 px-2.5 py-1.5">
        <button
          type="button"
          onClick={() => !isDir && setOpen((v) => !v)}
          disabled={isDir}
          className={cn(
            "mt-0.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
            isDir && "invisible",
          )}
          aria-label="Toggle diff"
        >
          <HugeiconsIcon icon={ArrowDown01Icon} size={11} strokeWidth={1.75} />
        </button>
        <HugeiconsIcon
          icon={Icon}
          size={13}
          strokeWidth={1.75}
          className="mt-0.5 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5 font-mono text-[11.5px]">
            <span className="truncate text-foreground">
              {basename(item.path)}
            </span>
            {isNew ? (
              <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                new
              </span>
            ) : null}
          </div>
          <div className="truncate font-mono text-[10px] text-muted-foreground">
            {item.path}
          </div>
          {!isDir ? (
            <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">
                +{added}
              </span>
              <span className="text-destructive">−{removed}</span>
              <span className="text-muted-foreground">
                {item.kind === "multi_edit" ? "multi-edit" : item.kind}
              </span>
            </div>
          ) : (
            <div className="mt-0.5 text-[10px] text-muted-foreground">
              Create directory
            </div>
          )}
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-5 shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100"
          onClick={onReject}
          disabled={busy}
          aria-label="Reject"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={1.75} />
        </Button>
      </div>
      {item.composeError || item.applyError ? (
        <p role="alert" className="px-2.5 pb-2 text-[11px] text-destructive">
          {item.composeError ?? item.applyError}
        </p>
      ) : null}
      {open && !isDir ? (
        <div className="border-t border-border/40 bg-muted/20 px-2.5 py-2">
          <UnifiedDiffPreview lines={lines} />
        </div>
      ) : null}
    </li>
  );
}

function UnifiedDiffPreview({
  lines,
}: {
  lines: ReturnType<typeof changedLines>;
}) {
  if (lines.length === 0) {
    return (
      <div className="text-[11px] italic text-muted-foreground">
        no line-level changes
      </div>
    );
  }

  const MAX = 80;
  const shown = lines.slice(0, MAX);
  const rest = lines.length - shown.length;

  return (
    <div className="overflow-hidden rounded border border-border/40 font-mono text-[11px] leading-relaxed">
      <div className="max-h-72 overflow-auto">
        {shown.map((l) => (
          <div
            key={l.id}
            className={cn(
              "flex whitespace-pre",
              l.kind === "add"
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive",
            )}
          >
            <span className="w-4 shrink-0 select-none px-1 text-center opacity-70">
              {l.kind === "add" ? "+" : "-"}
            </span>
            <span className="min-w-0 flex-1 overflow-x-auto pr-2">
              {l.text || " "}
            </span>
          </div>
        ))}
        {rest > 0 ? (
          <div className="px-2 py-1 text-[10px] italic text-muted-foreground">
            … {rest} more changes
          </div>
        ) : null}
      </div>
    </div>
  );
}
