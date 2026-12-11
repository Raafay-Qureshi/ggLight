// ---------------------------------------------------------------------------
// scheduleManager.js
//
// Manages business-hours scheduling: automatically starts the chosen effect
// (schedule.openEffect, Blue Wave by default) when the cafe opens and blacks
// out when it closes, all in Eastern Time (handles EST/EDT daylight saving
// automatically).
//
// Schedule data is persisted in schedule.json so staff can edit it from
// the dashboard without restarting the server.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const SCHEDULE_FILE = path.join(__dirname, 'schedule.json');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Default hours matching the cafe's current business hours.
// Keys 0-6 = Sun-Sat. close < open means the session crosses midnight.
const DEFAULT_SCHEDULE = {
  enabled: true,
  openEffect: 'blueWave',
  hours: {
    0: { open: '12:00', close: '02:30' }, // Sunday   12 PM – 2:30 AM
    1: { open: '16:00', close: '02:30' }, // Monday    4 PM – 2:30 AM
    2: { open: '16:00', close: '02:30' }, // Tuesday   4 PM – 2:30 AM
    3: { open: '16:00', close: '02:30' }, // Wednesday 4 PM – 2:30 AM
    4: { open: '16:00', close: '02:30' }, // Thursday  4 PM – 2:30 AM
    5: { open: '14:00', close: '04:30' }, // Friday    2 PM – 4:30 AM
    6: { open: '12:00', close: '04:30' }, // Saturday 12 PM – 4:30 AM
  },
};

function loadSchedule() {
  const fallback = JSON.parse(JSON.stringify(DEFAULT_SCHEDULE));
  try {
    const saved = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'));
    return {
      ...fallback,
      ...saved,
      hours: { ...fallback.hours, ...(saved && saved.hours) },
    };
  } catch {
    return fallback;
  }
}

function saveSchedule(schedule) {
  fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(schedule, null, 2), 'utf8');
}

// Returns current Eastern Time components. Uses sv-SE locale with
// America/New_York timezone to get an ISO-style string that's easy to parse.
// Automatically handles EST (UTC-5) vs EDT (UTC-4) transitions.
function getEasternTime() {
  const now = new Date();
  const etStr = now.toLocaleString('sv-SE', { timeZone: 'America/New_York' });
  // Format: "2026-08-08 15:45:00"
  const [datePart, timePart] = etStr.split(' ');
  const [year, month, day] = datePart.split('-').map(Number);
  const [hours, minutes] = timePart.split(':').map(Number);
  const dayOfWeek = new Date(year, month - 1, day).getDay(); // 0=Sun, 6=Sat
  return { dayOfWeek, hours, minutes };
}

// "HH:MM" → total minutes since midnight
function timeToMinutes(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

// Returns true if we're currently inside an open window.
// Handles sessions that cross midnight (close < open numerically).
function isCurrentlyOpen(schedule) {
  const { dayOfWeek, hours, minutes } = getEasternTime();
  const currentMins = hours * 60 + minutes;

  // Check today's session and yesterday's (in case yesterday's close crosses into today).
  for (let offset = 0; offset <= 1; offset++) {
    const checkDay = (dayOfWeek - offset + 7) % 7;
    const h = schedule.hours[checkDay];
    if (!h) continue;

    const openMins = timeToMinutes(h.open);
    const closeMins = timeToMinutes(h.close);

    if (offset === 0) {
      if (closeMins > openMins) {
        // Normal window (e.g., 10:00–23:00), closes same calendar day.
        if (currentMins >= openMins && currentMins < closeMins) return true;
      } else {
        // Crosses midnight (e.g., 16:00–02:30). If we're past open, we're in.
        if (currentMins >= openMins) return true;
      }
    } else {
      // Yesterday's session: only relevant when it crosses midnight into today.
      if (closeMins < openMins && currentMins < closeMins) return true;
    }
  }

  return false;
}

// Returns a human-readable ET timestamp for status display.
function getEasternTimeString() {
  const { dayOfWeek, hours, minutes } = getEasternTime();
  return {
    dayOfWeek,
    dayName: DAY_NAMES[dayOfWeek],
    time: `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`,
  };
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------

let _controller = null;
let _schedule = null;
let _intervalId = null;
let _lastState = null; // 'open' | 'closed' | null (null forces evaluation on first tick)

function tick() {
  if (!_schedule || !_schedule.enabled || !_controller) return;

  const open = isCurrentlyOpen(_schedule);

  if (open && _lastState !== 'open') {
    _lastState = 'open';
    const effect = _schedule.openEffect || 'blueWave';
    console.log(`[schedule] Open – starting ${effect}`);
    try {
      _controller.startEffect(effect);
    } catch (err) {
      console.error(`[schedule] Could not start ${effect}:`, err.message);
    }
  } else if (!open && _lastState !== 'closed') {
    _lastState = 'closed';
    console.log('[schedule] Closed – blackout');
    _controller.blackout();
  }
}

// Call once at server startup with the DmxController instance.
function start(controller) {
  _controller = controller;
  _schedule = loadSchedule();
  _lastState = null; // force immediate evaluation

  tick();
  _intervalId = setInterval(tick, 60 * 1000); // re-check every minute
  console.log(`[schedule] Auto-schedule ${_schedule.enabled ? 'enabled' : 'disabled'}`);
}

function stop() {
  if (_intervalId) clearInterval(_intervalId);
  _intervalId = null;
}

// ---------------------------------------------------------------------------
// Public API (used by server.js route handlers)
// ---------------------------------------------------------------------------

function getStatus() {
  const schedule = _schedule || loadSchedule();
  return {
    schedule,
    isOpen: schedule.enabled ? isCurrentlyOpen(schedule) : null,
    currentEasternTime: getEasternTimeString(),
  };
}

function updateSchedule(updates) {
  const schedule = _schedule || loadSchedule();

  if (typeof updates.enabled === 'boolean') schedule.enabled = updates.enabled;
  if (typeof updates.openEffect === 'string') schedule.openEffect = updates.openEffect;

  if (updates.hours && typeof updates.hours === 'object') {
    for (const [day, times] of Object.entries(updates.hours)) {
      const d = Number(day);
      schedule.hours[d] = { open: times.open, close: times.close };
    }
  }

  saveSchedule(schedule);
  _schedule = schedule;
  _lastState = null; // re-evaluate immediately on next tick
  tick();

  return getStatus();
}

module.exports = { start, stop, getStatus, updateSchedule };
