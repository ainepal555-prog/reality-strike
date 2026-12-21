'use strict';

/**
 * Virtual weapon definitions. Every weapon, bullet and point of damage in
 * REALITY STRIKE is virtual — nothing here maps to a physical device.
 */
const WEAPONS = Object.freeze({
  carbine: Object.freeze({
    id: 'carbine',
    name: 'MK-7 CARBINE',
    short: 'MK-7',
    class: 'ASSAULT RIFLE',
    mag: 30,
    fireIntervalMs: 135,
    reloadMs: 1800,
    damage: Object.freeze({ head: 50, torso: 25, legs: 15 }),
  }),
  dmr: Object.freeze({
    id: 'dmr',
    name: 'VECTOR DMR',
    short: 'VECTOR',
    class: 'MARKSMAN RIFLE',
    mag: 8,
    fireIntervalMs: 560,
    reloadMs: 2400,
    damage: Object.freeze({ head: 75, torso: 35, legs: 18 }),
  }),
  smg: Object.freeze({
    id: 'smg',
    name: 'WRAITH SMG',
    short: 'WRAITH',
    class: 'SUBMACHINE GUN',
    mag: 36,
    fireIntervalMs: 100,
    reloadMs: 1600,
    damage: Object.freeze({ head: 34, torso: 17, legs: 10 }),
  }),
});

const WEAPON_IDS = Object.freeze(Object.keys(WEAPONS));
const DEFAULT_WEAPON = 'carbine';
const HIT_ZONES = Object.freeze(['head', 'torso', 'legs']);

const LIMITS = Object.freeze({
  MIN_PLAYERS: 2,
  MAX_PLAYERS: 15,
  MIN_NAME: 2,
  MAX_NAME: 14,
  MAX_HP: 100,
  ROOM_CODE_LENGTH: 6,
  /** Minimum average landmark confidence the client must report for a hit. */
  MIN_HIT_CONFIDENCE: 0.45,
  DURATION_OPTIONS_MS: Object.freeze([90_000, 120_000, 180_000, 300_000]),
  DEFAULT_DURATION_MS: 180_000,
  DEFAULT_MAX_PLAYERS: 8,
});

module.exports = {
  WEAPONS,
  WEAPON_IDS,
  DEFAULT_WEAPON,
  HIT_ZONES,
  LIMITS,
};
