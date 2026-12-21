/* ═══════════════════════════════════════════════════════════
   Identity Friend-or-Foe registry.
   Maps anonymous body tracks to room players; unbound bodies stay
   UNREGISTERED (gray, never targetable) until manually assigned.
   ═══════════════════════════════════════════════════════════ */

export const UNREGISTERED = 'UNREGISTERED';
export const ZONE_ORDER = ['head', 'torso', 'legs'];

/** Combat relationship of a registered player from "me"'s point of view. */
export function relationFor(player, state, me) {
  if (!player) return 'unregistered';
  if (!player.alive) return 'dead';
  if (!state || !me) return 'enemy';
  if (state.settings.mode === 'ffa') return 'enemy';
  if (player.team === me.team) {
    return state.settings.friendlyFire ? 'enemy' : 'ally';
  }
  return 'enemy';
}

export class IffRegistry {
  constructor() {
    /** @type {Map<string, string>} trackId -> playerId | UNREGISTERED */
    this.binds = new Map();
  }

  reset() {
    this.binds.clear();
  }

  /**
   * Reconcile anonymous tracks with the current room roster and return
   * render-ready entries: { ...rawTarget, player, relation, boundTo }.
   */
  sync(rawTargets, state, me) {
    const raw = Array.isArray(rawTargets) ? rawTargets.filter((t) => t && t.trackId) : [];
    if (!state || !me) return [];
    const others = state.players.filter((p) => p.id !== me.id);
    const byId = new Map(others.map((p) => [p.id, p]));
    const present = new Set(raw.map((t) => t.trackId));

    // Drop bindings for bodies that left the camera view.
    for (const trackId of [...this.binds.keys()]) {
      if (!present.has(trackId)) this.binds.delete(trackId);
    }
    // Drop bindings for players who left the room entirely.
    for (const [trackId, bound] of [...this.binds]) {
      if (bound !== UNREGISTERED && !byId.has(bound)) this.binds.delete(trackId);
    }

    const boundPlayers = new Set([...this.binds.values()].filter((v) => v !== UNREGISTERED));
    const eligible = (p) => !!p && p.alive && p.connected;
    const unbound = raw.filter((t) => !this.binds.has(t.trackId));

    // Pass 1: honour explicit hints (used by the simulation feed). A hint is
    // accepted for any registered room player — including eliminated or
    // temporarily offline ones — so their body stays linked to them and is
    // never re-assigned to a live player by pass 2.
    for (const target of unbound) {
      const pid = target.suggestedPlayerId;
      if (pid && byId.has(pid) && !boundPlayers.has(pid)) {
        this.binds.set(target.trackId, pid);
        boundPlayers.add(pid);
      }
    }

    // Pass 2: auto-bind remaining bodies to free eligible players in join order.
    const free = others
      .filter((p) => eligible(p) && !boundPlayers.has(p.id))
      .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    let cursor = 0;
    for (const target of unbound) {
      if (this.binds.has(target.trackId)) continue;
      if (cursor < free.length) {
        this.binds.set(target.trackId, free[cursor].id);
        boundPlayers.add(free[cursor].id);
        cursor += 1;
      } else {
        this.binds.set(target.trackId, UNREGISTERED);
      }
    }

    return raw.map((target) => {
      const boundTo = this.binds.get(target.trackId) || UNREGISTERED;
      const player = boundTo !== UNREGISTERED ? byId.get(boundTo) || null : null;
      const winning = player ? boundTo : UNREGISTERED;
      return {
        ...target,
        boundTo: winning,
        player,
        relation: player ? relationFor(player, state, me) : 'unregistered',
      };
    });
  }

  /**
   * Manually cycle a body's identity through eligible players and
   * UNREGISTERED. Swaps bindings if the next player is on another body.
   */
  cycle(trackId, state, me) {
    if (!state || !me) return null;
    const others = state.players.filter((p) => p.id !== me.id);
    const byId = new Map(others.map((p) => [p.id, p]));
    const current = this.binds.get(trackId) || UNREGISTERED;
    const eligible = others
      .filter((p) => p.alive && p.connected)
      .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    const order = [...eligible.map((p) => p.id), UNREGISTERED];

    let next;
    const idx = order.indexOf(current);
    if (idx === -1) {
      // Current identity is a dead/offline player — move to the next eligible
      // player after them in join order, wrapping around.
      if (!order.length) return null;
      const roster = [...others].sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0)).map((p) => p.id);
      const pos = roster.indexOf(current);
      next = eligible.find((p) => roster.indexOf(p.id) > pos)?.id || order[0];
    } else {
      next = order[(idx + 1) % order.length];
    }

    let swappedTrack = null;
    if (next !== UNREGISTERED) {
      for (const [tid, pid] of this.binds) {
        if (tid !== trackId && pid === next) {
          swappedTrack = tid;
          break;
        }
      }
    }

    this.binds.set(trackId, next);
    if (swappedTrack) {
      const currentStillUsed = [...this.binds].some(([tid, pid]) => tid !== swappedTrack && pid === current);
      if (current !== UNREGISTERED && !currentStillUsed) this.binds.set(swappedTrack, current);
      else this.binds.set(swappedTrack, UNREGISTERED);
    }

    const player = next !== UNREGISTERED ? byId.get(next) || null : null;
    return {
      trackId,
      boundTo: next,
      player,
      relation: player ? relationFor(player, state, me) : 'unregistered',
      swappedTrack,
    };
  }
}

/**
 * Resolve which target zone the reticle is over.
 * @param {Array} entries registry entries
 * @param {{x:number,y:number}} aim normalised viewport coords
 */
export function resolveAim(entries, aim) {
  if (!aim || !Array.isArray(entries) || !entries.length) return null;
  let best = null;
  for (const entry of entries) {
    if (!entry || !entry.zones) continue;
    for (let zi = 0; zi < ZONE_ORDER.length; zi += 1) {
      const zone = ZONE_ORDER[zi];
      const r = entry.zones[zone];
      if (!r) continue;
      if (aim.x >= r.x && aim.x <= r.x + r.w && aim.y >= r.y && aim.y <= r.y + r.h) {
        const cx = r.x + r.w / 2;
        const cy = r.y + r.h / 2;
        const score = Math.hypot(aim.x - cx, aim.y - cy) + zi * 0.012;
        if (!best || score < best.score) best = { entry, zone, score };
      }
    }
  }
  if (!best) return null;
  return {
    entry: best.entry,
    zone: best.zone,
    relation: best.entry.relation,
    confidence: Number(entryConfidence(best.entry)),
  };
}

function entryConfidence(entry) {
  const c = Number(entry && entry.confidence);
  return Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0;
}
