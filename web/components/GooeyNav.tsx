"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";

export interface GooeyNavItem {
  label: string;
  href: string;
}

export interface GooeyNavProps {
  items: GooeyNavItem[];
  initialActiveIndex?: number;
  activeIndex?: number;
  theme?: "dark" | "light";
  size?: "sm" | "md" | "lg";
  frame?: boolean;
  particleCount?: number;
  spread?: number;
  animationTime?: number;
  timeVariance?: number;
  gooeyness?: number;
  wobble?: number;
  hoverEffect?: boolean;
  className?: string;
  onChange?: (index: number, item: GooeyNavItem) => void;
}

interface BurstParticle {
  id: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  size: number;
  duration: number;
  delay: number;
  color: string;
  scaleEnd: number;
}

const ARCTIC_PARTICLE_COLORS_LIGHT = ["#354B40", "#526F70", "#A3B9A5", "#6E9181"];
const ARCTIC_PARTICLE_COLORS_DARK = ["#DCEAF0", "#A3B9A5", "#F4F7F2", "#78A39B"];

export default function GooeyNav({
  items,
  initialActiveIndex = 0,
  activeIndex: controlledIndex,
  theme = "light",
  size = "md",
  frame = true,
  particleCount = 15,
  spread = 56,
  animationTime = 600,
  timeVariance = 300,
  gooeyness = 0.5,
  wobble = 0.5,
  hoverEffect = true,
  className = "",
  onChange,
}: GooeyNavProps) {
  const rawId = useId().replace(/:/g, "");
  const filterId = `gooey-filter-${rawId}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLElement | null)[]>([]);
  const burstSeq = useRef(0);

  const [internalIndex, setInternalIndex] = useState(initialActiveIndex);
  const currentIndex = controlledIndex !== undefined ? controlledIndex : internalIndex;

  const [pillRect, setPillRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [wobbling, setWobbling] = useState(false);
  const [particles, setParticles] = useState<BurstParticle[]>([]);

  const updatePill = (idx: number) => {
    const container = containerRef.current;
    const el = itemRefs.current[idx];
    if (!container || !el) return;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    setPillRect({
      left: eRect.left - cRect.left,
      top: eRect.top - cRect.top,
      width: eRect.width,
      height: eRect.height,
    });
  };

  useEffect(() => {
    updatePill(currentIndex);
    document.fonts?.ready?.then(() => updatePill(currentIndex));
    const onResize = () => updatePill(currentIndex);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [currentIndex, items.length]);

  const spawnBurst = (_idx: number) => {
    // Kept as a no-op to avoid SVG feGaussianBlur + particle bursts on navigation
  };

  const handleSelect = (idx: number, item: GooeyNavItem) => {
    if (controlledIndex === undefined) setInternalIndex(idx);
    updatePill(idx);
    spawnBurst(idx);
    onChange?.(idx, item);

    if (item.href.startsWith("#") || item.href.startsWith("/#")) {
      const hashId = item.href.split("#")[1];
      const target = document.getElementById(hashId);
      if (target) {
        target.scrollIntoView({ behavior: "smooth" });
      }
    }
  };

  const padCls = size === "sm" ? "px-3 py-1 text-xs" : size === "lg" ? "px-5 py-2 text-base" : "px-3.5 py-1.5 text-sm";
  const frameCls = frame
    ? theme === "dark"
      ? "rounded-xl border border-sage/35 bg-forest p-1 shadow-sm"
      : "rounded-xl border border-line bg-secondary-bg/80 p-1 shadow-xs"
    : "p-0.5";

  const blurDeviation = Math.max(2, Math.min(12, 3 + gooeyness * 8));
  const activePillBg = theme === "dark" ? "#F4F7F2" : "#354B40";
  const activeTextColor = theme === "dark" ? "text-forest font-semibold" : "text-paper font-semibold";
  const idleTextColor = theme === "dark" ? "text-paper/80 hover:text-paper" : "text-soft hover:text-ink";
  const hoverPlateCls = hoverEffect
    ? theme === "dark"
      ? "hover:bg-paper/10"
      : "hover:bg-sheet/70"
    : "";

  return (
    <div ref={containerRef} className={`relative inline-flex items-center ${frameCls} ${className}`}>
      {/* Active pill layer (clean CSS positioning without SVG gooey blur filter) */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-visible"
      >
        {pillRect && (
          <span
            style={{
              left: `${pillRect.left}px`,
              top: `${pillRect.top}px`,
              width: `${pillRect.width}px`,
              height: `${pillRect.height}px`,
              backgroundColor: activePillBg,
              transition:
                "left 220ms cubic-bezier(0.22, 1, 0.36, 1), top 220ms cubic-bezier(0.22, 1, 0.36, 1), width 220ms cubic-bezier(0.22, 1, 0.36, 1), height 220ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
            className="absolute rounded-lg"
          />
        )}
      </div>

      {/* Interactive Links */}
      <ul className="relative z-10 flex items-center gap-0.5">
        {items.map((item, idx) => {
          const active = idx === currentIndex;
          const isHashOnly = item.href.startsWith("#");
          const sharedClass = `relative block rounded-lg whitespace-nowrap transition-colors duration-200 ${padCls} ${
            active ? activeTextColor : `${idleTextColor} ${hoverPlateCls}`
          }`;

          return (
            <li key={`${item.label}-${item.href}`}>
              {isHashOnly ? (
                <a
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  onClick={(e) => {
                    e.preventDefault();
                    handleSelect(idx, item);
                  }}
                  className={sharedClass}
                >
                  {item.label}
                </a>
              ) : (
                <Link
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  onClick={() => handleSelect(idx, item)}
                  className={sharedClass}
                >
                  {item.label}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
