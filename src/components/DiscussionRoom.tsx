import { SpeakerCountdown, useSlotRemaining } from "@/components/room/SpeakerCountdown";
import { AUTO_SKIP_DEFAULT, autoSkipAllowed, resumedStartTime } from "@/lib/discussion/turn-rules";
import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Mic, Info, Play, RefreshCw, Check, X, Loader2, SkipForward, User, Square, Pause } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { invokeWithAuth } from "@/lib/supabase-auth";
import { getSessionBootcamp, interruptionModeFor, defaultInterruptionFor } from "@/lib/bootcamp-progress";
import { useTextToSpeech } from "@/hooks/useTextToSpeech";
import { usePracticeMode } from "@/hooks/usePracticeMode";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useStreamingTranscription } from "@/hooks/useStreamingTranscription";
import { AudioWaveform } from "@/components/AudioWaveform";
import { VoiceActivityIndicator } from "@/components/VoiceActivityIndicator";
import { WPMDisplay, useWordCountEstimator } from "@/components/WPMDisplay";
import { OnboardingTutorial, useOnboardingTutorial } from "@/components/OnboardingTutorial";
import { VideoMetrics } from "@/components/VideoMonitor";
import VideoMonitor from "@/components/VideoMonitor";
import ParticipantPresence from "@/components/ParticipantPresence";
import VoiceMetricsPanel, { VoiceSessionMetrics } from "@/components/VoiceMetricsPanel";
import { PracticeHistory } from "@/components/PracticeHistory";
import { useMultiplayerPresence } from "@/hooks/useMultiplayerPresence";
import { useAppSettingsStore } from "@/stores/useAppSettingsStore";
import SessionHeader from "@/components/discussion/SessionHeader";
import MessageList from "@/components/discussion/MessageList";
import MessageInput from "@/components/discussion/MessageInput";
import SessionSidebar, { FeedbackGrid } from "@/components/discussion/SessionSidebar";
import { updatePracticeStreak } from "@/lib/streak-updater";
import { safeCloseAudioContext, safeDisconnectAudioNode, safeStopMediaStream } from "@/lib/audio-utils";
import { roomMixer } from "@/lib/audio/room-mixer";
import { logRoomEvent, setRoomContext, flushRoomLog } from "@/lib/room-log";
import { acquireAiFloor, releaseAiFloor, fitToSlot, TURN_SLOT_SECONDS } from "@/lib/floor";
import { useTurnQueue } from "@/hooks/useTurnQueue";
import { primeBackchannels, playBackchannel, clearBackchannels } from "@/lib/audio/backchannels";
import { parseProsody } from "@/lib/audio/prosody";
import { speculate, claimSpeculation, clearSpeculation } from "@/lib/discussion/speculative";
import RoundClock from "@/components/discussion/RoundClock";
import ReadingWindow from "@/components/discussion/ReadingWindow";
import ClosingRound from "@/components/discussion/ClosingRound";
import {
  computeWindows,
  clockState,
  closingOrder,
  activeClosingSlot,
  airtimeReport,
  moderatorInterjection,
  getFormat,
  type ClockState,
  type ProtocolWindows,
} from "@/lib/discussion/gd-protocol";

interface DiscussionRoomProps {
  sessionId: string;
  onComplete: () => void;
}

const DiscussionRoom = ({ sessionId, onComplete }: DiscussionRoomProps) => {
  const [session, setSession] = useState<any>(null);
  const [participants, setParticipants] = useState<any[]>([]);
  const [messages, setMessages] = useState<any[]>([]);
  const [userInput, setUserInput] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [feedback, setFeedback] = useState<any>(null);
  const [liveVoiceMetrics, setLiveVoiceMetrics] = useState<VoiceSessionMetrics | null>(null);
  const [autoPlayTTS, setAutoPlayTTS] = useState(true);
  const [hasSentFirstMessage, setHasSentFirstMessage] = useState(false);
  const icebreakerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Around line 65:
  // Set when no AI model could reply (main credits out + every free backup busy).
  // Shown as a clear notice in the room; cleared as soon as a reply gets through.
  const [aiOutage, setAiOutage] = useState<null | { kind: "credits" | "busy" | "unavailable"; message: string }>(null);
  const [autoMicEnabled, setAutoMicEnabled] = useState(false);
  const [autoMicSetting, setAutoMicSetting] = useState(true);
  const [videoMetricsRef, setVideoMetricsRef] = useState<VideoMetrics | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingSendRef = useRef(false);
  const userInputRef = useRef("");
  useEffect(() => {
    userInputRef.current = userInput;
  }, [userInput]);
  const skipWaitRef = useRef<(() => void) | null>(null);
  const [isWaitingForSpeech, setIsWaitingForSpeech] = useState(false);
  const [isMobileMetricsOpen, setIsMobileMetricsOpen] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [autoSendEnabled, setAutoSendEnabled] = useState(true);
  const [autoSkipEnabled, setAutoSkipEnabled] = useState(AUTO_SKIP_DEFAULT);
  const pausedAtRef = useRef<number | null>(null);
  // ---- Phase D: GD protocol (reading window, round clock, closing round) ----
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [readingSkipped, setReadingSkipped] = useState(false);
  const [closingDoneIds, setClosingDoneIds] = useState<string[]>([]);
  const lastInterjectionAtRef = useRef(0);
  const hardStopFiredRef = useRef(false);
  const warnedStagesRef = useRef<Set<string>>(new Set());
  const { toast } = useToast();

  // Bootcamp day rooms carry their own time limit, which overrides the
  // format's default discussion length.
  const bootcampInfo = useMemo(() => getSessionBootcamp(sessionId), [sessionId]);

  const protocolWindows: ProtocolWindows | null = useMemo(() => {
    if (!session?.start_time) return null;
    return computeWindows(
      session.start_time,
      session.gd_format,
      participants.length || 1,
      bootcampInfo?.durationMinutes ? bootcampInfo.durationMinutes * 60 : undefined,
    );
  }, [session?.start_time, session?.gd_format, participants.length, bootcampInfo]);

  const clock: ClockState | null = protocolWindows ? clockState(nowMs, protocolWindows) : null;
  const isReadingWindow = !!clock && clock.stage === "reading" && !readingSkipped;
  // Skipping the reading time opens the discussion straight away, so room
  // prompts (30s moderator invite, quiet-member invite) start counting then.
  const liveStage = clock?.stage === "reading" && readingSkipped ? "discussion" : clock?.stage;
  const isClosingRound = !!clock && clock.stage === "closing";
  const closingSlots = useMemo(
    () => (protocolWindows ? closingOrder(participants as any[], protocolWindows) : []),
    [participants, protocolWindows],
  );
  const activeSlot = isClosingRound ? activeClosingSlot(nowMs, closingSlots) : null;
  const isUserClosingSlot = !!activeSlot?.isUser;
  const floorLocked = isReadingWindow || (isClosingRound && !isUserClosingSlot);

  const gdFormat = getFormat(session?.gd_format);

  /** Protocol snapshot handed to gd-conductor on every request. */
  const protocolContextRef = useRef<Record<string, unknown> | null>(null);


  useEffect(() => {
    if (!clock) {
      protocolContextRef.current = null;
      return;
    }
    protocolContextRef.current = {
      format: gdFormat.id,
      format_label: gdFormat.label,
      stage: clock.stage,
      stage_label: clock.label,
      seconds_in_stage: clock.secondsInStage,
      seconds_remaining: clock.secondsRemaining,
      mic_locked: clock.micLocked,
      closing_speaker: activeSlot?.name ?? null,
      turn_slot_seconds: TURN_SLOT_SECONDS,
      airtime: airtimeReport(participants as any[], messages as any[]).rows.map((r) => ({
        name: r.name,
        share: Number(r.share.toFixed(3)),
        words: r.words,
      })),
    };
  }, [clock?.stage, clock?.secondsInStage, gdFormat.id, activeSlot?.name, participants, messages]);

  // 1s protocol ticker — drives the clock, warnings, closing slots and hard stop.
  useEffect(() => {
    if (!protocolWindows || isPaused) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [protocolWindows, isPaused]);

  // Load auto-mic setting from Zustand store
  useEffect(() => {
    const setting = useAppSettingsStore.getState().autoMicEnabled;
    setAutoMicSetting(setting);
    setAutoMicEnabled(setting);
  }, []);

  // ---- 15-minute inactivity auto-close + heartbeat + centralized cleanup ----
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isInactiveRef = useRef(false);
  const cleanupCallbacksRef = useRef<Array<() => void>>([]);
  const pendingTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const mountedRef = useRef(true);
  const IDLE_MS = 15 * 60 * 1000;
  const HEARTBEAT_MS = 60 * 1000; // ping every 60s while active

  const registerCleanup = (cb: () => void) => {
    cleanupCallbacksRef.current.push(cb);
    return () => {
      cleanupCallbacksRef.current = cleanupCallbacksRef.current.filter((fn) => fn !== cb);
    };
  };

  const scheduleSessionTimeout = (cb: () => void, delayMs: number) => {
    const id = setTimeout(() => {
      pendingTimersRef.current.delete(id);
      if (!isInactiveRef.current && mountedRef.current) cb();
    }, delayMs);
    pendingTimersRef.current.add(id);
    return id;
  };

  const runCentralizedCleanup = () => {
    pendingTimersRef.current.forEach((id) => clearTimeout(id));
    pendingTimersRef.current.clear();
    if (skipWaitRef.current) {
      try {
        skipWaitRef.current();
      } catch {}
      skipWaitRef.current = null;
    }
    // Stop heartbeat
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
    // Clear idle timer
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    // Run all registered cleanups (audio contexts, media streams, TTS, etc.)
    for (const cb of [...cleanupCallbacksRef.current]) {
      try {
        cb();
      } catch (e) {
        console.warn("[Cleanup] callback failed", e);
      }
    }
  };

  const markSessionInactive = async () => {
    if (isInactiveRef.current) return;
    isInactiveRef.current = true;
    if (pausedAtRef.current === null) pausedAtRef.current = Date.now();
    setIsPaused(true);
    try {
      await supabase.from("gd_sessions").update({ status: "paused" }).eq("id", sessionId);
      toast({
        title: "Session inactive",
        description: "Session paused after 15 minutes of inactivity.",
      });
    } catch (e) {
      console.warn("[Idle] Failed to mark session inactive", e);
    }
    // Centralized cleanup: audio, streams, timers, realtime channels
    runCentralizedCleanup();
  };

  useEffect(() => {
    if (!session) return;
    const isDrive = session.topic_category === "Mock Drive" || /^DRIVE-/i.test(session.room_code ?? "");
    setRoomContext({ sessionId, isDrive, isGroup: !!session.is_multiplayer });
    logRoomEvent("room_open", true, { status: session.status });
    try {
      const sc = JSON.parse(localStorage.getItem("gd-last-soundcheck") || "null");
      if (sc && Date.now() - sc.at < 10 * 60_000) {
        logRoomEvent("soundcheck", !!sc.audio, { mic: sc.mic, audio: sc.audio });
        localStorage.removeItem("gd-last-soundcheck");
      }
    } catch {
      /* ignore */
    }
    navigator.permissions
      ?.query({ name: "microphone" as PermissionName })
      .then((p) => logRoomEvent("mic_permission", p.state !== "denied", { state: p.state }))
      .catch(() => {});
    return () => {
      logRoomEvent("room_close", true);
      void flushRoomLog();
      setRoomContext({ sessionId: null });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, !!session]);

  const resetIdleTimer = () => {
    if (isInactiveRef.current) return;
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(markSessionInactive, IDLE_MS);
  };

  useEffect(() => {
    resetIdleTimer();
    const events: (keyof WindowEventMap)[] = ["mousemove", "keydown", "click", "touchstart"];
    events.forEach((ev) => window.addEventListener(ev, resetIdleTimer, { passive: true } as any));
    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      events.forEach((ev) => window.removeEventListener(ev, resetIdleTimer));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Heartbeat: update session.updated_at while active (stops when paused/inactive)
  useEffect(() => {
    if (!sessionId || isPaused || isInactiveRef.current) {
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
      return;
    }
    const ping = () => {
      supabase
        .from("gd_sessions")
        .update({ updated_at: new Date().toISOString(), last_activity_at: new Date().toISOString() })
        .eq("id", sessionId)
        .then(({ error }) => {
          if (error) console.warn("[Heartbeat] failed", error.message);
        });
    };
    ping();
    heartbeatTimerRef.current = setInterval(ping, HEARTBEAT_MS);
    return () => {
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
    };
  }, [sessionId, isPaused]);

  // Any new message or transcription counts as activity
  useEffect(() => {
    resetIdleTimer(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, userInput]);

  // Ensure central cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runCentralizedCleanup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Phase B — live refs so speculative generation (fired from an interim
  // transcript, inside a callback created at mount) always sees fresh state.

  const sessionRef = useRef<any>(null);
  const isPausedRef = useRef(false);
  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);
  const participantsRef = useRef<any[]>([]);
  const messagesRef = useRef<any[]>([]);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);
  useEffect(() => {
    participantsRef.current = participants;
  }, [participants]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  /** Single source of truth for the gd-conductor payload (speculative + real). */
  const buildConductorBody = (latestText: string) => {
    const sess = sessionRef.current;
    const parts = participantsRef.current || [];
    const savedTrack = localStorage.getItem(`gd-track-${sessionId}`) || "bschool";
    return {
      session_id: sessionId,
      topic: sess?.topic,
      topic_meta: {
        category: sess?.topic_category,
        difficulty: sess?.topic_difficulty,
        tags: sess?.topic_tags,
      },
      participants: parts.map((p: any) => ({
        id: p.id,
        is_user: p.is_user,
        persona: {
          name: p.persona_name,
          role: p.persona_role,
          tone: p.persona_tone,
          verbosity: p.persona_verbosity,
          interrupt_level: p.persona_interrupt_level,
          agreeability: p.persona_agreeability,
          vocab_level: p.persona_vocab_level,
        },
        voice: {
          voice_name: p.voice_name,
          rate_pct: p.voice_rate_pct,
          pitch_pct: p.voice_pitch_pct,
          style: p.voice_style,
        },
        order_index: p.order_index,
      })),
      conversation_history: (messagesRef.current || []).map((m: any) => ({
        who: m.gd_participants?.persona_name || "Unknown",
        text: m.text,
        start_ts: m.start_ts,
        end_ts: m.end_ts,
      })),
      latest_user_utterance: latestText,
      config: {
        max_reply_words: 55,
        // Bootcamp rooms use the day's interruption level; other rooms stay light.
        interruption_mode: bootcampInfo
          ? interruptionModeFor(bootcampInfo.interruptionLevel ?? defaultInterruptionFor(bootcampInfo.aggressiveness))
          : "light",
        invigilator_mode: "coaching",
        moderator_mode: localStorage.getItem(`gd-moderator-${sessionId}`) === "true",
        citation_mode: localStorage.getItem(`gd-citation-${sessionId}`) === "true",
        originality_mode: "strict",
        track: savedTrack,
      },
      protocol: protocolContextRef.current,
      request: "generate_responses",
    } as Record<string, unknown>;
  };

  // Streaming transcription for real-time voice input (like Google Keyboard)
  const {
    isListening,
    isMicInitializing,
    isSupported: isSpeechSupported,
    isCorrecting,
    displayText: streamingText,
    startListening,
    stopListening,
    clearTranscription,
  } = useStreamingTranscription({
    context: session?.topic,
    onInterimResult: (text) => {
      setUserInput(text);
      // Start forming the AI reply while the user is still speaking.
      if (!isPausedRef.current && !isInactiveRef.current) {
        speculate(text, {
          body: buildConductorBody(text),
          invoke: (body) => invokeWithAuth("gd-conductor", { body }) as any,
        });
      }
    },
    onFinalResult: (text) => {
      setUserInput(text);
      // If pending send, trigger it after correction completes. When nothing was
      // recognised, fall back to whatever is currently typed so the message is
      // never silently dropped.
      if (pendingSendRef.current) {
        pendingSendRef.current = false;
        const toSend = text.trim() || userInputRef.current.trim();
        if (toSend) {
          scheduleSessionTimeout(() => handleSendMessageDirect(toSend), 100);
        }
      }
    },
    onCorrectionStart: () => {
      // Visual feedback handled by isCorrecting state
    },
    onCorrectionEnd: () => {
      // Correction complete
    },
  });

  const { isSpeaking, currentSpeaker, usingFallbackTTS, speak, stop: stopSpeaking } = useTextToSpeech();
  const handleInterject = useCallback(
    (interruptionPhrase: string) => {
      try {
        // Stop AI audio immediately
        stopSpeaking();
        roomMixer.stopAll();

        // Cancel speculative AI generation / backchannels
        clearSpeculation();
        clearBackchannels();
      } catch (err) {
        console.warn("Error cutting audio on interruption:", err);
      }

      logRoomEvent("interjection", true, { phrase: interruptionPhrase });
      const prefixedInput = `${interruptionPhrase} `;

      // Immediately show the interruption phrase
      setUserInput(prefixedInput);

      // Start microphone with the phrase as the transcript prefix.
      // startListening() already supports existingText.
      setTimeout(() => {
        startListening(prefixedInput);
      }, 0);

      toast({
        title: "Floor Claimed",
        description: `You interjected: "${interruptionPhrase}"`,
        duration: 2500,
      });
    },
    [stopSpeaking, startListening, toast],
  );
  const isSpeakingRef = useRef(false);
  useEffect(() => {
    isSpeakingRef.current = isSpeaking;
  }, [isSpeaking]);

  // Never leave the mic open while an AI participant is talking — otherwise the
  // recogniser transcribes the AI's own voice back into the user's input.
  useEffect(() => {
    if (isSpeaking && isListening) {
      stopListening();
    }
  }, [isSpeaking, isListening, stopListening]);
  const isListeningRef = useRef(false);
  useEffect(() => {
    isListeningRef.current = isListening;
  }, [isListening]);

  const hasDraft = userInput.trim().length > 0;
  // 30-second first-turn icebreaker.
  // Only runs during the active discussion stage, after the reading window,
  // when the candidate has not spoken yet.
  useEffect(() => {
    // Clear any existing timer whenever the conditions are no longer valid.
    // Never prompt while the candidate's mic is open: they are already
    // answering (perhaps pausing to think), and the moderator's voice would
    // switch their mic off mid-answer.
    if (
      !session ||
      liveStage !== "discussion" ||
      floorLocked ||
      isListening ||
      hasDraft ||
      hasSentFirstMessage ||
      messages.some((m) => m.gd_participants?.is_user)
    ) {
      if (icebreakerTimerRef.current) {
        clearTimeout(icebreakerTimerRef.current);
        icebreakerTimerRef.current = null;
      }
      return;
    }

    // Prevent accidentally creating multiple timers.
    if (icebreakerTimerRef.current) {
      clearTimeout(icebreakerTimerRef.current);
    }

    icebreakerTimerRef.current = setTimeout(async () => {
      // Re-check the conditions when the timer actually fires.
      if (
        !session ||
        isPaused ||
        floorLocked ||
        isListeningRef.current ||
        hasSentFirstMessage ||
        messagesRef.current.some((m) => m.gd_participants?.is_user)
      ) {
        return;
      }

      const {
        data: { user },
      } = await supabase.auth.getUser();

      let profileName: string | null = null;
      if (user?.id) {
        const { data: profile } = await supabase
          .from("profiles")
          .select("display_name")
          .eq("id", user.id)
          .maybeSingle();
        profileName = profile?.display_name?.trim() || null;
      }
      const fullName =
        profileName ||
        (user?.user_metadata?.full_name as string | undefined)?.trim() ||
        (user?.user_metadata?.name as string | undefined)?.trim() ||
        user?.email?.split("@")[0] ||
        "";
      const candidateName = fullName.split(/\s+/)[0] || "there";

      const topicTitle = session.topic || "this topic";

      const icebreakerText =
        `${candidateName}, to get our discussion rolling on "${topicTitle}", ` +
        `what is your opening perspective on this issue?`;

      // Re-checks the mic/draft right before speaking: the user may have tapped
      // the mic while we were looking up their name.
      const posted = await postModeratorLine(icebreakerText, { yieldToMic: true });
      icebreakerTimerRef.current = null;
      if (!posted) return;
      logRoomEvent("icebreaker", true, { after_s: 30 });

      toast({
        title: "Floor offered to you",
        description: "The moderator asked for your initial thoughts. Tap the mic or type to respond.",
      });

      icebreakerTimerRef.current = null;
    }, 30_000);

    return () => {
      if (icebreakerTimerRef.current) {
        clearTimeout(icebreakerTimerRef.current);
        icebreakerTimerRef.current = null;
      }
    };
  }, [session, liveStage, floorLocked, isListening, hasDraft, hasSentFirstMessage, messages, isPaused, toast]);
  const { showTutorial, setShowTutorial, resetTutorial } = useOnboardingTutorial({ autoOpen: false });
  const { estimatedWordCount, updateFromAudioLevel, reset: resetWordCount } = useWordCountEstimator();

  // Register TTS stop with centralized cleanup so idle/unmount stops any playback
  useEffect(() => {
    return registerCleanup(() => {
      try {
        stopSpeaking();
        roomMixer.stopAll();
        clearSpeculation();
        clearBackchannels();
      } catch {}
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Multiplayer presence
  const { presenceState, typingParticipants, speakingParticipants, setTyping, setSpeaking } = useMultiplayerPresence({
    sessionId,
    enabled: (session?.is_multiplayer ?? false) && !isPaused,
  });

  // Let other people in the room see when this user has the mic open.
  useEffect(() => {
    setSpeaking(isListening && !isSpeaking);
  }, [isListening, isSpeaking, setSpeaking]);

  // Share "is typing" with the room; clears after 3s without keystrokes.
  useEffect(() => {
    const typing = !isListening && userInput.trim().length > 0;
    setTyping(typing);
    if (!typing) return;
    const t = window.setTimeout(() => setTyping(false), 3000);
    return () => window.clearTimeout(t);
  }, [userInput, isListening, setTyping]);

  const {
    isPracticing,
    isRecordingPractice,
    practiceAudioUrl,
    isPlayingPractice,
    practiceStream,
    practiceHistory,
    currentPlayingId,
    recordingStartTime,
    currentRecordingDuration,
    startPracticeRecording,
    stopPracticeRecording,
    playPracticeRecording,
    playHistoryRecording,
    stopPracticePlayback,
    cancelPractice,
    acceptPractice,
    deleteHistoryRecording,
  } = usePracticeMode();

  useEffect(() => {
    loadSession();
  }, [sessionId]);

  // Track which messages we've already processed for TTS to avoid duplicates
  const processedMessagesRef = useRef<Set<string>>(new Set());

  // Get current user ID for multiplayer identification
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  useEffect(() => {
    const getCurrentUser = async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      setCurrentUserId(user?.id || null);
    };
    getCurrentUser();
  }, []);

  // Realtime subscription for multiplayer participants sync (update when new participants join)
  useEffect(() => {
    if (!session?.is_multiplayer || isPaused) return;

    console.log("[Multiplayer] Setting up realtime subscription for participants:", sessionId);

    const participantsChannel = supabase
      .channel(`gd_participants_${sessionId}_${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "gd_participants",
          filter: `session_id=eq.${sessionId}`,
        },
        async (payload) => {
          console.log("[Multiplayer] New participant joined:", payload.new);
          // Add the new participant to the list
          setParticipants((prev) => {
            if (prev.find((p) => p.id === payload.new.id)) return prev;
            return [...prev, payload.new].sort((a, b) => a.order_index - b.order_index);
          });
        },
      )
      .subscribe((status) => {
        console.log("[Multiplayer] Participants subscription status:", status);
      });

    return () => {
      console.log("[Multiplayer] Cleaning up participants subscription");
      supabase.removeChannel(participantsChannel);
    };
  }, [sessionId, session?.is_multiplayer, isPaused]);

  // Realtime subscription for multiplayer message sync
  useEffect(() => {
    if (!session?.is_multiplayer || isPaused) return;

    console.log("[Multiplayer] Setting up realtime subscription for session:", sessionId);

    const channel = supabase
      .channel(`gd_messages_${sessionId}_${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "gd_messages",
          filter: `session_id=eq.${sessionId}`,
        },
        async (payload) => {
          console.log("[Multiplayer] Received new message via realtime:", payload.new);

          // Skip if we've already processed this message
          if (processedMessagesRef.current.has(payload.new.id)) {
            console.log("[Multiplayer] Message already processed, skipping:", payload.new.id);
            return;
          }

          // Fetch the complete message with participant info
          const { data: newMessage, error: fetchError } = await supabase
            .from("gd_messages")
            .select("*, gd_participants(*)")
            .eq("id", payload.new.id)
            .single();

          if (fetchError) {
            console.error("[Multiplayer] Error fetching message details:", fetchError);
            return;
          }

          if (newMessage) {
            console.log("[Multiplayer] Fetched message with participant:", newMessage);

            // Check if this message was sent by the current authenticated user
            // Use real_user_id to properly identify messages in multiplayer (multiple humans)
            const messageParticipant = newMessage.gd_participants;
            const isOwnMessage = messageParticipant?.real_user_id === currentUserId;

            console.log(
              "[Multiplayer] Current user:",
              currentUserId,
              "Message from real_user_id:",
              messageParticipant?.real_user_id,
              "Is own:",
              isOwnMessage,
            );

            // Mark as processed
            processedMessagesRef.current.add(newMessage.id);

            setMessages((prev) => {
              // Avoid duplicates in state
              if (prev.find((m) => m.id === newMessage.id)) return prev;
              return [...prev, newMessage];
            });

            // Play TTS for messages from other participants (not our own messages)
            // This includes messages from other human players AND AI participants triggered by them
            if (!isOwnMessage && autoPlayTTS && messageParticipant) {
              console.log(
                "[Multiplayer TTS] Playing message from:",
                messageParticipant.persona_name,
                "Voice:",
                messageParticipant.voice_name,
              );
              try {
                await speak(newMessage.text, messageParticipant.persona_name, messageParticipant.voice_name);
                console.log("[Multiplayer TTS] Finished speaking message from:", messageParticipant.persona_name);

                // If this was a human participant's message (is_user=true), add delay before AI responds
                // This ensures the receiving client waits for human speech to finish before AI TTS plays
                if (messageParticipant.is_user) {
                  const speechDelay = Math.min(Math.max(newMessage.text.length * 80, 2000), 10000);
                  console.log(
                    `[Multiplayer TTS] Human participant message - adding ${speechDelay}ms buffer for speech sync`,
                  );
                  await new Promise((resolve) => setTimeout(resolve, speechDelay));
                }
              } catch (e) {
                console.error("[Multiplayer TTS] Error:", e);
              }
            }
          }
        },
      )
      .subscribe((status) => {
        console.log("[Multiplayer] Subscription status:", status);
      });

    return () => {
      console.log("[Multiplayer] Cleaning up realtime subscription");
      supabase.removeChannel(channel);
    };
  }, [sessionId, session?.is_multiplayer, currentUserId, autoPlayTTS, speak, isPaused]);

  // Auto-scroll is handled inside MessageList via the ScrollArea viewport's
  // scrollTop. Do NOT call scrollIntoView here — it bubbles and scrolls the
  // document/window on mobile, hijacking the whole page.

  // Audio level monitoring for WPM estimation
  useEffect(() => {
    if (!isRecordingPractice || !practiceStream) return;

    const audioContext = new AudioContext();
    const analyser = audioContext.createAnalyser();
    const source = audioContext.createMediaStreamSource(practiceStream);
    source.connect(analyser);
    let stopped = false;
    let animationId: number | null = null;

    analyser.fftSize = 256;
    const dataArray = new Uint8Array(analyser.frequencyBinCount);

    const checkLevel = () => {
      if (!isRecordingPractice || stopped || audioContext.state === "closed") return;

      analyser.getByteFrequencyData(dataArray);
      const average = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;
      const normalizedLevel = average / 255;
      updateFromAudioLevel(normalizedLevel);

      animationId = requestAnimationFrame(checkLevel);
    };

    checkLevel();
    resetWordCount();

    const cleanupAudio = () => {
      if (stopped) return;
      stopped = true;
      if (animationId) cancelAnimationFrame(animationId);
      animationId = null;
      safeDisconnectAudioNode(source);
      safeDisconnectAudioNode(analyser);
      safeStopMediaStream(practiceStream);
      void safeCloseAudioContext(audioContext);
    };
    const unregister = registerCleanup(cleanupAudio);

    return () => {
      unregister();
      cleanupAudio();
    };
  }, [isRecordingPractice, practiceStream]);

  const loadSession = async () => {
    try {
      const { data: sessionData, error: sessionError } = await supabase
        .from("gd_sessions")
        .select("*")
        .eq("id", sessionId)
        .single();

      if (sessionError) throw sessionError;

      const { data: participantsData, error: participantsError } = await supabase
        .from("gd_participants")
        .select("*")
        .eq("session_id", sessionId)
        .order("order_index");

      if (participantsError) throw participantsError;

      const { data: messagesData, error: messagesError } = await supabase
        .from("gd_messages")
        .select("*, gd_participants(*)")
        .eq("session_id", sessionId)
        .order("start_ts");

      if (messagesError) throw messagesError;

      setSession(sessionData);
      setParticipants(participantsData);
      // Pre-synthesise short reactions once per AI voice so the room can react
      // within ~300ms of the user finishing, without a per-turn TTS call.
      void primeBackchannels((participantsData || []).filter((p: any) => !p.is_user).map((p: any) => p.voice_name));
      setMessages(messagesData || []);

      // Update session status to active
      if (sessionData.status === "setup") {
        const startTime = new Date().toISOString();
        await supabase
          .from("gd_sessions")
          .update({ status: "active", start_time: startTime })
          .eq("id", sessionId);
        // The room clock (reading window, 30s moderator prompt, closing round,
        // time limit) runs off start_time — without this a brand-new room had
        // no clock until the page was reloaded.
        setSession((prev: any) => (prev && prev.id === sessionId ? { ...prev, status: "active", start_time: startTime } : prev));
      }
    } catch (error: any) {
      console.error("Error loading session:", error);
      toast({
        title: "Error loading session",
        description: error.message,
        variant: "destructive",
      });
    }
  };

  // Direct send with specific text (used for auto-send after voice)
  /** Insert a moderator line into the transcript (and speak it when TTS is on). */
  /**
   * Post (and speak) a moderator line. Prompts that are only invitations pass
   * `yieldToMic` so they never fire while the user is answering — moderator
   * speech closes the mic, which would cut the user off mid-answer.
   */
  const postModeratorLine = async (
    text: string,
    opts?: { yieldToMic?: boolean; quietIfMic?: boolean },
  ): Promise<boolean> => {
    const userAnswering = isListeningRef.current || userInputRef.current.trim().length > 0;
    if (opts?.yieldToMic && userAnswering) {
      return false;
    }
    // Time announcements must still be shown, but are never spoken over an
    // open mic or an unsent answer.
    const stayQuiet = !!opts?.quietIfMic && userAnswering;
    const msg = {
      id: `moderator-${Date.now()}`,
      session_id: sessionId,
      participant_id: "moderator",
      text,
      created_at: new Date().toISOString(),
      gd_participants: { persona_name: "Moderator", is_user: false },
    };
    setMessages((prev) => [...prev, msg]);
    if (autoPlayTTS && !stayQuiet) {
      try {
        await speak(text, "Moderator", "alloy");
      } catch {
        /* TTS is best-effort */
      }
    }
    return true;
  };

  // ---- Fair turns: the human joins the same queue as AI members ----
  const turnQueue = useTurnQueue(sessionId);
  const turnHolderRef = useRef(false);
  useEffect(() => {
    turnHolderRef.current = turnQueue.isHolder;
  }, [turnQueue.isHolder]);
  useEffect(() => {
    if (!sessionId || isPaused) return;
    if (isListening && !isSpeaking) {
      void turnQueue.request().then((r) => {
        // The mic closed while the request was in flight: hand the floor back
        // so a "Your speaking slot" countdown never runs with the mic off.
        if (!isListeningRef.current && (r.status === "granted" || r.status === "queued")) {
          void turnQueue.release();
        }
      });
    } else if (!isListening && (turnHolderRef.current || turnQueue.selfPosition >= 0)) {
      void turnQueue.release();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isListening]);

  // A human floor is only held while the mic is open. A turn left over from a
  // closed tab, a refresh or a failed mic start is handed back after 3s.
  useEffect(() => {
    if (!turnQueue.isHolder || isListening || isMicInitializing) return;
    const t = window.setTimeout(() => {
      if (turnHolderRef.current && !isListeningRef.current) void turnQueue.release();
    }, 3000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnQueue.isHolder, isListening, isMicInitializing]);

  // ---- Slot timer: 10s warning, then auto-release so the floor passes on ----
  const activeTurn: any = turnQueue.active;
  const slotSeconds = Number(activeTurn?.slot_seconds) || 45;
  const slotRemaining = useSlotRemaining(activeTurn?.granted_at, slotSeconds);
  const slotWarnedRef = useRef<string | null>(null);
  const slotEndedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!turnQueue.isHolder || slotRemaining === null || !activeTurn?.id) return;
    if (slotRemaining <= 10 && slotRemaining > 0 && slotWarnedRef.current !== activeTurn.id) {
      slotWarnedRef.current = activeTurn.id;
      logRoomEvent("slot_warning", true, { remaining: slotRemaining });
      toast({ title: "10 seconds left", description: "Wrap up your point — the floor passes on soon." });
    }
    if (slotRemaining === 0 && slotEndedRef.current !== activeTurn.id) {
      slotEndedRef.current = activeTurn.id;
      logRoomEvent("slot_expired", true, { slot_seconds: slotSeconds });
      if (isListening) {
        // Submit what was said so the turn is not lost when the slot ends.
        pendingSendRef.current = true;
        stopListening();
      }
      void turnQueue.release();
      toast({ title: "Time is up", description: "Your slot ended — the floor has passed to the next speaker." });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slotRemaining, turnQueue.isHolder, activeTurn?.id]);

  // ---- 8s of open floor → moderator invites the quietest person by name ----
  const lastQuietInviteRef = useRef(0);
  useEffect(() => {
    if (
      !session ||
      isPaused ||
      liveStage !== "discussion" ||
      floorLocked ||
      isSpeaking ||
      isListening ||
      isProcessing ||
      turnQueue.active ||
      !(hasSentFirstMessage || messages.some((m) => m.gd_participants?.is_user))
    )
      return;
    const t = window.setTimeout(async () => {
      if (Date.now() - lastQuietInviteRef.current < 60_000) return;
      if (isSpeakingRef.current || isListeningRef.current) return;
      const rows = airtimeReport(participantsRef.current as any[], messagesRef.current as any[]).rows;
      const humans = rows.filter((r) => r.isUser);
      const pool = humans.length ? humans : rows;
      const quiet = [...pool].sort((a, b) => a.words - b.words)[0];
      if (!quiet) return;
      lastQuietInviteRef.current = Date.now();
      const {
        data: { user: me },
      } = await supabase.auth.getUser();
      const myName = me?.user_metadata?.full_name?.split(" ")[0] || "you";
      const name = quiet.name === "You" ? myName : quiet.name;
      const posted = await postModeratorLine(
        `${name}, the floor is open — we'd like to hear your view. You have ${TURN_SLOT_SECONDS} seconds.`,
        { yieldToMic: true },
      );
      if (!posted) return;
      logRoomEvent("icebreaker", true, { after_s: 8, kind: "quiet_invite", target: quiet.participantId });
    }, 8_000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    session?.id,
    isPaused,
    liveStage,
    floorLocked,
    isSpeaking,
    isListening,
    isProcessing,
    turnQueue.active?.id,
    messages.length,
    hasSentFirstMessage,
  ]);

  const handleSendMessageDirect = async (textToSend: string) => {
    if (!textToSend.trim() || isProcessing || isPaused) return;
    if (floorLocked) {
      toast({
        title: isReadingWindow ? "Mic locked — topic reading" : "Not your closing slot",
        description: isReadingWindow
          ? "The floor opens when the reading window ends."
          : `Wait for your turn in the closing round${activeSlot ? ` — ${activeSlot.name} is summarising.` : "."}`,
      });
      return;
    }

    setIsProcessing(true);
    // Find the participant that matches the current authenticated user
    // In multiplayer, multiple participants have is_user=true, so match by real_user_id
    const userParticipant =
      participants.find((p) => p.is_user && p.real_user_id === currentUserId) || participants.find((p) => p.is_user); // Fallback for solo mode
    const messageText = textToSend.trim();

    try {
      // Save user message
      const { data: userMessage, error: messageError } = await supabase
        .from("gd_messages")
        .insert({
          session_id: sessionId,
          participant_id: userParticipant.id,
          text: messageText,
          intent: null,
          interruption: false,
        })
        .select("*, gd_participants(*)")
        .single();

      if (messageError) throw messageError;

      setMessages((prev) => [...prev, userMessage]);
      processedMessagesRef.current.add(userMessage.id); // Prevent realtime handler from re-playing TTS

      // Phase B — immediate room reaction ("mm-hm", "right") from a random AI
      // persona while the real reply is still being generated. Cached clips
      // only, so this never adds a TTS round-trip.
      if (autoPlayTTS) {
        const aiPeers = participants.filter((p: any) => !p.is_user);
        if (aiPeers.length > 0) {
          const reactor = aiPeers[Math.floor(Math.random() * aiPeers.length)];
          const seatIdx = participants.findIndex((p: any) => p.id === reactor.id);
          void playBackchannel({
            voice: reactor.voice_name,
            speakerId: reactor.id,
            seat: participants.length > 1 ? Math.max(0, seatIdx) / (participants.length - 1) : 0.5,
          }).catch(() => {});
        }
      }
      setUserInput("");
      clearTranscription();

      // Mark first message sent
      if (!hasSentFirstMessage) {
        setHasSentFirstMessage(true);
      }

      // Wait for human participant's speech to finish before AI responds
      // Calculate delay based on message length: ~80ms per character (approx TTS speaking rate)
      // Minimum 2s, maximum 15s to avoid excessive waits
      const baseDelay = session?.is_multiplayer ? 2000 : 1000;
      const charDelay = messageText.length * 80; // ~80ms per character for TTS playback
      const humanSpeechDelay = Math.min(Math.max(baseDelay + charDelay, 2000), 15000);
      console.log(
        `[AI Response Delay] Message length: ${messageText.length} chars, waiting ${humanSpeechDelay}ms for speech to complete...`,
      );

      setIsWaitingForSpeech(true);
      await new Promise<void>((resolve) => {
        const timeoutId = scheduleSessionTimeout(() => {
          skipWaitRef.current = null;
          resolve();
        }, humanSpeechDelay);

        // Allow skipping the wait
        skipWaitRef.current = () => {
          clearTimeout(timeoutId);
          skipWaitRef.current = null;
          resolve();
        };
      });
      setIsWaitingForSpeech(false);
      if (isInactiveRef.current || isPaused) return;
      console.log("[AI Response Delay] Proceeding with AI response generation");

      // Get AI responses

      // Reuse an in-flight speculative request when the final utterance matches
      // what we already started generating from the interim transcript.
      const speculated = claimSpeculation(messageText);
      const { data: aiResponse, error: aiError } = speculated
        ? await speculated
        : await invokeWithAuth("gd-conductor", { body: buildConductorBody(messageText) });

      if (aiError) {
        console.error("AI Error:", aiError);
        // Record the real status + server message so Room health shows the cause.
        let status: number | undefined;
        let detail = "";
        try {
          const ctx = (aiError as any)?.context;
          if (ctx && typeof ctx.status === "number") {
            status = ctx.status;
            detail = (await ctx.clone().text()).slice(0, 300);
          }
        } catch {
          /* ignore */
        }
        logRoomEvent("ai_reply", false, {
          source: "failed",
          status,
          detail,
          message: String(aiError.message || aiError).slice(0, 200),
        });
        setAiOutage({ kind: "unavailable", message: "" });
        throw aiError;
      }

      console.log("AI Response:", aiResponse);

      // AI providers unavailable (credits/quota): the room keeps running without
      // AI voices instead of throwing and blanking the screen.
      logRoomEvent("ai_reply", !aiResponse?.degraded, {
        source: aiResponse?.degraded ? `degraded:${aiResponse?.error ?? "unknown"}` : (aiResponse?.provider ?? "main"),
        speakers: Array.isArray(aiResponse?.participant_responses) ? aiResponse.participant_responses.length : 0,
      });
      if (aiResponse?.degraded) {
        setAiOutage({
          kind:
            aiResponse.error === "payment_required" ? "credits" : aiResponse.error === "rate_limit" ? "busy" : "unavailable",
          message: String(aiResponse.message || ""),
        });
      } else if (Array.isArray(aiResponse?.participant_responses) && aiResponse.participant_responses.length > 0) {
        setAiOutage(null);
      }

      // Phase A — overlap-capable playback.
      // 1) Pre-synthesise every reply in parallel (kills the per-turn TTS gap).
      // 2) Schedule each clip through the room mixer, letting a persona flagged
      //    as an interruption barge in `overlap_seconds` before the previous
      //    speaker finishes (the other voice ducks instead of stopping).
      if (aiResponse?.participant_responses) {
        const responses = aiResponse.participant_responses as any[];

        const clipPromises = autoPlayTTS
          ? responses.map((r) => {
              const p = participants.find((x) => x.id === r.participant_id);
              const voice = r.participant_id === "moderator" ? "alloy" : p?.voice_name;
              return roomMixer.prepare(r.text, voice);
            })
          : [];

        for (let i = 0; i < responses.length; i++) {
          const response = responses[i];
          const seatIndex = Math.max(
            0,
            participants.findIndex((p) => p.id === response.participant_id),
          );
          const seat = participants.length > 1 ? seatIndex / (participants.length - 1) : 0.5;
          const overlap = response.interruption ? Math.min(Number(response.overlap_seconds) || 1.2, 2.5) : 0;

          const playClip = async (speakerId: string) => {
            if (!autoPlayTTS) return;
            try {
              const clip = await clipPromises[i];
              const persona = participants.find((x: any) => x.id === response.participant_id);
              const prosody = parseProsody(
                response.tts_ssml,
                response.voice?.rate_pct ?? persona?.voice_rate_pct,
                response.voice?.pitch_pct ?? persona?.voice_pitch_pct,
              );
              await roomMixer.waitForSlot(overlap);
              await roomMixer.play(clip, {
                rate: prosody.rate,
                detune: prosody.detune,
                speakerId,
                speaker: response.participant_id === "moderator" ? "Moderator" : undefined,
                seat: response.participant_id === "moderator" ? 0.5 : seat,
                overlapSeconds: overlap,
                interruption: !!response.interruption,
              });
            } catch (e) {
              console.error("TTS error:", e);
            }
          };

          // Handle moderator messages (no real participant_id in DB)
          if (response.participant_id === "moderator") {
            const moderatorMsg = {
              id: `moderator-${Date.now()}`,
              session_id: sessionId,
              participant_id: "moderator",
              text: response.text,
              intent: response.intent,
              start_ts: new Date().toISOString(),
              gd_participants: {
                persona_name: "Moderator",
                is_user: false,
                voice_name: "alloy",
              },
            };
            setMessages((prev) => [...prev, moderatorMsg]);
            await playClip("moderator");
            continue;
          }

          // The AI sometimes names a member ("pooja") instead of its id — map it back.
          const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          if (!UUID_RE.test(String(response.participant_id || ""))) {
            const key = String(response.participant_id || "")
              .trim()
              .toLowerCase();
            const aiMembers = participants.filter((p: any) => !p.is_user);
            const match =
              aiMembers.find((p: any) => String(p.persona_name || "").toLowerCase() === key) ??
              aiMembers.find((p: any) => {
                const n = String(p.persona_name || "").toLowerCase();
                return !!key && (n.startsWith(key) || n.split(/\s+/)[0] === key);
              });
            if (!match) {
              console.warn("Unknown AI speaker", response.participant_id);
              continue;
            }
            response.participant_id = match.id;
          }

          // Fair turns: AI members wait in the same queue as humans.
          const gotFloor = await acquireAiFloor(sessionId, response.participant_id, {
            isCancelled: () => isInactiveRef.current,
          });
          if (!gotFloor) continue;
          response.text = fitToSlot(String(response.text || ""));
          try {
            const { data: aiMsg, error: aiMsgError } = await supabase
              .from("gd_messages")
              .insert({
                session_id: sessionId,
                participant_id: response.participant_id,
                text: response.text,
                intent: response.intent,
                interruption: response.interruption,
                overlap_seconds: response.overlap_seconds,
                tts_ssml: response.tts_ssml,
                confidence_estimate: response.confidence_estimate,
                novelty_note: response.novelty_note || null,
                lens: response.lens || null,
                citation: response.citation || null,
              } as any)
              .select("*, gd_participants(*)")
              .single();

            if (!aiMsgError && aiMsg) {
              // Mark as processed BEFORE adding to state to prevent realtime handler duplication
              processedMessagesRef.current.add(aiMsg.id);
              setMessages((prev) => [...prev, aiMsg]);
              await playClip(response.participant_id);
            }
          } finally {
            await releaseAiFloor(sessionId, response.participant_id);
          }
        }
      }

      // Phase D — airtime enforcement: nudge the floor back into balance.
      if (!isClosingRound && Date.now() - lastInterjectionAtRef.current > 90_000) {
        const line = moderatorInterjection(
          airtimeReport(participantsRef.current as any[], messagesRef.current as any[]),
        );
        if (line) {
          lastInterjectionAtRef.current = Date.now();
          await postModeratorLine(line);
        }
      }

      // Mark the user's closing slot as delivered once they summarise.
      if (isClosingRound && activeSlot?.isUser) {
        setClosingDoneIds((prev) =>
          prev.includes(activeSlot.participantId) ? prev : [...prev, activeSlot.participantId],
        );
      }

      // Update feedback
      if (aiResponse?.invigilator_signals) {
        setFeedback(aiResponse.invigilator_signals);
      }

      // Auto-reopen mic after AI responses complete (if enabled and setting allows)
      if (autoMicEnabled && autoMicSetting && isSpeechSupported) {
        scheduleSessionTimeout(() => {
          if (!isSpeakingRef.current) startListening(userInputRef.current);
        }, 500);
      }
    } catch (error: any) {
      console.error("Error sending message:", error);
      toast({
        title: "Error processing message",
        description: error.message || "Please try again",
        variant: "destructive",
      });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSendMessage = async () => {
    await handleSendMessageDirect(userInput);
  };

  // Handle send button click - stop listening and send
  const handleSendWithVoice = () => {
    if (isListening) {
      // Stop listening and mark for auto-send after correction
      pendingSendRef.current = true;
      stopListening();
    } else if (userInput.trim()) {
      handleSendMessage();
    }
  };

  const handleTogglePause = async () => {
    const newPaused = !isPaused;
    setIsPaused(newPaused);

    if (newPaused) {
      pausedAtRef.current = Date.now();
      // Pause: stop mic, TTS, update DB status
      stopListening();
      stopSpeaking();
      roomMixer.stopAll();
      cancelPractice();
      runCentralizedCleanup();
      await supabase.from("gd_sessions").update({ status: "paused" }).eq("id", sessionId);
    } else {
      isInactiveRef.current = false;
      resetIdleTimer();
      // Resume: freeze the paused time out of the round clock by moving the
      // start forward, so the timer picks up exactly where it stopped.
      const pausedAt = pausedAtRef.current;
      pausedAtRef.current = null;
      const now = Date.now();
      const update: Record<string, unknown> = { status: "active" };
      if (pausedAt && session?.start_time) {
        const shifted = resumedStartTime(session.start_time, pausedAt, now);
        update.start_time = shifted;
        update.hard_stop_at = null;
        setSession((prev: any) =>
          prev && prev.id === sessionId ? { ...prev, start_time: shifted, hard_stop_at: null } : prev,
        );
      }
      setNowMs(now);
      await supabase.from("gd_sessions").update(update as any).eq("id", sessionId);
    }
  };

  const handleEndSession = async () => {
    try {
      // Stop all ongoing audio/speech activities
      stopSpeaking();
      roomMixer.stopAll();
      stopListening();
      cancelPractice();
      runCentralizedCleanup();

      // Get video metrics if available
      const getVideoMetrics = (window as any).__getVideoSessionMetrics;
      let videoSessionMetrics = null;
      if (getVideoMetrics) {
        videoSessionMetrics = getVideoMetrics();
        console.log("[EndSession] Video metrics retrieved:", {
          posture: videoSessionMetrics?.avgPostureScore,
          eyeContact: videoSessionMetrics?.avgEyeContactScore,
          expression: videoSessionMetrics?.avgExpressionScore,
          totalFrames: videoSessionMetrics?.faceDetectionRate,
        });
      }

      // Save video metrics to database
      // CRITICAL: Check for !== null, not just truthy (0 is valid score, but false in JS)
      const hasPosture =
        videoSessionMetrics?.avgPostureScore !== null && videoSessionMetrics?.avgPostureScore !== undefined;
      const hasEyeContact =
        videoSessionMetrics?.avgEyeContactScore !== null && videoSessionMetrics?.avgEyeContactScore !== undefined;
      const hasExpression =
        videoSessionMetrics?.avgExpressionScore !== null && videoSessionMetrics?.avgExpressionScore !== undefined;

      if (videoSessionMetrics && (hasPosture || hasEyeContact || hasExpression)) {
        console.log("[EndSession] Saving video metrics to database...");
        const { error: metricsError } = await supabase.from("gd_metrics").upsert(
          {
            session_id: sessionId,
            posture_score: hasPosture ? videoSessionMetrics.avgPostureScore : null,
            eye_contact_score: hasEyeContact ? videoSessionMetrics.avgEyeContactScore : null,
            expression_score: hasExpression ? videoSessionMetrics.avgExpressionScore : null,
            video_tips: videoSessionMetrics.tips,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "session_id", ignoreDuplicates: false },
        );

        if (metricsError) {
          console.error("[EndSession] Failed to save video metrics:", metricsError);
        } else {
          console.log("[EndSession] Video metrics saved successfully");
        }
      } else {
        console.log("[EndSession] No valid video metrics to save");
      }

      // Save voice metrics from VoiceMetricsPanel to database
      if (liveVoiceMetrics && liveVoiceMetrics.totalWords > 0) {
        // Sanity-cap WPM before saving
        const cappedWpm = Math.min(400, liveVoiceMetrics.estimatedWpm);
        const voiceData = {
          session_id: sessionId,
          total_words: liveVoiceMetrics.totalWords,
          words_per_min: cappedWpm,
          filler_count: liveVoiceMetrics.fillerCount,
          updated_at: new Date().toISOString(),
        };

        console.log("[EndSession] Saving voice metrics:", {
          totalWords: voiceData.total_words,
          wpm: voiceData.words_per_min,
          fillers: voiceData.filler_count,
          speakingTime: liveVoiceMetrics.speakingTimeSeconds,
        });

        const { error: voiceMetricsError } = await supabase
          .from("gd_metrics")
          .upsert(voiceData, { onConflict: "session_id", ignoreDuplicates: false });

        if (voiceMetricsError) {
          console.error("[EndSession] Failed to save voice metrics:", voiceMetricsError);
        } else {
          console.log("[EndSession] Voice metrics saved successfully");
        }
      }

      await supabase
        .from("gd_sessions")
        .update({ status: "completed", end_time: new Date().toISOString() })
        .eq("id", sessionId);

      // Enqueue background jobs for training data aggregation
      try {
        const { enqueueTrainingDataAggregation } = await import("@/lib/job-queue");
        await enqueueTrainingDataAggregation(sessionId);
      } catch (e) {
        console.warn("[EndSession] Failed to enqueue background job:", e);
      }

      // Update practice streak
      if (currentUserId && session?.start_time) {
        const durationMin = Math.max(1, Math.round((Date.now() - new Date(session.start_time).getTime()) / 60000));
        await updatePracticeStreak(currentUserId, durationMin);
      }

      onComplete();
    } catch (error: any) {
      console.error("Error ending session:", error);
      toast({
        title: "Error ending session",
        description: error.message,
        variant: "destructive",
      });
    }
  };

  const handleVoiceInput = () => {
    if (isListening) {
      stopListening();
    } else {
      // Keep whatever the user already typed instead of overwriting it.
      startListening(userInput);
    }
  };

  const handlePracticeAccept = async () => {
    const audioUrl = practiceAudioUrl;
    if (!audioUrl) return;

    // Calculate WPM based on estimated word count and duration
    const wpm = currentRecordingDuration > 0 ? Math.round((estimatedWordCount / currentRecordingDuration) * 60) : null;

    // Accept practice with WPM - transcription already in input from streaming
    acceptPractice(userInput || null, wpm);
  };

  const handleVideoMetricsUpdate = (metrics: VideoMetrics) => {
    setVideoMetricsRef(metrics);
  };

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onMicToggle: () => {
      if (!isPracticing && !isProcessing) {
        if (isListening) {
          handleVoiceInput();
        } else {
          startPracticeRecording();
        }
      }
    },
    onSendMessage: () => {
      if (!isProcessing && userInput.trim() && !isListening && !isPracticing) {
        handleSendMessage();
      }
    },
    onStopTTS: () => {
      if (isSpeaking) {
        stopSpeaking();
        roomMixer.stopAll();
      } else if (isPlayingPractice) {
        stopPracticePlayback();
      }
    },
  });

  // Persist protocol windows once the session is live so every client agrees.
  useEffect(() => {
    if (!protocolWindows || !session?.id) return;
    if (session.hard_stop_at) return;
    void supabase
      .from("gd_sessions")
      .update({
        reading_ends_at: new Date(protocolWindows.readingEndsMs).toISOString(),
        closing_starts_at: new Date(protocolWindows.closingStartsMs).toISOString(),
        hard_stop_at: new Date(protocolWindows.hardStopMs).toISOString(),
      } as any)
      .eq("id", session.id)
      .then(({ error }) => {
        if (error) console.error("[protocol] persist windows failed", error);
      });
  }, [protocolWindows, session?.id, session?.hard_stop_at]);

  // Stage announcements: T-2min, T-30s, closing round start.
  useEffect(() => {
    if (!clock || isPaused) return;
    const announce: Record<string, string> = {
      warning_2m: "Two minutes left in the open discussion. Start converging.",
      warning_30s: "Thirty seconds — begin wrapping up your point.",
      closing: "Open discussion is over. We move to the closing round — one summary each.",
    };
    const line = announce[clock.stage];
    if (!line || warnedStagesRef.current.has(clock.stage)) return;
    warnedStagesRef.current.add(clock.stage);
    void postModeratorLine(line, { quietIfMic: true });
  }, [clock?.stage, isPaused]);

  // Hard stop — the panel ends the GD on time.
  useEffect(() => {
    if (!clock || clock.stage !== "over" || hardStopFiredRef.current) return;
    hardStopFiredRef.current = true;
    toast({ title: "Time's up", description: "The discussion has ended — generating your report." });
    void handleEndSession();
  }, [clock?.stage]);

  if (!session) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <p className="text-xl font-mono">LOADING SESSION...</p>
      </div>
    );
  }

  return (
    <div className="min-h-full bg-background flex flex-col overflow-visible lg:h-full lg:min-h-0 lg:overflow-hidden">
      {showTutorial && <OnboardingTutorial onComplete={() => setShowTutorial(false)} />}

      <SessionHeader
        session={session}
        messagesCount={messages.length}
        isListening={isListening}
        isCorrecting={isCorrecting}
        autoMicEnabled={autoMicEnabled}
        autoMicSetting={autoMicSetting}
        autoPlayTTS={autoPlayTTS}
        isPaused={isPaused}
        onToggleAutoMic={() => setAutoMicEnabled(!autoMicEnabled)}
        onToggleTTS={() => setAutoPlayTTS(!autoPlayTTS)}
        onTogglePause={handleTogglePause}
        onResetTutorial={resetTutorial}
        onEndSession={handleEndSession}
        usingFallbackTTS={usingFallbackTTS}
        clockSlot={
          clock ? (
            <RoundClock
              clock={
                protocolWindows && readingSkipped
                  ? clockState(nowMs, protocolWindows, true)
                  : clock
              }
              format={gdFormat}
            />
          ) : null
        }
      />

      <div
        data-session-scroll-container
        className="session-scroll-container flex-1 min-h-0 container mx-auto flex flex-col lg:grid lg:grid-cols-12 lg:grid-rows-[minmax(0,1fr)] gap-1.5 sm:gap-3 lg:gap-4 p-1.5 sm:p-3 lg:p-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:pb-3 lg:pb-4 overflow-visible lg:overflow-hidden"
      >
        {/* Mobile/Tablet Video Monitor — placed after the chat and mic on
            phones/tablets so a person reaches the conversation first. */}
        <div className="block lg:hidden shrink-0 order-last">
          <VideoMonitor
            isActive={true}
            sessionId={session?.id}
            isUserMicActive={isListening && !isSpeaking}
            onMetricsUpdate={handleVideoMetricsUpdate}
          />
        </div>

        {/* Main Chat Area */}
        {/* Main Chat Area */}
        <div className="lg:col-span-8 xl:col-span-9 flex flex-col gap-1.5 sm:gap-3 lg:gap-4 min-w-0 flex-1 min-h-0 overflow-visible lg:overflow-y-auto lg:pr-1 [&>*:not(:first-child)]:shrink-0">
          <MessageList
            messages={messages}
            currentUserId={currentUserId}
            isSpeaking={isSpeaking}
            currentSpeaker={currentSpeaker}
          />

          <VoiceActivityIndicator isActive={isSpeaking} participantName={currentSpeaker || undefined} />

          {isPaused && (
            <div className="flex items-center justify-center gap-3 py-3 px-4 bg-warning/10 rounded-lg border-2 border-warning/30">
              <Pause className="w-4 h-4 text-warning" />
              <span className="text-sm font-bold text-warning">Discussion Paused</span>
              <Button variant="outline" size="sm" onClick={handleTogglePause} className="border-2 min-h-11 [@media(pointer:fine)]:min-h-0 [@media(pointer:fine)]:h-7 text-xs">
                <Play className="w-3 h-3 mr-1" />
                Continue
              </Button>
            </div>
          )}

          {isWaitingForSpeech && (
            <div className="flex items-center justify-center gap-2 sm:gap-3 py-1.5 sm:py-2 px-3 sm:px-4 bg-muted/50 rounded-lg border border-border">
              <Loader2 className="w-3 h-3 sm:w-4 sm:h-4 animate-spin text-muted-foreground" />
              <span className="text-xs sm:text-sm text-muted-foreground">Waiting for speech...</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (skipWaitRef.current) {
                    skipWaitRef.current();
                  }
                }}
                className="min-h-11 [@media(pointer:fine)]:min-h-0 [@media(pointer:fine)]:h-7 px-3 text-xs"
              >
                <SkipForward className="w-3 h-3 mr-1" />
                Skip
              </Button>
            </div>
          )}

          {isClosingRound && (
            <ClosingRound
              slots={closingSlots}
              activeId={activeSlot?.participantId ?? null}
              secondsInSlot={activeSlot ? Math.max(0, Math.ceil((activeSlot.endsMs - nowMs) / 1000)) : 0}
              doneIds={closingDoneIds}
            />
          )}

          {isReadingWindow ? (
            <ReadingWindow
              topic={session.topic}
              category={session.topic_category}
              seconds={clock?.secondsInStage ?? 0}
              format={gdFormat}
              onSkip={() => setReadingSkipped(true)}
            />
          ) : (
            <>
              {aiOutage && (
                <div
                  role="status"
                  aria-live="polite"
                  className="mb-2 p-3 rounded-lg border border-amber-500/40 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between text-xs"
                >
                  <div className="text-amber-700 dark:text-amber-300 min-w-0">
                    <strong className="block">AI participants couldn't reply this turn.</strong>
                    <span>
                      {aiOutage.kind === "credits"
                        ? "The main AI is out of credits and every free backup model is busy right now."
                        : aiOutage.kind === "busy"
                          ? "Every AI model is busy right now."
                          : "None of the AI models answered."}{" "}
                      Keep speaking — your answers are still recorded and scored, and the AI will try again after your next turn.
                    </span>
                    {aiOutage.message.startsWith("Your AI providers") && (
                      <span className="block mt-1">{aiOutage.message}</span>
                    )}
                  </div>
                  <div className="flex gap-2 shrink-0">
                    <Button
                      size="sm"
                      variant="outline"
                      className="min-h-11 text-xs border-amber-500/40 hover:bg-amber-500/20"
                      onClick={() => window.open("/home/settings/ai-providers", "_blank")}
                    >
                      Add your own key
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-xs"
                      onClick={() => setAiOutage(null)}
                      aria-label="Dismiss AI notice"
                    >
                      Dismiss
                    </Button>
                  </div>
                </div>
              )}
              {activeTurn?.granted_at && (
                <SpeakerCountdown
                  grantedAt={activeTurn.granted_at}
                  slotSeconds={slotSeconds}
                  isSelf={turnQueue.isHolder}
                  speakerLabel={activeTurn.participant_kind === "ai" ? "AI member" : "Another participant"}
                />
              )}
              <div className="shrink-0">
                <MessageInput
                  userInput={userInput}
                  isListening={isListening}
                  isProcessing={isProcessing}
                  isPracticing={isPracticing}
                  isCorrecting={isCorrecting}
                  isPaused={isPaused}
                  floorLocked={floorLocked || isSpeaking || isWaitingForSpeech}
                  isMicInitializing={isMicInitializing}
                  activeSpeakerName={isSpeaking ? currentSpeaker || "AI participant" : undefined}
                  isBusy={isWaitingForSpeech || isSpeaking || floorLocked}
                  autoSendEnabled={autoSendEnabled}
                  autoSkipEnabled={autoSkipAllowed(autoSkipEnabled, session?.is_multiplayer ?? false)}
                  autoSkipAvailable={!(session?.is_multiplayer ?? false)}
                  holdFirstTurn={
                    !hasSentFirstMessage &&
                    !messages.some(
                      (m) => m.gd_participants?.is_user && m.gd_participants?.real_user_id === currentUserId,
                    )
                  }
                  onInputChange={setUserInput}
                  onSendMessage={handleSendMessage}
                  onSendWithVoice={handleSendWithVoice}
                  onVoiceInput={handleVoiceInput}
                  onStartPractice={startPracticeRecording}
                  onSkipTurn={() => {
                    // Close the mic first so a skip never captures room audio.
                    if (isListening) stopListening();
                    const lastUserMsg = [...messages]
                      .reverse()
                      .find((m) => m.gd_participants?.is_user && m.gd_participants?.real_user_id === currentUserId);
                    if (lastUserMsg?.text === "[Skipped turn]" && isProcessing) return;
                    handleSendMessageDirect("[Skipped turn]");
                  }}
                  onOpenMobileMetrics={() => setIsMobileMetricsOpen(true)}
                  onToggleAutoSend={() => setAutoSendEnabled((prev) => !prev)}
                  onToggleAutoSkip={() => setAutoSkipEnabled((prev) => !prev)}
                  onInterject={handleInterject}
                />
              </div>
            </>
          )}
        </div>

        {/* Right Sidebar - Desktop Only */}
        <SessionSidebar
          session={session}
          participants={participants}
          feedback={feedback}
          liveVoiceMetrics={liveVoiceMetrics}
          isListening={isListening}
          isSpeaking={isSpeaking}
          userInput={userInput}
          presenceState={presenceState}
          typingParticipants={typingParticipants}
          speakingParticipants={speakingParticipants}
          practiceHistory={practiceHistory}
          currentPlayingId={currentPlayingId}
          onVideoMetricsUpdate={handleVideoMetricsUpdate}
          onVoiceMetricsUpdate={setLiveVoiceMetrics}
          onPlayHistory={playHistoryRecording}
          onDeleteHistory={deleteHistoryRecording}
        />
      </div>

      {/* Mobile Metrics Sheet */}
      <Sheet open={isMobileMetricsOpen} onOpenChange={setIsMobileMetricsOpen}>
        <SheetContent side="right" className="w-[300px] sm:w-[350px] overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Session Metrics</SheetTitle>
          </SheetHeader>
          <div className="space-y-3 mt-4">
            <Card className="p-3 border-2 border-border">
              <h3 className="font-bold text-sm mb-2 flex items-center gap-2">
                <Info className="w-4 h-4" />
                LIVE FEEDBACK
              </h3>
              <FeedbackGrid feedback={feedback} liveVoiceMetrics={liveVoiceMetrics} />
            </Card>
            <Card className="p-3 border-2 border-border">
              <h3 className="font-bold text-sm mb-2 flex items-center gap-2">
                <User className="w-4 h-4" />
                PARTICIPANTS
                <Badge variant="secondary" className="ml-auto text-xs">
                  {participants.length}
                </Badge>
              </h3>
              <ParticipantPresence
                participants={participants}
                presenceState={presenceState}
                typingParticipants={typingParticipants}
                speakingParticipants={speakingParticipants}
                isMultiplayer={session?.is_multiplayer ?? false}
              />
            </Card>
            <VoiceMetricsPanel
              isUserSpeaking={isListening && !isSpeaking}
              currentTranscript={userInput}
              sessionStartTime={session?.start_time ? new Date(session.start_time).getTime() : undefined}
              onMetricsUpdate={setLiveVoiceMetrics}
            />
            <PracticeHistory
              recordings={practiceHistory}
              onPlay={playHistoryRecording}
              onDelete={deleteHistoryRecording}
              currentlyPlaying={currentPlayingId}
            />
          </div>
        </SheetContent>
      </Sheet>

      {/* Practice Mode Dialog */}
      <Dialog open={isPracticing} onOpenChange={(open) => !open && cancelPractice()}>
        <DialogContent className="border-4 border-border">
          <DialogHeader>
            <DialogTitle className="text-2xl font-bold">PRACTICE MODE</DialogTitle>
            <DialogDescription className="font-mono">
              Record your response and review it before sending
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <AudioWaveform isRecording={isRecordingPractice} stream={practiceStream} />
            <WPMDisplay
              isRecording={isRecordingPractice}
              recordingStartTime={recordingStartTime}
              estimatedWordCount={estimatedWordCount}
            />
            {practiceAudioUrl && (
              <div className="flex gap-2 justify-center">
                <Button
                  onClick={playPracticeRecording}
                  disabled={isPlayingPractice}
                  variant="outline"
                  className="border-2"
                >
                  <Play className="w-4 h-4 mr-2" />
                  {isPlayingPractice ? "PLAYING..." : "PLAY"}
                </Button>
                <Button
                  onClick={stopPracticeRecording}
                  disabled={!isRecordingPractice}
                  variant="outline"
                  className="border-2"
                >
                  <Square className="w-4 h-4 mr-2" />
                  STOP
                </Button>
              </div>
            )}
            {!practiceAudioUrl && !isRecordingPractice && (
              <p className="text-center text-muted-foreground font-mono">Click RECORD to start practicing</p>
            )}
          </div>
          <DialogFooter className="flex gap-2">
            {!practiceAudioUrl && !isRecordingPractice && (
              <Button onClick={startPracticeRecording} className="border-4 border-border">
                <Mic className="w-4 h-4 mr-2" /> RECORD
              </Button>
            )}
            {isRecordingPractice && (
              <Button onClick={stopPracticeRecording} variant="destructive" className="border-4 border-border">
                <Square className="w-4 h-4 mr-2" /> STOP RECORDING
              </Button>
            )}
            {practiceAudioUrl && !isRecordingPractice && (
              <Button
                onClick={() => {
                  cancelPractice();
                  startPracticeRecording();
                }}
                variant="outline"
                className="border-2"
              >
                <RefreshCw className="w-4 h-4 mr-2" /> RE-RECORD
              </Button>
            )}
            <Button onClick={cancelPractice} variant="outline" className="border-2">
              <X className="w-4 h-4 mr-2" /> CANCEL
            </Button>
            {practiceAudioUrl && !isRecordingPractice && (
              <Button onClick={handlePracticeAccept} className="border-4 border-border">
                <Check className="w-4 h-4 mr-2" /> ACCEPT
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default DiscussionRoom;
