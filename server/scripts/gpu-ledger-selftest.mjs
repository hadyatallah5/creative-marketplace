/**
 * The daily GPU ledger's arithmetic: the day boundary, the reset time, the wait the Space
 * states in its own refusal, and the sentence the seller reads.
 *
 * Run: node scripts/gpu-ledger-selftest.mjs
 */
import { dayKey, nextMidnight, parseReset, refusalMessage, clockIn } from '../src/services/gpuLedger.service.js';

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};

// Late evening in Cairo is still the same day; just after midnight it is the next one.
const evening = new Date('2026-12-25T21:30:00+02:00');
const justAfter = new Date('2026-12-26T00:05:00+02:00');
check('a day is the seller\'s own day', dayKey(evening) === '2026-12-25', dayKey(evening));
check('midnight starts a new day', dayKey(justAfter) === '2026-12-26', dayKey(justAfter));

// The reset is local midnight, not UTC midnight.
const reset = nextMidnight(evening);
check('the reset is local midnight', reset.toISOString() === '2026-12-25T22:00:00.000Z', reset.toISOString());
check('the reset reads as 00:00 for him', clockIn(reset) === '00:00', clockIn(reset));

// The Space states its own wait; that beats our guess.
const stated = parseReset('You have exceeded your free ZeroGPU quota (60s requested vs. 0s left). Try again in 11:13:53.', evening);
check('the stated wait is believed', stated.toISOString() === '2026-12-26T06:43:53.000Z', stated.toISOString());
const noWait = parseReset('You have exceeded your free ZeroGPU quota (60s requested vs. 0s left). Try again in 0:00:00.', evening);
check('a zero wait holds until ten in the morning', noWait.toISOString() === '2026-12-26T08:00:00.000Z', noWait.toISOString());

const message = refusalMessage({ used: 2, budget: 2, resetsAt: reset });
check('the refusal is a plain sentence', /Today's 2 real 3D generations are used/.test(message) && /after 00:00/.test(message), message);

console.log(failures === 0 ? 'gpu ledger self-test: all checks passed' : `gpu ledger self-test: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
