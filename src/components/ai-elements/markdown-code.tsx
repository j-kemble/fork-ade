// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
"use client";

import { isValidElement, type ReactNode } from "react";

import { ChatCodeBlock } from "@/components/ai-elements/chat-code";

export function markdownCodeText(children?: ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map((child) => markdownCodeText(child)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(children)) {
    return markdownCodeText(children.props.children);
  }
  return "";
}

type CodeProps = { className?: string; children?: ReactNode };

export function MarkdownPre({ children }: { children?: ReactNode }) {
  if (isValidElement<CodeProps>(children)) {
    return renderCodeBlock(children.props);
  }
  return <pre>{children}</pre>;
}

function renderCodeBlock({ className, children }: CodeProps) {
  const lang = className?.match(/language-([^\s]+)/)?.[1] ?? null;
  return <ChatCodeBlock code={markdownCodeText(children).replace(/\n$/, "")} lang={lang} />;
}

export function MarkdownCode({ className, children }: CodeProps) {
  if (className?.includes("language-") || markdownCodeText(children).endsWith("\n")) {
    return renderCodeBlock({ className, children });
  }
  return (
    <code className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
      {children}
    </code>
  );
}
