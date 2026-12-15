// File I/O + share-sheet wrappers for the raw-statement export (TfL-23).
// Kept separate from raw-export.ts so the pure combine step stays node-testable
// without pulling in expo-file-system / react-native.
import * as FileSystem from 'expo-file-system/legacy';
import { Share } from 'react-native';
import {
  combineRawStatements, mergeRawStatements, parseCombinedRawStatements,
  RAW_STATEMENTS_FILE, type RawStatement,
} from './raw-export';

function rawPath(): string {
  const dir = FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? '';
  return `${dir}${RAW_STATEMENTS_FILE}`;
}

/**
 * Persist the raw statements captured during a refresh. ACCUMULATES across
 * refreshes (TfL-43): a routine pass fetches only the ~2-month PASS_PERIODS
 * window, so overwriting shrank the Stats spend/split charts back to 2 months.
 * We merge this pass into the already-stored export (period+card keyed, a
 * re-fetched period replaces its old copy — no double counting) and write the
 * union. Returns the merged file count. A read/parse failure degrades to
 * writing just this pass rather than losing the refresh.
 */
export async function saveRawStatements(files: RawStatement[]): Promise<number> {
  const path = rawPath();
  let existing: RawStatement[] = [];
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (info.exists) existing = parseCombinedRawStatements(await FileSystem.readAsStringAsync(path));
  } catch { /* fresh install or unreadable — fall back to this pass only */ }
  const merged = mergeRawStatements(existing, files);
  await FileSystem.writeAsStringAsync(path, combineRawStatements(merged));
  return merged.length;
}

/** True once at least one refresh has saved a raw-statements file. */
export async function hasRawStatements(): Promise<boolean> {
  const info = await FileSystem.getInfoAsync(rawPath());
  return info.exists;
}

/**
 * Read back the saved combined raw-statements blob (the same text the export
 * share sheet ships) so the Stats tab can aggregate it — buses included, unlike
 * the rail-only journeys table. Returns '' if no refresh has captured one yet.
 */
export async function readRawStatements(): Promise<string> {
  const path = rawPath();
  const info = await FileSystem.getInfoAsync(path);
  if (!info.exists) return '';
  return FileSystem.readAsStringAsync(path);
}

/**
 * Open the iOS share sheet with the saved raw-statements file so the user can
 * AirDrop / message / save it. Returns false if nothing has been captured yet
 * (the caller should tell the user to refresh from TfL first).
 */
export async function shareRawStatements(): Promise<boolean> {
  const path = rawPath();
  const info = await FileSystem.getInfoAsync(path);
  if (!info.exists) return false;
  await Share.share({ url: path, title: 'TfL statements' });
  return true;
}
