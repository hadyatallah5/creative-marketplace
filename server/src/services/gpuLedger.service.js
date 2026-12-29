/**
 * The daily GPU ledger.
 *
 * The free Hugging Face Space is not a service you can call as often as you like: a free
 * account gets a couple of minutes of ZeroGPU a day, InstantMesh asks for sixty seconds of
 * it per run, and when it is gone the Space answers "you have exceeded your free ZeroGPU
 * quota" and nothing works until the day rolls over. A seller must never discover that in
 * the middle of a demo, so the count lives here instead: two runs a day, written down with
 * a timestamp and a result, and a refusal that is a plain sentence rather than a mystery.
 *
 * Two rules the rest of the code depends on:
 * - A slot is taken BEFORE the run starts, so a crash cannot lose the count.
 * - A run that fails keeps its slot. Nothing retries quietly and spends a second one.
 */
import mongoose from 'mongoose';

const TZ = process.env.GENERATION_TIMEZONE || 'Africa/Cairo';
// The real ceiling is Hugging Face's, not ours: a free account gets 300s of ZeroGPU a day,
// per account rather than per Space. Wall clock is not the cost. The Space asks for 135s of
// that allowance up front for every run, whatever the settings: on 28 Dec it refused a run
// with "135s requested vs. 119s left" when 119s remained. So 300s pays for two runs, and a
// third would only ever be paid for by leftover change. Seven a day came from a 25.4s wall
// clock reading and was wrong: three runs on 28 Dec (one of them the seller's own) emptied
// the account by 8:26 PM.
export const DAILY_BUDGET = Number(process.env.GENERATION_DAILY_BUDGET || 2);

const entrySchema = new mongoose.Schema(
  {
    key: String,
    at: Date,
    provider: String,
    productId: String,
    ok: { type: Boolean, default: null },
    reason: { type: String, default: null },
    ms: { type: Number, default: null },
    gpuSecondsRequested: { type: Number, default: null },
    tries: { type: Number, default: null },
  },
  { _id: false }
);

const daySchema = new mongoose.Schema({
  day: { type: String, unique: true, index: true },
  budget: { type: Number, default: DAILY_BUDGET },
  used: { type: Number, default: 0 },
  spent: { type: Boolean, default: false },
  spentReason: { type: String, default: null },
  spentAt: { type: Date, default: null },
  resetsAt: { type: Date, default: null },
  entries: { type: [entrySchema], default: [] },
});

const LedgerDay = mongoose.models.GpuLedgerDay || mongoose.model('GpuLedgerDay', daySchema);

/** The seller's own calendar day, so "today" means today where he lives. */
export function dayKey(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function zoneOffsetMinutes(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    timeZoneName: 'longOffset',
  }).formatToParts(now);
  const raw = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT+00:00';
  const m = raw.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
}

/** The instant the allowance comes back: the next local midnight. */
export function nextMidnight(now = new Date()) {
  const [y, m, d] = dayKey(now).split('-').map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
  return new Date(utcMidnight - zoneOffsetMinutes(now) * 60000);
}

/**
 * When the Space gives no useful wait ("Try again in 0:00:00"), hold until ten in the
 * morning rather than midnight: the free GPU window runs on its own clock, and a run at
 * one minute past midnight has been refused every time it was tried.
 */
export function nextMorning(now = new Date(), hour = Number(process.env.GPU_RESET_HOUR || 10)) {
  const [y, m, d] = dayKey(now).split('-').map(Number);
  const offset = zoneOffsetMinutes(now);
  const todayAt = new Date(Date.UTC(y, m - 1, d, hour, 0, 0) - offset * 60000);
  if (todayAt.getTime() > now.getTime()) return todayAt;
  return new Date(Date.UTC(y, m - 1, d + 1, hour, 0, 0) - offset * 60000);
}

/**
 * Read the wait out of the Space's own refusal ("Try again in 11:13:53"). That is the only
 * place the real reset time is stated, so when it is there we believe it over our guess.
 */
export function parseReset(message, now = new Date()) {
  const m = String(message || '').match(/try again in\s+(\d+):(\d{2}):(\d{2})/i);
  if (m) {
    const seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    // A wait of minutes is not a real answer: the window it describes is the GPU pool's,
    // and the runs after it were refused. Believe a wait of an hour or more.
    if (seconds >= 3600) return new Date(now.getTime() + seconds * 1000);
  }
  return nextMorning(now);
}

export function clockIn(instant) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(instant);
}

export function refusalMessage(state) {
  const used = state.used ?? 0;
  const budget = state.budget ?? DAILY_BUDGET;
  // No clock time: the allowance rolls over twenty-four hours after its first use, so
  // "after 00:00" promised a run that was then refused.
  return (
    `Today's ${budget} real 3D generation${budget === 1 ? '' : 's'} are used (${used} started). ` +
    'This product gets the fast version instead, and real generations free up once the daily GPU allowance rolls over.'
  );
}

export async function ledgerState(now = new Date()) {
  const day = dayKey(now);
  const doc = await LedgerDay.findOne({ day }).lean();
  // The same hold the reserve applies: a spent day is spent until its reset, and never
  // less than ten the next morning.
  const since = new Date(now.getTime() - 36 * 3600 * 1000);
  const recent = await LedgerDay.findOne({ spent: true, spentAt: { $gte: since } }).sort({ spentAt: -1 }).lean();
  const morning = nextMorning(now);
  const heldUntil = recent ? new Date(Math.max(new Date(recent.resetsAt || 0).getTime(), morning.getTime())) : null;
  const spent = Boolean(heldUntil && heldUntil.getTime() > now.getTime());
  // A day written down before the budget was raised keeps its old number in the database;
  // report the budget actually in force, which is the larger of the two.
  const budget = Math.max(doc?.budget ?? 0, DAILY_BUDGET);
  const used = doc?.used ?? 0;
  return {
    day,
    budget,
    used,
    remaining: spent ? 0 : Math.max(0, budget - used),
    spent,
    spentReason: spent ? (recent?.spentReason ?? doc?.spentReason ?? null) : null,
    resetsAt: spent ? heldUntil : (doc?.resetsAt ?? nextMidnight(now)),
    entries: (doc?.entries ?? []).map((e) => ({
      at: e.at,
      provider: e.provider,
      productId: e.productId,
      ok: e.ok,
      reason: e.reason,
      ms: e.ms,
    })),
  };
}

/**
 * Take one slot for a run. Returns { ok: true, entryKey, ... } or { ok: false, message }.
 * Never throws for a spent day: the caller falls back to the fast path.
 */
export async function reserveRun({ provider, productId, now = new Date() }) {
  // A day can be written off with a reset later than midnight (the Space states its own
  // wait, and it is usually the next morning). Until that moment nothing is spent, even
  // though the calendar has moved on.
  // A spent day holds until its stated reset, and never less than ten the next morning:
  // the free GPU window runs on its own clock, so one minute past midnight is still spent.
  const since = new Date(now.getTime() - 36 * 3600 * 1000);
  const recent = await LedgerDay.findOne({ spent: true, spentAt: { $gte: since } }).sort({ spentAt: -1 }).lean();
  const morning = nextMorning(now);
  const heldUntil = recent ? new Date(Math.max(new Date(recent.resetsAt || 0).getTime(), morning.getTime())) : null;
  const held = heldUntil && heldUntil.getTime() > now.getTime() ? { ...recent, resetsAt: heldUntil } : null;
  if (held) {
    return {
      ok: false,
      day: held.day,
      budget: held.budget,
      used: held.used,
      remaining: 0,
      spent: true,
      spentReason: held.spentReason,
      resetsAt: held.resetsAt,
      message: refusalMessage({ used: held.used, budget: held.budget, resetsAt: held.resetsAt }),
    };
  }

  const day = dayKey(now);
  await LedgerDay.updateOne(
    { day },
    {
      $setOnInsert: { day, budget: DAILY_BUDGET, used: 0, spent: false, resetsAt: nextMidnight(now) },
    },
    { upsert: true }
  );
  // A day already written down keeps the budget it was created with, so raising the default
  // would otherwise only take effect tomorrow. Raise a live day's budget in place; never
  // lower one, and never touch a day that is already written off.
  await LedgerDay.updateOne(
    { day, spent: false, budget: { $lt: DAILY_BUDGET } },
    { $set: { budget: DAILY_BUDGET } }
  );

  const entryKey = `${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`;
  const doc = await LedgerDay.findOneAndUpdate(
    { day, spent: false, $expr: { $lt: ['$used', '$budget'] } },
    {
      $inc: { used: 1 },
      $push: { entries: { key: entryKey, at: now, provider, productId, ok: null, reason: 'started' } },
    },
    { new: true }
  );

  if (!doc) {
    const state = await ledgerState(now);
    return { ok: false, ...state, message: refusalMessage(state) };
  }

  return {
    ok: true,
    day,
    entryKey,
    budget: doc.budget,
    used: doc.used,
    remaining: Math.max(0, doc.budget - doc.used),
    resetsAt: doc.resetsAt,
  };
}

export async function settleRun({ day, entryKey, ok, reason = null, ms = null, gpuSecondsRequested = null, tries = null }) {
  if (!day || !entryKey) return;
  await LedgerDay.updateOne(
    { day, 'entries.key': entryKey },
    {
      $set: {
        'entries.$.ok': ok,
        'entries.$.reason': reason ? String(reason).slice(0, 300) : null,
        'entries.$.ms': ms,
        'entries.$.gpuSecondsRequested': gpuSecondsRequested,
        'entries.$.tries': tries,
      },
    }
  );
}

/**
 * What a run is expected to ask the GPU for. InstantMesh's own Space states it: sixty
 * seconds for the multi-view stage. This is what the Space requests, not what the account
 * is charged, which only Hugging Face can say. Recorded so a failure's cost is not a
 * mystery later.
 */
export const GPU_SECONDS_PER_TRY = Number(process.env.GPU_SECONDS_PER_TRY || 60);

/** The day is gone: the Space said so. Nothing else tries until the reset. */
export async function markDaySpent({ reason, resetsAt = null, now = new Date() }) {
  const day = dayKey(now);
  const reset = resetsAt || parseReset(reason, now);
  await LedgerDay.updateOne(
    { day },
    {
      $set: { spent: true, spentAt: now, spentReason: String(reason || 'quota exhausted').slice(0, 300), resetsAt: reset },
      $setOnInsert: { day, budget: DAILY_BUDGET, used: 0 },
    },
    { upsert: true }
  );
  return { day, resetsAt: reset };
}
