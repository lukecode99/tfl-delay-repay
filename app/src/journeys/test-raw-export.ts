// Tests for the raw-statement export combine step (TfL-23).
//   node --experimental-strip-types src/journeys/test-raw-export.ts
import { strict as assert } from 'node:assert';
import {
  combineRawStatements, unescapeHtmlEntities, hasDataRows, RAW_STATEMENTS_FILE,
  parseCombinedRawStatements, mergeRawStatements, rawStatementKey, type RawStatement,
} from './raw-export.ts';

let n = 0;
const test = (name: string, fn: () => void) => { fn(); n++; console.log(`  ok ${name}`); };

test('combines multiple statements with period/card banners', () => {
  const out = combineRawStatements([
    { period: '6|2026', card: 'abc123', text: 'Date,Journey,Charge\n01/06,X to Y,2.80' },
    { period: '5|2026', card: 'abc123', text: 'Date,Journey,Charge\n02/05,A to B,3.10' },
  ]);
  assert.ok(out.includes('# TfL raw statements export — 2 file(s)'));
  assert.ok(out.includes('# ===== period=6|2026 card=abc123 ====='));
  assert.ok(out.includes('# ===== period=5|2026 card=abc123 ====='));
  assert.ok(out.includes('01/06,X to Y,2.80'));
  assert.ok(out.includes('02/05,A to B,3.10'));
});

test('preserves each file header row (both headers survive)', () => {
  const out = combineRawStatements([
    { period: '6|2026', text: 'Date,Journey,Charge\nrow1' },
    { period: '5|2026', text: 'Date,Journey,Charge\nrow2' },
  ]);
  assert.equal((out.match(/Date,Journey,Charge/g) ?? []).length, 2);
});

test('drops empty (header-only / blank) statements and reports the skip (TfL-24)', () => {
  const out = combineRawStatements([
    { period: '6|2026', card: 'live', text: 'Date,Journey,Charge\n01/06,X to Y,2.80' },
    { period: '5|2026', card: 'dead', text: 'Date,Journey,Charge' }, // header only
    { period: '4|2026', card: 'gone', text: '' },                    // blank
  ]);
  assert.ok(out.includes('# TfL raw statements export — 1 file(s) (2 empty periods skipped)'));
  assert.ok(out.includes('# ===== period=6|2026 card=live ====='));
  assert.ok(!out.includes('card=dead'));
  assert.ok(!out.includes('card=gone'));
});

test('unescapes HTML entities so bus rows are valid CSV (TfL-24)', () => {
  const out = combineRawStatements([
    { period: '6|2026', card: 'x', text: 'Date,Journey,Charge\n01/06,&quot;Bus Journey, Route 282&quot;,1.75' },
  ]);
  assert.ok(out.includes('"Bus Journey, Route 282"'));
  assert.ok(!out.includes('&quot;'));
});

test('unescapeHtmlEntities handles quotes, apostrophes and ampersands', () => {
  assert.equal(unescapeHtmlEntities('&quot;a&quot; &amp; &#39;b&#39;'), '"a" & \'b\'');
  assert.equal(unescapeHtmlEntities('&lt;x&gt;'), '<x>');
});

test('hasDataRows: header-only false, real row true', () => {
  assert.equal(hasDataRows('Date,Journey,Charge'), false);
  assert.equal(hasDataRows(''), false);
  assert.equal(hasDataRows('Date,Journey,Charge\n01/06,X to Y,2.80'), true);
});

test('handles the empty set', () => {
  const out = combineRawStatements([]);
  assert.ok(out.includes('0 file(s)'));
});

test('export filename constant is a .csv', () => {
  assert.ok(RAW_STATEMENTS_FILE.endsWith('.csv'));
});

// ── TfL-43: accumulation across refreshes ───────────────────────────────────

test('round-trips combine → parse (period/card/text preserved)', () => {
  const files: RawStatement[] = [
    { period: '6|2026', card: 'abc123', text: 'Date,Journey,Charge\n01/06,X to Y,2.80' },
    { period: '5|2026', card: 'abc123', text: 'Date,Journey,Charge\n02/05,A to B,3.10' },
  ];
  const back = parseCombinedRawStatements(combineRawStatements(files));
  assert.equal(back.length, 2);
  assert.deepEqual(back.map(f => f.period), ['6|2026', '5|2026']);
  assert.equal(back[0].card, 'abc123');
  assert.ok(back[0].text.includes('01/06,X to Y,2.80'));
  assert.ok(back[1].text.includes('02/05,A to B,3.10'));
});

test("parse maps '?' placeholders back to undefined and ignores the top header", () => {
  const blob = combineRawStatements([{ text: 'Date,Journey,Charge\n01/06,X to Y,2.80' }]);
  const back = parseCombinedRawStatements(blob);
  assert.equal(back.length, 1);
  assert.equal(back[0].period, undefined);
  assert.equal(back[0].card, undefined);
});

test('parse of empty / header-only blob yields no statements', () => {
  assert.deepEqual(parseCombinedRawStatements(''), []);
  assert.deepEqual(parseCombinedRawStatements('# TfL raw statements export — 0 file(s)\n'), []);
});

test('merge keeps old months AND adds new ones (no shrink to the latest pass)', () => {
  const stored: RawStatement[] = [
    { period: '1|2026', card: 'c', text: 'Date,Journey,Charge\n01/01,A to B,2.00' },
    { period: '2|2026', card: 'c', text: 'Date,Journey,Charge\n01/02,A to B,2.00' },
  ];
  const incoming: RawStatement[] = [ // a routine 2-month pass: Feb + Mar
    { period: '2|2026', card: 'c', text: 'Date,Journey,Charge\n01/02,A to B,2.00' },
    { period: '3|2026', card: 'c', text: 'Date,Journey,Charge\n01/03,A to B,2.00' },
  ];
  const merged = mergeRawStatements(stored, incoming);
  assert.deepEqual(merged.map(f => f.period), ['1|2026', '2|2026', '3|2026']);
});

test('merge: re-fetched period REPLACES (no duplicate, no double count)', () => {
  const stored: RawStatement[] = [
    { period: '2|2026', card: 'c', text: 'Date,Journey,Charge\n01/02,A to B,2.00' },
  ];
  const incoming: RawStatement[] = [ // same period, fuller text this pass
    { period: '2|2026', card: 'c', text: 'Date,Journey,Charge\n01/02,A to B,2.00\n02/02,C to D,3.00' },
  ];
  const merged = mergeRawStatements(stored, incoming);
  assert.equal(merged.length, 1);
  assert.ok(merged[0].text.includes('02/02,C to D,3.00')); // incoming (fresher) wins
});

test('merge keys on period AND card (same period, two cards both kept)', () => {
  const merged = mergeRawStatements(
    [{ period: '6|2026', card: 'cardA', text: 'Date,Journey,Charge\n01/06,A to B,2.00' }],
    [{ period: '6|2026', card: 'cardB', text: 'Date,Journey,Charge\n01/06,C to D,3.00' }],
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map(rawStatementKey), ['6|2026|cardA', '6|2026|cardB']);
});

test('accumulate then re-combine round-trips many months (end-to-end)', () => {
  // Simulate: deep pull wrote 12 months; a later routine pass fetches only 2.
  let blob = combineRawStatements(
    Array.from({ length: 12 }, (_, i) => ({
      period: `${i + 1}|2026`, card: 'c',
      text: `Date,Journey,Charge\n01/${String(i + 1).padStart(2, '0')},A to B,2.00`,
    })),
  );
  // Routine pass: current + previous month only.
  const routine: RawStatement[] = [
    { period: '11|2026', card: 'c', text: 'Date,Journey,Charge\n01/11,A to B,2.00' },
    { period: '12|2026', card: 'c', text: 'Date,Journey,Charge\n01/12,A to B,2.00' },
  ];
  blob = combineRawStatements(mergeRawStatements(parseCombinedRawStatements(blob), routine));
  const back = parseCombinedRawStatements(blob);
  assert.equal(back.length, 12); // all 12 months survive the routine pass
});

console.log(`\n${n} tests passed`);
