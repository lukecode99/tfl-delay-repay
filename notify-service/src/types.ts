// Shared types for the notification service.

export interface DeviceRow {
  installId: string;
  token: string;
  rules: unknown;
  topics: string[];
  state: unknown;
}

/** Storage, implemented on D1 in production and in memory in tests. */
export interface Store {
  upsertDevice(app: string, installId: string, token: string, rules: unknown, topics: string[], now: Date): Promise<void>;
  deleteDevice(app: string, installId: string): Promise<void>;
  listDevices(app: string): Promise<DeviceRow[]>;
  devicesForTopic(app: string, topic: string): Promise<DeviceRow[]>;
  devicesById(app: string, ids: string[]): Promise<DeviceRow[]>;
  setState(app: string, installId: string, state: unknown): Promise<void>;
  logRun(name: string, at: Date, summary: unknown): Promise<void>;
  runs(): Promise<{ name: string; at: string; summary: unknown }[]>;
}

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: 'default' | null;
}

/** Expo push ticket per message, in order. */
export type PushTicket = { status: 'ok' } | { status: 'error'; details?: { error?: string } };

export type SendPush = (messages: PushMessage[]) => Promise<PushTicket[]>;

/** One app plugged into the service. */
export interface AppModule {
  id: string;
  /** Validate and strip the app-specific part of a registration. Return a string to reject. */
  parseRules(body: Record<string, unknown>): unknown | string;
  /** Optional job run every 5 minutes (cron). */
  watch?(ctx: WatchContext): Promise<Record<string, unknown>>;
}

export interface WatchContext {
  app: string;
  store: Store;
  now: Date;
  /** Sends and removes phones Expo reports as gone. */
  deliver(pairs: { installId: string; msg: PushMessage }[]): Promise<{ sent: number; removed: number }>;
  fetchJson(url: string): Promise<unknown>;
  env: Record<string, string | undefined>;
}
