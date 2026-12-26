import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  BellOff,
  CheckCircle2,
  LogIn,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  Radio,
  Send,
  Sparkles,
  Trophy,
  WifiOff,
  X,
} from "lucide-react";
import {
  ApiError,
  apiFetch,
  buildWsUrl,
  clearAuth,
  getSavedUser,
  loadOfflineSnapshot,
  normalizeBall,
  saveAuth,
  saveOfflineSnapshot,
} from "./api";
import type {
  AuthUser,
  BallItem,
  Bucket,
  ChatMessage,
  InningsSummary,
  LeaderboardEntry,
  MatchSnapshot,
  Scoreboard,
  PredictionItem,
  StoredSummary,
} from "./types";

type TabId = "feed" | "predict" | "chat" | "ask" | "scorecard";
type MainTab = "feed" | "scorecard";
type SideTab = "ask" | "predict" | "chat";
type ConnStatus = "connecting" | "live" | "reconnecting" | "offline";
type FeedFilter = "all" | "4" | "6" | "w" | "extras";

const MATCH_ID = "demo";
const SAMPLE_QUESTIONS = [
  "Who is the top scorer?",
  "Who is the top wicket taker?",
  "What is the current run rate?",
  "Who won the Orange Cap in IPL 2021?",
];

function getChipInfo(ball: BallItem): { label: string; cls: string } {
  if (ball.isWicket) return { label: "W", cls: "wicket" };
  if (ball.extraType === "wd") return { label: "WD", cls: "extra" };
  if (ball.extraType === "nb") return { label: "NB", cls: "extra" };
  if (ball.runs === 6) return { label: "6", cls: "six" };
  if (ball.runs === 4) return { label: "4", cls: "four" };
  return { label: String(ball.runs), cls: "" };
}

function getBallEventName(ball: BallItem): string {
  if (ball.isWicket) return "WICKET";
  if (ball.extraType === "wd") return "WIDE";
  if (ball.extraType === "nb") return "NO-BALL";
  if (ball.runs === 6) return "SIX";
  if (ball.runs === 4) return "FOUR";
  if (ball.runs === 0) return "DOT";
  return `${ball.runs} run${ball.runs !== 1 ? "s" : ""}`;
}

function formatBallOver(ball: BallItem): string {
  if (!ball.isLegal) {
    return `${ball.over - 1}.${ball.ballInOver - 1} (${ball.extraType?.toUpperCase() || "EX"})`;
  }
  if (ball.ballInOver === 6) {
    return `${ball.over}.0`;
  }
  return `${ball.over - 1}.${ball.ballInOver}`;
}

function formatChatTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function computeMatchInsight(scoreboard: Scoreboard | null) {
  if (!scoreboard) return null;
  const totalBalls = scoreboard.oversLimit * 6;
  const ballsLeft = Math.max(0, totalBalls - scoreboard.legalBalls);
  const wicketsInHand = Math.max(0, 6 - scoreboard.wickets);

  if (scoreboard.innings === 1 || scoreboard.target === null) {
    const progressPct = Math.min(100, Math.round((scoreboard.legalBalls / totalBalls) * 100));
    const wicketFactor = Math.max(0.65, 1 - scoreboard.wickets * 0.06);
    const projected =
      scoreboard.legalBalls > 0
        ? Math.max(
            scoreboard.runs,
            Math.round(
              scoreboard.runs +
                ballsLeft * (scoreboard.runs / scoreboard.legalBalls) * wicketFactor
            )
          )
        : 0;
    return {
      mode: "projected" as const,
      progressPct,
      projected,
      wicketsInHand,
      ballsLeft,
    };
  }

  const runsNeeded = Math.max(0, scoreboard.target - scoreboard.runs);
  let chasePct = 50;
  if (runsNeeded === 0) {
    chasePct = 100;
  } else if (ballsLeft === 0 || wicketsInHand === 0) {
    chasePct = 0;
  } else {
    const crr = scoreboard.legalBalls > 0 ? scoreboard.runs / (scoreboard.legalBalls / 6) : 0;
    const rrr = runsNeeded / (ballsLeft / 6);
    const rateDiff = crr - rrr;
    const wicketBonus = (wicketsInHand - 3) * 0.35;
    const sigmoid = 1 / (1 + Math.exp(-(rateDiff * 0.28 + wicketBonus)));
    chasePct = Math.min(97, Math.max(3, Math.round(sigmoid * 100)));
  }

  return {
    mode: "winprob" as const,
    chasePct,
    defendPct: 100 - chasePct,
    battingTeam: scoreboard.battingTeam,
    bowlingTeam: scoreboard.bowlingTeam,
  };
}

function buildCumulativePoints(overTotals: Record<number, number>) {
  const entries = Object.entries(overTotals)
    .map(([ov, runs]) => ({ ov: Number(ov), runs: Number(runs) }))
    .sort((a, b) => a.ov - b.ov);
  let total = 0;
  const pts: { ov: number; total: number }[] = [{ ov: 0, total: 0 }];
  for (const e of entries) {
    total += e.runs;
    pts.push({ ov: e.ov, total });
  }
  return pts;
}

function WormChart({
  innings1,
  innings2,
  oversLimit,
}: {
  innings1: InningsSummary;
  innings2: InningsSummary;
  oversLimit: number;
}) {
  const pts1 = buildCumulativePoints(innings1.overTotals);
  const pts2 = buildCumulativePoints(innings2.overTotals);
  const maxRuns = Math.max(20, ...pts1.map((p) => p.total), ...pts2.map((p) => p.total));

  const W = 300;
  const H = 120;
  const PAD_L = 28;
  const PAD_R = 12;
  const PAD_T = 12;
  const PAD_B = 24;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;

  const toX = (ov: number) => PAD_L + (ov / Math.max(1, oversLimit)) * plotW;
  const toY = (runs: number) => PAD_T + plotH - (runs / maxRuns) * plotH;

  const line1 = pts1.map((p) => `${toX(p.ov).toFixed(1)},${toY(p.total).toFixed(1)}`).join(" ");
  const line2 = pts2.map((p) => `${toX(p.ov).toFixed(1)},${toY(p.total).toFixed(1)}`).join(" ");
  const area1 =
    pts1.length > 1
      ? `${toX(0)},${toY(0)} ${line1} ${toX(pts1[pts1.length - 1].ov)},${toY(0)}`
      : "";

  return (
    <svg
      className="worm-svg"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Cumulative runs by over comparison"
    >
      {[0, 0.5, 1].map((frac) => {
        const y = PAD_T + plotH - frac * plotH;
        const val = Math.round(frac * maxRuns);
        return (
          <g key={frac}>
            <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} stroke="#e2e8f0" strokeDasharray="3 3" />
            <text x={PAD_L - 5} y={y + 3} textAnchor="end" fontSize="8" fill="#94a3b8">
              {val}
            </text>
          </g>
        );
      })}
      {Array.from({ length: oversLimit + 1 }, (_, ov) => (
        <text key={ov} x={toX(ov)} y={H - 10} textAnchor="middle" fontSize="8" fill="#94a3b8">
          {ov}
        </text>
      ))}
      <text x={PAD_L + plotW / 2} y={H - 1} textAnchor="middle" fontSize="7" fill="#64748b">
        Overs
      </text>
      {area1 && <polygon points={area1} fill="rgba(5, 150, 105, 0.08)" />}
      {pts1.length > 1 && (
        <polyline
          fill="none"
          stroke="#059669"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={line1}
        />
      )}
      {pts2.length > 1 && (
        <polyline
          fill="none"
          stroke="#0284c7"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={line2}
        />
      )}
      {pts1.slice(1).map((p, i) => {
        const added = p.total - pts1[i].total;
        return (
          <circle
            key={`i1-${p.ov}`}
            className="worm-dot"
            cx={toX(p.ov)}
            cy={toY(p.total)}
            r="3.4"
            fill="#059669"
          >
            <title>{`${innings1.battingTeam} · Over ${p.ov}: ${p.total} runs (+${added})`}</title>
          </circle>
        );
      })}
      {pts2.slice(1).map((p, i) => {
        const added = p.total - pts2[i].total;
        return (
          <circle
            key={`i2-${p.ov}`}
            className="worm-dot"
            cx={toX(p.ov)}
            cy={toY(p.total)}
            r="3.4"
            fill="#0284c7"
          >
            <title>{`${innings2.battingTeam} · Over ${p.ov}: ${p.total} runs (+${added})`}</title>
          </circle>
        );
      })}
    </svg>
  );
}

export default function App() {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 920px)").matches : false
  );
  const [mobileTab, setMobileTab] = useState<TabId>("feed");
  const [mainTab, setMainTab] = useState<MainTab>("feed");
  const [sideTab, setSideTab] = useState<SideTab>("ask");

  const [connStatus, setConnStatus] = useState<ConnStatus>(
    navigator.onLine ? "connecting" : "offline"
  );
  const [isOfflineCache, setIsOfflineCache] = useState(false);

  const [snapshot, setSnapshot] = useState<MatchSnapshot | null>(null);
  const [scoreboard, setScoreboard] = useState<Scoreboard | null>(null);
  const [balls, setBalls] = useState<BallItem[]>([]);
  const [feedPaused, setFeedPaused] = useState(false);
  const [queuedBalls, setQueuedBalls] = useState<BallItem[]>([]);
  const [feedFilter, setFeedFilter] = useState<FeedFilter>("all");
  const [summaries, setSummaries] = useState<StoredSummary[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [myPredictions, setMyPredictions] = useState<PredictionItem[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  const [flash, setFlash] = useState<{ text: string; cls: "four" | "six" | "wicket" } | null>(null);
  const [scorePopKey, setScorePopKey] = useState(0);
  const [srAnnouncement, setSrAnnouncement] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Auth state
  const [user, setUser] = useState<AuthUser | null>(() => getSavedUser());
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMode, setAuthMode] = useState<"login" | "signup">("signup");
  const [authName, setAuthName] = useState("");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Predictions state
  const [predFeedback, setPredFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [predBusy, setPredBusy] = useState(false);

  // Chat state (distinct amber 429 vs red 422 moderation)
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatAlert, setChatAlert] = useState<{ type: "warn" | "error"; text: string } | null>(null);
  const [editingChatId, setEditingChatId] = useState<number | null>(null);
  const [editingChatText, setEditingChatText] = useState("");
  const [chatActionBusyId, setChatActionBusyId] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const CHAT_EDIT_WINDOW_MS = 2 * 60 * 1000;

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);
  // Ask AI + Voice state
  const [askInput, setAskInput] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [askHistory, setAskHistory] = useState<{ q: string; a: string; ctx?: string }[]>([]);
  const [rrrDelta, setRrrDelta] = useState<number>(0);
  const prevRrrRef = useRef<number | null>(null);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<any>(null);

  // Wicket Notifications & Sync timestamp
  const [notifyWickets, setNotifyWickets] = useState(false);
  const [showAlertsMenu, setShowAlertsMenu] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(() => loadOfflineSnapshot().savedAt);
  const notifyRef = useRef(false);

  const lastSeqRef = useRef(0);
  const snapshotRef = useRef<MatchSnapshot | null>(null);
  const ballsRef = useRef<BallItem[]>([]);
  const scorecardOpenRef = useRef(false);
  const feedPausedRef = useRef(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 920px)");
    const handler = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    notifyRef.current = notifyWickets;
  }, [notifyWickets]);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    ballsRef.current = balls;
  }, [balls]);

  useEffect(() => {
    feedPausedRef.current = feedPaused;
  }, [feedPaused]);

  useEffect(() => {
    const isOpen = isDesktop ? mainTab === "scorecard" : mobileTab === "scorecard";
    scorecardOpenRef.current = isOpen;
    if (isOpen) void refreshSnapshot();
  }, [isDesktop, mainTab, mobileTab]);

  // Redirect straight to Live Feed when clicking a wicket notification
  useEffect(() => {
    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === "OPEN_LIVE_FEED") {
        setMainTab("feed");
        setMobileTab("feed");
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onSwMessage);
    };
  }, []);

  function resumeLiveFeed() {
    setFeedPaused(false);
    setQueuedBalls((queued) => {
      if (queued.length > 0) {
        setBalls((prev) => {
          const map = new Map<number, BallItem>();
          for (const b of [...queued, ...prev]) map.set(b.seq, b);
          return Array.from(map.values())
            .sort((a, b) => b.seq - a.seq)
            .slice(0, 40);
        });
      }
      return [];
    });
  }

  function triggerFlash(ball: BallItem) {
    if (ball.isWicket) {
      setFlash({ text: `WICKET! ${ball.batsman} out (${ball.wicketType || "out"})`, cls: "wicket" });
      if (notifyRef.current) void sendWicketNotification(ball);
    } else if (ball.runs === 6) {
      setFlash({ text: `MASSIVE SIX by ${ball.batsman}!`, cls: "six" });
    } else if (ball.runs === 4) {
      setFlash({ text: `FOUR by ${ball.batsman}!`, cls: "four" });
    } else {
      return;
    }
    window.setTimeout(() => setFlash(null), 2600);
  }

  async function sendWicketNotification(ball: BallItem) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const title = "WICKET! Krikbuzz Live";
    const body = `${ball.bowler} removes ${ball.batsman} (${ball.wicketType || "out"})`;
    try {
      const reg = await navigator.serviceWorker?.ready;
      if (reg) {
        await reg.showNotification(title, {
          body,
          icon: "/icon.svg?v=2",
          data: { url: "/?tab=feed" },
        });
        return;
      }
    } catch {
      // Fallback
    }
    const n = new Notification(title, { body, icon: "/icon.svg?v=2" });
    n.onclick = () => {
      window.focus();
      setMainTab("feed");
      setMobileTab("feed");
      n.close();
    };
  }

  async function toggleWicketNotifications() {
    if (notifyWickets) {
      setNotifyWickets(false);
      return;
    }
    if (!("Notification" in window)) {
      setErrorMsg("Browser notifications are not supported on this device.");
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === "granted") {
      setNotifyWickets(true);
      setErrorMsg(null);
    } else {
      setErrorMsg("Notification permission blocked — allow it from the browser lock icon if needed.");
    }
  }

  async function refreshSnapshot() {
    try {
      const snap = await apiFetch<MatchSnapshot>(`/api/matches/${MATCH_ID}`);
      setSnapshot(snap);
      setScoreboard(snap.scoreboard);
      setIsOfflineCache(false);
      setLastSyncedAt(new Date().toISOString());
      saveOfflineSnapshot(snap, ballsRef.current);
    } catch {
      // Keep cached state cleanly
    }
  }

  async function refreshMyPredictions() {
    if (!user) {
      setMyPredictions([]);
      return;
    }
    try {
      const res = await apiFetch<{ predictions: PredictionItem[] }>(
        `/api/matches/${MATCH_ID}/predictions/me`
      );
      setMyPredictions(res.predictions);
    } catch {
      // Ignore expired token
    }
  }

  useEffect(() => {
    const cached = loadOfflineSnapshot();
    if (!navigator.onLine && cached.snapshot) {
      setSnapshot(cached.snapshot);
      setScoreboard(cached.snapshot.scoreboard);
      setBalls(cached.balls);
      setIsOfflineCache(true);
    }

    void (async () => {
      try {
        const [snap, lb, chatRes, sumRes] = await Promise.all([
          apiFetch<MatchSnapshot>(`/api/matches/${MATCH_ID}`),
          apiFetch<{ leaderboard: LeaderboardEntry[] }>(`/api/matches/${MATCH_ID}/leaderboard`),
          apiFetch<{ messages: ChatMessage[] }>(`/api/matches/${MATCH_ID}/chat`),
          apiFetch<{ summaries: StoredSummary[] }>(`/api/matches/${MATCH_ID}/summaries`),
        ]);
        setSnapshot(snap);
        setScoreboard(snap.scoreboard);
        setLeaderboard(lb.leaderboard);
        setChatMessages(chatRes.messages);
        setSummaries(sumRes.summaries);
        setIsOfflineCache(false);
        setLastSyncedAt(new Date().toISOString());
      } catch {
        if (cached.snapshot) {
          setSnapshot(cached.snapshot);
          setScoreboard(cached.snapshot.scoreboard);
          setBalls(cached.balls);
          setIsOfflineCache(true);
        } else {
          setErrorMsg("Unable to reach the match server right now.");
        }
      }
    })();
  }, []);

  useEffect(() => {
    void refreshMyPredictions();
  }, [user]);

  // Native WebSocket connection with automatic reconnect replay (?since=<lastSeq>)
  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;
      if (!navigator.onLine) {
        setConnStatus("offline");
        return;
      }

      setConnStatus(attempt === 0 ? "connecting" : "reconnecting");
      const url = buildWsUrl(MATCH_ID, lastSeqRef.current > 0 ? lastSeqRef.current : undefined);
      ws = new WebSocket(url);

      ws.onopen = () => {
        if (cancelled) return;
        attempt = 0;
        setConnStatus("live");
        setErrorMsg(null);
        setIsOfflineCache(false);
      };

      ws.onmessage = (event) => {
        if (cancelled) return;
        try {
          const msg = JSON.parse(event.data);

          if (msg.type === "snapshot" && msg.scoreboard) {
            setScoreboard(msg.scoreboard);
            setIsOfflineCache(false);
            setLastSyncedAt(new Date().toISOString());
          } else if (msg.type === "ball") {
            const incoming = normalizeBall(msg);
            if (incoming.seq > lastSeqRef.current) {
              lastSeqRef.current = incoming.seq;
            }
            if (msg.scoreboard) {
              setScoreboard(msg.scoreboard);
              setScorePopKey((k) => k + 1);
              setLastSyncedAt(new Date().toISOString());
              setSrAnnouncement(
                `${msg.scoreboard.battingTeam} ${msg.scoreboard.runs} for ${msg.scoreboard.wickets} in ${msg.scoreboard.overs} overs.`
              );
            }

            if (feedPausedRef.current) {
              setQueuedBalls((prev) =>
                prev.some((b) => b.seq === incoming.seq) ? prev : [incoming, ...prev]
              );
            } else {
              setBalls((prev) => {
                if (prev.some((b) => b.seq === incoming.seq)) return prev;
                const next = [incoming, ...prev]
                  .sort((a, b) => b.seq - a.seq)
                  .slice(0, 40);
                saveOfflineSnapshot(snapshotRef.current, next);
                return next;
              });
            }

            if (msg.scoreboard) {
              triggerFlash(incoming);
              if (incoming.isWicket || incoming.ballInOver === 6 || scorecardOpenRef.current) {
                void refreshSnapshot();
              }
            }
          } else if (msg.type === "commentary") {
            const text = String(msg.commentary || "");
            setBalls((prev) =>
              prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: text } : b))
            );
            setQueuedBalls((prev) =>
              prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: text } : b))
            );
          } else if (msg.type === "leaderboard" && Array.isArray(msg.leaderboard)) {
            setLeaderboard(msg.leaderboard);
            void refreshMyPredictions();
          } else if (msg.type === "chat_updated" && msg.message) {
            const updated = msg.message as ChatMessage;
            setChatMessages((prev) =>
              prev.map((m) => (m.id === updated.id ? updated : m))
            );
          } else if (msg.type === "chat_deleted" && typeof msg.messageId === "number") {
            setChatMessages((prev) => prev.filter((m) => m.id !== msg.messageId));
          } else if (msg.type === "chat" && msg.message) {
            setChatMessages((prev) => {
              if (prev.some((m) => m.id === msg.message.id)) return prev;
              return [...prev, msg.message as ChatMessage].slice(-80);
            });
          } else if (msg.type === "innings_summary" && msg.summary) {
            setSummaries((prev) => [msg.summary as StoredSummary, ...prev].slice(0, 4));
            void refreshSnapshot();
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        attempt += 1;
        setConnStatus(navigator.onLine ? "reconnecting" : "offline");
        const delay = Math.min(5000, 1000 * attempt);
        retryTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    const handleOnline = () => {
      setIsOfflineCache(false);
      if (retryTimer) window.clearTimeout(retryTimer);
      connect();
      void refreshSnapshot();
    };
    const handleOffline = () => {
      setConnStatus("offline");
      setIsOfflineCache(true);
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    connect();

    return () => {
      cancelled = true;
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      if (retryTimer) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  useEffect(() => {
    const chatOpen = isDesktop ? sideTab === "chat" : mobileTab === "chat";
    if (chatOpen) {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [chatMessages, isDesktop, sideTab, mobileTab]);

  // Derived match calculations (strictly from live snapshot/scoreboard)
  const currentInnings = scoreboard?.innings ?? 1;
  const completedOvers = scoreboard ? Math.floor(scoreboard.legalBalls / 6) : 0;
  const currentOverStarted = scoreboard ? scoreboard.legalBalls % 6 > 0 : false;
  const nextPredictOver = completedOvers + (currentOverStarted ? 2 : 1);
  const oversLimit = scoreboard?.oversLimit ?? 5;
  const canPredictThisInnings = nextPredictOver <= oversLimit;
  const alreadyPredictedNext = myPredictions.some(
    (p) => p.innings === currentInnings && p.over === nextPredictOver
  );

  const latestCycleBalls = balls.filter(
    (b) => !scoreboard || (b.cycle === scoreboard.cycle && b.innings === scoreboard.innings)
  );
  const lastSixChips = latestCycleBalls.slice(0, 6).reverse();
  const latestBall = latestCycleBalls[0] || null;

  const totalMatchBalls = oversLimit * 6;
  const runsNeeded =
    scoreboard?.target !== null && scoreboard?.target !== undefined
      ? Math.max(0, scoreboard.target - scoreboard.runs)
      : null;
  const ballsRemaining = scoreboard ? Math.max(0, totalMatchBalls - scoreboard.legalBalls) : 0;
  const reqRunRate =
    runsNeeded !== null && ballsRemaining > 0
      ? Number((runsNeeded / (ballsRemaining / 6)).toFixed(2))
      : 0;
  const matchInsight = computeMatchInsight(scoreboard);

  useEffect(() => {
    if (runsNeeded === null || ballsRemaining <= 0) {
      prevRrrRef.current = null;
      setRrrDelta(0);
      return;
    }
    if (prevRrrRef.current !== null && prevRrrRef.current !== reqRunRate) {
      setRrrDelta(Number((reqRunRate - prevRrrRef.current).toFixed(2)));
    }
    prevRrrRef.current = reqRunRate;
  }, [reqRunRate, runsNeeded, ballsRemaining]);

  const activeInningsObj = snapshot
    ? currentInnings === 1
      ? snapshot.innings1
      : snapshot.innings2
    : null;
  const heroBatter = activeInningsObj?.activeBatter ?? latestBall?.batsman ?? null;
  const heroBowler = activeInningsObj?.activeBowler ?? latestBall?.bowler ?? null;

  const filteredBalls = balls.filter((b) => {
    if (feedFilter === "4") return b.runs === 4 && !b.isWicket;
    if (feedFilter === "6") return b.runs === 6 && !b.isWicket;
    if (feedFilter === "w") return b.isWicket;
    if (feedFilter === "extras") return Boolean(b.extraType);
    return true;
  });

  async function handleAuthSubmit(e: FormEvent) {
    e.preventDefault();
    setAuthBusy(true);
    setAuthError(null);
    try {
      const endpoint = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const payload =
        authMode === "signup"
          ? { name: authName, email: authEmail, password: authPassword }
          : { email: authEmail, password: authPassword };
      const res = await apiFetch<{ token: string; user: AuthUser }>(endpoint, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      saveAuth(res.token, res.user);
      setUser(res.user);
      setShowAuthModal(false);
      setAuthPassword("");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setAuthBusy(false);
    }
  }

  function handleLogout() {
    clearAuth();
    setUser(null);
    setMyPredictions([]);
  }

  async function handlePredict(bucket: Bucket) {
    if (!user) {
      setAuthMode("login");
      setShowAuthModal(true);
      return;
    }
    setPredBusy(true);
    setPredFeedback(null);
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/predictions`, {
        method: "POST",
        body: JSON.stringify({
          innings: currentInnings,
          over: nextPredictOver,
          bucket,
        }),
      });
      setPredFeedback({
        type: "success",
        text: `Locked "${bucket}" for Innings ${currentInnings}, Over ${nextPredictOver}!`,
      });
      await refreshMyPredictions();
    } catch (err) {
      setPredFeedback({
        type: "error",
        text: err instanceof Error ? err.message : "Could not submit prediction",
      });
    } finally {
      setPredBusy(false);
    }
  }

  async function handleChatSend(e: FormEvent) {
    e.preventDefault();
    if (!user) {
      setAuthMode("login");
      setShowAuthModal(true);
      return;
    }
    const text = chatInput.trim();
    if (!text) return;

    setChatBusy(true);
    setChatAlert(null);
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/chat`, {
        method: "POST",
        body: JSON.stringify({ text }),
      });
      setChatInput("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setChatAlert({
          type: "warn",
          text: "Rate limit reached (5 messages / 10 sec). Please wait a few seconds.",
        });
      } else if (err instanceof ApiError && err.status === 422) {
        setChatAlert({
          type: "error",
          text: `Blocked by AI Moderation (HTTP 422): ${err.message}`,
        });
      } else {
        setChatAlert({
          type: "error",
          text: err instanceof Error ? err.message : "Failed to send message",
        });
      }
    } finally {
      setChatBusy(false);
    }
  }

  async function submitQuestion(rawQuestion: string) {
    const q = rawQuestion.trim();
    if (!q || askBusy) return;
    setAskBusy(true);
    setAskError(null);
    setAskInput("");
    try {
      const res = await apiFetch<{ answer: string }>(`/api/matches/${MATCH_ID}/ask`, {
        method: "POST",
        body: JSON.stringify({ question: q }),
      });
      const ctx = scoreboard
        ? `Verified DB · ${scoreboard.battingTeam} ${scoreboard.runs}/${scoreboard.wickets} (${scoreboard.overs} overs) · CRR ${scoreboard.runRate.toFixed(2)}`
        : "Verified from live database";
      setAskHistory((prev) => [{ q, a: res.answer, ctx }, ...prev]);
    } catch (err) {
      setAskError(err instanceof Error ? err.message : "Could not reach match AI.");
    } finally {
      setAskBusy(false);
    }
  }

  function toggleVoiceAsk() {
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }

    const SpeechCtor =
      (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any })
        .SpeechRecognition ||
      (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any })
        .webkitSpeechRecognition;

    if (!SpeechCtor) {
      setAskError("Voice Ask works in Google Chrome or Microsoft Edge.");
      return;
    }

    try {
      const recognition = new SpeechCtor();
      recognition.lang = "en-IN";
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognitionRef.current = recognition;

      let finalTranscript = "";
      setAskError(null);
      setAskInput("");
      setListening(true);

      recognition.onresult = (event: any) => {
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const text = event.results[i][0]?.transcript || "";
          if (event.results[i].isFinal) {
            finalTranscript += text;
          } else {
            interim += text;
          }
        }
        setAskInput((finalTranscript + interim).trim());
      };

      recognition.onerror = (event: any) => {
        setListening(false);
        const code = event?.error;
        if (code === "not-allowed" || code === "service-not-allowed") {
          setAskError("Microphone permission blocked — allow mic from the browser address bar.");
        } else if (code === "no-speech") {
          setAskError("No speech detected. Tap the mic and speak clearly.");
        } else if (code === "audio-capture") {
          setAskError("No microphone found on this device.");
        } else if (code === "network") {
          setAskError("Voice recognition needs a stable internet connection.");
        } else if (code !== "aborted") {
          setAskError(`Voice error (${code || "unknown"}). Try typing or retry.`);
        }
      };

      recognition.onend = () => {
        setListening(false);
        const spoken = finalTranscript.trim();
        if (spoken) void submitQuestion(spoken);
      };

      recognition.start();
    } catch {
      setListening(false);
      setAskError("Could not start microphone. Please check browser permissions.");
    }
  }

  // Reusable Panel Renderers
  const renderFeed = () => (
    <>
      {summaries.length > 0 && (
        <section className="card summary-card" aria-label="AI Innings Summary">
          <div className="summary-top">
            <div style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
              <span className="summary-badge">
                <Sparkles size={11} aria-hidden="true" />
                {scoreboard && summaries[0].cycle < scoreboard.cycle
                  ? `Last Match #${summaries[0].cycle} · Inn ${summaries[0].innings}`
                  : `Completed · Inn ${summaries[0].innings}`}
              </span>
              <strong style={{ fontSize: "0.94rem", color: "#0f172a" }}>
                {summaries[0].battingTeam}
              </strong>
            </div>
            <span className="summary-score-pill">
              {summaries[0].score} ({summaries[0].overs} overs)
            </span>
          </div>

          <div className="summary-highlights">
            {summaries[0].highlights.map((h, i) => (
              <div key={i} className="summary-item">
                <span className="summary-num">{i + 1}</span>
                <span>{h}</span>
              </div>
            ))}
          </div>

          <div className="summary-foot">
            Verified DB stats · Updated {formatChatTime(summaries[0].createdAt)} · Current live: {scoreboard?.battingTeam || "—"} Inn {scoreboard?.innings ?? 1}
          </div>
        </section>
      )}

      <section className="card" aria-label="Ball by ball commentary">
        <div className="card-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Radio size={15} color="#059669" aria-hidden="true" /> Live Commentary
          </span>
          <div className="feed-controls">
            <span className="ball-seq">{filteredBalls.length} shown</span>
            <button
              type="button"
              className={`pause-btn ${feedPaused ? "paused" : ""}`}
              onClick={() => (feedPaused ? resumeLiveFeed() : setFeedPaused(true))}
            >
              {feedPaused ? "▶ Resume" : "⏸ Pause"}
            </button>
          </div>
        </div>

        <div className="filter-bar" role="group" aria-label="Filter commentary">
          {(
            [
              { id: "all", label: "All" },
              { id: "4", label: "4s" },
              { id: "6", label: "6s" },
              { id: "w", label: "Wickets" },
              { id: "extras", label: "Extras" },
            ] as { id: FeedFilter; label: string }[]
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              className={`filter-pill ${feedFilter === f.id ? "active" : ""}`}
              onClick={() => setFeedFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>

        {feedPaused && queuedBalls.length > 0 && (
          <button type="button" className="new-balls-pill" onClick={resumeLiveFeed}>
            ↓ {queuedBalls.length} new ball{queuedBalls.length > 1 ? "s" : ""} · Jump to Live
          </button>
        )}

        {balls.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="skeleton" style={{ height: 48 }} />
            <div className="skeleton" style={{ height: 48 }} />
            <div className="skeleton" style={{ height: 48 }} />
          </div>
        ) : filteredBalls.length === 0 ? (
          <div className="empty-state">No matching deliveries for this filter yet.</div>
        ) : (
          <div className="feed-list">
            {filteredBalls.map((ball, idx) => {
              const chip = getChipInfo(ball);
              const rowAccent = ball.isWicket
                ? "accent-wicket"
                : ball.runs === 6
                ? "accent-six"
                : ball.runs === 4
                ? "accent-four"
                : "";
              const isLatest = idx === 0 && !feedPaused && feedFilter === "all";
              const tagInfo = ball.isWicket
                ? { label: "WICKET", cls: "wicket" }
                : ball.extraType
                ? { label: ball.extraType === "wd" ? "WIDE" : "NO-BALL", cls: "extra" }
                : ball.runs === 6
                ? { label: "SIX", cls: "six" }
                : ball.runs === 4
                ? { label: "FOUR", cls: "four" }
                : ball.runs === 0
                ? { label: "DOT", cls: "dot" }
                : null;
              return (
                <article
                  key={ball.seq}
                  className={`ball-row ${rowAccent} ${isLatest ? "is-latest is-new" : ""}`}
                >
                  <span className={`ball-chip ${chip.cls}`} aria-label={getBallEventName(ball)}>
                    {chip.label}
                  </span>
                  <div className="ball-body">
                    <div className="ball-head">
                      <span>
                        {formatBallOver(ball)} · {ball.bowler} to {ball.batsman}
                        {isLatest && <span className="event-tag latest">Latest</span>}
                        {tagInfo && <span className={`event-tag ${tagInfo.cls}`}>{tagInfo.label}</span>}
                      </span>
                      <span className="ball-seq">#{ball.seq}</span>
                    </div>
                    <p className="ball-commentary">
                      {ball.commentary ||
                        (ball.isWicket
                          ? `WICKET! ${ball.bowler} removes ${ball.batsman}.`
                          : ball.extraType
                          ? `Extra delivery (${ball.extraType.toUpperCase()}) by ${ball.bowler}.`
                          : `${ball.batsman} scores ${ball.runs} run${ball.runs !== 1 ? "s" : ""} off ${ball.bowler}.`)}
                    </p>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </>
  );

  const renderScorecard = () => {
    if (!snapshot) {
      return (
        <section className="card">
          <div className="skeleton" style={{ height: 24, width: "45%", marginBottom: 14 }} />
          <div className="skeleton" style={{ height: 96, marginBottom: 14 }} />
          <div className="skeleton" style={{ height: 140 }} />
        </section>
      );
    }

    const allBattersTop = [...snapshot.innings1.batters, ...snapshot.innings2.batters]
      .sort((a, b) => b.runs - a.runs)
      .slice(0, 3);
    const maxBatRuns = Math.max(10, ...allBattersTop.map((b) => b.runs));
    const maxRate = Math.max(12, scoreboard?.runRate ?? 0, reqRunRate);
    const allBowlersTop = [...snapshot.innings1.bowlers, ...snapshot.innings2.bowlers]
      .sort((a, b) => b.wickets - a.wickets || a.economy - b.economy)
      .slice(0, 3);
    const maxWkts = Math.max(1, ...allBowlersTop.map((bw) => bw.wickets));

    return (
      <>
        {/* Advanced Match Analytics Card */}
        <section className="card" aria-label="Match Analytics">
          <div className="card-title">
            <span>Match Analytics</span>
            <span className="ball-seq">Live telemetry</span>
          </div>

          <div className="analytics-grid">
            <div className="analytics-box">
              <div className="analytics-title">
                <span>Momentum (Worm)</span>
                <span style={{ textTransform: "none", fontWeight: 600 }}>
                  <span style={{ color: "#059669" }}>
                    ● {snapshot.innings1.battingTeam.split(" ")[0]}
                  </span>{" "}
                  <span style={{ color: "#0284c7" }}>
                    ● {snapshot.innings2.battingTeam.split(" ")[0]}
                  </span>
                </span>
              </div>
              <WormChart
                innings1={snapshot.innings1}
                innings2={snapshot.innings2}
                oversLimit={snapshot.match.overs_limit}
              />
            </div>

            <div
              className="analytics-box"
              style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 12 }}
            >
              <div>
                <div className="analytics-title">
                  <span>{scoreboard?.target ? "CRR vs RRR" : "Current Run Rate"}</span>
                </div>
                <div className="rate-row">
                  <span className="rate-label">CRR</span>
                  <div className="rate-track">
                    <div
                      className="rate-fill-crr"
                      style={{ width: `${Math.min(100, ((scoreboard?.runRate ?? 0) / maxRate) * 100)}%` }}
                    />
                  </div>
                  <span>{(scoreboard?.runRate ?? 0).toFixed(2)}</span>
                </div>
                {scoreboard?.target ? (
                  <div className="rate-row">
                    <span className="rate-label">RRR</span>
                    <div className="rate-track">
                      <div
                        className="rate-fill-rrr"
                        style={{ width: `${Math.min(100, (reqRunRate / maxRate) * 100)}%` }}
                      />
                    </div>
                    <span>{reqRunRate.toFixed(2)}</span>
                    {rrrDelta !== 0 && (
                      <span className={`rrr-delta ${rrrDelta > 0 ? "up" : "down"}`}>
                        {rrrDelta > 0 ? `▲ +${rrrDelta}` : `▼ ${rrrDelta}`}
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="ball-seq" style={{ marginTop: 4 }}>
                    RRR updates live during Innings 2 chase
                  </div>
                )}
              </div>

              {allBattersTop.length > 0 && (
                <div>
                  <div className="analytics-title">Top Batters</div>
                  {allBattersTop.map((b, i) => (
                    <div
                      key={`${b.name}-${i}`}
                      className="compare-row"
                      style={{ gridTemplateColumns: "92px 1fr auto" }}
                      title={`SR ${b.strikeRate} · ${b.fours}×4, ${b.sixes}×6`}
                    >
                      <span className="compare-name">{b.name}</span>
                      <div className="compare-track">
                        <div
                          className={`compare-fill ${i === 0 ? "leader" : ""}`}
                          style={{ width: `${Math.max(8, (b.runs / maxBatRuns) * 100)}%` }}
                        />
                      </div>
                      <span style={{ textAlign: "right", fontWeight: 700, whiteSpace: "nowrap" }}>
                        {b.runs} ({b.balls}) · SR {b.strikeRate}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {allBowlersTop.length > 0 && (
                <div>
                  <div className="analytics-title">Top Bowlers</div>
                  {allBowlersTop.map((bw, i) => (
                    <div
                      key={`${bw.name}-${i}`}
                      className="compare-row"
                      style={{ gridTemplateColumns: "92px 1fr auto" }}
                      title={`Overs ${bw.overs} · Economy ${bw.economy}`}
                    >
                      <span className="compare-name">{bw.name}</span>
                      <div className="compare-track">
                        <div
                          className={`compare-fill ${i === 0 && bw.wickets > 0 ? "leader" : ""}`}
                          style={{ width: `${Math.max(10, (bw.wickets / maxWkts) * 100)}%` }}
                        />
                      </div>
                      <span style={{ textAlign: "right", fontWeight: 700, whiteSpace: "nowrap" }}>
                        {bw.wickets}/{bw.runs} · Eco {bw.economy}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {[snapshot.innings1, snapshot.innings2]
          .filter((inn) => inn.legalBalls > 0 || inn.runs > 0 || inn.innings === 1)
          .map((inn: InningsSummary) => {
            const overEntries = Object.entries(inn.overTotals)
              .map(([ov, runs]) => ({ ov: Number(ov), runs: Number(runs) }))
              .sort((a, b) => a.ov - b.ov);
            const maxOverRuns = Math.max(12, ...overEntries.map((o) => o.runs));
            const totalFours = inn.batters.reduce((s, b) => s + b.fours, 0);
            const totalSixes = inn.batters.reduce((s, b) => s + b.sixes, 0);
            const maxStandRuns = Math.max(10, ...(inn.partnerships || []).map((p) => p.runs));

            return (
              <section key={inn.innings} className="card" aria-label={`Innings ${inn.innings} scorecard`}>
                <div className="card-title">
                  <span>
                    {inn.battingTeam} <span className="ball-seq">(Inn {inn.innings})</span>
                  </span>
                  <span>
                    {inn.runs}/{inn.wickets} ({inn.overs} overs)
                  </span>
                </div>

                {overEntries.length > 0 && (
                  <div className="manhattan-wrap" aria-label="Runs per over chart">
                    <div className="manhattan-head">
                      <span>Runs Per Over</span>
                      <span className="manhattan-legend">
                        <span style={{ color: "#0284c7" }}>● 0-5</span>
                        <span style={{ color: "#059669" }}>● 6-10</span>
                        <span style={{ color: "#7c3aed" }}>● 11+</span>
                      </span>
                    </div>
                    <div className="manhattan-bars">
                      {overEntries.map((o) => {
                        const cls = o.runs <= 5 ? "low" : o.runs <= 10 ? "mid" : "high";
                        const pct = Math.max(10, Math.round((o.runs / maxOverRuns) * 100));
                        return (
                          <div key={o.ov} className="manhattan-col" title={`Over ${o.ov}: ${o.runs} runs`}>
                            <span className="manhattan-val">{o.runs}</span>
                            <div className={`manhattan-bar ${cls}`} style={{ height: `${pct}%` }} />
                          </div>
                        );
                      })}
                    </div>
                    <div className="manhattan-labels">
                      {overEntries.map((o) => (
                        <span key={o.ov}>Ov {o.ov}</span>
                      ))}
                    </div>
                  </div>
                )}

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Batter</th>
                        <th className="num">R</th>
                        <th className="num">B</th>
                        <th className="num">4s</th>
                        <th className="num">6s</th>
                        <th className="num">SR</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inn.batters.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ color: "#64748b" }}>No batting data yet</td>
                        </tr>
                      ) : (
                        inn.batters.map((b) => {
                          const isBattingNow =
                            inn.innings === currentInnings &&
                            !b.isOut &&
                            inn.activeBatter === b.name;
                          return (
                            <tr key={b.name} className={isBattingNow ? "row-active" : ""}>
                              <td>
                                {isBattingNow && <span className="live-dot-sm" aria-label="On strike" />}
                                {b.name}
                                {b.isOut ? (
                                  <span className="out-pill">OUT</span>
                                ) : (
                                  <span className="not-out-pill">NOT OUT</span>
                                )}
                              </td>
                              <td className="num"><strong>{b.runs}</strong></td>
                              <td className="num">{b.balls}</td>
                              <td className="num">{b.fours}</td>
                              <td className="num">{b.sixes}</td>
                              <td className="num">{b.strikeRate}</td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="extras-bar">
                  <span>
                    Extras: <strong>{inn.extras}</strong> · Boundaries:{" "}
                    <strong>{totalFours}×4, {totalSixes}×6</strong>
                  </span>
                  <span>
                    Total: <strong>{inn.runs}/{inn.wickets}</strong> ({inn.overs} overs · RR {inn.runRate.toFixed(2)})
                  </span>
                </div>

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Bowler</th>
                        <th className="num">O</th>
                        <th className="num">M</th>
                        <th className="num">R</th>
                        <th className="num">W</th>
                        <th className="num">Econ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inn.bowlers.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ color: "#64748b" }}>No bowling data yet</td>
                        </tr>
                      ) : (
                        inn.bowlers.map((bw) => {
                          const isBowlingNow =
                            inn.innings === currentInnings && inn.activeBowler === bw.name;
                          return (
                            <tr key={bw.name} className={isBowlingNow ? "row-active" : ""}>
                              <td>
                                {isBowlingNow && <span className="live-dot-sm" aria-label="Current bowler" />}
                                {bw.name}
                              </td>
                              <td className="num">{bw.overs}</td>
                              <td className="num">{bw.maidens ?? 0}</td>
                              <td className="num">{bw.runs}</td>
                              <td className="num"><strong>{bw.wickets}</strong></td>
                              <td className="num">{bw.economy}</td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {inn.fallOfWickets.length > 0 && (
                  <div className="card-subtitle" style={{ marginBottom: 4 }}>
                    <strong>Fall of wickets:</strong>{" "}
                    {inn.fallOfWickets
                      .map((f) => `${f.score} (${f.batsman}, ${f.over})`)
                      .join(" · ")}
                  </div>
                )}

                {inn.partnerships && inn.partnerships.length > 0 && (
                  <div className="partnership-list">
                    <div className="analytics-title" style={{ marginBottom: 2 }}>
                      <span>Wicket Stands</span>
                    </div>
                    {inn.partnerships.map((p) => (
                      <div key={p.wicketNo} className="partnership-row">
                        <span
                          style={{
                            fontWeight: 600,
                            color: "#334155",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          Wkt {p.wicketNo}: {p.batter}
                        </span>
                        <div className="partnership-track">
                          <div
                            className={`partnership-fill ${p.isActive ? "active" : ""}`}
                            style={{ width: `${Math.max(8, (p.runs / maxStandRuns) * 100)}%` }}
                          />
                        </div>
                        <span style={{ textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                          {p.runs} ({p.balls})
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
      </>
    );
  };

  const renderPredict = () => {
    const myNextPick = myPredictions.find(
      (p) => p.innings === currentInnings && p.over === nextPredictOver
    );
    const ballsLeftInCurrentOver = scoreboard ? 6 - (scoreboard.legalBalls % 6) : 6;
    const statusLabel = !canPredictThisInnings
      ? "LOCKED"
      : myNextPick
      ? myNextPick.scored
        ? "COMPLETED"
        : "SUBMITTED"
      : "OPEN";
    const statusCls = statusLabel.toLowerCase();

    return (
      <>
        <section className="card" aria-label="Over predictions">
          <div className="card-title">
            <span>Over {nextPredictOver} Prediction</span>
            <span className={`state-pill ${statusCls}`}>{statusLabel}</span>
          </div>
          <p className="card-subtitle" style={{ marginBottom: 8 }}>
            Innings {currentInnings} · Exact: <strong>+10 pts</strong> · Adjacent: <strong>+3 pts</strong> · One pick per over.
          </p>

          {canPredictThisInnings && (
            <div className="pred-countdown">
              {myNextPick
                ? `Pick saved: ${myNextPick.bucket} runs · Waiting for over to finish`
                : currentOverStarted
                ? `Locks in ${ballsLeftInCurrentOver} legal ball${ballsLeftInCurrentOver !== 1 ? "s" : ""}`
                : "Locks when first ball is bowled"}
            </div>
          )}

          {predFeedback && (
            <div className={`banner ${predFeedback.type === "success" ? "success" : "error"}`}>
              {predFeedback.type === "success" ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
              <span>{predFeedback.text}</span>
            </div>
          )}

          {!canPredictThisInnings ? (
            <div className="empty-state">Final over in progress. Next innings opens shortly!</div>
          ) : (
            <div className="bucket-grid">
              {(["0-5", "6-10", "11+"] as Bucket[]).map((bucket) => {
                const isSelected = myNextPick?.bucket === bucket;
                return (
                  <button
                    key={bucket}
                    type="button"
                    className={`bucket-btn ${isSelected ? "selected" : ""}`}
                    disabled={predBusy || alreadyPredictedNext}
                    onClick={() => void handlePredict(bucket)}
                  >
                    {bucket}
                    {isSelected ? " ✓" : ""}
                  </button>
                );
              })}
            </div>
          )}

          {!user && (
            <p className="card-subtitle" style={{ marginBottom: 0 }}>
              Log in or Sign up to lock your pick and climb the leaderboard.
            </p>
          )}

          {myPredictions.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="team-label" style={{ marginBottom: 6, color: "#0f172a" }}>Your Picks (This Match)</div>
              {myPredictions.map((p) => (
                <div key={p.id} className="list-row" style={{ alignItems: "flex-start" }}>
                  <div>
                    <div>
                      Inn {p.innings} · Ov {p.over} — <strong>{p.bucket}</strong>
                    </div>
                    {p.scored && p.actualRuns !== null && p.actualRuns !== undefined && (
                      <span className="lb-meta">
                        Actual: {p.actualRuns} runs ({p.actualBucket}) · COMPLETED
                      </span>
                    )}
                    {!p.scored && <span className="lb-meta">Status: SUBMITTED</span>}
                  </div>
                  <span style={{ color: p.scored ? (p.points > 0 ? "#059669" : "#64748b") : "#1d4ed8", fontWeight: 800 }}>
                    {p.scored ? `+${p.points} pts` : "Pending"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="card" aria-label="Leaderboard">
          <div className="card-title">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Trophy size={15} color="#d97706" aria-hidden="true" /> Live Leaderboard
            </span>
            <span className="ball-seq">All-time DB</span>
          </div>

          {leaderboard.length === 0 ? (
            <div className="empty-state">No scored predictions yet. Be first on the board!</div>
          ) : (
            leaderboard.map((entry) => {
              const isMe = user?.id === entry.userId;
              const acc = entry.accuracy ?? 0;
              const correct = entry.correctCount ?? 0;
              const scored = entry.scoredCount ?? 0;
              return (
                <div key={entry.userId} className={`list-row ${isMe ? "me" : ""}`}>
                  <div style={{ display: "flex", alignItems: "center" }}>
                    <span className={`rank-badge ${entry.rank <= 3 ? "top" : ""}`}>{entry.rank}</span>
                    <div>
                      <strong>{entry.name}</strong>
                      {isMe && <span className="not-out-pill">YOU</span>}
                      <span className="lb-meta">
                        {correct}/{scored} exact · {acc}% accuracy
                      </span>
                    </div>
                  </div>
                  <strong style={{ color: "#059669", fontVariantNumeric: "tabular-nums" }}>
                    {entry.points} pts
                  </strong>
                </div>
              );
            })
          )}
        </section>
      </>
    );
  };

  async function handleChatEditSave(messageId: number) {
    const text = editingChatText.trim();
    if (!text) return;
    setChatActionBusyId(messageId);
    setChatAlert(null);
    try {
      const res = await apiFetch<{ message: ChatMessage }>(
        `/api/matches/${MATCH_ID}/chat/${messageId}`,
        {
          method: "PATCH",
          body: JSON.stringify({ text }),
        }
      );
      setChatMessages((prev) => prev.map((m) => (m.id === messageId ? res.message : m)));
      setEditingChatId(null);
      setEditingChatText("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        setChatAlert({
          type: "error",
          text: `Edited message blocked by AI Moderation (HTTP 422): ${err.message}`,
        });
      } else if (err instanceof ApiError && err.status === 429) {
        setChatAlert({
          type: "warn",
          text: "Rate limit reached (5 messages / 10 sec). Please wait a few seconds.",
        });
      } else {
        setChatAlert({
          type: "error",
          text: err instanceof Error ? err.message : "Failed to update message",
        });
      }
    } finally {
      setChatActionBusyId(null);
    }
  }

  async function handleChatDelete(messageId: number) {
    setChatActionBusyId(messageId);
    setChatAlert(null);
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/chat/${messageId}`, {
        method: "DELETE",
      });
      setChatMessages((prev) => prev.filter((m) => m.id !== messageId));
      if (editingChatId === messageId) {
        setEditingChatId(null);
        setEditingChatText("");
      }
    } catch (err) {
      setChatAlert({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to delete message",
      });
    } finally {
      setChatActionBusyId(null);
    }
  }

  const renderChat = () => (
    <section className="card" aria-label="Fan chat">
      <div className="card-title">
        <span>Fan Chat</span>
        <span className="ball-seq">AI moderated · 5/10s</span>
      </div>

      {chatAlert && (
        <div
          className={`banner ${chatAlert.type}`}
          role="alert"
          style={{ justifyContent: "space-between", fontSize: "0.8rem" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{chatAlert.text}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss chat alert"
            onClick={() => setChatAlert(null)}
            style={{ background: "none", border: "none", cursor: "pointer", padding: 2 }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <div className="chat-box">
        {chatMessages.length === 0 ? (
          <div className="empty-state">Quiet stands so far — drop the first cheer!</div>
        ) : (
          chatMessages.map((msg) => {
            const isOwn = user?.id === msg.user_id;
            const isAdmin = user?.role === "admin";
            const msgAgeMs = nowMs - new Date(msg.created_at).getTime();
            const remainingSec = Math.max(0, Math.ceil((CHAT_EDIT_WINDOW_MS - msgAgeMs) / 1000));
            const canManage = Boolean(user && (isAdmin || (isOwn && remainingSec > 0)));
            const timeLeftLabel =
              remainingSec >= 60 ? `${Math.ceil(remainingSec / 60)}m left` : `${remainingSec}s left`;
            const isEditing = editingChatId === msg.id;
            const isBusy = chatActionBusyId === msg.id;

            return (
              <div key={msg.id} className={`chat-msg ${isOwn ? "own" : "other"}`}>
                <div className="chat-meta">
                  <span className="chat-author" style={{ marginBottom: 0 }}>
                    {isOwn ? "You" : msg.user_name}
                  </span>
                  <span className="chat-time">{formatChatTime(msg.created_at)}</span>
                </div>

                {isEditing ? (
                  <div className="chat-edit-row">
                    <input
                      type="text"
                      className="text-input"
                      style={{ padding: "7px 10px", fontSize: "0.82rem" }}
                      value={editingChatText}
                      onChange={(e) => setEditingChatText(e.target.value)}
                      maxLength={400}
                      aria-label="Edit chat message"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleChatEditSave(msg.id);
                        } else if (e.key === "Escape") {
                          setEditingChatId(null);
                          setEditingChatText("");
                        }
                      }}
                    />
                    <div className="chat-actions" style={{ marginTop: 0 }}>
                      <button
                        type="button"
                        className="chat-action-btn"
                        disabled={isBusy}
                        onClick={() => void handleChatEditSave(msg.id)}
                      >
                        {isBusy ? "Saving..." : "Save"}
                      </button>
                      <button
                        type="button"
                        className="chat-action-btn"
                        onClick={() => {
                          setEditingChatId(null);
                          setEditingChatText("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div>{msg.text}</div>
                    {canManage && (
                      <div className="chat-actions">
                        <button
                          type="button"
                          className="chat-action-btn"
                          disabled={isBusy}
                          onClick={() => {
                            setEditingChatId(msg.id);
                            setEditingChatText(msg.text);
                          }}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="chat-action-btn danger"
                          disabled={isBusy}
                          onClick={() => void handleChatDelete(msg.id)}
                        >
                          {isBusy ? "Deleting..." : "Delete"}
                        </button>
                        {!isAdmin && (
                          <span className="chat-time" style={{ marginLeft: 2 }}>
                            · {timeLeftLabel}
                          </span>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}
        <div ref={chatEndRef} />
      </div>

      <form className="input-row" onSubmit={handleChatSend}>
        <input
          type="text"
          className="text-input"
          placeholder={user ? "Cheer for your team..." : "Log in to chat..."}
          value={chatInput}
          onChange={(e) => setChatInput(e.target.value)}
          maxLength={400}
          aria-label="Chat message"
        />
        <button type="submit" className="send-btn" disabled={chatBusy}>
          <Send size={14} aria-hidden="true" />
          <span>{chatBusy ? "..." : "Send"}</span>
        </button>
      </form>
    </section>
  );
  const renderAsk = () => (
    <section className="card" aria-label="Ask the match AI">
      <div className="card-title">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Sparkles size={15} color="#059669" aria-hidden="true" /> Ask the Match
        </span>
        <span className="ball-seq">Grounded AI</span>
      </div>
      <p className="card-subtitle">
        Answers strictly from live DB stats — refuses out-of-scope questions.
      </p>

      <div className="sample-chips">
        {SAMPLE_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            className="chip-btn"
            onClick={() => void submitQuestion(q)}
          >
            {q}
          </button>
        ))}
      </div>

      {askError && (
        <div
          className="banner error"
          role="alert"
          style={{ justifyContent: "space-between", padding: "8px 11px", fontSize: "0.78rem" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{askError}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss voice or AI error"
            onClick={() => setAskError(null)}
            style={{ background: "none", border: "none", cursor: "pointer", padding: 2 }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <form
        className="input-row"
        onSubmit={(e) => {
          e.preventDefault();
          void submitQuestion(askInput);
        }}
      >
        <input
          type="text"
          className="text-input"
          placeholder={listening ? "Listening... speak now" : "Ask stats or tap mic..."}
          value={askInput}
          onChange={(e) => setAskInput(e.target.value)}
          maxLength={300}
          aria-label="Ask a question about the match"
        />
        <button
          type="button"
          className={`mic-btn ${listening ? "listening" : ""}`}
          onClick={toggleVoiceAsk}
          aria-label={listening ? "Stop voice input" : "Ask using voice"}
          title="Voice Ask"
        >
          {listening ? <MicOff size={15} /> : <Mic size={15} />}
        </button>
        <button type="submit" className="send-btn" disabled={askBusy}>
          <Sparkles size={14} aria-hidden="true" />
          <span>{askBusy ? "..." : "Ask"}</span>
        </button>
      </form>

      <div className="chat-box" style={{ marginTop: 12, marginBottom: 0 }}>
        {askBusy && (
          <div className="chat-msg other">
            <div className="chat-author">Match Analyst AI</div>
            <div className="typing-dots" aria-label="AI is thinking">
              <span />
              <span />
              <span />
            </div>
          </div>
        )}
        {askHistory.length === 0 && !askBusy ? (
          <div className="empty-state">Tap any question chip above or speak with the mic!</div>
        ) : (
          askHistory.map((item, idx) => (
            <div key={idx} className="chat-msg other" style={{ maxWidth: "100%" }}>
              <div className="chat-author">{item.q}</div>
              <div style={{ lineHeight: 1.48 }}>{item.a}</div>
              {item.ctx && <div className="ask-context-foot">{item.ctx}</div>}
            </div>
          ))
        )}
      </div>
    </section>
  );

  return (
    <div className="app-shell">
      <div className="sr-only" aria-live="polite">
        {srAnnouncement}
      </div>

      {/* Top Header */}
      <div className="header-wrap">
        <header className="topbar">
          <div className="brand">
            <div className="brand-dot" aria-hidden="true">
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="9.2" stroke="#ffffff" strokeWidth="1.9" />
                <path
                  d="M7.4 5.3c2.8 4.2 2.8 9.2 0 13.4M16.6 5.3c-2.8 4.2-2.8 9.2 0 13.4"
                  stroke="#a7f3d0"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
                <circle cx="12" cy="12" r="1.9" fill="#ffffff" />
              </svg>
            </div>
            <div className="brand-text">
              <span className="brand-title">Krikbuzz Live</span>
              <span className="brand-eyebrow">Real-Time AI Match Centre</span>
            </div>
          </div>

          <div className="topbar-actions">
            <span className={`status-pill ${connStatus}`} aria-label={`Connection status: ${connStatus}`}>
              {connStatus === "offline" ? (
                <WifiOff size={12} aria-hidden="true" />
              ) : (
                <span className="dot-pulse" aria-hidden="true" />
              )}
              {connStatus}
            </span>

            <div className="bell-anchor">
              <button
                type="button"
                className={`icon-btn ${notifyWickets ? "active" : ""}`}
                onClick={() => setShowAlertsMenu((s) => !s)}
                aria-label="Match alerts menu"
                aria-expanded={showAlertsMenu}
                title="Match Alerts"
              >
                {notifyWickets ? <Bell size={15} /> : <BellOff size={15} />}
              </button>

              {showAlertsMenu && (
                <div className="alerts-popover" role="menu" aria-label="Wicket and key match alerts">
                  <div className="alerts-head">
                    <span>Match Alerts</span>
                    <button
                      type="button"
                      className={`pause-btn ${notifyWickets ? "" : "paused"}`}
                      onClick={() => void toggleWicketNotifications()}
                    >
                      {notifyWickets ? "Alerts ON" : "Enable"}
                    </button>
                  </div>
                  {balls.filter((b) => b.isWicket || b.runs === 6).slice(0, 3).length === 0 ? (
                    <div className="alerts-item" style={{ color: "#64748b" }}>
                      No wickets or sixes yet in recent deliveries.
                    </div>
                  ) : (
                    balls
                      .filter((b) => b.isWicket || b.runs === 6)
                      .slice(0, 3)
                      .map((ev) => (
                        <button
                          key={ev.seq}
                          type="button"
                          className="alerts-item"
                          style={{ width: "100%", border: "none", textAlign: "left", cursor: "pointer" }}
                          onClick={() => {
                            setMainTab("feed");
                            setMobileTab("feed");
                            setShowAlertsMenu(false);
                          }}
                        >
                          <strong style={{ color: ev.isWicket ? "#b91c1c" : "#6d28d9" }}>
                            {ev.isWicket ? "WICKET" : "SIX"}
                          </strong>{" "}
                          · {formatBallOver(ev)} — {ev.batsman} ({ev.bowler})
                        </button>
                      ))
                  )}
                </div>
              )}
            </div>

            {user ? (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span
                  className="status-pill"
                  style={{
                    textTransform: "none",
                    letterSpacing: 0,
                    padding: "4px 10px 4px 5px",
                    fontSize: "0.78rem",
                    color: "#0f172a",
                  }}
                >
                  <span
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: "999px",
                      background: "linear-gradient(135deg, #10b981, #047857)",
                      color: "#fff",
                      display: "inline-grid",
                      placeItems: "center",
                      fontSize: "0.7rem",
                      fontWeight: 800,
                    }}
                  >
                    {user.name.charAt(0).toUpperCase()}
                  </span>
                  <span>{user.name.split(" ")[0]}</span>
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={handleLogout}
                  aria-label="Log out"
                  title="Log out"
                >
                  <LogOut size={14} />
                </button>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className="auth-btn"
                  onClick={() => {
                    setAuthMode("login");
                    setAuthError(null);
                    setShowAuthModal(true);
                  }}
                >
                  <LogIn size={14} />
                  <span>Log In</span>
                </button>
                <button
                  type="button"
                  className="auth-btn primary"
                  onClick={() => {
                    setAuthMode("signup");
                    setAuthError(null);
                    setShowAuthModal(true);
                  }}
                >
                  <span>Sign Up</span>
                </button>
              </>
            )}
          </div>
        </header>

        <div className="match-info-strip" aria-label="Match information">
          <div>
            <div className="match-info-eyebrow">India AI Premier League</div>
            <div className="match-info-title">
              Match ID: {MATCH_ID} · Cycle #{scoreboard?.cycle ?? 1}
            </div>
          </div>
          <span className="innings-pill">Innings {scoreboard?.innings ?? 1}</span>
        </div>

        {isOfflineCache && (
          <div className="offline-strip" role="status">
            <WifiOff size={15} style={{ marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
            <div>
              <strong>Offline mode</strong>
              <span>
                Showing cached scorecard
                {lastSyncedAt ? ` · Last synced: ${formatChatTime(lastSyncedAt)}` : ""}
              </span>
            </div>
          </div>
        )}
      </div>

      {errorMsg && (
        <div className="banner error" role="alert" style={{ justifyContent: "space-between" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{errorMsg}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setErrorMsg(null)}
            style={{ background: "none", border: "none", cursor: "pointer", padding: 2 }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {flash && (
        <div className={`event-flash ${flash.cls}`} role="status">
          {flash.text}
        </div>
      )}

      {/* Sleek Horizontal Emerald Score Banner */}
      <section className="hero-card" aria-label="Live Scoreboard">
        <div className="hero-layout">
          <div>
            <div className="match-meta">
              <span>
                {scoreboard?.battingTeam || "Team A"} vs {scoreboard?.bowlingTeam || "Team B"}
              </span>
              <span className="meta-pill">{scoreboard?.oversLimit ?? 5} Overs Format</span>
            </div>
            <div className="score-row">
              <div>
                <div className="team-label">{scoreboard?.battingTeam || "Loading match..."}</div>
                <div key={scorePopKey} className={`big-score ${scorePopKey > 0 ? "score-pop" : ""}`}>
                  {scoreboard ? `${scoreboard.runs}/${scoreboard.wickets}` : "--/-"}
                  <span className="big-overs">({scoreboard?.overs ?? "0.0"} overs)</span>
                </div>
                {runsNeeded !== null && (
                  <div style={{ fontSize: "0.78rem", color: "#d1fae5", marginTop: 6, fontWeight: 600 }}>
                    {runsNeeded === 0
                      ? "Target chased!"
                      : ballsRemaining === 0
                      ? "Innings complete"
                      : `Need ${runsNeeded} runs in ${ballsRemaining} balls · RRR ${reqRunRate.toFixed(2)}`}
                  </div>
                )}
                {(heroBatter || heroBowler) && (
                  <div className="hero-players">
                    {heroBatter && (
                      <span className="hero-player-chip">
                        <span className="role-tag">ON STRIKE</span>
                        <strong>{heroBatter}</strong>
                      </span>
                    )}
                    {heroBowler && (
                      <span className="hero-player-chip">
                        <span className="role-tag">BOWL</span>
                        <strong>{heroBowler}</strong>
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="hero-stats">
            <div className="hero-stat-box">
              <span>Run Rate</span>
              <strong>{scoreboard ? scoreboard.runRate.toFixed(2) : "0.00"}</strong>
            </div>
            {scoreboard?.target ? (
              <div className="hero-stat-box">
                <span>Target</span>
                <strong>{scoreboard.target}</strong>
              </div>
            ) : (
              <div className="hero-stat-box">
                <span>Bowling</span>
                <strong>{scoreboard?.bowlingTeam || "TBD"}</strong>
              </div>
            )}
          </div>

          <div className="over-strip" aria-label="Recent deliveries">
            <span className="over-strip-label">Recent</span>
            {lastSixChips.length === 0 ? (
              <span className="over-strip-label">Waiting...</span>
            ) : (
              lastSixChips.map((b) => {
                const chip = getChipInfo(b);
                const eventName = getBallEventName(b);
                return (
                  <span
                    key={b.seq}
                    className={`ball-chip ${chip.cls}`}
                    title={`${eventName} · ${b.bowler} to ${b.batsman}`}
                    aria-label={`${eventName} by ${b.batsman}`}
                  >
                    {chip.label}
                  </span>
                );
              })
            )}
          </div>
        </div>

        {matchInsight && matchInsight.mode === "winprob" && (
          <div className="insight-strip" aria-label="Live win probability">
            <div className="insight-head">
              <span className="insight-tag">Estimated Win Probability</span>
              <span>Match Model</span>
            </div>
            <div className="winprob-track">
              <div className="winprob-fill-chase" style={{ width: `${matchInsight.chasePct}%` }} />
              <div className="winprob-fill-defend" style={{ width: `${matchInsight.defendPct}%` }} />
            </div>
            <div className="winprob-labels">
              <span>{matchInsight.battingTeam} {matchInsight.chasePct}%</span>
              <span>{matchInsight.defendPct}% {matchInsight.bowlingTeam}</span>
            </div>
            <div className="insight-disclaimer">
              Estimated probability: sigmoid((CRR − RRR) × 0.28 + (wkts in hand − 3) × 0.35) · live match stats, not a guaranteed outcome.
            </div>
          </div>
        )}

        {matchInsight && matchInsight.mode === "projected" && (
          <div className="insight-strip" aria-label="Projected innings score">
            <div className="insight-head">
              <span className="insight-tag">Projected Total</span>
              <span>
                {matchInsight.projected > 0
                  ? `~${matchInsight.projected} runs · ${matchInsight.wicketsInHand} wkts in hand`
                  : "Calculating after first ball..."}
              </span>
            </div>
            <div className="winprob-track">
              <div className="proj-fill" style={{ width: `${matchInsight.progressPct}%` }} />
            </div>
          </div>
        )}
      </section>

      {/* DESKTOP: 2-Column Side-by-Side Pro Dashboard */}
      {isDesktop ? (
        <main className="dashboard-grid">
          <div className="main-col">
            <nav className="tabs cols-2" role="tablist" aria-label="Match feed and scorecard">
              <button
                role="tab"
                aria-selected={mainTab === "feed"}
                className={`tab-btn ${mainTab === "feed" ? "active" : ""}`}
                onClick={() => setMainTab("feed")}
              >
                <Activity size={16} aria-hidden="true" />
                <span>Live Feed</span>
              </button>
              <button
                role="tab"
                aria-selected={mainTab === "scorecard"}
                className={`tab-btn ${mainTab === "scorecard" ? "active" : ""}`}
                onClick={() => setMainTab("scorecard")}
              >
                <BarChart3 size={16} aria-hidden="true" />
                <span>Scorecard</span>
              </button>
            </nav>

            {mainTab === "feed" ? renderFeed() : renderScorecard()}
          </div>

          <aside className="side-col">
            <nav className="tabs cols-3" role="tablist" aria-label="Fan hub">
              <button
                role="tab"
                aria-selected={sideTab === "ask"}
                className={`tab-btn ${sideTab === "ask" ? "active" : ""}`}
                onClick={() => setSideTab("ask")}
              >
                <Sparkles size={15} aria-hidden="true" />
                <span>Ask AI</span>
              </button>
              <button
                role="tab"
                aria-selected={sideTab === "predict"}
                className={`tab-btn ${sideTab === "predict" ? "active" : ""}`}
                onClick={() => setSideTab("predict")}
              >
                <Trophy size={15} aria-hidden="true" />
                <span>Predict</span>
              </button>
              <button
                role="tab"
                aria-selected={sideTab === "chat"}
                className={`tab-btn ${sideTab === "chat" ? "active" : ""}`}
                onClick={() => setSideTab("chat")}
              >
                <MessageSquare size={15} aria-hidden="true" />
                <span>Chat</span>
              </button>
            </nav>

            {sideTab === "ask" && renderAsk()}
            {sideTab === "predict" && renderPredict()}
            {sideTab === "chat" && renderChat()}
          </aside>
        </main>
      ) : (
        <main>
          <nav className="tabs cols-5" role="tablist" aria-label="Match sections">
            <button
              role="tab"
              aria-selected={mobileTab === "feed"}
              className={`tab-btn ${mobileTab === "feed" ? "active" : ""}`}
              onClick={() => setMobileTab("feed")}
            >
              <Activity size={16} aria-hidden="true" />
              <span>Live</span>
            </button>
            <button
              role="tab"
              aria-selected={mobileTab === "predict"}
              className={`tab-btn ${mobileTab === "predict" ? "active" : ""}`}
              onClick={() => setMobileTab("predict")}
            >
              <Trophy size={16} aria-hidden="true" />
              <span>Predict</span>
            </button>
            <button
              role="tab"
              aria-selected={mobileTab === "chat"}
              className={`tab-btn ${mobileTab === "chat" ? "active" : ""}`}
              onClick={() => setMobileTab("chat")}
            >
              <MessageSquare size={16} aria-hidden="true" />
              <span>Chat</span>
            </button>
            <button
              role="tab"
              aria-selected={mobileTab === "ask"}
              className={`tab-btn ${mobileTab === "ask" ? "active" : ""}`}
              onClick={() => setMobileTab("ask")}
            >
              <Sparkles size={16} aria-hidden="true" />
              <span>Ask AI</span>
            </button>
            <button
              role="tab"
              aria-selected={mobileTab === "scorecard"}
              className={`tab-btn ${mobileTab === "scorecard" ? "active" : ""}`}
              onClick={() => setMobileTab("scorecard")}
            >
              <BarChart3 size={16} aria-hidden="true" />
              <span>Score</span>
            </button>
          </nav>

          {mobileTab === "feed" && renderFeed()}
          {mobileTab === "predict" && renderPredict()}
          {mobileTab === "chat" && renderChat()}
          {mobileTab === "ask" && renderAsk()}
          {mobileTab === "scorecard" && renderScorecard()}
        </main>
      )}

      <footer className="app-footer">
        Krikbuzz Live · Real-Time WebSockets · Grounded AI Match Centre
      </footer>

      {/* Auth Modal */}
      {showAuthModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Sign in or Sign up">
          <div className="modal-card">
            <div className="card-title">
              <span>{authMode === "signup" ? "Create Fan Account" : "Welcome Back"}</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setShowAuthModal(false)}
                aria-label="Close modal"
              >
                <X size={15} />
              </button>
            </div>

            {authError && (
              <div className="banner error">
                <AlertTriangle size={15} />
                <span>{authError}</span>
              </div>
            )}

            <form className="modal-form" onSubmit={handleAuthSubmit}>
              {authMode === "signup" && (
                <input
                  type="text"
                  className="text-input"
                  placeholder="Your name"
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  required
                />
              )}
              <input
                type="email"
                className="text-input"
                placeholder="Email address"
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                required
              />
              <input
                type="password"
                className="text-input"
                placeholder="Password (min 6 chars)"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                required
                minLength={6}
              />
              <button type="submit" className="send-btn" style={{ padding: "11px" }} disabled={authBusy}>
                {authBusy
                  ? "Please wait..."
                  : authMode === "signup"
                  ? "Sign Up as Fan"
                  : "Log In"}
              </button>
            </form>

            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setAuthMode(authMode === "signup" ? "login" : "signup");
                setAuthError(null);
              }}
            >
              {authMode === "signup"
                ? "Already have an account? Log In"
                : "New here? Create a fan account"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}