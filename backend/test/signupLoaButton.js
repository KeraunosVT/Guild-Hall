// The signup post's LOA button — a pop-up for the reason, then a real LOA for
// that event and the member taken off the list. No database, no Discord: the
// loa and signups modules are stubbed through the gateway's test seam, and the
// interaction records every call made on it.
//
// What's worth pinning is the ORDER and the refusals: the LOA must be saved
// before the member is withdrawn (a failure in between must not leave them
// neither signed up nor on LOA), an LOA already on file is reported rather
// than duplicated, and every call is for the guild the click came from.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const gw = require('../discordGateway');
const { handleButton, handleSignupLoaForm, signupLoaModal, setLoaModules } = gw.__test;

// What tenant resolution would have attached. No loa_channel_id, so the
// announcement posts nowhere and the test needs no Discord channel.
const GUILD = { id: 'guild-A', discord_guild_id: '900000000000000001', timezone: 'America/New_York', day_start: '01:00' };
const USER = { id: '111', username: 'vex', globalName: 'Vex' };
const SIGNUP = {
  id: 'sig-1', title: 'Arena night', event_date: '2026-12-08', event_schedule_id: null,
  starts_at: '2026-12-08T23:00:00.000Z', status: 'open',
};

let log;
let stub;
function install(over = {}) {
  log = [];
  stub = {
    already: [],
    submitError: null,
    withdrawError: null,
    withdrawRemoved: true,
    ...over,
  };
  setLoaModules({
    loa: {
      unavailableOn: async (guild, q) => { log.push(['unavailableOn', guild.id, q]); return stub.already; },
      submitEvent: async (guild, args) => {
        log.push(['submitEvent', guild.id, args]);
        if (stub.submitError) throw stub.submitError;
        return { id: 'loa-1', eventName: SIGNUP.title, eventDate: SIGNUP.event_date, displayName: 'Vex', startTime: null, endTime: null };
      },
      setMessageId: async () => { log.push(['setMessageId']); },
    },
    signups: {
      detail: async (guild, id) => { log.push(['detail', guild.id, id]); return { ...SIGNUP }; },
      withdraw: async (guild, id, args) => {
        log.push(['withdraw', guild.id, id, args]);
        if (stub.withdrawError) throw stub.withdrawError;
        return { removed: stub.withdrawRemoved, promoted: null };
      },
    },
  });
}

function fakeInteraction({ customId, reason = 'Working late', embedTitle = 'Arena night' }) {
  const calls = [];
  return {
    calls,
    customId,
    guildHall: GUILD,
    user: USER,
    message: { embeds: [{ title: embedTitle }] },
    fields: { getTextInputValue: (k) => (k === 'reason' ? reason : '') },
    deferReply: async (o) => calls.push(['deferReply', o]),
    editReply: async (p) => calls.push(['editReply', p]),
    reply: async (p) => calls.push(['reply', p]),
    showModal: async (m) => calls.push(['showModal', m]),
  };
}

const lastReply = (i) => {
  const r = [...i.calls].reverse().find(([k]) => k === 'editReply' || k === 'reply');
  return r ? (typeof r[1] === 'string' ? r[1] : r[1].content) : '';
};

describe('the button', () => {
  beforeEach(() => install());

  test('opens the pop-up as its first response — not deferred, nothing filed yet', async () => {
    const i = fakeInteraction({ customId: 'signup:loa:sig-1' });
    await handleButton(i);
    assert.deepEqual(i.calls.map(([k]) => k), ['showModal']);
    assert.equal(i.calls[0][1].data.custom_id, 'signup:loaform:sig-1');
    assert.equal(log.length, 0);
  });

  test("the pop-up's title fits Discord's 45-character cap", () => {
    const long = signupLoaModal('sig-1', 'A very long event name that goes on and on and on');
    assert.ok(long.data.title.length <= 45, long.data.title);
    assert.equal(signupLoaModal('sig-1', '').data.title, 'LOA: this event');
  });
});

describe('submitting the form', () => {
  beforeEach(() => install());

  test('files the LOA for this signup, then withdraws — in that order, for this guild', async () => {
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1' });
    await handleSignupLoaForm(i);
    assert.deepEqual(log.map(([k]) => k), ['detail', 'unavailableOn', 'submitEvent', 'withdraw']);
    assert.ok(log.every((e) => e[1] === undefined || typeof e[1] !== 'string' || e[1] === GUILD.id), 'every call scoped to the clicking guild');
    const submit = log.find(([k]) => k === 'submitEvent')[2];
    assert.equal(submit.signupId, 'sig-1');
    assert.equal(submit.discordId, '111');
    assert.equal(submit.reason, 'Working late');
    assert.equal(submit.displayName, 'Vex');
    const asked = log.find(([k]) => k === 'unavailableOn')[2];
    assert.equal(asked.signupId, 'sig-1', 'asks about this one-off, not the whole night');
    assert.match(lastReply(i), /Recorded/);
    assert.match(lastReply(i), /off the signup list/);
  });

  test('not signed up: still filed, and the reply says nothing about the list', async () => {
    install({ withdrawRemoved: false });
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1' });
    await handleSignupLoaForm(i);
    assert.match(lastReply(i), /Recorded/);
    assert.doesNotMatch(lastReply(i), /off the signup list/);
  });

  test('an LOA already covering it is reported, and nothing is filed or withdrawn', async () => {
    install({ already: [{ discord_id: '111' }, { discord_id: '222' }] });
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1' });
    await handleSignupLoaForm(i);
    assert.ok(!log.some(([k]) => k === 'submitEvent' || k === 'withdraw'));
    assert.match(lastReply(i), /already have an LOA/);
  });

  test("someone else's LOA that night doesn't count as yours", async () => {
    install({ already: [{ discord_id: '222' }] });
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1' });
    await handleSignupLoaForm(i);
    assert.ok(log.some(([k]) => k === 'submitEvent'));
  });

  test('if filing fails, they are NOT withdrawn — and are told why', async () => {
    install({ submitError: Object.assign(new Error('A reason is required.'), { status: 400 }) });
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1', reason: '' });
    await handleSignupLoaForm(i);
    assert.ok(!log.some(([k]) => k === 'withdraw'), 'still signed up, since no LOA was saved');
    assert.equal(lastReply(i), 'A reason is required.');
  });

  test('if withdrawing fails after filing, the LOA still stands and is reported', async () => {
    install({ withdrawError: new Error('network') });
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1' });
    await handleSignupLoaForm(i);
    assert.match(lastReply(i), /Recorded/);
  });

  test('an unexpected error is not shown raw', async () => {
    install({ submitError: new Error('connection reset by peer') });
    const i = fakeInteraction({ customId: 'signup:loaform:sig-1' });
    await handleSignupLoaForm(i);
    assert.equal(lastReply(i), 'Something went wrong filing that LOA.');
  });
});
