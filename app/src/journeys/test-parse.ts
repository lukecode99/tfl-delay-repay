// Parser tests — run with:
//   node --experimental-strip-types src/journeys/test-parse.ts
import assert from 'node:assert/strict';
import { csvRows, isBillingCsv, isJourneyCsv, journeyKey, parseBillingStatement, parseDate, parseStatement } from './parse.ts';

let passed = 0;
function ok(cond: boolean, msg: string) {
  assert.ok(cond, msg);
  passed++;
  console.log(`  ✓ ${msg}`);
}

// --- csvRows -----------------------------------------------------------
{
  const rows = csvRows('a,b,"c,d"\n"say ""hi""",e\r\nf');
  ok(rows.length === 3, 'csvRows: 3 rows from mixed \\n and \\r\\n');
  ok(rows[0][2] === 'c,d', 'csvRows: quoted field keeps embedded comma');
  ok(rows[1][0] === 'say "hi"', 'csvRows: doubled quotes unescape');
}

// --- parseDate ---------------------------------------------------------
ok(parseDate('31-May-2026') === '2026-05-31', 'parseDate: 31-May-2026');
ok(parseDate('05/06/2026') === '2026-06-05', 'parseDate: 05/06/2026 is UK day-first');
ok(parseDate('2026-06-05') === '2026-06-05', 'parseDate: ISO passthrough');
ok(parseDate('not a date') === null, 'parseDate: garbage → null');

// --- parseStatement: Oyster export format ------------------------------
const OYSTER = `Date,Start Time,End Time,Journey/Action,Charge,Credit,Balance,Note
31-May-2026,08:12,08:47,Finchley Road to Bank,3.10,,12.40,
31-May-2026,17:30,,"Bank to Finchley Road",6.30,,6.10,No touch-out at exit
30-May-2026,12:01,12:20,"Bus journey, route 73",1.75,,18.70,
29-May-2026,,,Auto top-up,,20.00,16.95,
29-May-2026,09:05,09:40,"King's Cross to Heathrow Terminals 2 & 3",5.90,,16.95,
`;
{
  const r = parseStatement(OYSTER, 'oyster-123');
  ok(r.journeys.length === 3, 'oyster: 3 rail journeys parsed');
  ok(r.skipped === 2, 'oyster: bus journey + top-up skipped');
  ok(r.malformed === 0, 'oyster: no malformed rows');

  const [j1, j2, j3] = r.journeys;
  ok(j1.date === '2026-05-31' && j1.tapInTime === '08:12' && j1.tapOutTime === '08:47',
    'oyster: date + times parsed');
  ok(j1.origin === 'Finchley Road' && j1.destination === 'Bank', 'oyster: origin/destination split');
  ok(j1.charge === 3.10 && !j1.incomplete, 'oyster: charge parsed, complete journey');
  ok(j1.card === 'oyster-123', 'oyster: default card applied');

  ok(j2.incomplete && j2.tapOutTime === null, 'oyster: "No touch-out" note → incomplete, tap-out null');
  ok(j2.destination === 'Finchley Road', 'oyster: destination kept when note (not action) flags no-touch');

  ok(j3.origin === "King's Cross" && j3.destination === 'Heathrow Terminals 2 & 3',
    'oyster: quoted action with apostrophe + ampersand');
}

// --- TfL-43: parseStatement threads a per-journey CardDisplayId --------
{
  const CID = 'e225b16876ad472d905a74a3fa9e682f';
  const r = parseStatement(OYSTER, 'oyster-123', CID);
  ok(r.journeys.length === 3, 'cardDisplayId: journeys still parse with a 3rd arg');
  ok(r.journeys.every((j) => j.cardDisplayId === CID), 'cardDisplayId: stamped on every journey');
  // default (no 3rd arg) leaves it null for legacy callers
  const legacy = parseStatement(OYSTER, 'oyster-123');
  ok(legacy.journeys.every((j) => j.cardDisplayId === null), 'cardDisplayId: null when not supplied');
}

// --- parseStatement: contactless variant (no-touch in action text) ------
const CONTACTLESS = `Date,Journey/Action,Charge,Card
05/06/2026,Victoria to Brixton,3.10,Visa-4242
04/06/2026,Oxford Circus to [No touch-out],7.70,Visa-4242
03/06/2026,[No touch-in] to Euston,7.70,Visa-4242
`;
{
  const r = parseStatement(CONTACTLESS);
  ok(r.journeys.length === 2, 'contactless: 2 usable journeys');
  ok(r.malformed === 1, 'contactless: no-touch-IN row is malformed (unusable origin)');
  const [j1, j2] = r.journeys;
  ok(j1.card === 'Visa-4242', 'contactless: card column wins over default');
  ok(j1.tapInTime === null && j1.incomplete, 'contactless: missing start time → incomplete, no crash');
  ok(j2.destination === null && j2.incomplete, 'contactless: "[No touch-out]" destination → null + incomplete');
}

// --- parseStatement: contactless WEB export (combined Time column) ------
// Real format from tfl.gov.uk "last 7 days" journey download, 2026-07-04.
const CONTACTLESS_WEB = `Date,Time,Journey,Charge (GBP),Capped,Notes
01/07/2026,08:55 - 09:22,South Ruislip to White City,-3.40,N,
01/07/2026,17:24,"Bus Journey, Route 282",-1.75,N,
02/07/2026,10:12 - 10:32,South Ruislip to White City,-2.50,N,
02/07/2026,17:23 - ,White City to Northolt,-3.40,N,
`;
{
  const r = parseStatement(CONTACTLESS_WEB, 'Visa-5006');
  ok(r.journeys.length === 3, 'web export: 3 rail journeys parsed');
  ok(r.skipped === 1, 'web export: bus row skipped');
  const [j1, , j3] = r.journeys;
  ok(j1.tapInTime === '08:55' && j1.tapOutTime === '09:22',
    'web export: combined "Time" column split into tap-in/tap-out');
  ok(j1.charge === 3.40, 'web export: negative charge normalised to positive fare');
  ok(!j1.incomplete, 'web export: journey with both times is complete');
  ok(j3.tapInTime === '17:23' && j3.tapOutTime === null && j3.incomplete,
    'web export: dangling "17:23 - " → tap-out null, incomplete');
}

// --- header detection with preamble -------------------------------------
{
  const r = parseStatement(`TfL journey history\nStatement for May 2026\n\n${OYSTER}`, 'c');
  ok(r.journeys.length === 3, 'preamble lines before header row are ignored');
}

// --- no header at all ----------------------------------------------------
{
  const r = parseStatement('random,text\n1,2\n');
  ok(r.journeys.length === 0 && r.skipped === 0, 'no header row → empty result, no crash');
}

// --- journeyKey / dedupe --------------------------------------------------
{
  const a = parseStatement(OYSTER, 'oyster-123').journeys;
  const b = parseStatement(OYSTER, 'oyster-123').journeys;
  ok(journeyKey(a[0]) === journeyKey(b[0]), 'journeyKey: identical row → identical key');
  ok(journeyKey(a[0]) !== journeyKey(a[1]), 'journeyKey: different rows → different keys');
  const other = { ...a[0], card: 'other-card' };
  ok(journeyKey(other) !== journeyKey(a[0]), 'journeyKey: card is part of the key');
}

// --- parseStatement: Delay Repay credit rows (REFUND-DISPLAY) -----------
const WITH_REFUND = `Date,Start Time,End Time,Journey/Action,Charge,Credit,Balance,Note
04-Jul-2026,08:15,08:55,Finchley Road to Bank,3.10,,15.00,
08-Jul-2026,,,Delay Repay,,2.30,17.30,Service delay refund
09-Jul-2026,,,Auto top-up,,20.00,37.30,
`;
{ const r = parseStatement(WITH_REFUND);
  ok(r.journeys.length === 1, 'refund: journey row parsed');
  ok(r.refunds.length === 1, 'refund: Delay Repay credit row extracted');
  ok(r.refunds[0].credit === 2.30, 'refund: credit amount parsed');
  ok(r.refunds[0].date === '2026-07-08', 'refund: refund date parsed');
  ok(r.refunds[0].rawAction === 'Delay Repay', 'refund: rawAction preserved');
  ok(r.skipped === 1, 'refund: top-up still goes to skipped'); }
{ const r = parseStatement(`Date,Journey/Action,Charge,Credit\n01-Jun-2026,Service delay refund,,3.40\n`);
  ok(r.refunds.length === 1 && r.refunds[0].credit === 3.40, 'refund: "Service delay refund" variant detected'); }
{ const r = parseStatement(`Date,Journey/Action,Charge,Credit\n01-Jun-2026,Delay Repay,,\n`);
  ok(r.refunds.length === 0 && r.skipped === 1, 'refund: row with empty credit goes to skipped'); }

// --- parseBillingStatement: real TfL payment/billing CSV (TfL-39) ---------
// Verbatim format from Luke's "Visa - 5006 - October 2026 (Payments).csv":
// two columns, daily travel as a NEGATIVE debit and a refund paid back as a
// POSITIVE amount. The 28/10 day has BOTH a -8.55 charge and a +8.70 refund.
const BILLING = `Date,Daily Charge (GBP)
01/10/2026,-6.80
07/10/2026,-6.80
08/10/2026,-8.55
13/10/2026,-12.05
14/10/2026,-10.30
15/10/2026,-6.80
21/10/2026,-13.55
22/10/2026,-8.55
28/10/2026,-8.55
28/10/2026,8.70
`;
{
  ok(isBillingCsv(BILLING), 'billing: detected as a billing CSV (Date + charge, no journey)');
  ok(!isJourneyCsv(BILLING), 'billing: NOT mistaken for a journey CSV');
  const r = parseBillingStatement(BILLING, 'Visa-5006');
  ok(r.journeys.length === 0, 'billing: no journeys from a payment statement');
  ok(r.refunds.length === 1, 'billing: exactly one refund extracted (the +8.70 credit)');
  ok(r.refunds[0].credit === 8.70, 'billing: refund amount is 8.70, sign preserved');
  ok(r.refunds[0].date === '2026-10-28', 'billing: refund date parsed day-first');
  ok(r.refunds[0].rawAction === 'Statement credit', 'billing: labelled honestly (no reason in CSV)');
  ok(r.skipped === 9, 'billing: all nine negative daily charges skipped');
}
// A journey CSV must NOT be routed to the billing parser by isBillingCsv.
ok(isJourneyCsv(CONTACTLESS_WEB) && !isBillingCsv(CONTACTLESS_WEB),
  'billing: a journey CSV is classified as journey, not billing');

console.log(`\nAll ${passed} assertions passed.`);
