import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

type VirtualizedListProps<T> = {
  items: readonly T[];
  getItemKey: (item: T) => string;
  estimateSize: number | ((index: number) => number);
  renderItem: (item: T, index: number) => React.ReactNode;
  className?: string;
  overscan?: number;
};

export function VirtualizedList<T>({
  items,
  getItemKey,
  estimateSize,
  renderItem,
  className,
  overscan = 8,
}: VirtualizedListProps<T>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pendingFocusIndex, setPendingFocusIndex] = useState<number | null>(
    null,
  );
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize:
      typeof estimateSize === "number" ? () => estimateSize : estimateSize,
    getItemKey: (index) => {
      const item = items[index];
      return item ? getItemKey(item) : index;
    },
    measureElement: (element) => element.getBoundingClientRect().height,
    overscan,
  });
  const virtualItems = virtualizer.getVirtualItems();

  useEffect(() => {
    if (pendingFocusIndex == null) return;
    if (!virtualItems.some((item) => item.index === pendingFocusIndex)) {
      return;
    }
    const row = scrollRef.current?.querySelector<HTMLElement>(
      `[data-index="${pendingFocusIndex}"]`,
    );
    const focusTarget = row?.matches("[tabindex]")
      ? row
      : row?.querySelector<HTMLElement>("[tabindex]");
    if (!focusTarget) return;
    focusTarget.focus();
    setPendingFocusIndex(null);
  }, [pendingFocusIndex, virtualItems]);

  const handleKeyDownCapture = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (items.length === 0) return;

    let nextIndex: number;
    if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const currentRow = (event.target as HTMLElement).closest<HTMLElement>(
        "[data-index]",
      );
      const currentIndex = currentRow
        ? Number(currentRow.dataset.index)
        : event.key === "ArrowDown"
          ? -1
          : items.length;
      const direction = event.key === "ArrowDown" ? 1 : -1;
      nextIndex = (currentIndex + direction + items.length) % items.length;
    } else {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    virtualizer.scrollToIndex(nextIndex, { align: "auto" });
    setPendingFocusIndex(nextIndex);
  };

  return (
    <div
      ref={scrollRef}
      className={cn("min-h-0 overflow-y-auto", className)}
      onKeyDownCapture={handleKeyDownCapture}
    >
      <div
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualItems.map((virtualItem) => {
          const item = items[virtualItem.index];
          if (!item) return null;
          return (
            <div
              key={virtualItem.key}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${virtualItem.start}px)` }}
            >
              {renderItem(item, virtualItem.index)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
