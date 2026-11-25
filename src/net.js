// Tiny room link: every phone and every viewer in the same room code hears each other.
// Only map cubes, poses and (optionally) small preview pictures go through. Nothing is saved.
export class Link {
  constructor(room, role, onMsg) {
    this.room = room;
    this.role = role;
    this.onMsg = onMsg;
    this.open = false;
    this.wait = 500;
    this.closed = false;
    this.connect();
  }
  connect() {
    if (this.closed) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = (this.ws = new WebSocket(`${proto}://${location.host}/room/${this.room}`));
    ws.onopen = () => {
      this.open = true;
      this.wait = 500;
      this.onMsg?.({ t: '_open' });
    };
    ws.onmessage = (e) => {
      try { this.onMsg?.(JSON.parse(e.data)); } catch {}
    };
    ws.onclose = () => {
      this.open = false;
      this.onMsg?.({ t: '_closed' });
      setTimeout(() => this.connect(), this.wait);
      this.wait = Math.min(8000, this.wait * 2);
    };
    ws.onerror = () => ws.close();
  }
  send(obj) {
    if (this.open && this.ws.bufferedAmount < 2e6) this.ws.send(JSON.stringify(obj));
  }
  close() {
    this.closed = true;
    this.ws?.close();
  }
}

export function newRoomCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += A[(Math.random() * A.length) | 0];
  return s;
}
