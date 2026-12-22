import { cn } from "@/lib/utils";

export function AppLogo({
  className,
  size,
  alt = "",
}: {
  className?: string;
  size?: number;
  alt?: string;
}) {
  const style = size ? { width: size, height: size } : undefined;
  return (
    <>
      <img
        src="/logo-light.png"
        alt={alt}
        draggable={false}
        style={style}
        className={cn(className, "dark:hidden")}
      />
      <img
        src="/logo-dark.png"
        alt={alt}
        draggable={false}
        style={style}
        className={cn(className, "hidden dark:block")}
      />
    </>
  );
}
