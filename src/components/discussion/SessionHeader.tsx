import { useState, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Mic, Volume2, VolumeX, Square, HelpCircle, Menu, Sparkles, Pause, Play, Clock } from "lucide-react";

import TurnQueueBadge from "@/components/TurnQueueBadge";
import DiscussionHealthMeter from "@/components/DiscussionHealthMeter";

interface SessionHeaderProps {
  session: any;
  messagesCount: number;
  isListening: boolean;
  isCorrecting: boolean;
  autoMicEnabled: boolean;
  autoMicSetting: boolean;
  autoPlayTTS: boolean;
  usingFallbackTTS?: boolean;
  isPaused: boolean;
  clockSlot?: React.ReactNode;
  onToggleAutoMic: () => void;
  onToggleTTS: () => void;
  onResetTutorial: () => void;
  onEndSession: () => void;
  onTogglePause: () => void;
}

const formatTimer = (seconds: number): string => {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};

const SessionHeader = ({
  session, messagesCount, isListening, isCorrecting,
  autoMicEnabled, autoMicSetting, autoPlayTTS, usingFallbackTTS,
  isPaused, clockSlot, onToggleAutoMic, onToggleTTS, onResetTutorial, onEndSession, onTogglePause,
}: SessionHeaderProps) => {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Session timer that pauses/resumes with discussion
  useEffect(() => {
    if (!session?.start_time) return;

    // Calculate initial elapsed from start_time
    const startMs = new Date(session.start_time).getTime();
    const initialElapsed = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    setElapsedSeconds(initialElapsed);
  }, [session?.start_time]);

  useEffect(() => {
    if (isPaused) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    intervalRef.current = setInterval(() => {
      setElapsedSeconds(prev => prev + 1);
    }, 1000);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [isPaused]);

  return (
    <header className="shrink-0 border-b-4 border-border p-2 sm:p-4">
      <div className="container mx-auto">
        {/* Mobile Header */}
        <div className="flex items-center justify-between gap-2 md:hidden">
          <div className="flex-1 min-w-0">
            <h1
              className="text-base sm:text-lg font-bold leading-tight line-clamp-2 break-words"
              style={{ wordBreak: 'break-word', overflowWrap: 'anywhere', hyphens: 'auto' }}
              title={session.topic}
            >
              {session.topic}
            </h1>
            <div className="flex gap-1 mt-1 flex-wrap">
              <Badge variant="secondary" className="text-[10px]">{session.topic_category}</Badge>
              <Badge variant="outline" className="border text-[10px]">{messagesCount} turns</Badge>
              <Badge variant="outline" className={`border text-[10px] font-mono ${isPaused ? 'bg-warning/10 text-warning' : ''}`}>
                <Clock className="w-2.5 h-2.5 mr-0.5" />
                {formatTimer(elapsedSeconds)}
              </Badge>
              {clockSlot}
              <TurnQueueBadge sessionId={session?.id ?? null} />
              <DiscussionHealthMeter sessionId={session?.id ?? null} compact />
            </div>
          </div>
          <div className="flex items-center gap-1">
            {isPaused && (
              <Badge variant="outline" className="border bg-warning/20 text-warning text-[10px] px-1.5">⏸</Badge>
            )}
            {isListening && !isPaused && (
              <Badge variant="outline" className="border animate-pulse bg-destructive/20 text-[10px] px-1.5">🎤</Badge>
            )}
            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline" size="sm" className="border-2 h-11 w-11 p-0" aria-label="Open session controls">
                  <Menu className="w-4 h-4" />
                </Button>
              </SheetTrigger>
              <SheetContent side="right" className="w-[280px] sm:w-[320px]">
                <SheetHeader>
                  <SheetTitle>Session Controls</SheetTitle>
                </SheetHeader>
                <div className="flex flex-col gap-3 mt-6">
                  <Button
                    variant={isPaused ? "default" : "outline"}
                    size="sm"
                    onClick={onTogglePause}
                    className="border-2 justify-start min-h-11 [@media(pointer:fine)]:min-h-0"
                  >
                    {isPaused ? <Play className="w-4 h-4 mr-2" /> : <Pause className="w-4 h-4 mr-2" />}
                    {isPaused ? 'Continue Discussion' : 'Pause Discussion'}
                  </Button>
                  <Button
                    variant="outline" size="sm"
                    onClick={onToggleAutoMic}
                    className={`border-2 justify-start min-h-11 [@media(pointer:fine)]:min-h-0 ${autoMicEnabled && autoMicSetting ? 'bg-accent/20' : ''}`}
                    disabled={!autoMicSetting}
                  >
                    <Mic className="w-4 h-4 mr-2" />
                    Auto-mic {autoMicEnabled && autoMicSetting ? 'ON' : 'OFF'}
                  </Button>
                  <Button variant="outline" size="sm" onClick={onToggleTTS} className="border-2 justify-start min-h-11 [@media(pointer:fine)]:min-h-0">
                    {autoPlayTTS ? <Volume2 className="w-4 h-4 mr-2" /> : <VolumeX className="w-4 h-4 mr-2" />}
                    TTS {autoPlayTTS ? 'ON' : 'OFF'}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={onResetTutorial} className="justify-start min-h-11 [@media(pointer:fine)]:min-h-0">
                    <HelpCircle className="w-4 h-4 mr-2" />
                    Show Tutorial
                  </Button>
                  {session.is_multiplayer && session.room_code && (
                    <div className="p-3 bg-muted rounded-lg">
                      <p className="text-xs text-muted-foreground mb-1">Room Code</p>
                      <p className="font-mono font-bold">🔑 {session.room_code}</p>
                    </div>
                  )}
                  <div className="border-t pt-3 mt-2">
                    <Button variant="destructive" onClick={onEndSession} className="w-full border-4 border-border">
                      <Square className="w-4 h-4 mr-2" />
                      END SESSION
                    </Button>
                  </div>
                </div>
              </SheetContent>
            </Sheet>
          </div>
        </div>

        {/* Desktop Header */}
        <div className="hidden md:flex items-center justify-between">
          <div>
            <h1 className="text-xl lg:text-2xl font-bold">{session.topic}</h1>
            <div className="flex gap-2 mt-1 flex-wrap items-center">
              <Badge variant="secondary">{session.topic_category}</Badge>
              <Badge variant="outline" className="border-2">{messagesCount} turns</Badge>
              <Badge variant="outline" className={`border-2 font-mono ${isPaused ? 'bg-warning/10 text-warning' : ''}`}>
                <Clock className="w-3 h-3 mr-1" />
                {formatTimer(elapsedSeconds)}
                {isPaused && <span className="ml-1 text-[10px]">⏸</span>}
              </Badge>
              {isListening && !isPaused && (
                <Badge variant="outline" className="border-2 animate-pulse bg-destructive/20">🎤 Listening...</Badge>
              )}
              {isCorrecting && (
                <Badge variant="outline" className="border-2 animate-pulse bg-primary/20">
                  <Sparkles className="w-3 h-3 mr-1" />
                  AI Correcting...
                </Badge>
              )}
              {usingFallbackTTS && autoPlayTTS && (
                <Badge variant="outline" className="border-2 text-warning bg-warning/10 text-xs">
                  🔊 Browser voice
                </Badge>
              )}
              <Button
                variant="outline" size="sm"
                onClick={onToggleAutoMic}
                className={`border-2 text-xs min-h-11 [@media(pointer:fine)]:min-h-0 ${autoMicEnabled && autoMicSetting ? 'bg-accent/20' : ''}`}
                disabled={!autoMicSetting}
                title={autoMicSetting ? "Toggle auto-mic after first message" : "Enable auto-mic in Settings"}
              >
                <Mic className="w-3 h-3 mr-1" />
                Auto-mic {autoMicEnabled && autoMicSetting ? 'ON' : 'OFF'}
              </Button>
              {session.is_multiplayer && (
                <>
                  <Badge variant="default" className="border-2">Multiplayer</Badge>
                  {session.room_code && (
                    <Badge variant="outline" className="border-2 font-mono">
                      🔑 Room: {session.room_code}
                    </Badge>
                  )}
                </>
              )}
              {clockSlot}
              <DiscussionHealthMeter sessionId={session?.id ?? null} />
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={onResetTutorial} title="Show Tutorial" aria-label="Show tutorial" className="min-h-11 min-w-11 [@media(pointer:fine)]:min-h-0 [@media(pointer:fine)]:min-w-0">
              <HelpCircle className="w-4 h-4" />
            </Button>
            <Button variant="outline" onClick={onToggleTTS} className="border-2">
              {autoPlayTTS ? <Volume2 className="w-4 h-4 mr-2" /> : <VolumeX className="w-4 h-4 mr-2" />}
              TTS {autoPlayTTS ? 'ON' : 'OFF'}
            </Button>
            <Button
              variant={isPaused ? "default" : "outline"}
              onClick={onTogglePause}
              className="border-2"
            >
              {isPaused ? <Play className="w-4 h-4 mr-2" /> : <Pause className="w-4 h-4 mr-2" />}
              {isPaused ? 'CONTINUE' : 'PAUSE'}
            </Button>
            <Button variant="destructive" onClick={onEndSession} className="border-4 border-border">
              <Square className="w-4 h-4 mr-2" />
              END SESSION
            </Button>
          </div>
        </div>
      </div>
    </header>
  );
};

export default SessionHeader;