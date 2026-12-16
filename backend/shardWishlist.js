// backend/shardWishlist.js — the shard wishlist's stored shape, and the one-time
// reading of the old shape into it.
//
// A member's wishlist is a list of weapons, each carrying how many of its shard
// they still need (0 up to the weapon's cost). Per-shard totals are never
// stored: they are the sum over the weapons, plus `unlinked`.
//
//   { v: 2, weapons: [{ boss, weapon, build, class, need, priority, updated }], unlinked: { <shard key>: n } }
//
// `class` is the class the member will play the weapon in, '' when not said —
// one of shared/weaponClasses.json + extraClasses.json.
//
// Rows live in shard_counts, one per (guild, member); every read and write
// goes through tenantDb, so nothing here knows or needs the guild.
//
// `updated` is when that weapon's need last changed (ISO string), or null for
// weapons that haven't changed since before it was tracked. The server sets
// it (stampChanges); whatever a client sends is ignored.
//
// `priority` is 'high', 'low' or '' (normal) — an officer's call on who gets
// that weapon's shards first, seen only by officers. Members save their own
// rows, so the route keeps the stored priorities for anyone who can't set them
// (keepPriorities) and blanks them on the way out (hidePriorities).
//
// `need` is null when nobody has said yet — a weapon carried over from the old
// wishlist whose shard count couldn't be pinned to it. Null counts toward
// nothing and the page asks for it.
//
// `unlinked` is shard counts from before weapons carried them, that no single
// weapon could claim. It stays in the totals, so the guild's demand doesn't
// drop overnight, until the member links a weapon and clears it.
//
// THE OLD SHAPE (no `v`) is converted on every read, not migrated: the stored
// row is untouched until its owner next saves, so a wrong guess here costs a
// reload rather than someone's numbers.

const SHARDS = require('../shared/shards.json');
const BOSS_WEAPONS = require('../shared/archbossWeapons.json');
const SHARD_WEAPONS = require('../shared/shardWeapons.json');
const WEAPON_CLASSES = require('../shared/weaponClasses.json');
const EXTRA_CLASSES = require('../shared/extraClasses.json');

const BUILDS = ['PvP', 'PvE'];
const CLASSES = new Set([...Object.values(WEAPON_CLASSES), ...EXTRA_CLASSES]);
const PRIORITIES = ['high', 'low'];
const TYPE_KEYS = SHARDS.types.map((t) => t.key);
const SOURCES = new Map(SHARD_WEAPONS.sources.map((s) => [s.key, s]));
const WEAPONS_BY_SOURCE = new Map(
  SHARD_WEAPONS.sources.map((s) => [s.key, [...(s.weapons || BOSS_WEAPONS[s.key] || []), ...(s.gear || [])]]),
);
const VALID = new Set(
  [...WEAPONS_BY_SOURCE].flatMap(([src, list]) => list.map((w) => `${src}|${w}`)),
);

// Old per-type caps, kept only to bound `unlinked`: a carried-over count can
// never have been more than these.
const legacyMax = (key) => {
  const t = SHARDS.types.find((x) => x.key === key);
  return Number.isFinite(t?.max) ? t.max : SHARDS.max;
};

function shardFor(source, weapon) {
  const s = SOURCES.get(source);
  if (!s) return null;
  return s.snowsoul && String(weapon).includes('Snowsoul') ? s.snowsoul : s.shard;
}

// Heroic armor and accessories (the source's `gear`) cost less than its weapons.
function costFor(source, weapon) {
  const s = SOURCES.get(source);
  if (!s?.heroic) return SHARD_WEAPONS.costs.archboss;
  return s.gear?.includes(weapon) ? SHARD_WEAPONS.costs.heroicGear : SHARD_WEAPONS.costs.heroic;
}

const toInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
};

// Anything coming in — a save, or a stored v2 row — is passed through this, so
// the cap and the weapon list are enforced in one place.
function normalize(raw) {
  const seen = new Set();
  const weapons = (Array.isArray(raw?.weapons) ? raw.weapons : [])
    .filter((w) => w && VALID.has(`${w.boss}|${w.weapon}`))
    .filter((w) => {
      const k = `${w.boss}|${w.weapon}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 60)
    .map((w) => {
      const n = w.need === null || w.need === undefined || w.need === '' ? null : toInt(w.need);
      return {
        boss: w.boss,
        weapon: w.weapon,
        build: BUILDS.includes(w.build) ? w.build : '',
        class: CLASSES.has(w.class) ? w.class : '',
        need: n === null ? null : Math.max(0, Math.min(costFor(w.boss, w.weapon), n)),
        priority: PRIORITIES.includes(w.priority) ? w.priority : '',
        updated: typeof w.updated === 'string' && !Number.isNaN(Date.parse(w.updated)) ? w.updated : null,
      };
    });
  const unlinked = {};
  TYPE_KEYS.forEach((k) => {
    const n = toInt(raw?.unlinked?.[k]);
    if (n > 0) unlinked[k] = Math.min(legacyMax(k), n);
  });
  return { v: 2, weapons, unlinked };
}

// The old shape: per-type counts beside a weapon list that carried no counts.
// A count goes onto a weapon only when there is no doubt which one it was for:
//   - exactly one wishlisted weapon uses that shard → it takes the count, up to
//     its cost; anything over the cost stays unlinked;
//   - several do, and the count is exactly enough to fill them all → each is
//     full;
//   - otherwise (none, or several with a count that splits more than one
//     way) the count stays unlinked and those weapons' need is left unset.
// A weapon whose shard had no count at all is left unset too — 0 in the old
// table meant "not filled in" as often as "done".
function fromLegacy(old) {
  const weapons = (Array.isArray(old?.weapons) ? old.weapons : [])
    .filter((w) => w && VALID.has(`${w.boss}|${w.weapon}`))
    .map((w) => ({ boss: w.boss, weapon: w.weapon, build: BUILDS.includes(w.build) ? w.build : '', need: null }));
  const unlinked = {};
  TYPE_KEYS.forEach((key) => {
    const n = Math.max(0, toInt(old?.[key]) || 0);
    if (!n) return;
    const claim = weapons.filter((w) => shardFor(w.boss, w.weapon) === key);
    if (claim.length === 1) {
      const cost = costFor(claim[0].boss, claim[0].weapon);
      claim[0].need = Math.min(cost, n);
      if (n > cost) unlinked[key] = n - cost;
    } else if (claim.length > 1 && n === claim.reduce((a, w) => a + costFor(w.boss, w.weapon), 0)) {
      claim.forEach((w) => { w.need = costFor(w.boss, w.weapon); });
    } else {
      unlinked[key] = n;
    }
  });
  return normalize({ weapons, unlinked });
}

// A stored row, whichever shape it's in.
function read(stored) {
  if (!stored || typeof stored !== 'object') return normalize({});
  return stored.v === 2 ? normalize(stored) : fromLegacy(stored);
}

// A save from someone who can't set priority: whatever they sent, each weapon
// carries the priority already stored for it. A newly linked weapon starts
// normal; an unlinked one takes its priority with it.
function keepPriorities(incoming, stored) {
  const had = new Map(read(stored).weapons.map((w) => [`${w.boss}|${w.weapon}`, w.priority]));
  return {
    ...incoming,
    weapons: incoming.weapons.map((w) => ({ ...w, priority: had.get(`${w.boss}|${w.weapon}`) || '' })),
  };
}

// Every save: a weapon whose need differs from what's stored (or that wasn't
// linked before) is stamped `now`; the rest keep their stored date. So a
// priority change or a re-save of the same numbers doesn't move it.
function stampChanges(incoming, stored, now) {
  const had = new Map(read(stored).weapons.map((w) => [`${w.boss}|${w.weapon}`, w]));
  return {
    ...incoming,
    weapons: incoming.weapons.map((w) => {
      const prev = had.get(`${w.boss}|${w.weapon}`);
      return { ...w, updated: prev && prev.need === w.need ? prev.updated : now };
    }),
  };
}

// Priority is officers-only to see, not just to set: anyone else gets every
// weapon back as normal.
function hidePriorities(s) {
  return { ...s, weapons: s.weapons.map((w) => ({ ...w, priority: '' })) };
}

// The guild's weapon ranking: an ordered list of "boss|weapon" keys, first is
// the weapon whose shards go out first. Separate from each member's priority,
// which ranks people within one weapon; this ranks the weapons themselves.
// Kept exactly in the order given, minus anything that isn't a real weapon
// and any repeat.
function cleanRanking(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((k) => typeof k === 'string' && VALID.has(k)))].slice(0, VALID.size);
}

// Shards given to a member come off what they still need. `target`
// ("boss|weapon", the officer's pick) goes first, then the member's other
// weapons that take the same shard in list order, then any unlinked count of
// that shard. A weapon brought to 0 by the grant comes off the list. Weapons
// with no need set yet are left alone — there's nothing to deduct from.
//
// Returns the new stored shape, what came off which weapon, which weapons were
// removed, and how many of the grant nothing on the list needed.
function applyGrant(stored, { shard, amount, target = null }, now) {
  const s = read(stored);
  let left = Math.max(0, toInt(amount) || 0);
  const uses = s.weapons.filter((w) => shardFor(w.boss, w.weapon) === shard && w.need > 0);
  const first = uses.find((w) => `${w.boss}|${w.weapon}` === target);
  const order = first ? [first, ...uses.filter((w) => w !== first)] : uses;

  const applied = [];
  for (const w of order) {
    if (!left) break;
    const took = Math.min(left, w.need);
    applied.push({ boss: w.boss, weapon: w.weapon, from: w.need, to: w.need - took });
    w.need -= took;
    w.updated = now;
    left -= took;
  }
  let fromUnlinked = 0;
  if (left && s.unlinked[shard]) {
    fromUnlinked = Math.min(left, s.unlinked[shard]);
    s.unlinked[shard] -= fromUnlinked;
    left -= fromUnlinked;
  }

  const done = new Set(applied.filter((a) => a.to === 0).map((a) => `${a.boss}|${a.weapon}`));
  const shards = normalize({ ...s, weapons: s.weapons.filter((w) => !done.has(`${w.boss}|${w.weapon}`)) });
  return {
    shards,
    applied,
    removed: applied.filter((a) => a.to === 0).map(({ boss, weapon }) => ({ boss, weapon })),
    fromUnlinked,
    unused: left,
  };
}

// Is this a weapon the wishlist knows, under that source? The one list every
// stored key is checked against.
const isWeapon = (boss, weapon) => VALID.has(`${boss}|${weapon}`);

module.exports = {
  read, normalize, fromLegacy, keepPriorities, stampChanges, hidePriorities, cleanRanking, shardFor, costFor, isWeapon,
  applyGrant,
};
