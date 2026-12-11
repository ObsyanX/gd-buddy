import { describe, it, expect } from 'vitest';
import {
  AUTO_SKIP_DEFAULT,
  AUTO_SKIP_DELAY_SECONDS,
  autoSkipAllowed,
  resumedStartTime,
} from '@/lib/discussion/turn-rules';
import { computeWindows, clockState } from '@/lib/discussion/gd-protocol';

describe('auto-skip rules', () => {
  it('is off unless the user switches it on', () => {
    expect(AUTO_SKIP_DEFAULT).toBe(false);
  });

  it('waits at least 30 seconds once switched on', () => {
    expect(AUTO_SKIP_DELAY_SECONDS).toBeGreaterThanOrEqual(30);
  });

  it('never runs in rooms with several real people', () => {
    expect(autoSkipAllowed(true, true)).toBe(false);
    expect(autoSkipAllowed(true, false)).toBe(true);
    expect(autoSkipAllowed(false, false)).toBe(false);
  });
});

describe('pause freezes the round clock', () => {
  it('shows the same time left after a 5-minute pause', () => {
    const start = '2026-01-01T10:00:00.000Z';
    const startMs = new Date(start).getTime();
    const pausedAt = startMs + 4 * 60_000;
    const resumedAt = pausedAt + 5 * 60_000;

    const before = clockState(pausedAt, computeWindows(start, 'free_form', 4));
    const shifted = resumedStartTime(start, pausedAt, resumedAt);
    const after = clockState(resumedAt, computeWindows(shifted, 'free_form', 4));

    expect(after.stage).toBe(before.stage);
    expect(after.secondsRemaining).toBe(before.secondsRemaining);
    expect(after.secondsInStage).toBe(before.secondsInStage);
  });

  it('leaves the start untouched when no pause time is known', () => {
    const start = '2026-01-01T10:00:00.000Z';
    expect(resumedStartTime(start, null, Date.now())).toBe(start);
  });
});
