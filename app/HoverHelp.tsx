"use client";

import { useEffect, useState } from "react";

// Čitateľná nápoveda po podržaní myši nad tlačidlom (namiesto drobného
// systémového „title"). Berie text z atribútu data-tip alebo title.
export default function HoverHelp() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let current: HTMLElement | null = null;

    const find = (el: EventTarget | null): HTMLElement | null => {
      let n = el as HTMLElement | null;
      while (n && n !== document.body) {
        if (n.getAttribute?.("data-tip") || n.getAttribute?.("title")) return n;
        n = n.parentElement;
      }
      return null;
    };

    const over = (e: MouseEvent) => {
      const el = find(e.target);
      if (el === current) return;
      current = el;
      if (timer) clearTimeout(timer);
      setTip(null);
      if (!el) return;
      // systémový title by sa zobrazil tiež → presunieme ho do data-tip
      const t = el.getAttribute("title");
      if (t) {
        el.setAttribute("data-tip", t);
        el.removeAttribute("title");
      }
      const text = el.getAttribute("data-tip") || "";
      if (!text.trim()) return;
      timer = setTimeout(() => {
        const r = el.getBoundingClientRect();
        setTip({ text, x: r.left + r.width / 2, y: r.bottom + 8 });
      }, 350);
    };
    const hide = () => {
      if (timer) clearTimeout(timer);
      current = null;
      setTip(null);
    };
    document.addEventListener("mouseover", over);
    document.addEventListener("mousedown", hide);
    window.addEventListener("scroll", hide, true);
    return () => {
      document.removeEventListener("mouseover", over);
      document.removeEventListener("mousedown", hide);
      window.removeEventListener("scroll", hide, true);
    };
  }, []);

  if (!tip) return null;
  const w = 340;
  const left = Math.max(8, Math.min(tip.x - w / 2, window.innerWidth - w - 8));
  const below = tip.y + 120 < window.innerHeight;
  return (
    <div
      role="tooltip"
      style={{
        position: "fixed",
        left,
        top: below ? tip.y : undefined,
        bottom: below ? undefined : window.innerHeight - tip.y + 40,
        width: w,
        zIndex: 100000,
        background: "#1f2933",
        color: "#fff",
        fontSize: 15,
        lineHeight: 1.45,
        padding: "10px 14px",
        borderRadius: 10,
        boxShadow: "0 6px 24px rgba(0,0,0,.25)",
        pointerEvents: "none",
        whiteSpace: "pre-line",
      }}
    >
      {tip.text}
    </div>
  );
}
