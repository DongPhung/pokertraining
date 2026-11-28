import { describe, it, expect } from 'vitest';
import { WebSocket } from 'ws';
import { startPvpServer } from '../server/node/server';
import { runBots } from '../server/tools/bots';

describe('Node PvP server (real WebSockets)', () => {
  it('8 bots play 40 hands; 9th refused; dropped player resumes the same seat', async () => {
    const srv = await startPvpServer({ port: 0, host: '127.0.0.1', staticDir: null, timing: { nextHandMs: 20, showdownMs: 20 }, rateLimitPerSec: 1000 });
    try {
      const r = await runBots(srv.url, { hands: 40, reconnectAtHand: 8, timeoutMs: 90_000 });
      expect(r.problems).toEqual([]);
      expect(r.roomFullOk).toBe(true);
      expect(r.reconnectOk).toBe(true);
      expect(r.hands).toBeGreaterThanOrEqual(40);
      expect(Math.min(...r.summaries)).toBeGreaterThan(30);
    } finally {
      await srv.close();
    }
  }, 120_000);

  it('unknown room codes get noRoom; the lobby endpoint reports rooms', async () => {
    const srv = await startPvpServer({ port: 0, host: '127.0.0.1', staticDir: null });
    try {
      const msg = await new Promise<string>(resolve => {
        const ws = new WebSocket(`${srv.url.replace('http', 'ws')}/ws/ZZZZZZ`);
        ws.on('message', d => resolve(d.toString()));
      });
      expect(JSON.parse(msg)).toEqual({ t: 'noRoom' });
      const { code } = await (await fetch(`${srv.url}/api/rooms`, { method: 'POST' })).json() as { code: string };
      expect(await (await fetch(`${srv.url}/api/rooms/${code.toLowerCase()}`)).json()).toEqual({ exists: true, players: 0, full: false });
      expect(await (await fetch(`${srv.url}/api/rooms/ABCDEF`)).json()).toEqual({ exists: false });
    } finally {
      await srv.close();
    }
  });
});
