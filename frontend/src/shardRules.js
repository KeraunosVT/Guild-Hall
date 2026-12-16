import SHARDS from '../../shared/shards.json';
import BOSS_WEAPONS from '../../shared/archbossWeapons.json';
import SHARD_WEAPONS from '../../shared/shardWeapons.json';
import WEAPON_CLASSES from '../../shared/weaponClasses.json';
import EXTRA_CLASSES from '../../shared/extraClasses.json';

// Which shard each wishlist item takes and what it costs, read from
// shared/shardWeapons.json. These mirror backend/shardWishlist.js's shardFor
// and costFor, so the rule itself ("Snowsoul weapons take the Thunderstruck
// shard", "Heroic armor costs 30") is stated once, in the JSON; only these few
// lines of reading it are doubled. Used by every tab of the Shards page.

export const SOURCES = SHARD_WEAPONS.sources;
export const SOURCE = new Map(SOURCES.map((s) => [s.key, s]));
// Heroic's armor and accessories (`gear`) are listed after its weapons.
export const WEAPONS_BY_SOURCE = new Map(SOURCES.map((s) => [s.key, [...(s.weapons || BOSS_WEAPONS[s.key] || []), ...(s.gear || [])]]));
export const SHARD_LABEL = new Map(SHARDS.types.map((t) => [t.key, t.label]));
// Shard totals are listed in shards.json order, so every chip row lines up.
export const SHARD_ORDER = new Map(SHARDS.types.map((t, i) => [t.key, i]));
export const SHARD_TYPES = SHARDS.types;
export const COSTS = SHARD_WEAPONS.costs;

// The classes a member can say they'll play an item in. The server accepts
// the same list (backend/shardWishlist.js).
export const CLASSES = [...new Set([...Object.values(WEAPON_CLASSES), ...EXTRA_CLASSES])].sort();

export const shardFor = (source, weapon) => {
  const s = SOURCE.get(source);
  if (!s) return null;
  return s.snowsoul && String(weapon).includes('Snowsoul') ? s.snowsoul : s.shard;
};

export const costFor = (source, weapon) => {
  const s = SOURCE.get(source);
  if (!s?.heroic) return COSTS.archboss;
  return s.gear?.includes(weapon) ? COSTS.heroicGear : COSTS.heroic;
};

// What one item of a source costs, for headers: Heroic has two prices.
export const costNote = (source) => {
  const s = SOURCE.get(source);
  if (!s?.heroic) return `${COSTS.archboss} per weapon`;
  return s.gear?.length
    ? `${COSTS.heroic} per weapon, ${COSTS.heroicGear} per armor piece or accessory`
    : `${COSTS.heroic} per weapon`;
};
