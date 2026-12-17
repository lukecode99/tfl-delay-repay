// Expo push service sender (free; 600 notifications/s per project). Each
// request must hold tokens from one Expo project, i.e. one app.
import type { PushMessage, PushTicket } from './types';

const EXPO_URL = 'https://exp.host/--/api/v2/push/send';

export async function expoSend(messages: PushMessage[], accessToken?: string): Promise<PushTicket[]> {
  const tickets: PushTicket[] = [];
  for (let i = 0; i < messages.length; i += 100) { // up to 100 per request
    const batch = messages.slice(i, i + 100);
    let data: PushTicket[] | undefined;
    try {
      const r = await fetch(EXPO_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify(batch),
      });
      data = ((await r.json()) as { data?: PushTicket[] }).data;
    } catch {
      data = undefined;
    }
    batch.forEach((_, j) => tickets.push(data?.[j] ?? { status: 'error' }));
  }
  return tickets;
}
