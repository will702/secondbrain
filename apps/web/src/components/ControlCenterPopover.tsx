"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, QuickCommandOut, SystemStatusOut } from "@/lib/api";
import {
  ActivityIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  CpuIcon,
  PlayIcon,
  RefreshIcon,
  SlidersIcon,
  SparklesIcon,
  SquareIcon,
  TerminalIcon,
} from "./Icons";

export default function ControlCenterPopover() {
  const [open, setOpen] = useState(false);
  const [instant, setInstant] = useState(false);
  const [status, setStatus] = useState<SystemStatusOut | null>(null);
  const [transitioning, setTransitioning] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [cmdText, setCmdText] = useState("");
  const [cmdBusy, setCmdBusy] = useState(false);
  const [cmdError, setCmdError] = useState<string | null>(null);
  const [createdProposal, setCreatedProposal] = useState<QuickCommandOut | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cmdInputRef = useRef<HTMLInputElement | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const next = await api.get<SystemStatusOut>("/system/status");
      setStatus(next);
    } catch {
      // Unauthenticated or offline — keep silent in header
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(fetchStatus, 0);
    const interval = setInterval(fetchStatus, open ? 4000 : 15000);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [fetchStatus, open]);

  // Keyboard shortcut: ⌘. (or Ctrl+.) toggles Control Center with 0ms animation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ".") {
        e.preventDefault();
        setInstant(true);
        setOpen((prev) => !prev);
      } else if (e.key === "Escape" && open) {
        setInstant(true);
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  // Close when clicking outside
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setInstant(false);
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const toggleFromPointer = () => {
    setInstant(false);
    setOpen((prev) => !prev);
  };

  const triggerCrossfade = async (fn: () => Promise<void>) => {
    setTransitioning(true);
    try {
      await fn();
    } finally {
      setTimeout(() => setTransitioning(false), 160);
    }
  };

  const handleToggleAi = async () => {
    if (!status) return;
    setAiBusy(true);
    setCmdError(null);
    await triggerCrossfade(async () => {
      try {
        if (status.ai.server_online) {
          await api.post("/ai/stop");
        } else {
          await api.post("/ai/start");
        }
        await fetchStatus();
      } catch (err) {
        setCmdError(err instanceof ApiError ? err.message : "AI engine control failed");
      } finally {
        setAiBusy(false);
      }
    });
  };

  const handleQuickCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cmdText.trim() || cmdBusy) return;
    setCmdBusy(true);
    setCmdError(null);
    await triggerCrossfade(async () => {
      try {
        const res = await api.post<QuickCommandOut>("/quick-command", { text: cmdText.trim() });
        setCreatedProposal(res);
        setCmdText("");
        await fetchStatus();
      } catch (err) {
        setCmdError(err instanceof ApiError ? err.message : "Could not parse command");
      } finally {
        setCmdBusy(false);
      }
    });
  };

  const handleApproveQuickProposal = async () => {
    if (!createdProposal) return;
    setCmdBusy(true);
    await triggerCrossfade(async () => {
      try {
        await api.post(`/proposals/${createdProposal.proposal_id}/decide`, {
          decision: "approve",
        });
        setCreatedProposal(null);
        await fetchStatus();
      } catch (err) {
        setCmdError(err instanceof ApiError ? err.message : "Could not approve proposal");
      } finally {
        setCmdBusy(false);
      }
    });
  };

  const aiOnline = status?.ai?.server_online ?? false;
  const loadPct = status?.load?.today?.booked_pct ?? 0;
  const loadLevel = status?.load?.today?.level ?? "light";
  const pendingCount = status?.pending_proposals ?? 0;
  const runningJobs = (status?.jobs?.running ?? 0) + (status?.jobs?.pending ?? 0);
  const isGoGateway = status?.engine === "go-gateway";

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={toggleFromPointer}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Open Control Center (Command + Period)"
        className={`pressable flex min-h-8 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${
          open
            ? "border-stone-900 bg-stone-900 text-white"
            : "border-stone-200/90 bg-white/90 text-stone-700 hover:border-stone-300 hover:bg-stone-100/80"
        }`}
      >
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            aiOnline ? "bg-emerald-500" : "bg-amber-500"
          }`}
          aria-hidden="true"
        />
        <SlidersIcon size={13} className={open ? "text-amber-400" : "text-stone-600"} />
        <span className="hidden lg:inline tabular-nums">
          {status ? `${loadPct}% Load` : "Control"}
        </span>
        {pendingCount > 0 && (
          <span
            className={`rounded-full px-1.5 py-0.2 text-[10px] font-semibold tabular-nums ${
              open ? "bg-amber-400 text-stone-950" : "bg-amber-100 text-amber-900"
            }`}
          >
            {pendingCount}
          </span>
        )}
        <kbd
          className={`hidden sm:inline-block rounded px-1 py-0.5 font-mono text-[10px] ${
            open ? "bg-stone-800 text-stone-300" : "bg-stone-100 text-stone-600"
          }`}
        >
          ⌘.
        </kbd>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Second Brain Control Center"
          data-instant={instant ? "true" : "false"}
          style={{ "--transform-origin": "top right" } as React.CSSProperties}
          className="popover-surface liquid-glass absolute right-0 top-full z-50 mt-2 w-[22rem] sm:w-[25rem] rounded-2xl border border-stone-200/90 p-3.5 shadow-xl shadow-stone-900/10"
        >
          {/* Header Strip */}
          <div className="flex items-center justify-between pb-2.5 border-b border-stone-200/70">
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-stone-900 text-amber-400">
                <SlidersIcon size={13} />
              </span>
              <div>
                <h2 className="text-xs font-semibold text-stone-900 leading-none">
                  Control Center
                </h2>
                <p className="text-[11px] text-[#57534e] mt-0.5">
                  {isGoGateway ? "Go Gateway · Sub-5ms telemetry" : "System & Intelligence HUD"}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => triggerCrossfade(fetchStatus)}
                aria-label="Refresh system status"
                className="pressable flex h-7 w-7 items-center justify-center rounded-lg border border-stone-200/80 bg-white/80 text-stone-600 hover:text-stone-900"
              >
                <RefreshIcon size={13} />
              </button>
              <Link
                href="/control"
                onClick={() => setOpen(false)}
                className="pressable flex items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-stone-800"
              >
                Full View
                <ChevronRightIcon size={12} />
              </Link>
            </div>
          </div>

          {/* Bento Modules */}
          <div
            data-transitioning={transitioning ? "true" : "false"}
            className="state-crossfade mt-3 space-y-2.5"
          >
            <div className="grid grid-cols-2 gap-2.5">
              {/* Tile 1: Local AI & Runtime */}
              <div className="rounded-xl border border-stone-200/80 bg-white/90 p-3 flex flex-col justify-between gap-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                        aiOnline
                          ? "bg-emerald-50 text-emerald-700"
                          : "bg-amber-50 text-amber-700"
                      }`}
                    >
                      <CpuIcon size={15} />
                    </span>
                    <div>
                      <p className="text-xs font-semibold text-stone-900">Local AI</p>
                      <p className="text-[11px] font-medium text-[#57534e]">
                        {aiOnline ? "Online · :8080" : "Offline"}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-stone-100">
                  <span className="text-[11px] text-[#78716c] tabular-nums">
                    {runningJobs > 0 ? `${runningJobs} job(s) active` : "Queue idle"}
                  </span>
                  {status?.ai?.available ? (
                    <button
                      type="button"
                      disabled={aiBusy}
                      onClick={handleToggleAi}
                      className="pressable inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-medium text-stone-800 hover:bg-stone-100 disabled:opacity-50"
                    >
                      {aiOnline ? <SquareIcon size={10} /> : <PlayIcon size={10} />}
                      {aiOnline ? "Stop" : "Start"}
                    </button>
                  ) : (
                    <Link
                      href="/setup"
                      onClick={() => setOpen(false)}
                      className="pressable inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-medium text-stone-800 hover:bg-stone-100"
                    >
                      Setup
                    </Link>
                  )}
                </div>
              </div>

              {/* Tile 2: Cognitive Load Gauge */}
              <div className="rounded-xl border border-stone-200/80 bg-white/90 p-3 flex flex-col justify-between gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <ActivityIcon size={14} className="text-stone-700" />
                    <span className="text-xs font-semibold text-stone-900">Capacity</span>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${
                      loadLevel === "heavy"
                        ? "bg-amber-100 text-amber-900"
                        : loadLevel === "normal"
                        ? "bg-stone-200 text-stone-800"
                        : "bg-emerald-100 text-emerald-900"
                    }`}
                  >
                    {loadLevel}
                  </span>
                </div>

                <div>
                  <div className="flex items-baseline justify-between text-[11px]">
                    <span className="font-semibold text-stone-900 tabular-nums">
                      {loadPct}% booked
                    </span>
                    <span className="text-[#57534e] tabular-nums">
                      {Math.round((status?.load?.today?.free_minutes ?? 780) / 60)}h free
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Today's booked capacity"
                    aria-valuenow={loadPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-stone-100"
                  >
                    <div
                      className={`h-full rounded-full transition-[width] duration-200 ${
                        loadLevel === "heavy"
                          ? "bg-amber-600"
                          : loadLevel === "normal"
                          ? "bg-stone-800"
                          : "bg-emerald-600"
                      }`}
                      style={{ width: `${Math.max(4, loadPct)}%` }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Tile 3: Quick Command Bar */}
            <div className="rounded-xl border border-stone-200/80 bg-white/90 p-3 space-y-2">
              <form onSubmit={handleQuickCommand} className="space-y-2">
                <label
                  htmlFor="hud-quick-command"
                  className="flex items-center justify-between text-[11px] font-semibold text-stone-800"
                >
                  <span className="flex items-center gap-1.5">
                    <TerminalIcon size={13} className="text-amber-600" />
                    Quick Command
                  </span>
                  <span className="font-normal text-[#78716c]">Propose task, meeting, or reminder</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id="hud-quick-command"
                    ref={cmdInputRef}
                    type="text"
                    value={cmdText}
                    onChange={(e) => setCmdText(e.target.value)}
                    placeholder="e.g., remind me tomorrow 9am to review slides"
                    className="min-w-0 flex-1 rounded-lg border border-stone-200 bg-[#fcfbf9] px-2.5 py-1.5 text-xs text-stone-900 placeholder:text-[#78716c] focus:border-amber-600 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={cmdBusy || !cmdText.trim()}
                    className="pressable shrink-0 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-40"
                  >
                    {cmdBusy ? "…" : "Stage"}
                  </button>
                </div>
              </form>

              {cmdError && (
                <p className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700">
                  {cmdError}
                </p>
              )}

              {createdProposal && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-semibold text-stone-900 truncate">
                      Staged: {createdProposal.action_type.replace(/_/g, " ")}
                    </p>
                    <p className="text-[11px] text-[#57534e] truncate">
                      {String(
                        createdProposal.payload.title ??
                          createdProposal.payload.subject ??
                          "Pending approval"
                      )}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={cmdBusy}
                      onClick={handleApproveQuickProposal}
                      className="pressable rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-stone-800"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => setCreatedProposal(null)}
                      className="pressable rounded-lg px-2 py-1 text-[11px] font-medium text-[#57534e] hover:bg-amber-100"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Footer Status & Navigation */}
            <div className="flex items-center justify-between rounded-xl bg-stone-100/80 px-3 py-2 text-[11px]">
              <div className="flex items-center gap-2 text-[#57534e]">
                {pendingCount > 0 ? (
                  <span className="font-medium text-stone-900">
                    {pendingCount} proposal{pendingCount === 1 ? "" : "s"} awaiting decision
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-emerald-800">
                    <CheckCircleIcon size={13} className="text-emerald-600" />
                    All proposals clear
                  </span>
                )}
              </div>
              <Link
                href="/control"
                onClick={() => setOpen(false)}
                className="pressable font-semibold text-stone-900 hover:underline flex items-center gap-1"
              >
                All controls
                <SparklesIcon size={11} className="text-amber-600" />
              </Link>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
