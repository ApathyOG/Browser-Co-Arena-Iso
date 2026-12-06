// The queue: players pick a match type and get put in a public lobby.
//
// 1. Someone queues for a mode. If a public lobby of that mode is still
//    gathering players and has a free place, they go straight in (and play
//    practice against the bots there until it fills up).
// 2. Otherwise a new lobby is made for them, if the server has room.
// 3. If it doesn't, they wait in line and are told their place; whenever a
//    place or a lobby frees up, the first in line gets it.
//
// The matchmaker only reaches lobbies through `host` (see server.js):
//   host.publicLobbies()       the public lobbies running now
//   host.hasRoom()             can another lobby be started?
//   host.createLobby(mode)     start a public lobby
// so lobbies could later live on other machines without changing this file.

const QUEUE_MODES = ['1v1', '2v2'];

class Matchmaker {
  constructor(host) {
    this.host = host;
    this.queues = Object.fromEntries(QUEUE_MODES.map((m) => [m, []])); // mode -> [session]
    this.lastPositions = new Map(); // session -> place in line last told
  }

  // Returns false for a mode you can't queue for.
  enqueue(session, mode) {
    if (!QUEUE_MODES.includes(mode) || session.lobby || this.isQueued(session)) return false;
    this.queues[mode].push(session);
    session.queuedMode = mode;
    this.pump();
    return true;
  }

  cancel(session) {
    const mode = session.queuedMode;
    if (!mode) return;
    this.queues[mode] = this.queues[mode].filter((s) => s !== session);
    session.queuedMode = null;
    this.lastPositions.delete(session);
    this.pump(); // others move up in line
  }

  isQueued(session) {
    return !!session.queuedMode;
  }

  // Put as many people from the queues into lobbies as there's room for.
  pump() {
    for (const mode of QUEUE_MODES) {
      const line = this.queues[mode];
      while (line.length) {
        let lobby = this.host.publicLobbies().find((l) => l.mode === mode && l.isOpen());
        if (!lobby) {
          if (!this.host.hasRoom()) break;
          lobby = this.host.createLobby(mode);
        }
        const session = line.shift();
        session.queuedMode = null;
        this.lastPositions.delete(session);
        lobby.join(session);
      }
      // Tell whoever is still waiting their place, when it changes.
      line.forEach((session, i) => {
        if (this.lastPositions.get(session) === i + 1) return;
        this.lastPositions.set(session, i + 1);
        session.send({ t: 'queued', mode, position: i + 1 });
      });
    }
  }

  // People looking for a match, per mode: in line, plus in lobbies still
  // gathering players.
  searching() {
    const counts = {};
    for (const mode of QUEUE_MODES) {
      counts[mode] = this.queues[mode].length + this.host.publicLobbies()
        .filter((l) => l.mode === mode && l.isOpen())
        .reduce((n, l) => n + l.humanCount(), 0);
    }
    return counts;
  }
}

module.exports = { Matchmaker, QUEUE_MODES };
