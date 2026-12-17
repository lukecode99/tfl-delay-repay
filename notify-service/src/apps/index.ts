// Apps the service knows about. To add one (e.g. Gluten Safe):
//   1. add a module here (parseRules can just return null if the app only
//      uses topics and the send API), and
//   2. add its keys to the APPS secret (see README).
import type { AppModule } from '../types';
import { tflApp } from './tfl';

/** Generic app: no rules, no watcher; uses topics + POST /send. */
export function topicsOnlyApp(id: string): AppModule {
  return { id, parseRules: () => null };
}

export const APPS: Record<string, AppModule> = {
  tfl: tflApp,
  'gluten-safe': topicsOnlyApp('gluten-safe'),
};
