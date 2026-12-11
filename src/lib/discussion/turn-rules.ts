/**
 * Rules for when a user's turn may pass automatically, and how a pause
 * affects the round clock. Kept pure so they can be unit-tested.
 */

/** Auto-skip is opt-in: nobody's turn is passed unless they switch it on. */
export const AUTO_SKIP_DEFAULT = false;

/** How long an opted-in user may stay silent before their turn passes. */
export const AUTO_SKIP_DELAY_SECONDS = 40;

/** Show the "turn passes in Ns" warning for the final seconds only. */
export const AUTO_SKIP_WARNING_SECONDS = 15;

/**
 * Auto-skip never runs in rooms with several real people: every browser ran
 * its own timer, which filled rooms with alternating "[Skipped turn]" lines.
 */
export const autoSkipAllowed = (enabled: boolean, isMultiplayer: boolean): boolean =>
  enabled && !isMultiplayer;

/**
 * The round clock derives from the session start time, so a pause is frozen
 * out by moving the start forward by the time spent paused.
 */
export const resumedStartTime = (
  startTime: string | number | Date,
  pausedAtMs: number | null,
  nowMs: number,
): string => {
  const startMs = new Date(startTime as any).getTime();
  const pausedFor = pausedAtMs ? Math.max(0, nowMs - pausedAtMs) : 0;
  return new Date(startMs + pausedFor).toISOString();
};
