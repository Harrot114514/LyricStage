'use strict';

/**
 * Progress stabilizer for SMTC sessions.
 *
 * Some NetEase Cloud Music versions report `Position = 0` (or a frozen/backwards value)
 * through Windows SMTC while playing. This class trusts raw SMTC timelines by default and
 * keeps the contract shape:
 *
 *   - normal:   positionSource 'smtc',      timelineValid true (when duration > 0)
 *   - stalled:  raw position stuck >= stallMs while playing, or jumped backwards
 *               -> positionSource 'estimated', timelineValid false, position = raw
 *                  anchor + local clock ("切歌归零、暂停冻结、恢复继续")
 *   - recovery: raw starts advancing consistently again -> switch back to 'smtc'
 *
 * Estimation rules:
 *   - new track (trackId change) starts from the raw anchor observed on its first sample
 *     (0 for NetEase, so the estimate starts at ~0 and grows with wall-clock time);
 *   - pause/stop freezes the estimate, resume continues from the frozen value;
 *   - while estimated, raw values are only used again once they advance plausibly
 *     (2 aligned advance events, or 3 advance events spanning >= recoverySpanMs so a seek
 *     is picked up without flapping on a single glitchy sample).
 *
 * All timing uses the local clock passed as `now` (Date.now() in production), which is
 * also the `updatedAt` timestamp exposed on the normalized session.
 */

const DEFAULT_OPTIONS = Object.freeze({
  stallMs: 1600, // raw position must not advance for this long while playing
  backwardToleranceMs: 700, // raw jump back larger than this = invalid timeline
  advanceEpsilonMs: 20, // raw advance smaller than this counts as "not moving"
  recoveryToleranceMs: 1500, // recovered raw must be this close to the estimate...
  recoveryEvents: 3, // ...after 3 plausible advance events spanning recoverySpanMs
  recoverySpanMs: 1200,
  maxPositionMs: 7 * 24 * 60 * 60 * 1000,
});

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function toDuration(value, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const rounded = Math.round(n);
  return rounded > max ? 0 : rounded;
}

function toPosition(value, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const rounded = Math.round(n);
  return rounded > max ? 0 : rounded;
}

function normalizeStatus(value) {
  if (value === 'playing') return 'playing';
  if (value === 'paused') return 'paused';
  return 'stopped';
}

class ProgressStabilizer {
  constructor(options = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...(options && typeof options === 'object' ? options : {}) };
    this.states = new Map();
  }

  /** Drop all per-session state (e.g. after the bridge restarts). */
  clear() {
    this.states.clear();
  }

  /** Drop states for sessions that disappeared from the latest bridge snapshot. */
  retain(keys) {
    const keep = new Set(keys);
    for (const key of [...this.states.keys()]) {
      if (!keep.has(key)) this.states.delete(key);
    }
  }

  /**
   * Feed one raw session sample.
   * @param {string} key stable session key (sourceAppId / appId)
   * @param {{status?:string, positionMs?:number, durationMs?:number, trackId?:string}} raw
   * @param {number} [now] local clock in ms
   * @returns {{positionMs:number, durationMs:number, timelineValid:boolean, positionSource:'smtc'|'estimated'}}
   */
  update(key, raw, now = Date.now()) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const max = this.options.maxPositionMs;
    const sample = {
      status: normalizeStatus(r.status),
      positionMs: toPosition(r.positionMs, max),
      durationMs: toDuration(r.durationMs, max),
      trackId: String(r.trackId ?? ''),
    };
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();

    let state = this.states.get(key);
    if (!state || state.trackId !== sample.trackId) {
      state = this._createState(key, sample, at);
      this.states.set(key, state);
      return this._project(state, at);
    }

    this._advance(state, sample, at);
    return this._project(state, at);
  }

  /** Re-project an existing state at `now` without feeding a new raw sample. */
  project(key, now = Date.now()) {
    const state = this.states.get(key);
    if (!state) return null;
    return this._project(state, Number.isFinite(Number(now)) ? Number(now) : Date.now());
  }

  /** Supply a duration discovered by the upper layer (only used while SMTC has none). */
  setDuration(key, durationMs) {
    const state = this.states.get(key);
    if (!state) return false;
    const d = toDuration(durationMs, this.options.maxPositionMs);
    if (d <= 0) return false;
    state.durationMs = d;
    return true;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  _createState(key, sample, now) {
    const duration = sample.durationMs;
    return {
      key,
      trackId: sample.trackId,
      mode: 'smtc',
      status: sample.status,
      durationMs: duration,
      currentRawPos: sample.positionMs,
      lastRawPos: sample.positionMs,
      lastRawAt: now,
      maxRawPos: sample.positionMs,
      lastAdvanceAt: now,
      estPosMs: this._clampToDuration(sample.positionMs, duration),
      estAt: now,
      recEvents: 0,
      recFirstAt: 0,
      updatedAt: now,
    };
  }

  _advance(state, sample, now) {
    const previousStatus = state.status;
    const statusChanged = sample.status !== previousStatus;

    if (sample.durationMs > 0) state.durationMs = sample.durationMs;

    if (statusChanged) {
      if (sample.status === 'playing') {
        if (state.mode === 'smtc') {
          // Give the raw timeline a fresh stall window after a pause/resume.
          state.maxRawPos = sample.positionMs;
          state.lastAdvanceAt = now;
        } else if (previousStatus === 'stopped' && sample.positionMs === 0) {
          // Same track restarted from the beginning after being stopped: estimate from 0.
          state.estPosMs = 0;
          state.estAt = now;
          state.maxRawPos = 0;
          state.lastAdvanceAt = now;
        } else {
          // Resume: continue from the frozen estimate.
          state.estAt = now;
          state.lastAdvanceAt = now;
        }
        state.recEvents = 0;
        state.recFirstAt = 0;
      } else if (state.mode === 'estimated') {
        // Pause/stop: freeze the estimate at the transition time.
        state.estPosMs = this._estimateAt(state, now);
        state.estAt = now;
        state.recEvents = 0;
        state.recFirstAt = 0;
      } else {
        state.recEvents = 0;
        state.recFirstAt = 0;
      }
      state.status = sample.status;
    }

    state.currentRawPos = sample.positionMs;
    state.updatedAt = now;

    if (sample.status === 'playing') {
      if (state.mode === 'smtc') this._advanceSmtc(state, sample, now);
      else this._advanceEstimated(state, sample, now);
    }

    state.lastRawPos = sample.positionMs;
    state.lastRawAt = now;
  }

  _advanceSmtc(state, sample, now) {
    const { advanceEpsilonMs, backwardToleranceMs, stallMs } = this.options;
    const rawPos = sample.positionMs;

    if (rawPos > state.maxRawPos + advanceEpsilonMs) {
      state.maxRawPos = rawPos;
      state.lastAdvanceAt = now;
    }

    const backward = rawPos < state.maxRawPos - backwardToleranceMs;
    const stalled = now - state.lastAdvanceAt >= stallMs;

    if (backward || stalled) {
      // Keep the local clock running from the last trustworthy raw anchor.
      state.mode = 'estimated';
      state.estPosMs = state.maxRawPos;
      state.estAt = state.lastAdvanceAt;
      state.recEvents = 0;
      state.recFirstAt = 0;
    }
  }

  _advanceEstimated(state, sample, now) {
    const { advanceEpsilonMs, recoveryToleranceMs, recoveryEvents, recoverySpanMs } = this.options;
    const rawPos = sample.positionMs;
    const delta = rawPos - state.lastRawPos;
    const dt = Math.max(0, now - state.lastRawAt);
    const advancing = delta > advanceEpsilonMs && delta <= dt + 1000 && rawPos > 0;

    if (advancing) {
      if (state.recEvents === 0) state.recFirstAt = now;
      state.recEvents += 1;
    } else if (delta < -300 || delta > dt + 2500) {
      // Wild jump: count recovery from scratch.
      state.recEvents = 0;
      state.recFirstAt = 0;
    }

    if (state.recEvents > 0) {
      const estimate = this._estimateAt(state, now);
      const aligned = Math.abs(rawPos - estimate) <= recoveryToleranceMs;
      const recovered =
        (state.recEvents >= 2 && aligned) ||
        (state.recEvents >= recoveryEvents && now - state.recFirstAt >= recoverySpanMs);
      if (recovered && rawPos > 0) {
        state.mode = 'smtc';
        state.maxRawPos = rawPos;
        state.lastAdvanceAt = now;
        state.recEvents = 0;
        state.recFirstAt = 0;
      }
    }
  }

  _estimateAt(state, now) {
    return state.estPosMs + Math.max(0, now - state.estAt);
  }

  _clampToDuration(position, duration) {
    if (duration > 0) return clamp(position, 0, duration);
    return clamp(position, 0, this.options.maxPositionMs);
  }

  _project(state, now) {
    const duration = state.durationMs;
    let position;
    let positionSource;
    if (state.mode === 'smtc') {
      position = state.currentRawPos;
      positionSource = 'smtc';
    } else {
      position = state.status === 'playing' ? this._estimateAt(state, now) : state.estPosMs;
      positionSource = 'estimated';
    }
    position = this._clampToDuration(position, duration);
    return {
      positionMs: Math.max(0, Math.round(position)),
      durationMs: Math.max(0, Math.round(duration)),
      timelineValid: state.mode === 'smtc' && duration > 0,
      positionSource,
    };
  }
}

function createTimelineStabilizer(options = {}) {
  return new ProgressStabilizer(options);
}

module.exports = {
  ProgressStabilizer,
  createTimelineStabilizer,
  DEFAULT_TIMELINE_OPTIONS: DEFAULT_OPTIONS,
};
