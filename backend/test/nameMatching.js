// Name matching — one member, many scoreboard spellings. No database.
//
// Every one of these fails silently when it's wrong: a member split across
// Roster rows with partial totals, or a profile showing fewer matches than the
// Roster counts for the same person. Gear Gap shipped exactly that split (its
// migration 025) when one layer folded case and another didn't.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { buildSnapshot, mergeByPlayer, matchingSpellings, norm } = require('../identities');

const snap = buildSnapshot([
  { id: '1', display_name: 'Vex', ingame_names: ['Vex', 'Vcx'], discord_id: '100' },
  { id: '2', display_name: 'Shawarma', ingame_names: ['ShawarmaShuffle'], discord_id: '200' },
]);

describe('norm', () => {
  test('folds case and trims, nothing else', () => {
    assert.equal(norm('  VeX '), 'vex');
    assert.equal(norm(null), '');
    // Internal spacing is a different name; folding it is the guild-name
    // rule, not this one.
    assert.notEqual(norm('Iron  Vow'), norm('Iron Vow'));
  });
});

describe('mergeByPlayer', () => {
  test('every spelling of a member folds into one row — all-time rows', () => {
    // get_player_stats rows: one per spelling, each with its own match count.
    const rows = [
      { player_name: 'Vex', matches: 10, kills: 50, assists: 5, damage_dealt: 1000, damage_taken: 400, healing: 0 },
      { player_name: 'VEX', matches: 3, kills: 9, assists: 1, damage_dealt: 300, damage_taken: 100, healing: 0 },
      { player_name: 'Vcx', matches: 1, kills: 2, assists: 0, damage_dealt: 50, damage_taken: 20, healing: 0 },
    ];
    const out = mergeByPlayer(rows, snap);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      player_name: 'Vex', matches: 14, kills: 61, assists: 6, damage_dealt: 1350, damage_taken: 520, healing: 0,
    });
  });

  test('raw match rows count one match each — the "last N" branch', () => {
    const rows = [
      { player_name: 'shawarmashuffle', kills: 4 },
      { player_name: 'ShawarmaShuffle', kills: 6 },
    ];
    const [one] = mergeByPlayer(rows, snap);
    assert.equal(one.player_name, 'Shawarma');
    assert.equal(one.matches, 2);
    assert.equal(one.kills, 10);
  });

  test('both branches give the same answer for the same history', () => {
    // The bug this replaces: All Time grouped by spelling, Last N by member.
    const matchRows = [
      { player_name: 'Vex', kills: 5 }, { player_name: 'VEX', kills: 7 }, { player_name: 'Vcx', kills: 1 },
    ];
    const perSpelling = [
      { player_name: 'Vex', matches: 1, kills: 5 },
      { player_name: 'VEX', matches: 1, kills: 7 },
      { player_name: 'Vcx', matches: 1, kills: 1 },
    ];
    assert.deepEqual(mergeByPlayer(matchRows, snap), mergeByPlayer(perSpelling, snap));
  });

  test('an unmapped spelling stays as printed rather than vanishing', () => {
    const out = mergeByPlayer([{ player_name: 'Stranger', matches: 2, kills: 3 }], snap);
    assert.deepEqual(out.map((r) => [r.player_name, r.matches, r.kills]), [['Stranger', 2, 3]]);
  });

  test('bigint-as-string and missing stats sum as numbers', () => {
    const [one] = mergeByPlayer([{ player_name: 'Vex', matches: '2', kills: '7' }, { player_name: 'vex', matches: 1 }], snap);
    assert.equal(one.matches, 3);
    assert.equal(one.kills, 7);
    assert.equal(one.healing, 0);
  });
});

describe('matchingSpellings', () => {
  const seen = ['Vex', 'VEX', ' vex', 'Vcx', 'Vexx', 'Shawarma', 'Other'];

  test('finds every case the scoreboard printed for the typed names', () => {
    assert.deepEqual(
      matchingSpellings(seen, ['Vex', 'Vcx']).sort(),
      [' vex', 'VEX', 'Vcx', 'Vex'].sort(),
    );
  });

  test('a different name is not a different case of it', () => {
    assert.ok(!matchingSpellings(seen, ['Vex']).includes('Vexx'));
  });

  test('keeps the typed names even when the scoreboard has none of them', () => {
    // A member with no matches yet: the profile then 404s on an empty read,
    // which is the existing behaviour, not an error here.
    assert.deepEqual(matchingSpellings([], ['Vex']), ['Vex']);
  });

  test('empty and missing inputs are safe', () => {
    assert.deepEqual(matchingSpellings(null, null), []);
    assert.deepEqual(matchingSpellings(['', null], ['']), []);
  });

  test('agrees with the snapshot about who a spelling belongs to', () => {
    // Whatever matchingSpellings returns for a member, resolveName must send
    // back to that member — the profile and the Roster read the same rows.
    for (const s of matchingSpellings(seen, ['Vex', 'Vcx'])) {
      assert.equal(snap.resolveName(s), 'Vex', s);
    }
  });
});
