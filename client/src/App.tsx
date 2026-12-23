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
  return `${ball.over - 1}.${ball.ballInOver}`;
}

export default function App() {
  const [tab, setTab] = useState<TabId>("feed");
  const [connStatus, setConnStatus] = useState<ConnStatus>(
    navigator.onLine ? "connecting" : "offline"
  );
  const [isOfflineCache, setIsOfflineCache] = useState(false);

  const [snapshot, setSnapshot] = useState<MatchSnapshot | null>(null);
  const [scoreboard, setScoreboard] = useState<Scoreboard | null>(null);
  const [balls, setBalls] = useState<BallItem[]>([]);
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
  const tabRef = useRef<TabId>("feed");

useEffect(() => {
  tabRef.current = tab;
  if (tab === "scorecard") {
    void refreshSnapshot();
  }
}, [tab]);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    notifyRef.current = notifyWickets;
  }, [notifyWickets]);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    ballsRef.current = balls;
  }, [balls]);

  // Show temporary 4 / 6 / Wicket banner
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
        await reg.showNotification(title, { body, icon: "/icon.svg" });
        return;
      }
    } catch {
      // Fallback to basic Notification API
    }
    new Notification(title, { body, icon: "/icon.svg" });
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
      setErrorMsg("Notification permission was denied. Allow it in browser settings.");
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
      // Keep existing/offline state cleanly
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
      // Ignore if token expired
    }
  }

  // Initial data load + Offline hydration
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
            if (typeof msg.lastSeq === "number" && lastSeqRef.current === 0) {
              // Keep lastSeqRef updated when balls arrive
              setIsOfflineCache(false);
            }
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

            setBalls((prev) => {
              if (prev.some((b) => b.seq === incoming.seq)) return prev;
              const next = [incoming, ...prev]
                .sort((a, b) => b.seq - a.seq)
                .slice(0, 40);
              saveOfflineSnapshot(snapshotRef.current, next);
              return next;
            });

            if (msg.scoreboard) {
              triggerFlash(incoming);
              // Refresh full scorecard tables periodically or on wickets/over ends
              if (incoming.isWicket || incoming.ballInOver === 6 || tabRef.current === "scorecard") {
                void refreshSnapshot();
              }
            }
          } else if (msg.type === "commentary") {
            setBalls((prev) =>
              prev.map((b) =>
                b.seq === msg.seq ? { ...b, commentary: String(msg.commentary || "") } : b
              )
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
    if (tab === "chat") {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [chatMessages, tab]);

  // Compute next unlocked over for prediction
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
        text: `Locked in "${bucket}" for Innings ${currentInnings}, Over ${nextPredictOver}!`,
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

  // Bonus: Voice "Ask the match" using browser SpeechRecognition API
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
      setErrorMsg("Voice input is supported in Chrome / Edge browsers.");
      return;
    }

    const recognition = new SpeechCtor();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognitionRef.current = recognition;

    setListening(true);
    recognition.onresult = (event: any) => {
      const transcript = event.results?.[0]?.[0]?.transcript || "";
      if (transcript) {
        setAskInput(transcript);
        void submitQuestion(transcript);
      }
    };
    recognition.onerror = () => setListening(false);
    recognition.onend = () => setListening(false);
    recognition.start();
  }

  const latestCycleBalls = balls.filter(
    (b) => !scoreboard || b.cycle === scoreboard.cycle
  );
  const lastSixChips = latestCycleBalls.slice(0, 6).reverse();

  return (
    <div className="app-shell">
      {/* Screen-reader live score updates */}
      <div className="sr-only" aria-live="polite">
        {srAnnouncement}
      </div>

      {/* Top Header */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-dot" aria-hidden="true">K</div>
          <span>Krikbuzz Live</span>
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
            {notifyWickets ? <Bell size={14} /> : <BellOff size={14} />}
          </button>

          {user ? (
            <button type="button" className="auth-btn" onClick={handleLogout} aria-label="Log out">
              <LogOut size={14} />
              <span>{user.name.split(" ")[0]}</span>
            </button>
          ) : (
            <button
              type="button"
              className="auth-btn primary"
              onClick={() => setShowAuthModal(true)}
            >
              <LogIn size={14} />
              <span>Sign In</span>
            </button>
          )}
        </div>
      </header>

      {/* Offline / Error Banners */}
      {isOfflineCache && (
        <div className="banner warn" role="status">
          <WifiOff size={16} aria-hidden="true" />
          <span>Offline mode — showing last cached scorecard. Live updates resume automatically.</span>
        </div>
      )}

      {errorMsg && (
        <div className="banner error" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      {flash && (
        <div className={`event-flash ${flash.cls}`} role="status">
          {flash.text}
        </div>
      )}

      {/* Sticky Hero Live Scoreboard */}
      <section className="hero-card" aria-label="Live Scoreboard">
        <div className="match-meta">
          <span>{snapshot?.match.title || "India AI Premier League - Live Demo"}</span>
          <span>
            Innings {scoreboard?.innings ?? 1} · {scoreboard?.oversLimit ?? 5} Ov · Cycle #{scoreboard?.cycle ?? 1}
          </span>
        </div>

        <div className="score-row">
          <div>
            <div className="team-label">{scoreboard?.battingTeam || "Loading match..."}</div>
            <div className="big-score">
              {scoreboard ? `${scoreboard.runs}/${scoreboard.wickets}` : "--/-"}
              <span className="big-overs">({scoreboard?.overs ?? "0.0"} ov)</span>
            </div>
          </div>

          <div className="stats-right">
            <div>
              CRR: <strong>{scoreboard ? scoreboard.runRate.toFixed(2) : "0.00"}</strong>
            </div>
            {scoreboard?.target ? (
              <div>
                Target: <strong>{scoreboard.target}</strong>
              </div>
            ) : (
              <div>
                vs <strong>{scoreboard?.bowlingTeam || "Opponent"}</strong>
              </div>
            )}
          </div>
        </div>

        <div className="over-strip" aria-label="Recent deliveries">
          <span className="over-strip-label">Recent:</span>
          {lastSixChips.length === 0 ? (
            <span className="over-strip-label">Waiting for next ball...</span>
          ) : (
            lastSixChips.map((b) => {
              const chip = getChipInfo(b);
              return (
                <span key={b.seq} className={`ball-chip ${chip.cls}`} title={`#${b.seq} ${b.batsman}`}>
                  {chip.label}
                </span>
              );
            })
          )}
        </div>
      </section>

      {/* Navigation Tabs */}
      <nav className="tabs" role="tablist" aria-label="Match sections">
        <button
          role="tab"
          aria-selected={tab === "feed"}
          className={`tab-btn ${tab === "feed" ? "active" : ""}`}
          onClick={() => setTab("feed")}
        >
          <Activity size={16} aria-hidden="true" />
          <span>Live</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === "predict"}
          className={`tab-btn ${tab === "predict" ? "active" : ""}`}
          onClick={() => setTab("predict")}
        >
          <Trophy size={16} aria-hidden="true" />
          <span>Predict</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === "chat"}
          className={`tab-btn ${tab === "chat" ? "active" : ""}`}
          onClick={() => setTab("chat")}
        >
          <MessageSquare size={16} aria-hidden="true" />
          <span>Chat</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === "ask"}
          className={`tab-btn ${tab === "ask" ? "active" : ""}`}
          onClick={() => setTab("ask")}
        >
          <Sparkles size={16} aria-hidden="true" />
          <span>Ask AI</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === "scorecard"}
          className={`tab-btn ${tab === "scorecard" ? "active" : ""}`}
          onClick={() => setTab("scorecard")}
        >
          <BarChart3 size={16} aria-hidden="true" />
          <span>Scorecard</span>
        </button>
      </nav>

      {/* TAB 1: LIVE BALL-BY-BALL FEED + G2 INNINGS SUMMARY */}
      {tab === "feed" && (
        <>
          {summaries.length > 0 && (
            <section className="card summary-card" aria-label="AI Innings Summary">
              <div className="card-title">
                <span>AI Innings Summary — {summaries[0].battingTeam}</span>
                <span>{summaries[0].score} ({summaries[0].overs})</span>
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
                <Radio size={15} color="#10b981" aria-hidden="true" /> Ball-by-Ball Commentary
              </span>
              <span className="ball-seq">{balls.length} loaded</span>
            </div>

            {balls.length === 0 ? (
              <div className="empty-state">Waiting for live deliveries from the match simulator...</div>
            ) : (
              <div className="feed-list">
                {balls.map((ball) => {
                  const chip = getChipInfo(ball);
                  return (
                    <article key={ball.seq} className="ball-row">
                      <span className={`ball-chip ${chip.cls}`}>{chip.label}</span>
                      <div className="ball-body">
                        <div className="ball-head">
                          <span>
                            {formatBallOver(ball)} · {ball.bowler} to {ball.batsman}
                          </span>
                          <span className="ball-seq">#{ball.seq}</span>
                        </div>
                        <p className="ball-commentary">
                          {ball.commentary || "Generating commentary..."}
                        </p>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {/* TAB 2: PREDICTIONS & LEADERBOARD */}
      {tab === "predict" && (
        <>
          <section className="card" aria-label="Over predictions">
            <div className="card-title">
              <span>Predict Runs — Innings {currentInnings}, Over {nextPredictOver}</span>
            </div>
            <p className="card-subtitle">
              Exact bucket: <strong>+10 pts</strong> · Adjacent bucket: <strong>+3 pts</strong>. Locks as soon as the over begins!
            </p>

            {predFeedback && (
              <div className={`banner ${predFeedback.type === "success" ? "success" : "error"}`}>
                {predFeedback.type === "success" ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                <span>{predFeedback.text}</span>
              </div>
            )}

            {!canPredictThisInnings ? (
              <div className="empty-state">Final over is underway. Next innings opens shortly!</div>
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
                    {bucket} runs
                  </button>
                ))}
              </div>
            )}

            {!user && (
              <p className="card-subtitle" style={{ marginTop: 6 }}>
                Sign in to lock your prediction and climb the live leaderboard!
              </p>
            )}

            {myPredictions.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div className="team-label" style={{ marginBottom: 6 }}>Your Picks (This Match)</div>
                {myPredictions.map((p) => (
                  <div key={p.id} className="list-row">
                    <span>
                      Inn {p.innings} · Over {p.over} — <strong>{p.bucket}</strong>
                    </span>
                    <span style={{ color: p.scored ? "#34d399" : "#fbbf24", fontWeight: 700 }}>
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
                <Trophy size={15} color="#f59e0b" aria-hidden="true" /> Live Leaderboard
              </span>
            </div>

            {leaderboard.length === 0 ? (
              <div className="empty-state">No predictions scored yet. Be the first on the board!</div>
            ) : (
              leaderboard.map((entry) => (
                <div key={entry.userId} className="list-row">
                  <span>
                    <span className={`rank-badge ${entry.rank <= 3 ? "top" : ""}`}>{entry.rank}</span>
                    <strong>{entry.name}</strong>
                    <span className="ball-seq" style={{ marginLeft: 8 }}>
                      {entry.predictionsCount} pick{entry.predictionsCount !== 1 ? "s" : ""}
                    </span>
                  </span>
                  <strong style={{ color: "#34d399" }}>{entry.points} pts</strong>
                </div>
              ))
            )}
          </section>
        </>
      )}

      {/* TAB 3: REALTIME FAN CHAT */}
      {tab === "chat" && (
        <section className="card" aria-label="Fan chat">
          <div className="card-title">
            <span>Live Fan Chat</span>
            <span className="ball-seq">5 msgs / 10s · AI moderated</span>
          </div>

          {chatAlert && (
            <div className="banner warn" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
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
      )}

      {/* TAB 4: GROUNDED ASK THE MATCH + VOICE MIC */}
      {tab === "ask" && (
        <section className="card" aria-label="Ask the match AI">
          <div className="card-title">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Sparkles size={15} color="#10b981" aria-hidden="true" /> Ask the Match (Grounded AI)
            </span>
          </div>
          <p className="card-subtitle">
            Answers strictly from live database stats — refuses anything outside this match.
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
              placeholder="Ask stats or tap the mic..."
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
              {listening ? <MicOff size={16} /> : <Mic size={16} />}
            </button>
            <button type="submit" className="send-btn" disabled={askBusy}>
              <Sparkles size={14} aria-hidden="true" />
              <span>{askBusy ? "..." : "Ask"}</span>
            </button>
          </form>

          <div className="chat-box" style={{ marginTop: 12 }}>
            {askHistory.length === 0 ? (
              <div className="empty-state">Try tapping a sample question above or speak with the mic!</div>
            ) : (
              askHistory.map((item, idx) => (
                <div key={idx} className="chat-msg">
                  <div className="chat-author">Q: {item.q}</div>
                  <div style={{ lineHeight: 1.45 }}>{item.a}</div>
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {/* TAB 5: FULL SCORECARD */}
      {tab === "scorecard" && (
        <>
          {snapshot ? (
            [snapshot.innings1, snapshot.innings2]
              .filter((inn) => inn.legalBalls > 0 || inn.runs > 0 || inn.innings === 1)
              .map((inn: InningsSummary) => (
                <section key={inn.innings} className="card" aria-label={`Innings ${inn.innings} scorecard`}>
                  <div className="card-title">
                    <span>{inn.battingTeam} (Inn {inn.innings})</span>
                    <span>
                      {inn.runs}/{inn.wickets} ({inn.overs})
                    </span>
                  </div>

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
                            <td colSpan={6} style={{ color: "#94a3b8" }}>No batting data yet</td>
                          </tr>
                        ) : (
                          inn.batters.map((b) => (
                            <tr key={b.name}>
                              <td>
                                {b.name} {b.isOut ? "" : "*"}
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
                            <td colSpan={5} style={{ color: "#94a3b8" }}>No bowling data yet</td>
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
              ))
          ) : (
            <div className="card empty-state">Scorecard is loading...</div>
          )}
        </>
      )}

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