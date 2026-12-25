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
  PredictionItem,
  Scoreboard,
  StoredSummary,
} from "./types";

type TabId = "feed" | "predict" | "chat" | "ask" | "scorecard";
type MainTab = "feed" | "scorecard";
type SideTab = "ask" | "predict" | "chat";
type ConnStatus = "connecting" | "live" | "reconnecting" | "offline";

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

function formatBallOver(ball: BallItem): string {
  if (!ball.isLegal) {
    return `${ball.over - 1}.${ball.ballInOver - 1} (${ball.extraType?.toUpperCase() || "EX"})`;
  }
  if (ball.ballInOver === 6) {
    return `${ball.over}.0`;
  }
  return `${ball.over - 1}.${ball.ballInOver}`;
}
function computeMatchInsight(scoreboard: Scoreboard | null) {
  if (!scoreboard) return null;
  const totalBalls = scoreboard.oversLimit * 6;
  const ballsLeft = Math.max(0, totalBalls - scoreboard.legalBalls);
  const wicketsInHand = Math.max(0, 6 - scoreboard.wickets);

  // Innings 1 -> Projected score + innings progress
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

  // Innings 2 -> Live deterministic Win Probability (logistic model)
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
  const feedPausedRef = useRef(false);

  useEffect(() => {
    feedPausedRef.current = feedPaused;
  }, [feedPaused]);

  // Clicking a wicket notification switches straight to Live Feed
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
  const [summaries, setSummaries] = useState<StoredSummary[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [myPredictions, setMyPredictions] = useState<PredictionItem[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  const [flash, setFlash] = useState<{ text: string; cls: "four" | "six" | "wicket" } | null>(null);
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

  // Chat state
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatAlert, setChatAlert] = useState<string | null>(null);

  // Ask AI + Voice state
  const [askInput, setAskInput] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askHistory, setAskHistory] = useState<{ q: string; a: string }[]>([]);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<any>(null);

  // Wicket Push Notification toggle
  const [notifyWickets, setNotifyWickets] = useState(false);
  const notifyRef = useRef(false);

  const lastSeqRef = useRef(0);
  const snapshotRef = useRef<MatchSnapshot | null>(null);
  const ballsRef = useRef<BallItem[]>([]);
  const scorecardOpenRef = useRef(false);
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
    const isOpen = isDesktop ? mainTab === "scorecard" : mobileTab === "scorecard";
    scorecardOpenRef.current = isOpen;
    if (isOpen) {
      void refreshSnapshot();
    }
  }, [isDesktop, mainTab, mobileTab]);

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
          icon: "/icon.svg",
          data: { url: "/" },
        });
        return;
      }
    } catch {
      // Fallback to in-tab Notification API
    }
    const n = new Notification(title, { body, icon: "/icon.svg" });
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
      saveOfflineSnapshot(snap, ballsRef.current);
    } catch {
      // Keep cached state safely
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

  // Initial load + Offline hydration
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
          } else if (msg.type === "ball") {
            const incoming = normalizeBall(msg);
            if (incoming.seq > lastSeqRef.current) {
              lastSeqRef.current = incoming.seq;
            }
            if (msg.scoreboard) {
              setScoreboard(msg.scoreboard);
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

  // Predictions math
  const currentInnings = scoreboard?.innings ?? 1;
  const completedOvers = scoreboard ? Math.floor(scoreboard.legalBalls / 6) : 0;
  const currentOverStarted = scoreboard ? scoreboard.legalBalls % 6 > 0 : false;
  const nextPredictOver = completedOvers + (currentOverStarted ? 2 : 1);
  const oversLimit = scoreboard?.oversLimit ?? 5;
  const canPredictThisInnings = nextPredictOver <= oversLimit;
  const alreadyPredictedNext = myPredictions.some(
    (p) => p.innings === currentInnings && p.over === nextPredictOver
  );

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
        setChatAlert("Rate limit reached (5 messages / 10 sec). Slow down a bit!");
      } else if (err instanceof ApiError && err.status === 422) {
        setChatAlert(`Blocked by AI Moderation: ${err.message}`);
      } else {
        setChatAlert(err instanceof Error ? err.message : "Failed to send message");
      }
    } finally {
      setChatBusy(false);
    }
  }

  async function submitQuestion(rawQuestion: string) {
    const q = rawQuestion.trim();
    if (!q || askBusy) return;
    setAskBusy(true);
    setAskInput("");
    try {
      const res = await apiFetch<{ answer: string }>(`/api/matches/${MATCH_ID}/ask`, {
        method: "POST",
        body: JSON.stringify({ question: q }),
      });
      setAskHistory((prev) => [{ q, a: res.answer }, ...prev]);
    } catch (err) {
      setAskHistory((prev) => [
        { q, a: err instanceof Error ? err.message : "Could not reach match AI." },
        ...prev,
      ]);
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
      setErrorMsg("Voice Ask works in Google Chrome or Microsoft Edge.");
      return;
    }

    try {
      const recognition = new SpeechCtor();
      recognition.lang = "en-IN";
      recognition.interimResults = true; // Shows words LIVE as you speak!
      recognition.maxAlternatives = 1;
      recognitionRef.current = recognition;

      let finalTranscript = "";
      setErrorMsg(null);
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
          setErrorMsg("Microphone permission blocked — allow mic from the browser address bar.");
        } else if (code === "no-speech") {
          setErrorMsg("No speech detected. Tap the mic and speak clearly.");
        } else if (code === "audio-capture") {
          setErrorMsg("No microphone found on this device.");
        } else if (code === "network") {
          setErrorMsg("Voice recognition needs a stable internet connection.");
        } else if (code !== "aborted") {
          setErrorMsg(`Voice error (${code || "unknown"}). Please try typing or retry.`);
        }
      };

      recognition.onend = () => {
        setListening(false);
        const spoken = finalTranscript.trim();
        if (spoken) {
          void submitQuestion(spoken);
        }
      };

      recognition.start();
    } catch {
      setListening(false);
      setErrorMsg("Could not start microphone. Please check browser permissions.");
    }
  }

  const latestCycleBalls = balls.filter(
    (b) => !scoreboard || b.cycle === scoreboard.cycle
  );
  const lastSixChips = latestCycleBalls.slice(0, 6).reverse();
 const totalMatchBalls = (scoreboard?.oversLimit ?? 5) * 6;
const runsNeeded =
  scoreboard?.target !== null && scoreboard?.target !== undefined
    ? Math.max(0, scoreboard.target - scoreboard.runs)
    : null;
const ballsRemaining = scoreboard ? Math.max(0, totalMatchBalls - scoreboard.legalBalls) : 0;
const reqRunRate =
  runsNeeded !== null && ballsRemaining > 0
    ? (runsNeeded / (ballsRemaining / 6)).toFixed(2)
    : "0.00";
    const matchInsight = computeMatchInsight(scoreboard);

  // Reusable Panel Renderers (mounted ONLY once via isDesktop!)
  const renderFeed = () => (
    <>
      {summaries.length > 0 && (
        <section className="card summary-card" aria-label="AI Innings Summary">
          <div className="card-title">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Sparkles size={15} color="#059669" aria-hidden="true" />
              Innings Summary — {summaries[0].battingTeam}
            </span>
            <span>
              {summaries[0].score} ({summaries[0].overs})
            </span>
          </div>
          <ul className="summary-list">
            {summaries[0].highlights.map((h, i) => (
              <li key={i}>{h}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="card" aria-label="Ball by ball commentary">
        <div className="card-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Radio size={15} color="#059669" aria-hidden="true" /> Live Commentary
          </span>
          <div className="feed-controls">
            <span className="ball-seq">{balls.length} balls</span>
            <button
              type="button"
              className={`pause-btn ${feedPaused ? "paused" : ""}`}
              onClick={() => (feedPaused ? resumeLiveFeed() : setFeedPaused(true))}
            >
              {feedPaused ? "▶ Resume" : "⏸ Pause"}
            </button>
          </div>
        </div>

        {feedPaused && queuedBalls.length > 0 && (
          <button type="button" className="new-balls-pill" onClick={resumeLiveFeed}>
            ↓ {queuedBalls.length} new ball{queuedBalls.length > 1 ? "s" : ""} · Jump to Live
          </button>
        )}

        {balls.length === 0 ? (
          <div className="empty-state">Waiting for live deliveries from the match simulator...</div>
        ) : (
          <div className="feed-list">
            {balls.map((ball, idx) => {
              const chip = getChipInfo(ball);
              const rowAccent = ball.isWicket
                ? "accent-wicket"
                : ball.runs === 6
                ? "accent-six"
                : ball.runs === 4
                ? "accent-four"
                : "";
              return (
                <article
                  key={ball.seq}
                  className={`ball-row ${rowAccent} ${idx === 0 && !feedPaused ? "is-new" : ""}`}
                >
                  <span className={`ball-chip ${chip.cls}`}>{chip.label}</span>
                  <div className="ball-body">
                    <div className="ball-head">
                      <span>
                        {formatBallOver(ball)} · {ball.bowler} to {ball.batsman}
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

  const renderScorecard = () =>
    snapshot ? (
      <>
        {[snapshot.innings1, snapshot.innings2]
          .filter((inn) => inn.legalBalls > 0 || inn.runs > 0 || inn.innings === 1)
          .map((inn: InningsSummary) => {
            const overEntries = Object.entries(inn.overTotals)
              .map(([ov, runs]) => ({ ov: Number(ov), runs: Number(runs) }))
              .sort((a, b) => a.ov - b.ov);
            const maxOverRuns = Math.max(12, ...overEntries.map((o) => o.runs));

            return (
              <section key={inn.innings} className="card" aria-label={`Innings ${inn.innings} scorecard`}>
                <div className="card-title">
                  <span>
                    {inn.battingTeam} <span className="ball-seq">(Inn {inn.innings})</span>
                  </span>
                  <span>
                    {inn.runs}/{inn.wickets} ({inn.overs})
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
                        inn.batters.map((b) => (
                          <tr key={b.name}>
                            <td>
                              {b.name}
                              {!b.isOut && <span className="not-out-pill">NOT OUT</span>}
                            </td>
                            <td className="num"><strong>{b.runs}</strong></td>
                            <td className="num">{b.balls}</td>
                            <td className="num">{b.fours}</td>
                            <td className="num">{b.sixes}</td>
                            <td className="num">{b.strikeRate}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="extras-bar">
                  <span>Extras: <strong>{inn.extras}</strong></span>
                  <span>
                    Total: <strong>{inn.runs}/{inn.wickets}</strong> ({inn.overs} ov · RR {inn.runRate.toFixed(2)})
                  </span>
                </div>

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Bowler</th>
                        <th className="num">O</th>
                        <th className="num">R</th>
                        <th className="num">W</th>
                        <th className="num">Econ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inn.bowlers.length === 0 ? (
                        <tr>
                          <td colSpan={5} style={{ color: "#64748b" }}>No bowling data yet</td>
                        </tr>
                      ) : (
                        inn.bowlers.map((bw) => (
                          <tr key={bw.name}>
                            <td>{bw.name}</td>
                            <td className="num">{bw.overs}</td>
                            <td className="num">{bw.runs}</td>
                            <td className="num"><strong>{bw.wickets}</strong></td>
                            <td className="num">{bw.economy}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {inn.fallOfWickets.length > 0 && (
                  <div className="card-subtitle" style={{ marginBottom: 0 }}>
                    <strong>Fall of wickets:</strong>{" "}
                    {inn.fallOfWickets
                      .map((f) => `${f.score} (${f.batsman}, ${f.over})`)
                      .join(" · ")}
                  </div>
                )}
              </section>
            );
          })}
      </>
    ) : (
      <div className="card empty-state">Scorecard is loading...</div>
    );
  const renderPredict = () => (
    <>
      <section className="card" aria-label="Over predictions">
        <div className="card-title">
          <span>Over {nextPredictOver} Prediction</span>
          <span className="ball-seq">Inn {currentInnings}</span>
        </div>
        <p className="card-subtitle">
          Exact bucket: <strong>+10 pts</strong> · Adjacent: <strong>+3 pts</strong>. Locks when over starts.
        </p>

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
            {(["0-5", "6-10", "11+"] as Bucket[]).map((bucket) => (
              <button
                key={bucket}
                type="button"
                className="bucket-btn"
                disabled={predBusy || alreadyPredictedNext}
                onClick={() => void handlePredict(bucket)}
              >
                {bucket}
              </button>
            ))}
          </div>
        )}

        {!user && (
          <p className="card-subtitle" style={{ marginBottom: 0 }}>
            Sign in to lock your pick and climb the leaderboard.
          </p>
        )}

        {myPredictions.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div className="team-label" style={{ marginBottom: 6 }}>Your Picks</div>
            {myPredictions.map((p) => (
              <div key={p.id} className="list-row">
                <span>
                  Inn {p.innings} · Ov {p.over} — <strong>{p.bucket}</strong>
                </span>
                <span style={{ color: p.scored ? "#059669" : "#d97706", fontWeight: 700 }}>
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
            <Trophy size={15} color="#d97706" aria-hidden="true" /> Leaderboard
          </span>
        </div>

        {leaderboard.length === 0 ? (
          <div className="empty-state">No scored predictions yet. Be first on the board!</div>
        ) : (
          leaderboard.map((entry) => (
            <div key={entry.userId} className="list-row">
              <span>
                <span className={`rank-badge ${entry.rank <= 3 ? "top" : ""}`}>{entry.rank}</span>
                <strong>{entry.name}</strong>
              </span>
              <strong style={{ color: "#059669" }}>{entry.points} pts</strong>
            </div>
          ))
        )}
      </section>
    </>
  );

  const renderChat = () => (
    <section className="card" aria-label="Fan chat">
      <div className="card-title">
        <span>Fan Chat</span>
        <span className="ball-seq">AI moderated · 5/10s</span>
      </div>

      {chatAlert && (
        <div className="banner warn" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{chatAlert}</span>
        </div>
      )}

      <div className="chat-box">
        {chatMessages.length === 0 ? (
          <div className="empty-state">Quiet stands so far — drop the first cheer!</div>
        ) : (
          chatMessages.map((msg) => (
            <div key={msg.id} className="chat-msg">
              <div className="chat-author">{msg.user_name}</div>
              <div>{msg.text}</div>
            </div>
          ))
        )}
        <div ref={chatEndRef} />
      </div>

      <form className="input-row" onSubmit={handleChatSend}>
        <input
          type="text"
          className="text-input"
          placeholder={user ? "Cheer for your team..." : "Sign in to chat..."}
          value={chatInput}
          onChange={(e) => setChatInput(e.target.value)}
          maxLength={400}
          aria-label="Chat message"
        />
        <button type="submit" className="send-btn" disabled={chatBusy}>
          <Send size={14} aria-hidden="true" />
          <span>Send</span>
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
        {askHistory.length === 0 ? (
          <div className="empty-state">Tap any question chip above or speak with the mic!</div>
        ) : (
          askHistory.map((item, idx) => (
            <div key={idx} className="chat-msg">
              <div className="chat-author">{item.q}</div>
              <div style={{ lineHeight: 1.48 }}>{item.a}</div>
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
          <span>Krikbuzz Live</span>
          <span className="brand-sub">Real-Time AI Match Centre</span>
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

          <button
            type="button"
            className={`icon-btn ${notifyWickets ? "active" : ""}`}
            onClick={toggleWicketNotifications}
            aria-label={notifyWickets ? "Disable wicket notifications" : "Enable wicket notifications"}
            title="Wicket Alerts"
          >
            {notifyWickets ? <Bell size={15} /> : <BellOff size={15} />}
          </button>

          {user ? (
         <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
           <span
             className="status-pill"
             style={{
               textTransform: "none",
               letterSpacing: 0,
               padding: "4px 11px 4px 5px",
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

      {/* Banners */}
      {isOfflineCache && (
        <div className="banner warn" role="status">
          <WifiOff size={15} aria-hidden="true" />
          <span>Offline mode — showing last cached scorecard. Live updates resume automatically.</span>
        </div>
      )}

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
              <span>{snapshot?.match.title || "India AI Premier League"}</span>
              <span className="meta-pill">
                Inn {scoreboard?.innings ?? 1} · {scoreboard?.oversLimit ?? 5} Ov
              </span>
            </div>
            <div className="score-row">
              <div>
                <div className="team-label">{scoreboard?.battingTeam || "Loading match..."}</div>
                <div className="big-score">
                  {scoreboard ? `${scoreboard.runs}/${scoreboard.wickets}` : "--/-"}
                  <span className="big-overs">({scoreboard?.overs ?? "0.0"} ov)</span>
                </div>
                {runsNeeded !== null && (
                <div style={{ fontSize: "0.78rem", color: "#d1fae5", marginTop: 6, fontWeight: 600 }}>
                  {runsNeeded === 0
                    ? "Target chased!"
                    : ballsRemaining === 0
                    ? "Innings complete"
                    : `Need ${runsNeeded} runs in ${ballsRemaining} balls · RRR ${reqRunRate}`}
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
                return (
                  <span key={b.seq} className={`ball-chip ${chip.cls}`} title={`${b.bowler} to ${b.batsman}`}>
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
              <span className="insight-tag">Live Win Probability</span>
              <span>Deterministic Match Model</span>
            </div>
            <div className="winprob-track">
              <div className="winprob-fill-chase" style={{ width: `${matchInsight.chasePct}%` }} />
              <div className="winprob-fill-defend" style={{ width: `${matchInsight.defendPct}%` }} />
            </div>
            <div className="winprob-labels">
              <span>{matchInsight.battingTeam} {matchInsight.chasePct}%</span>
              <span>{matchInsight.defendPct}% {matchInsight.bowlingTeam}</span>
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
        /* MOBILE: Crisp Single-Column 5-Tab Layout */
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