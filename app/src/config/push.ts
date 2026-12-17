// Server push settings. While PUSH_API_URL or EAS_PROJECT_ID is empty the app
// keeps alerting from the phone alone (foreground + background fetch).
// Filled in during setup: docs/PUSH-ALERTS-SETUP.md.

/** The push Worker's address, e.g. https://notify-service.<account>.workers.dev */
export const PUSH_API_URL = '';
/** Must match APPS.tfl.registerKey in the service's APPS secret, if set. Not a real secret (it ships in the app). */
export const PUSH_APP_KEY = '';
/** Expo project id (expo.dev › project › Overview), needed for an Expo push token. */
export const EAS_PROJECT_ID = '';
