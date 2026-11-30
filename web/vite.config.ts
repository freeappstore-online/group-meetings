import { defineConfig, type Plugin } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { pwaOptions } from '@freeappstore/sdk/pwa-config';
import type { IncomingMessage, ServerResponse } from 'node:http';

const LOCAL_ROOM_PATH = '/__local-rooms';
const ROOM_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const CLIENT_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 4096;

interface RelayClient {
  clientId: string;
  res: ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
}

/**
 * Dev-only signaling relay for localhost testing before `fas publish`.
 * Vite executes `configureServer` only in `vite dev`; production builds do not
 * include or serve this endpoint.
 */
function localDevRoomPlugin(): Plugin {
  return {
    name: 'group-meetings-local-rooms',
    configureServer(server) {
      const rooms = new Map<string, Set<RelayClient>>();

      const removeClient = (roomId: string, entry: RelayClient) => {
        clearInterval(entry.heartbeat);
        const members = rooms.get(roomId);
        if (!members) return;
        members.delete(entry);
        if (members.size === 0) rooms.delete(roomId);
      };

      server.httpServer?.once('close', () => {
        for (const [roomId, members] of rooms) {
          for (const entry of members) {
            clearInterval(entry.heartbeat);
            if (!entry.res.writableEnded) entry.res.end();
          }
          rooms.delete(roomId);
        }
      });

      server.middlewares.use(LOCAL_ROOM_PATH, (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const roomId = url.searchParams.get('room') ?? '';
        const clientId = url.searchParams.get('client') ?? '';
        if (!ROOM_ID_RE.test(roomId) || !CLIENT_ID_RE.test(clientId)) {
          res.statusCode = 400;
          res.end('invalid room or client id');
          return;
        }

        if (req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.flushHeaders?.();
          // Sending a comment immediately flushes headers so EventSource.onopen
          // fires right away without waiting for the first peer message.
          res.write(': connected\n\n');

          let members = rooms.get(roomId);
          if (!members) {
            members = new Set();
            rooms.set(roomId, members);
          }

          const entry: RelayClient = {
            clientId,
            res,
            heartbeat: setInterval(() => {
              if (!res.writableEnded) res.write(': ping\n\n');
            }, 20000),
          };
          members.add(entry);

          const cleanup = () => removeClient(roomId, entry);
          req.on('close', cleanup);
          res.on('close', cleanup);
          return;
        }

        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          let total = 0;
          let aborted = false;

          req.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_BODY_BYTES) {
              aborted = true;
              res.statusCode = 413;
              res.end('payload too large');
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });

          req.on('end', () => {
            if (aborted) return;
            let frame: unknown;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                frame?: unknown;
              };
              frame = parsed.frame;
            } catch {
              res.statusCode = 400;
              res.end('invalid json');
              return;
            }

            if (
              typeof frame !== 'string' ||
              Buffer.byteLength(frame, 'utf8') > MAX_FRAME_BYTES
            ) {
              res.statusCode = 400;
              res.end('invalid frame');
              return;
            }

            const members = rooms.get(roomId);
            if (members) {
              const payload = `data: ${JSON.stringify(frame)}\n\n`;
              for (const entry of members) {
                if (entry.clientId === clientId || entry.res.writableEnded) continue;
                entry.res.write(payload);
              }
            }

            res.statusCode = 204;
            res.end();
          });
          return;
        }

        res.statusCode = 405;
        res.end('method not allowed');
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), VitePWA(pwaOptions()), localDevRoomPlugin()],
  test: {
    setupFiles: ['./src/test/setup.ts'],
  },
});
