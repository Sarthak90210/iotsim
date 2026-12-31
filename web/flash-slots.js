// Whose saved data is it? Every request to a board to keep something has a number that no other has,
// and a slot here. The simulator repeats the number in all it says about that board, so its news goes
// to the slot it belongs to and nowhere else: not to a new board with the same name, not to another
// project, and not past an erase.
//
// A slot outlives its board. The undo history refers to it by number, so the last words of a deleted
// board, which arrive a moment later, are there when an undo brings the board back. If the undo came
// first, the board starts with what was known, and its slot follows the `origin` until the origin has
// said its last word or the board has stored something of its own.
const LIMIT = 500;
export class FlashSlots {
  /// `digest` tells whether two values are the same.
  constructor(digest) { this.digest = digest; this.next = Date.now() * 1000; this.reset(); }
  /// Another project: nothing of before counts any more.
  reset() { this.slots = new Map(); this.live = new Map(); }
  /// The simulator started with an empty bench. What was known stays for the history, and nothing more comes.
  forget() { for (const s of this.slots.values()) { s.final = true; s.origin = null; } this.live.clear(); }

  /// A new slot for the board `id`, whose saved data is `data`. `held` data is kept as it is, whatever
  /// the board says. `follow` is for a board that is back after its firmware or itself was away.
  give(id, data, { held = false, sent = true, follow = false } = {}) {
    const before = follow ? this.slots.get(this.live.get(id)) : null, token = ++this.next;
    this.slots.set(token, { id, token, data, given: this.digest(data), own: false, held, sent, final: false, origin: before && !before.final && !before.held && !held ? before.token : null });
    this.live.set(id, token);
    if (this.slots.size > LIMIT) for (const [t, s] of this.slots) { if (this.live.get(s.id) !== t) this.slots.delete(t); if (this.slots.size <= LIMIT) break; }
    return token;
  }
  current(id) { return this.slots.get(this.live.get(id)); }
  /// The board left the bench. Returns the number for the history.
  drop(id) { const token = this.live.get(id); this.live.delete(id); return token; }
  /// An undo brings it back: its saved data, or `other` when the slot is gone.
  back(id, token, other = null) { const s = this.slots.get(token); if (!s) return other; this.live.set(id, token); return s.data; }

  /// News from the simulator. Returns what changed for boards of the project as `[id, data]`, and the
  /// boards that must start again because they came back with older data than their last.
  hear({ gen, data, gone }) {
    const s = this.slots.get(gen), changed = [], again = [];
    if (!s || s.final) return { changed, again };
    if (data !== undefined && !s.held) {
      s.own ||= this.digest(data) !== s.given;
      if (s.own) { s.origin = null; this.#put(s, data, changed); }
    }
    if (gone) {
      s.final = true;
      for (const c of this.slots.values()) if (c.origin === gen) {
        c.origin = null;
        if (this.live.get(c.id) === c.token && !c.final && this.digest(c.data) !== c.given) again.push(c.id);
      }
    }
    return { changed, again };
  }
  #put(s, data, changed) {
    s.data = data;
    if (this.live.get(s.id) === s.token) changed.push([s.id, data]);
    for (const c of this.slots.values()) if (c.origin === s.token) this.#put(c, data, changed);
  }
  /// Whether the simulator may know something about this board of the project that is not here yet.
  unsure(id) {
    for (let s = this.current(id); s; s = this.slots.get(s.origin)) if (s.sent && !s.final && !s.held) return true;
    return false;
  }
}
