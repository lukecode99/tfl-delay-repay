// TfL-43 (pre-production security pass): a single build-time switch that keeps
// the diagnostic surfaces — network capture on the claim WebViews and the
// "Share log as text" action — available on internal / TestFlight builds, but
// OFF for the public App Store release.
//
// WHY A BUILD FLAG AND NOT __DEV__:
//   __DEV__ is already false on a TestFlight build, yet TestFlight is exactly
//   where we still want the debug log while the claim pipeline is being proven.
//   TestFlight and the App Store release are BOTH produced by the same `production`
//   EAS profile, so there is no runtime signal that distinguishes them. The switch
//   therefore defaults ON (so TestFlight keeps its diagnostics) and must be flipped
//   OFF by hand for the store submission.
//
// HOW TO TURN IT OFF FOR THE STORE BUILD (either works; env wins):
//   • set  "extra": { "diagnostics": false }  in app.json, OR
//   • build with  EXPO_PUBLIC_DIAGNOSTICS=0  in the environment
//   then rebuild. Leaving it untouched keeps diagnostics ON (TestFlight default).
//
// This flag gates UI/WebView wiring at the SCREEN level only. The pure, node-
// tested modules (claim-capture.ts, card-select.ts, …) never import it — their
// redaction stays always-on so the testable, zero-import property is preserved.
import Constants from 'expo-constants';

function readFlag(): boolean {
  // Explicit env override wins. EXPO_PUBLIC_* is inlined into the bundle at build.
  const env = process.env.EXPO_PUBLIC_DIAGNOSTICS;
  if (env === '0' || env === 'false') return false;
  if (env === '1' || env === 'true') return true;
  try {
    const extra: any = (Constants as any)?.expoConfig?.extra
      ?? (Constants as any)?.manifest?.extra
      ?? (Constants as any)?.manifest2?.extra?.expoClient?.extra;
    if (extra && typeof extra.diagnostics === 'boolean') return extra.diagnostics;
  } catch { /* fall through to default */ }
  return true; // default ON — TestFlight needs the debug log
}

/** True when diagnostic capture + the share-log action should be wired up.
 * Evaluated once at module load from the build-time config. */
export const DIAGNOSTICS_ENABLED: boolean = readFlag();
