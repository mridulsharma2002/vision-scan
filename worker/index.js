// Serves the site, plus one tiny relay per room code (a Durable Object).
// The relay only forwards messages between the phones and screens in a room.
// It keeps nothing: no recordings, no pictures, no logs of what was scanned.
export class Room {
  constructor(state) {
    this.state = state;
  }
  async fetch(request) {
    if (this.state.getWebSockets().length >= 12) return new Response('room full', { status: 429 });
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(ws, msg) {
    if (typeof msg === 'string' && msg.length > 400000) return;
    for (const other of this.state.getWebSockets()) {
      if (other !== ws) {
        try { other.send(msg); } catch {}
      }
    }
  }
  webSocketClose(ws, code) {
    try { ws.close(code, 'bye'); } catch {}
  }
  webSocketError(ws) {
    try { ws.close(1011, 'error'); } catch {}
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/room\/([A-Z0-9]{4,8})$/);
    if (m) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
