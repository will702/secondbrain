"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import ControlCenterPopover from "./ControlCenterPopover";
import {
  BrainIcon,
  CalendarIcon,
  InboxIcon,
  PlusIcon,
  SearchIcon,
  SlidersIcon,
  SparklesIcon,
} from "./Icons";
import QuickCaptureModal from "./QuickCaptureModal";

const NAV = [
  { href: "/", label: "Home", icon: SparklesIcon },
  { href: "/inbox", label: "Inbox", icon: InboxIcon },
  { href: "/calendar", label: "Calendar", icon: CalendarIcon },
  { href: "/brain", label: "Brain", icon: BrainIcon },
  { href: "/ask", label: "Ask", icon: SearchIcon },
  { href: "/control", label: "Control", icon: SlidersIcon },
];

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [captureOpen, setCaptureOpen] = useState(false);
  const [showAiBanner, setShowAiBanner] = useState(false);

  // Surface AI setup only when the guided installer exists and hasn't run.
  useEffect(() => {
    let cancelled = false;
    api
      .get<{ available: boolean; phase: string; server_online: boolean }>("/ai/status")
      .then((s) => {
        if (cancelled) return;
        setShowAiBanner(s.available && !s.server_online && s.phase !== "installing");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const logout = async () => {
    try {
      await api.post("/auth/logout");
    } finally {
      router.push("/login");
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#fcfbf9] text-stone-900 selection:bg-amber-100 selection:text-amber-950">
      <a
        href="#main-content"
        className="fixed left-4 top-3 z-50 -translate-y-20 rounded-lg bg-stone-900 px-3 py-2 text-xs font-medium text-white focus:translate-y-0"
      >
        Skip to content
      </a>
      <header className="liquid-glass sticky top-0 z-30 border-b border-stone-200/80">
        <div className="mx-auto flex h-15 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-5">
            <Link
              href="/"
              className="pressable flex items-center gap-2.5 rounded-xl"
              aria-label="Second Brain home"
            >
              <span className="logo-mark flex h-8 w-8 items-center justify-center rounded-xl bg-stone-900 text-xs font-bold text-amber-400">
                SB
              </span>
              <span className="hidden sm:block">
                <span className="block text-sm font-semibold leading-tight text-stone-900">
                  Second Brain
                </span>
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#78716c]">
                  Personal OS
                </span>
              </span>
            </Link>
            <nav className="hidden items-center gap-1 md:flex" aria-label="Primary navigation">
              {NAV.map((item) => {
                const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={`pressable flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
                      active
                        ? "bg-stone-900 text-white"
                        : "text-[#57534e] hover:bg-stone-200/60 hover:text-stone-900"
                    }`}
                  >
                    <Icon size={14} className={active ? "text-amber-400" : "opacity-80"} />
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ControlCenterPopover />
            <button
              type="button"
              onClick={() => setCaptureOpen(true)}
              className="pressable flex min-h-8 items-center gap-1.5 rounded-full bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
            >
              <PlusIcon size={14} className="text-amber-400" />
              <span className="hidden sm:inline">Quick capture</span>
              <span className="sm:hidden">Capture</span>
            </button>
            <button
              type="button"
              onClick={logout}
              className="pressable rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#57534e] hover:bg-stone-200/60 hover:text-stone-900"
            >
              Sign out
            </button>
          </div>
        </div>
        <nav
          className="flex items-center justify-around border-t border-stone-200/60 bg-stone-50/80 px-2 py-1.5 md:hidden"
          aria-label="Mobile navigation"
        >
          {NAV.map((item) => {
            const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`pressable flex min-h-11 min-w-12 flex-col items-center justify-center gap-0.5 rounded-lg px-2 py-1 text-[11px] font-medium ${
                  active ? "text-stone-900 font-semibold" : "text-[#57534e]"
                }`}
              >
                <Icon size={16} className={active ? "text-amber-600" : "opacity-75"} />
                {item.label}
              </Link>
            );
          })}
        </nav>
      </header>
      {showAiBanner && pathname !== "/setup" && (
        <div className="border-b border-amber-200/70 bg-amber-50/90">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-2 sm:px-6">
            <p className="text-xs text-amber-950">
              AI features (document understanding, Ask) need a one-time local download.
            </p>
            <Link
              href="/setup"
              className="pressable shrink-0 rounded-full bg-stone-900 px-3 py-1 text-xs font-medium text-white hover:bg-stone-800"
            >
              Enable AI
            </Link>
          </div>
        </div>
      )}
      <main id="main-content" className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {children}
      </main>
      <footer className="border-t border-stone-200/60 py-5 text-center text-xs text-[#57534e]">
        Second Brain · Your sources, connected
      </footer>
      <QuickCaptureModal
        isOpen={captureOpen}
        onClose={() => setCaptureOpen(false)}
        onSuccess={() => window.location.reload()}
      />
    </div>
  );
}
