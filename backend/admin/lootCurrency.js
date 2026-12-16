// backend/admin/lootCurrency.js — the Lucent and archboss-shard ledger, Lucent
// requests (which pay into that ledger), and market prices for pricing them.
const crypto = require('crypto');
const perms = require('../permissions');
const { fetchAll } = require('../pagedRead');
const SHARDS = require('../../shared/shards.json');
const shardWishlist = require('../shardWishlist');

module.exports = function registerLootCurrency(router, ctx) {
  const { supabase, identities, dbFor } = ctx;

  // ── Loot council: currency (Lucent / archboss shards) given ───────────────────
  // Kept separate from loot_awards — currency grants have no wishlist, build, or
  // catalog item behind them, just a recipient, a type, and an amount, and (unlike
  // gear) the same currency is routinely given to the same person more than once.
  // Shard types come from shared/shards.json — the same list the "Archboss Shards"
  // wishlist page uses — so both features track the same shards under the same
  // keys, and adding one there adds it here too.
  const CURRENCIES = new Set(['lucent', ...SHARDS.types.map((t) => t.key)]);

  router.get('/currency-awards', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    // Paged: the ledger's totals are sums over every grant, so a capped read
    // is a balance that silently stops growing.
    let data, ids;
    try {
      [data, ids] = await Promise.all([
        fetchAll(() => dbFor(req).from('currency_awards').select('*')
          .order('awarded_at', { ascending: false }).order('id'), { label: 'currency_awards' }),
        identities.load(req.guildId),
      ]);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to load currency grants.' });
    }
    const awards = data.map((a) => ({
      ...a,
      display_name: ids.displayNameFor(a.discord_id, a.display_name),
    }));
    res.json({ awards });
  });

  // Optional free-text note on a grant — "raid payout", "boonstone reimbursement",
  // "correction for double-pay". Empty collapses to null so the ledger shows a
  // dash rather than a blank that reads like a missing value.
  const cleanReason = (v) => {
    const s = String(v ?? '').trim();
    return s ? s.slice(0, 300) : null;
  };

  // Same treatment for short free-text labels (a request's type), just a
  // tighter cap — it's a category, not a sentence.
  const cleanShort = (v) => {
    const s = String(v ?? '').trim();
    return s ? s.slice(0, 60) : null;
  };

  // A member's wishlisted items that take each shard, with what each still
  // needs — the grant form's "Toward" list. Priority stays hidden: it isn't
  // this capability's to see.
  router.get('/currency-awards/wishlist/:discordId', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data, error } = await dbFor(req).from('shard_counts')
      .select('shards').eq('discord_id', String(req.params.discordId)).maybeSingle();
    if (error) {
      console.error('grant wishlist load error:', error.message);
      return res.status(500).json({ error: "Failed to load that member's shards." });
    }
    const list = shardWishlist.read(data?.shards);
    res.json({
      weapons: list.weapons.map((w) => ({
        boss: w.boss, weapon: w.weapon, build: w.build, need: w.need, shard: shardWishlist.shardFor(w.boss, w.weapon),
      })),
      unlinked: list.unlinked,
    });
  });

  // Shards given come off the member's wishlist: the item the officer picked
  // first, the rest of that shard's items after, and an item brought to 0
  // comes off the list (shardWishlist.applyGrant). Best-effort and after the
  // grant: the grant is the record of what was paid, and a wishlist that
  // couldn't be updated is reported, not a reason to refuse the payment.
  // Editing or revoking a grant later doesn't put shards back — the member or
  // an officer fixes the wishlist by hand.
  async function deductFromWishlist(db, discordId, shard, amount, target) {
    const { data: row, error: readErr } = await db.from('shard_counts')
      .select('shards').eq('discord_id', discordId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!row) return { applied: [], removed: [], fromUnlinked: 0, unused: amount };
    const now = new Date().toISOString();
    const result = shardWishlist.applyGrant(row.shards, { shard, amount, target }, now);
    if (result.applied.length || result.fromUnlinked) {
      const { error } = await db.from('shard_counts')
        .update({ shards: result.shards, updated_at: now }).eq('discord_id', discordId);
      if (error) throw new Error(error.message);
    }
    const { shards: _stored, ...summary } = result;
    return summary;
  }

  router.post('/currency-awards', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { discord_id, display_name, currency, amount, reason, weapon } = req.body || {};
    if (!discord_id) return res.status(400).json({ error: 'Member is required.' });
    if (!CURRENCIES.has(currency)) return res.status(400).json({ error: 'Unknown currency type.' });
    const amt = parseInt(amount, 10);
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be a positive number.' });

    const id = crypto.randomUUID();
    const { error } = await dbFor(req).from('currency_awards').insert({
      id, discord_id: String(discord_id), display_name: display_name || null,
      currency, amount: amt, reason: cleanReason(reason),
      awarded_by: req.user.username || req.user.id,
      awarded_at: new Date().toISOString(),
    });
    if (error) return res.status(500).json({ error: 'Failed to record grant.' });
    if (currency === 'lucent') return res.json({ id });
    try {
      const target = typeof weapon === 'string' ? weapon : null;
      res.json({ id, deducted: await deductFromWishlist(dbFor(req), String(discord_id), currency, amt, target) });
    } catch (err) {
      console.error('grant wishlist deduction error:', err.message);
      res.json({ id, deduction_error: "The grant was recorded, but their shard list couldn't be updated — adjust it by hand." });
    }
  });

  // Correct a grant in place — a typo'd amount, the wrong shard type, a missing
  // note. The recipient deliberately isn't editable: silently repointing a past
  // grant at a different member rewrites the ledger's history, so that case goes
  // through revoke + re-give, which leaves both actions in the audit log.
  router.patch('/currency-awards/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { currency, amount, reason } = req.body || {};
    const update = {};
    if (currency !== undefined) {
      if (!CURRENCIES.has(currency)) return res.status(400).json({ error: 'Unknown currency type.' });
      update.currency = currency;
    }
    if (amount !== undefined) {
      const amt = parseInt(amount, 10);
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be a positive number.' });
      update.amount = amt;
    }
    if (reason !== undefined) update.reason = cleanReason(reason);
    if (Object.keys(update).length === 0) return res.status(400).json({ error: 'Nothing to update.' });

    const { error } = await dbFor(req).from('currency_awards').update(update).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to update grant.' });
    res.json({ ok: true });
  });

  router.delete('/currency-awards/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { error } = await dbFor(req).from('currency_awards').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to revoke grant.' });
    res.json({ ok: true });
  });

  // ── Loot council: Lucent requests ───────────────────────────────────────────
  // "Member asked for N Lucent to buy item X." Sits between the wishlist ("I
  // want this if it drops") and currency_awards ("this member was given N
  // Lucent") — a request is the thing that turns one into the other, and
  // marking it paid writes the grant so the ledger isn't entered twice.
  const REQUEST_STATUSES = new Set(['pending', 'approved', 'denied', 'paid']);

  // An item is either a catalog key or free text, but the display name is
  // always stored: Lucent buys from the auction house, so plenty of requests
  // are for things the guild's drop catalog doesn't list, and snapshotting the
  // name keeps old requests readable after the catalog is edited.
  // Takes the guild-scoped client: this sits outside the route handlers, so
  // there is no `req` here to derive one from.
  const resolveItem = async (db, itemKey, itemName) => {
    const typed = String(itemName ?? '').trim();
    if (itemKey) {
      const { data } = await db.from('loot_items').select('key, name').eq('key', itemKey).maybeSingle();
      if (!data) return { error: 'Unknown item.' };
      return { item_key: data.key, item_name: data.name };
    }
    if (!typed) return { error: 'Pick an item or type a name.' };
    return { item_key: null, item_name: typed.slice(0, 200) };
  };

  router.get('/lucent-requests', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    let data, ids;
    try {
      [data, ids] = await Promise.all([
        fetchAll(() => dbFor(req).from('lucent_requests').select('*')
          .order('requested_at', { ascending: false }).order('id'), { label: 'lucent_requests' }),
        identities.load(req.guildId),
      ]);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to load Lucent requests.' });
    }
    res.json({
      requests: data.map((r) => ({
        ...r,
        display_name: ids.displayNameFor(r.discord_id, r.display_name),
      })),
    });
  });

  router.post('/lucent-requests', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { discord_id, display_name, item_key, item_name, amount, note, request_type, potential_id } = req.body || {};
    if (!discord_id) return res.status(400).json({ error: 'Member is required.' });
    const amt = parseInt(amount, 10);
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be a positive number.' });
    const item = await resolveItem(dbFor(req), item_key, item_name);
    if (item.error) return res.status(400).json({ error: item.error });

    const id = crypto.randomUUID();
    const { error } = await dbFor(req).from('lucent_requests').insert({
      id, discord_id: String(discord_id), display_name: display_name || null,
      ...item, amount: amt, note: cleanReason(note),
      request_type: cleanShort(request_type), status: 'pending',
      // Set only when the picked item is a market-priced potential; the label
      // still lands in item_name so the row reads without a join.
      potential_id: Number.isInteger(potential_id) ? potential_id : null,
      requested_by: req.user.username || req.user.id,
      requested_at: new Date().toISOString(),
    });
    if (error) return res.status(500).json({ error: 'Failed to record request.' });
    res.json({ id });
  });

  // Edits and status changes share a route. Moving to 'paid' also writes the
  // Lucent grant, once: the currency_award_id guard means re-saving a paid
  // request (to fix a note, say) can't double-pay.
  router.patch('/lucent-requests/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data: existing } = await dbFor(req).from('lucent_requests').select('*').eq('id', req.params.id).maybeSingle();
    if (!existing) return res.status(404).json({ error: 'Request not found.' });

    const { status, amount, note, item_key, item_name, request_type, potential_id } = req.body || {};
    const update = {};

    if (amount !== undefined) {
      const amt = parseInt(amount, 10);
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be a positive number.' });
      update.amount = amt;
    }
    if (note !== undefined) update.note = cleanReason(note);
    if (request_type !== undefined) update.request_type = cleanShort(request_type);
    // Explicit null clears the link when an edit swaps a potential for gear.
    if (potential_id !== undefined) update.potential_id = Number.isInteger(potential_id) ? potential_id : null;
    if (item_key !== undefined || item_name !== undefined) {
      const item = await resolveItem(dbFor(req), item_key, item_name);
      if (item.error) return res.status(400).json({ error: item.error });
      Object.assign(update, item);
    }
    if (status !== undefined) {
      if (!REQUEST_STATUSES.has(status)) return res.status(400).json({ error: 'Unknown status.' });
      update.status = status;
      update.decided_by = req.user.username || req.user.id;
      update.decided_at = new Date().toISOString();
    }
    if (Object.keys(update).length === 0) return res.status(400).json({ error: 'Nothing to update.' });

    // Approving or denying needs only loot.requests, but marking paid writes a
    // row into the Lucent ledger — so it needs the capability that governs the
    // ledger too. Without this, loot.requests would be a back door to minting
    // currency for someone deliberately not given loot.currency.
    if (status === 'paid' && !perms.userHas(req.user, 'loot.currency')) {
      return res.status(403).json({
        error: 'Marking a request paid records a Lucent grant, which needs the "loot.currency" permission.',
      });
    }

    if (status === 'paid' && !existing.currency_award_id) {
      const grantId = crypto.randomUUID();
      const amt = update.amount ?? existing.amount;
      const itemLabel = update.item_name ?? existing.item_name;

      // Atomically CLAIM the payout before writing the ledger row. Two officers
      // clicking "mark paid" at the same moment both saw currency_award_id=null
      // above; without this, both would insert a grant and double-pay. By
      // updating only WHERE currency_award_id IS STILL NULL and asking for the
      // affected row back, exactly one request wins the claim — the loser gets
      // no row and bails out before touching the ledger. This replaces the
      // read-then-write guard, which only prevented the sequential case.
      const { data: claimed, error: claimErr } = await dbFor(req)
        .from('lucent_requests')
        .update({ currency_award_id: grantId })
        .eq('id', req.params.id)
        .is('currency_award_id', null)
        .select('id')
        .maybeSingle();

      if (claimErr) {
        console.error('Lucent request claim error:', claimErr.message);
        return res.status(500).json({ error: 'Could not update the request.' });
      }
      if (!claimed) {
        // Another officer already claimed it in the moment between our read and
        // now. Not an error from the user's perspective — it's paid.
        return res.status(409).json({ error: 'This request was just marked paid by someone else.' });
      }

      const { error: gErr } = await dbFor(req).from('currency_awards').insert({
        id: grantId, discord_id: existing.discord_id, display_name: existing.display_name,
        currency: 'lucent', amount: amt,
        reason: `Request: ${itemLabel}`.slice(0, 300),
        awarded_by: req.user.username || req.user.id,
        awarded_at: new Date().toISOString(),
      });
      if (gErr) {
        // We claimed the slot but couldn't write the ledger — release the claim
        // so a retry can succeed rather than leaving a paid request with no grant.
        console.error('Lucent request grant error:', gErr.message);
        await dbFor(req).from('lucent_requests').update({ currency_award_id: null })
          .eq('id', req.params.id).eq('currency_award_id', grantId);
        return res.status(500).json({ error: 'Could not record the Lucent grant, so the request was left unpaid.' });
      }
      update.currency_award_id = grantId;
    }

    const { error } = await dbFor(req).from('lucent_requests').update(update).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to update request.' });
    res.json({ ok: true, currency_award_id: update.currency_award_id || existing.currency_award_id || null });
  });

  router.delete('/lucent-requests/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { error } = await dbFor(req).from('lucent_requests').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to delete request.' });
    res.json({ ok: true });
  });

  // ── Market potentials (auction-house floors, from the scraper) ───────────────
  // Published by scrappers/index.js, not by this app — tl-tracker's API is 403
  // without a browser session, so a separate process drives a logged-in
  // Playwright profile and upserts here. We only ever read.
  //
  // Returned whole (192 rows, ~40 KB) rather than per-item: the requests page
  // needs to price every row it lists plus offer the full pick-list, so one
  // request beats one-per-row. fetched_at goes back so the UI can show its age —
  // if the scraper machine is off, the data ages rather than disappearing.
  router.get('/market-potentials', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    // market_potentials is GLOBAL (no guild_id) — auction-house prices are
    // the same for every guild on the deployment.
    const { data, error } = await supabase.from('market_potentials')
      .select('region, items, item_count, fetched_at')
      .order('fetched_at', { ascending: false }).limit(1).maybeSingle();
    if (error) {
      console.error('market-potentials load error:', error.message);
      return res.status(500).json({ error: 'Failed to load market prices.' });
    }
    if (!data) return res.json({ region: null, items: [], fetched_at: null });
    res.json(data);
  });
};
