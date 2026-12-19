// Shared sounds + the pickup-slot alarm for the seller dashboard and kitchen display.
// Browsers only allow audio after the user has tapped the page once, so the first tap anywhere
// unlocks sound; the 🔔 button lets staff turn it off/on (remembered on this device).
import { el } from '/assets/shared/api.js';

let ctx = null;
let muted = localStorage.getItem('qp_sound') === 'off';
const listeners = new Set();

function unlock() {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') ctx.resume();
  } catch {}
  listeners.forEach((f) => f());
}
addEventListener('pointerdown', unlock, { capture: true });
addEventListener('keydown', unlock, { capture: true });

const ready = () => !muted && ctx && ctx.state === 'running';

function tone(freq, at, len, vol = 0.15, type = 'sine') {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(vol, at); g.gain.exponentialRampToValueAtTime(0.001, at + len);
  o.connect(g); g.connect(ctx.destination); o.start(at); o.stop(at + len + 0.02);
}

export const sound = {
  /** Short two-note chime: a new paid order was accepted. */
  chime() {
    if (!ready()) return;
    const t = ctx.currentTime;
    tone(988, t, 0.3); tone(1319, t + 0.18, 0.35);
  },
  /** Louder repeating alarm: a pickup slot is starting. */
  alarm() {
    if (!ready()) return;
    const t = ctx.currentTime;
    for (let r = 0; r < 3; r++) for (const [i, f] of [[0, 880], [0.15, 1175], [0.3, 1568]]) tone(f, t + r * 0.7 + i, 0.18, 0.22, 'square');
  },
  get muted() { return muted; },
  get unlocked() { return !!ctx && ctx.state === 'running'; },
};

/** 🔔 button for the top bar: shows whether sound is on and toggles it. */
export function soundButton() {
  const btn = el('button', { class: 'btn sound-btn', type: 'button' });
  const paint = () => {
    btn.textContent = muted ? '🔕 Sound off' : sound.unlocked ? '🔔 Sound on' : '🔔 Tap to enable sound';
    btn.setAttribute('aria-pressed', String(!muted));
  };
  btn.addEventListener('click', () => {
    if (sound.unlocked || muted) { muted = !muted; localStorage.setItem('qp_sound', muted ? 'off' : 'on'); }
    unlock(); paint();
    if (!muted) setTimeout(() => sound.chime(), 50);
  });
  listeners.add(paint);
  paint();
  return btn;
}

/**
 * Fire `onSlot(startDate)` at every slot boundary (e.g. :00 :15 :30 :45 for 15-minute slots),
 * counted from local midnight in the branch time zone. Returns a stop() function.
 */
export function everySlot(minutes, tz, onSlot) {
  let timer;
  const localMinutes = (d) => {
    const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d).split(':').map(Number);
    return h * 60 + m;
  };
  const schedule = () => {
    const now = new Date();
    const mins = localMinutes(now);
    const nextMin = (Math.floor(mins / minutes) + 1) * minutes;
    const wait = ((nextMin - mins) * 60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 300;
    timer = setTimeout(() => {
      const at = new Date(); at.setSeconds(0, 0);
      try { onSlot(at); } catch {}
      schedule();
    }, Math.max(1000, wait));
  };
  schedule();
  return () => clearTimeout(timer);
}

/** Full-width alarm banner that stays until dismissed (auto-hides after 2 minutes). */
export function showAlarm(title, lines = []) {
  document.querySelector('.alarm-banner')?.remove();
  const box = el('div', { class: 'alarm-banner', role: 'alert' },
    el('div', { class: 'alarm-text' }, el('strong', {}, title), ...lines.map((l) => el('div', {}, l))),
    el('button', { class: 'btn', onclick: () => box.remove() }, 'OK'));
  document.body.append(box);
  setTimeout(() => box.remove(), 120_000);
  sound.alarm();
}
