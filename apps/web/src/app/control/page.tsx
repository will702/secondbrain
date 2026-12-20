"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import AppShell from "@/components/AppShell";
import {
  ActivityItemOut,
  api,
  ApiError,
  AppleReminderOut,
  GoalOut,
  GoalReviewOut,
  ProposalOut,
  QuickCommandOut,
  SystemStatusOut,
} from "@/lib/api";
import { useUser } from "@/lib/useUser";
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  CpuIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ShieldCheckIcon,
  SlidersIcon,
  SparklesIcon,
  SquareIcon,
  TargetIcon,
  TerminalIcon,
} from "@/components/Icons";

const INDIVIDUAL_ONLY_ACTIONS = new Set([
  "create_meeting",
  "create_email_draft",
  "run_shortcut",
  "run_app_cli",
]);

const QUICK_EXAMPLES = [
  "Remind me tomorrow 9am to review lecture slides",
  "Meet Sam tomorrow 3pm for 45m",
  "Create task Finish systems architecture memo",
];

interface PmaxPendingRow {
  id: string;
  plan: string;
  action?: string;
  source?: string;
  target?: string;
  reason?: string;
}

function extractPmaxRows(raw: Record<string, unknown> | null): PmaxPendingRow[] {
  if (!raw) return [];
  const rows: PmaxPendingRow[] = [];
  if (Array.isArray(raw.rows)) {
    for (const r of raw.rows) {
      if (r && typeof r === "object") {
        const obj = r as Record<string, unknown>;
        if (typeof obj.id === "string" && typeof obj.plan === "string") {
          rows.push({
            id: obj.id,
            plan: obj.plan,
            action: typeof obj.action === "string" ? obj.action : undefined,
            source: typeof obj.source === "string" ? obj.source : undefined,
            target: typeof obj.target === "string" ? obj.target : undefined,
            reason: typeof obj.reason === "string" ? obj.reason : undefined,
          });
        }
      }
    }
  } else if (Array.isArray(raw.plans)) {
    for (const p of raw.plans) {
      if (p && typeof p === "object") {
        const planObj = p as Record<string, unknown>;
        const planName = typeof planObj.plan === "string" ? planObj.plan : "";
        if (Array.isArray(planObj.rows)) {
          for (const r of planObj.rows) {
            if (r && typeof r === "object") {
              const obj = r as Record<string, unknown>;
              if (typeof obj.id === "string" && planName) {
                rows.push({
                  id: obj.id,
                  plan: planName,
                  action: typeof obj.action === "string" ? obj.action : undefined,
                  source: typeof obj.source === "string" ? obj.source : undefined,
                  target: typeof obj.target === "string" ? obj.target : undefined,
                  reason: typeof obj.reason === "string" ? obj.reason : undefined,
                });
              }
            }
          }
        }
      }
    }
  }
  return rows;
}

export default function ControlCenterPage() {
  const { user, loading } = useUser();
  const router = useRouter();

  const [status, setStatus] = useState<SystemStatusOut | null>(null);
  const [activity, setActivity] = useState<ActivityItemOut[]>([]);
  const [proposals, setProposals] = useState<ProposalOut[]>([]);
  const [goals, setGoals] = useState<GoalOut[]>([]);
  const [goalReview, setGoalReview] = useState<GoalReviewOut | null>(null);
  const [pmaxRows, setPmaxRows] = useState<PmaxPendingRow[]>([]);
  const [reminders, setReminders] = useState<AppleReminderOut[] | null>(null);

  const [transitioning, setTransitioning] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Quick Command state
  const [commandText, setCommandText] = useState("");
  const [commandBusy, setCommandBusy] = useState(false);

  // New Goal state
  const [showGoalForm, setShowGoalForm] = useState(false);
  const [goalTitle, setGoalTitle] = useState("");
  const [goalWhy, setGoalWhy] = useState("");
  const [goalHorizon, setGoalHorizon] = useState<"week" | "month" | "quarter">("week");
  const [goalTarget, setGoalTarget] = useState("3");
  const [goalUnit, setGoalUnit] = useState("tasks");
  const [goalBusy, setGoalBusy] = useState(false);

  // Flight recorder tab
  const [recorderTab, setRecorderTab] = useState<"activity" | "runs">("activity");
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && !user) router.replace("/login");
  }, [loading, user, router]);

  const loadAll = useCallback(async () => {
    if (!user) return;
    const [stRes, actRes, propRes, goalsRes, revRes] = await Promise.allSettled([
      api.get<SystemStatusOut>("/system/status"),
      api.get<{ items: ActivityItemOut[] }>("/system/activity?limit=25"),
      api.get<ProposalOut[]>("/proposals?status_filter=pending"),
      api.get<{ goals: GoalOut[] }>("/goals"),
      api.get<GoalReviewOut>("/goals/review"),
    ]);

    if (stRes.status === "fulfilled") {
      setStatus(stRes.value);
      if (stRes.value.pmax?.available) {
        api
          .get<Record<string, unknown>>("/pmax/pending")
          .then((raw) => setPmaxRows(extractPmaxRows(raw)))
          .catch(() => setPmaxRows([]));
      } else {
        setPmaxRows([]);
      }
    }
    if (actRes.status === "fulfilled") setActivity(actRes.value.items);
    if (propRes.status === "fulfilled") setProposals(propRes.value);
    if (goalsRes.status === "fulfilled") setGoals(goalsRes.value.goals);
    if (revRes.status === "fulfilled") setGoalReview(revRes.value);
  }, [user]);

  useEffect(() => {
    const initial = setTimeout(loadAll, 0);
    const interval = setInterval(loadAll, 10000);
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [loadAll]);

  const withCrossfade = async (fn: () => Promise<void>) => {
    setTransitioning(true);
    try {
      await fn();
    } finally {
      setTimeout(() => setTransitioning(false), 160);
    }
  };

  const handleToggleAi = async () => {
    if (!status) return;
    setBusyId("ai-toggle");
    setBanner(null);
    await withCrossfade(async () => {
      try {
        if (status.ai.server_online) {
          await api.post("/ai/stop");
          setBanner({ kind: "ok", text: "Local AI server stopped." });
        } else {
          await api.post("/ai/start");
          setBanner({ kind: "ok", text: "Local AI server started on 127.0.0.1:8080." });
        }
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Could not toggle AI server",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleQuickCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commandText.trim() || commandBusy) return;
    setCommandBusy(true);
    setBanner(null);
    await withCrossfade(async () => {
      try {
        const res = await api.post<QuickCommandOut>("/quick-command", {
          text: commandText.trim(),
        });
        setCommandText("");
        setBanner({
          kind: "ok",
          text: `Staged ${res.action_type.replace(/_/g, " ")} proposal (${res.risk_level} risk). Review below to execute.`,
        });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Quick command could not be parsed",
        });
      } finally {
        setCommandBusy(false);
      }
    });
  };

  const handleDecideProposal = async (id: string, decision: "approve" | "reject") => {
    setBusyId(id);
    setBanner(null);
    await withCrossfade(async () => {
      try {
        await api.post(`/proposals/${id}/decide`, { decision });
        setBanner({
          kind: "ok",
          text: decision === "approve" ? "Proposal approved and executed." : "Proposal rejected.",
        });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Could not process proposal decision",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleBatchApprove = async () => {
    const safeIds = proposals
      .filter((p) => !INDIVIDUAL_ONLY_ACTIONS.has(p.action_type))
      .map((p) => p.id);
    if (safeIds.length === 0) return;
    setBusyId("batch-approve");
    setBanner(null);
    await withCrossfade(async () => {
      try {
        await api.post("/proposals/approve-batch", { proposal_ids: safeIds });
        setBanner({
          kind: "ok",
          text: `Approved ${safeIds.length} proposal(s).`,
        });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Batch approval failed",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleDecidePmax = async (plan: string, rowId: string, approve: boolean) => {
    const key = `${plan}:${rowId}`;
    setBusyId(key);
    setBanner(null);
    await withCrossfade(async () => {
      try {
        await api.post(`/pmax/pending/${encodeURIComponent(plan)}/${encodeURIComponent(rowId)}/${approve ? "approve" : "reject"}`);
        setBanner({
          kind: "ok",
          text: `PMAX row ${rowId.slice(0, 8)} ${approve ? "approved" : "rejected"}.`,
        });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "PMAX decision failed",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleGoalCheckin = async (goalId: string, delta: number) => {
    setBusyId(`goal-${goalId}`);
    setBanner(null);
    await withCrossfade(async () => {
      try {
        await api.post(`/goals/${goalId}/checkin`, { delta });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Check-in failed",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleSuggestGoals = async () => {
    setBusyId("suggest-goals");
    setBanner(null);
    await withCrossfade(async () => {
      try {
        const res = await api.post<{ proposals: unknown[] }>("/goals/suggest");
        const count = res.proposals?.length ?? 0;
        setBanner({
          kind: "ok",
          text:
            count > 0
              ? `Generated ${count} weekly goal suggestion(s) in Pending Proposals.`
              : "This week's goal suggestions are already queued or active.",
        });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Could not suggest weekly goals",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleCreateGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetNum = parseFloat(goalTarget);
    if (!goalTitle.trim() || Number.isNaN(targetNum) || targetNum <= 0) return;
    setGoalBusy(true);
    setBanner(null);
    await withCrossfade(async () => {
      try {
        await api.post("/goals", {
          title: goalTitle.trim(),
          why: goalWhy.trim(),
          horizon: goalHorizon,
          metric: goalUnit === "tasks" ? "tasks" : "custom",
          unit: goalUnit.trim() || "tasks",
          target_value: targetNum,
        });
        setGoalTitle("");
        setGoalWhy("");
        setShowGoalForm(false);
        setBanner({ kind: "ok", text: "Goal created and tracking started." });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Could not create goal",
        });
      } finally {
        setGoalBusy(false);
      }
    });
  };

  const handleLoadAppleReminders = async () => {
    setBusyId("apple-load");
    setBanner(null);
    await withCrossfade(async () => {
      try {
        const res = await api.get<{ items: AppleReminderOut[] }>("/apple/reminders?limit=20");
        setReminders(res.items);
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Apple Reminders unavailable",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleImportAppleReminders = async () => {
    setBusyId("apple-import");
    setBanner(null);
    await withCrossfade(async () => {
      try {
        const res = await api.post<{ proposed: number; skipped: number }>("/apple/reminders/import");
        setBanner({
          kind: "ok",
          text: `Imported ${res.proposed} reminder(s) as task proposals (${res.skipped} already seen).`,
        });
        await loadAll();
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof ApiError ? err.message : "Could not import Apple Reminders",
        });
      } finally {
        setBusyId(null);
      }
    });
  };

  if (loading || !user) return null;

  const aiOnline = status?.ai?.server_online ?? false;
  const isGoGateway = status?.engine === "go-gateway";
  const todayLoad = status?.load?.today;
  const weekLoad = status?.load?.week;
  const safeBatchCount = proposals.filter((p) => !INDIVIDUAL_ONLY_ACTIONS.has(p.action_type)).length;

  return (
    <AppShell>
      <div
        data-transitioning={transitioning ? "true" : "false"}
        className="state-crossfade space-y-7"
      >
        {/* Top Header */}
        <section className="flex flex-col gap-4 border-b border-stone-200/80 pb-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-stone-200 bg-white px-2.5 py-0.5 text-[11px] font-semibold text-stone-800">
                <span
                  className={`h-2 w-2 rounded-full ${
                    isGoGateway ? "bg-emerald-500" : "bg-amber-500"
                  }`}
                />
                {isGoGateway ? "Go Gateway Engine · :8000" : "Python Runtime · :8000"}
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-stone-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#57534e]">
                Autonomy Level {user.autonomy_level}
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-stone-900">
              Control Center
            </h1>
            <p className="text-sm text-[#57534e]">
              Inspect runtime health, approve staged actions, pace weekly targets, and manage native macOS bridges.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {status?.ai?.available ? (
              <button
                type="button"
                disabled={busyId === "ai-toggle"}
                onClick={handleToggleAi}
                className="pressable inline-flex items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 py-2 text-xs font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50"
              >
                {aiOnline ? (
                  <>
                    <SquareIcon size={13} className="text-rose-600" />
                    Stop Local AI
                  </>
                ) : (
                  <>
                    <PlayIcon size={13} className="text-emerald-600" />
                    Start Local AI
                  </>
                )}
              </button>
            ) : (
              <Link
                href="/setup"
                className="pressable inline-flex items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 py-2 text-xs font-medium text-stone-800 hover:bg-stone-50"
              >
                <SparklesIcon size={13} className="text-amber-600" />
                AI Setup
              </Link>
            )}

            <button
              type="button"
              onClick={() => withCrossfade(loadAll)}
              className="pressable inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-stone-800"
            >
              <RefreshIcon size={13} className="text-amber-400" />
              Refresh Telemetry
            </button>
          </div>
        </section>

        {/* Feedback Banner */}
        {banner && (
          <div
            role="status"
            className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-medium ${
              banner.kind === "ok"
                ? "border-emerald-200 bg-emerald-50/90 text-emerald-950"
                : "border-rose-200 bg-rose-50/90 text-rose-900"
            }`}
          >
            <div className="flex items-center gap-2">
              {banner.kind === "ok" ? (
                <CheckCircleIcon size={15} className="text-emerald-700 shrink-0" />
              ) : (
                <AlertTriangleIcon size={15} className="text-rose-700 shrink-0" />
              )}
              <span>{banner.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="pressable rounded-lg px-2 py-1 text-[11px] font-semibold hover:bg-black/5"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 4-Card System Telemetry Strip */}
        <section
          aria-label="System telemetry overview"
          className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4"
        >
          {/* Card 1: Cognitive Capacity */}
          <div className="rounded-2xl border border-stone-200/80 bg-white p-4 shadow-2xs flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#57534e]">Cognitive Load</span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${
                  todayLoad?.level === "heavy"
                    ? "bg-amber-100 text-amber-900"
                    : todayLoad?.level === "normal"
                    ? "bg-stone-200 text-stone-800"
                    : "bg-emerald-100 text-emerald-900"
                }`}
              >
                {todayLoad?.level ?? "light"}
              </span>
            </div>
            <div>
              <p className="text-2xl font-bold tracking-tight text-stone-900 tabular-nums">
                {todayLoad?.booked_pct ?? 0}%
                <span className="ml-1.5 text-xs font-normal text-[#57534e]">today</span>
              </p>
              <p className="mt-1 text-xs text-[#57534e] tabular-nums">
                {Math.round((todayLoad?.free_minutes ?? 780) / 60)}h free today ·{" "}
                {weekLoad?.booked_pct ?? 0}% 7-day load
              </p>
            </div>
          </div>

          {/* Card 2: Local AI & Inference */}
          <div className="rounded-2xl border border-stone-200/80 bg-white p-4 shadow-2xs flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#57534e]">Local AI Engine</span>
              <CpuIcon size={15} className={aiOnline ? "text-emerald-600" : "text-amber-600"} />
            </div>
            <div>
              <p className="text-2xl font-bold tracking-tight text-stone-900">
                {aiOnline ? "Online" : "Standby"}
              </p>
              <p className="mt-1 text-xs text-[#57534e]">
                {aiOnline
                  ? "Qwen3 Embeddings (1024-d) & LLM ready"
                  : "Structured SQL fallback active"}
              </p>
            </div>
          </div>

          {/* Card 3: Worker Queue */}
          <div className="rounded-2xl border border-stone-200/80 bg-white p-4 shadow-2xs flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#57534e]">Worker Queue</span>
              <ActivityIcon size={15} className="text-stone-700" />
            </div>
            <div>
              <p className="text-2xl font-bold tracking-tight text-stone-900 tabular-nums">
                {(status?.jobs?.pending ?? 0) + (status?.jobs?.running ?? 0)}
                <span className="ml-1.5 text-xs font-normal text-[#57534e]">in flight</span>
              </p>
              <p className="mt-1 text-xs text-[#57534e] tabular-nums">
                {status?.jobs?.done ?? 0} completed · {status?.jobs?.failed ?? 0} failed
              </p>
            </div>
          </div>

          {/* Card 4: Pending Approvals */}
          <div className="rounded-2xl border border-stone-200/80 bg-white p-4 shadow-2xs flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[#57534e]">Human-in-the-Loop</span>
              <ShieldCheckIcon
                size={15}
                className={proposals.length > 0 ? "text-amber-600" : "text-emerald-600"}
              />
            </div>
            <div>
              <p className="text-2xl font-bold tracking-tight text-stone-900 tabular-nums">
                {proposals.length + pmaxRows.length}
                <span className="ml-1.5 text-xs font-normal text-[#57534e]">staged</span>
              </p>
              <p className="mt-1 text-xs text-[#57534e] tabular-nums">
                {proposals.length} proposal(s) · {pmaxRows.length} PMAX file row(s)
              </p>
            </div>
          </div>
        </section>

        {/* Quick Command Studio */}
        <section className="rounded-2xl border border-stone-200/90 bg-white p-5 shadow-2xs space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-stone-900 text-amber-400">
                <TerminalIcon size={14} />
              </span>
              <div>
                <h2 className="text-sm font-semibold text-stone-900">
                  Quick Command Bar
                </h2>
                <p className="text-xs text-[#57534e]">
                  Type a natural-language instruction. Second Brain parses it into an inert proposal — nothing executes without your approval.
                </p>
              </div>
            </div>
          </div>

          <form onSubmit={handleQuickCommand} className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={commandText}
              onChange={(e) => setCommandText(e.target.value)}
              placeholder="e.g., Meet Sam tomorrow 3pm for 45m, or Remind me tomorrow 9am to call mum"
              aria-label="Quick command sentence"
              className="min-w-0 flex-1 rounded-xl border border-stone-200 bg-[#fcfbf9] px-3.5 py-2.5 text-sm text-stone-900 placeholder:text-[#78716c] focus:border-amber-600 focus:outline-none"
            />
            <button
              type="submit"
              disabled={commandBusy || !commandText.trim()}
              className="pressable shrink-0 rounded-xl bg-stone-900 px-5 py-2.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
            >
              {commandBusy ? "Parsing…" : "Stage Proposal"}
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-[11px] font-medium text-[#78716c] mr-1">Try:</span>
            {QUICK_EXAMPLES.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => setCommandText(ex)}
                className="pressable rounded-full border border-stone-200/80 bg-stone-50 px-2.5 py-1 text-[11px] text-[#57534e] hover:border-stone-300 hover:text-stone-900"
              >
                {ex}
              </button>
            ))}
          </div>
        </section>

        {/* Main 2-Column Control Grid */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left 7 Columns: Approvals + Goals Studio */}
          <div className="space-y-6 lg:col-span-7">
            {/* Pending Proposals & PMAX Approvals */}
            <section className="rounded-2xl border border-stone-200/90 bg-white p-5 shadow-2xs space-y-4">
              <div className="flex items-center justify-between gap-2 border-b border-stone-100 pb-3">
                <div>
                  <h2 className="text-base font-semibold text-stone-900">
                    Pending Action Proposals
                  </h2>
                  <p className="text-xs text-[#57534e]">
                    Every consequential action is gated here with full provenance.
                  </p>
                </div>
                {safeBatchCount > 1 && (
                  <button
                    type="button"
                    disabled={busyId === "batch-approve"}
                    onClick={handleBatchApprove}
                    className="pressable rounded-xl bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-50"
                  >
                    Approve Safe Batch ({safeBatchCount})
                  </button>
                )}
              </div>

              {proposals.length === 0 ? (
                <div className="rounded-xl border border-stone-100 bg-[#fcfbf9] p-5 text-center">
                  <p className="text-xs font-medium text-[#57534e]">
                    No pending action proposals. You are completely caught up.
                  </p>
                </div>
              ) : (
                <ul className="divide-y divide-stone-100">
                  {proposals.map((prop) => {
                    const individualOnly = INDIVIDUAL_ONLY_ACTIONS.has(prop.action_type);
                    const title = String(
                      prop.payload.title ??
                        prop.payload.subject ??
                        prop.payload.name ??
                        prop.action_type
                    );
                    return (
                      <li
                        key={prop.id}
                        className="py-3.5 first:pt-1 last:pb-1 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded-md bg-stone-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-stone-800">
                              {prop.action_type}
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                                prop.risk_level === "high"
                                  ? "bg-rose-100 text-rose-900"
                                  : prop.risk_level === "medium"
                                  ? "bg-amber-100 text-amber-900"
                                  : "bg-emerald-100 text-emerald-900"
                              }`}
                            >
                              {prop.risk_level} risk
                            </span>
                            {individualOnly && (
                              <span className="rounded-full border border-stone-200 px-2 py-0.5 text-[10px] font-medium text-[#57534e]">
                                Individual review required
                              </span>
                            )}
                          </div>
                          <p className="text-sm font-semibold text-stone-900 truncate">
                            {title}
                          </p>
                          <p className="text-xs text-[#57534e]">
                            Why: {prop.reason} · <span className="text-[#78716c]">by {prop.proposed_by}</span>
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            disabled={busyId === prop.id}
                            onClick={() => handleDecideProposal(prop.id, "approve")}
                            className="pressable rounded-xl bg-stone-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={busyId === prop.id}
                            onClick={() => handleDecideProposal(prop.id, "reject")}
                            className="pressable rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {/* PMAX Staged File Bridge */}
              <div className="pt-3 border-t border-stone-100 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-stone-900">
                      PMAX File Engine Bridge
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        status?.pmax?.available
                          ? "bg-emerald-100 text-emerald-900"
                          : "bg-stone-100 text-[#57534e]"
                      }`}
                    >
                      {status?.pmax?.available ? "Connected" : "Binary not installed"}
                    </span>
                  </div>
                  <span className="text-[11px] text-[#78716c]">
                    Single-row audited file decisions
                  </span>
                </div>

                {pmaxRows.length > 0 ? (
                  <ul className="divide-y divide-stone-100 rounded-xl border border-stone-200/80 bg-[#fcfbf9] px-3">
                    {pmaxRows.map((row) => {
                      const key = `${row.plan}:${row.id}`;
                      return (
                        <li
                          key={key}
                          className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-mono text-[11px] font-semibold text-stone-900 truncate">
                              [{row.id.slice(0, 8)}] {row.action ?? "move"} · {row.source ?? row.plan}
                            </p>
                            {row.target && (
                              <p className="text-[11px] text-[#57534e] truncate">
                                → {row.target}
                              </p>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busyId === key}
                              onClick={() => handleDecidePmax(row.plan, row.id, true)}
                              className="pressable rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white"
                            >
                              Approve Row
                            </button>
                            <button
                              type="button"
                              disabled={busyId === key}
                              onClick={() => handleDecidePmax(row.plan, row.id, false)}
                              className="pressable rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-[11px] font-medium text-stone-700"
                            >
                              Reject Row
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-xs text-[#57534e]">
                    {status?.pmax?.available
                      ? "No staged PMAX file operations awaiting review."
                      : "Install the pmax Go binary in ~/.local/bin/pmax to review staged file moves here. Load snapshots sync automatically."}
                  </p>
                )}
              </div>
            </section>

            {/* Goals & Weekly Pace Studio */}
            <section className="rounded-2xl border border-stone-200/90 bg-white p-5 shadow-2xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 pb-3">
                <div className="flex items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-50 text-amber-700">
                    <TargetIcon size={15} />
                  </span>
                  <div>
                    <h2 className="text-base font-semibold text-stone-900">
                      Goals & Weekly Pace
                    </h2>
                    <p className="text-xs text-[#57534e]">
                      {goalReview
                        ? `Streak: ${goalReview.streak} week(s) · Baseline ${goalReview.next_week.baseline_per_week.toFixed(1)} tasks/wk · Next target: ${goalReview.next_week.suggested_total_target}`
                        : "Targets sized deterministically from your completion history and free capacity."}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busyId === "suggest-goals"}
                    onClick={handleSuggestGoals}
                    className="pressable rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50"
                  >
                    Suggest Targets
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowGoalForm((prev) => !prev)}
                    className="pressable inline-flex items-center gap-1 rounded-xl bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
                  >
                    <PlusIcon size={13} className="text-amber-400" />
                    New Goal
                  </button>
                </div>
              </div>

              {showGoalForm && (
                <form
                  onSubmit={handleCreateGoal}
                  className="rounded-xl border border-stone-200 bg-[#fcfbf9] p-4 space-y-3"
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-stone-800 mb-1">
                        Goal Title
                      </label>
                      <input
                        type="text"
                        required
                        value={goalTitle}
                        onChange={(e) => setGoalTitle(e.target.value)}
                        placeholder="e.g., Ship distributed systems milestone"
                        className="w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-900 focus:border-amber-600 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-stone-800 mb-1">
                        Horizon
                      </label>
                      <select
                        value={goalHorizon}
                        onChange={(e) =>
                          setGoalHorizon(e.target.value as "week" | "month" | "quarter")
                        }
                        className="w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-900"
                      >
                        <option value="week">This Week</option>
                        <option value="month">30 Days (Month)</option>
                        <option value="quarter">90 Days (Quarter)</option>
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-xs font-semibold text-stone-800 mb-1">
                          Target
                        </label>
                        <input
                          type="number"
                          min="1"
                          step="1"
                          required
                          value={goalTarget}
                          onChange={(e) => setGoalTarget(e.target.value)}
                          className="w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-900"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-stone-800 mb-1">
                          Unit
                        </label>
                        <input
                          type="text"
                          value={goalUnit}
                          onChange={(e) => setGoalUnit(e.target.value)}
                          className="w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-900"
                        />
                      </div>
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-semibold text-stone-800 mb-1">
                        Why it matters (optional)
                      </label>
                      <input
                        type="text"
                        value={goalWhy}
                        onChange={(e) => setGoalWhy(e.target.value)}
                        placeholder="Anchors priority scoring in your morning briefing"
                        className="w-full rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-900"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowGoalForm(false)}
                      className="pressable rounded-lg px-3 py-1.5 text-xs font-medium text-[#57534e] hover:bg-stone-200/60"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={goalBusy}
                      className="pressable rounded-lg bg-stone-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-stone-800"
                    >
                      {goalBusy ? "Saving…" : "Save Goal"}
                    </button>
                  </div>
                </form>
              )}

              {goals.length === 0 ? (
                <div className="rounded-xl border border-stone-100 bg-[#fcfbf9] p-5 text-center space-y-2">
                  <p className="text-xs font-medium text-[#57534e]">
                    No active goals for this period yet.
                  </p>
                  <p className="text-[11px] text-[#78716c]">
                    Click &ldquo;Suggest Targets&rdquo; to let the ambition engine size a weekly target to your free calendar hours.
                  </p>
                </div>
              ) : (
                <ul className="space-y-3">
                  {goals.map((g) => {
                    const pct = Math.round(g.pct * 100);
                    return (
                      <li
                        key={g.id}
                        className="rounded-xl border border-stone-200/80 bg-[#fcfbf9] p-3.5 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2">
                              <h3 className="text-sm font-semibold text-stone-900">
                                {g.title}
                              </h3>
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                                  g.pace === "done" || g.pace === "ahead"
                                    ? "bg-emerald-100 text-emerald-900"
                                    : g.pace === "behind"
                                    ? "bg-amber-100 text-amber-900"
                                    : "bg-stone-200 text-stone-800"
                                }`}
                              >
                                {g.pace.replace("_", " ")}
                              </span>
                            </div>
                            {g.why && (
                              <p className="text-xs text-[#57534e] mt-0.5">{g.why}</p>
                            )}
                          </div>

                          <button
                            type="button"
                            disabled={busyId === `goal-${g.id}`}
                            onClick={() => handleGoalCheckin(g.id, 1)}
                            className="pressable shrink-0 rounded-lg bg-stone-900 px-2.5 py-1 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
                          >
                            +1 {g.unit}
                          </button>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px] text-[#57534e] tabular-nums">
                            <span>
                              {g.current} / {g.target} {g.unit} ({pct}%)
                            </span>
                            <span>
                              {g.days_left}d remaining · {g.horizon}
                            </span>
                          </div>
                          <div
                            role="progressbar"
                            aria-label={`${g.title} progress`}
                            aria-valuenow={pct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            className="h-2 w-full overflow-hidden rounded-full bg-stone-200/80"
                          >
                            <div
                              className="h-full rounded-full bg-stone-900 transition-[width] duration-200"
                              style={{ width: `${Math.max(3, pct)}%` }}
                            />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>

          {/* Right 5 Columns: macOS Continuity Bridge + Flight Recorder */}
          <div className="space-y-6 lg:col-span-5">
            {/* macOS Continuity & App CLIs Bridge */}
            <section className="rounded-2xl border border-stone-200/90 bg-white p-5 shadow-2xs space-y-4">
              <div className="flex items-center justify-between border-b border-stone-100 pb-3">
                <div>
                  <h2 className="text-base font-semibold text-stone-900">
                    macOS Continuity & App Bridges
                  </h2>
                  <p className="text-xs text-[#57534e]">
                    Read-only inspection and proposal-gated bridges to native Mac apps.
                  </p>
                </div>
                <SlidersIcon size={16} className="text-stone-600" />
              </div>

              {/* Apple Reminders / Calendar */}
              <div className="rounded-xl border border-stone-200/80 bg-[#fcfbf9] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs font-semibold text-stone-900">
                      Apple Reminders & Calendar
                    </p>
                    <p className="text-[11px] text-[#57534e]">
                      {status?.apple_enabled
                        ? "Automation enabled via safe argv osascript"
                        : "Set APPLE_ENABLED=true in .env to enable macOS Automation"}
                    </p>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      status?.apple_enabled
                        ? "bg-emerald-100 text-emerald-900"
                        : "bg-stone-200 text-stone-700"
                    }`}
                  >
                    {status?.apple_enabled ? "Enabled" : "Opt-in"}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busyId === "apple-load"}
                    onClick={handleLoadAppleReminders}
                    className="pressable rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50"
                  >
                    {busyId === "apple-load" ? "Reading…" : "Preview Mac Reminders"}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === "apple-import"}
                    onClick={handleImportAppleReminders}
                    className="pressable rounded-lg bg-stone-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-50"
                  >
                    {busyId === "apple-import" ? "Importing…" : "Import as Proposals"}
                  </button>
                </div>

                {reminders && (
                  <div className="pt-2 border-t border-stone-200/70">
                    {reminders.length === 0 ? (
                      <p className="text-xs text-[#57534e]">No open reminders in list.</p>
                    ) : (
                      <ul className="space-y-1 max-h-36 overflow-y-auto text-xs">
                        {reminders.map((r) => (
                          <li
                            key={r.id}
                            className="flex items-center justify-between gap-2 py-1 text-stone-800"
                          >
                            <span className="truncate font-medium">{r.title}</span>
                            {r.due_at && (
                              <span className="shrink-0 font-mono text-[10px] text-[#57534e]">
                                {r.due_at.slice(0, 10)}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {/* CLI-Anything Bridges */}
              <div className="rounded-xl border border-stone-200/80 bg-[#fcfbf9] p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold text-stone-900">
                    CLI-Anything Desktop Bridges
                  </p>
                  <span className="text-[11px] text-[#57534e]">
                    {status?.app_clis?.enabled
                      ? `${status.app_clis.apps.length} allowlisted`
                      : "None allowlisted"}
                  </span>
                </div>
                {status?.app_clis?.enabled && status.app_clis.apps.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {status.app_clis.apps.map((app) => (
                      <span
                        key={app.name}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${
                          app.installed
                            ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                            : "border-stone-200 bg-white text-[#57534e]"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            app.installed ? "bg-emerald-600" : "bg-stone-400"
                          }`}
                        />
                        cli-anything-{app.name}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-[#57534e]">
                    Set <code className="rounded bg-stone-200/70 px-1 py-0.5">APP_CLI_ALLOWED=obsidian,joplin</code> in <code className="rounded bg-stone-200/70 px-1 py-0.5">.env</code> to allow gated CLI proposals.
                  </p>
                )}
              </div>
            </section>

            {/* Flight Recorder (Audit Stream & Agent Runs) */}
            <section className="rounded-2xl border border-stone-200/90 bg-white p-5 shadow-2xs space-y-4">
              <div className="flex items-center justify-between gap-2 border-b border-stone-100 pb-3">
                <div>
                  <h2 className="text-base font-semibold text-stone-900">
                    Flight Recorder
                  </h2>
                  <p className="text-xs text-[#57534e]">
                    Every AI invocation and audited action in real time.
                  </p>
                </div>

                {/* Segmented Pill Switcher */}
                <div
                  role="tablist"
                  aria-label="Flight recorder view"
                  className="inline-flex rounded-xl bg-stone-100 p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={recorderTab === "activity"}
                    onClick={() => setRecorderTab("activity")}
                    className={`pressable rounded-lg px-2.5 py-1 text-xs font-medium ${
                      recorderTab === "activity"
                        ? "bg-white text-stone-900 shadow-2xs"
                        : "text-[#57534e] hover:text-stone-900"
                    }`}
                  >
                    Audit Stream
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={recorderTab === "runs"}
                    onClick={() => setRecorderTab("runs")}
                    className={`pressable rounded-lg px-2.5 py-1 text-xs font-medium ${
                      recorderTab === "runs"
                        ? "bg-white text-stone-900 shadow-2xs"
                        : "text-[#57534e] hover:text-stone-900"
                    }`}
                  >
                    Agent Runs ({status?.recent_runs?.length ?? 0})
                  </button>
                </div>
              </div>

              {recorderTab === "activity" ? (
                activity.length === 0 ? (
                  <p className="py-6 text-center text-xs text-[#57534e]">
                    No audited activity recorded yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-stone-100 max-h-80 overflow-y-auto pr-1">
                    {activity.map((item, idx) => (
                      <li key={`${item.at}-${idx}`} className="py-2.5 text-xs space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-stone-900">
                            {item.action}
                          </span>
                          <span className="font-mono text-[10px] text-[#78716c] tabular-nums">
                            {new Date(item.at).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}
                          </span>
                        </div>
                        <p className="text-[11px] text-[#57534e]">
                          Actor: <span className="font-medium text-stone-800">{item.actor}</span>
                          {item.object?.type && (
                            <>
                              {" · "}
                              {item.object.type}
                              {item.object.id ? ` (${String(item.object.id).slice(0, 8)})` : ""}
                            </>
                          )}
                        </p>
                      </li>
                    ))}
                  </ul>
                )
              ) : (status?.recent_runs?.length ?? 0) === 0 ? (
                <p className="py-6 text-center text-xs text-[#57534e]">
                  No LLM agent runs recorded yet.
                </p>
              ) : (
                <ul className="divide-y divide-stone-100 max-h-80 overflow-y-auto pr-1">
                  {status?.recent_runs.map((run, idx) => (
                    <li key={`${run.at}-${idx}`} className="py-2.5 text-xs space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-stone-900">
                          {run.agent} · <span className="font-mono text-[11px] text-[#57534e]">{run.purpose}</span>
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                            run.status === "ok" || run.status === "done" || run.status === "completed"
                              ? "bg-emerald-50 text-emerald-800"
                              : run.status === "error" || run.status === "failed"
                              ? "bg-rose-50 text-rose-800"
                              : "bg-stone-100 text-stone-700"
                          }`}
                        >
                          {run.latency_ms != null ? `${run.latency_ms}ms` : run.status}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#57534e] truncate">
                        Model: <span className="font-mono">{run.model}</span>
                        {run.error ? ` · Error: ${run.error}` : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
