// What's new: the pop-up a member sees on their next visit after an update
// (components/WhatsNew.jsx). One update at a time.
//
// To announce a new update, replace this object and give it a NEW `id`. A
// member who ticked "Don't show this again" did so for one id only, so a new
// id shows to everyone again. Reusing an id would hide the new update from
// anyone who dismissed the old one.
//
// `officer: true` items show only to members who hold the capability named in
// `officerCap` (they're about pages other members can't open).
export const WHATS_NEW = {
  id: '2026-12-15-shards',
  date: '2026-12-15',
  title: 'The Shards page has been rebuilt',
  intro: "It now tracks what you're actually farming toward, not just raw shard counts.",
  officerCap: 'loot.awards',
  items: [
    {
      title: 'Link items, not numbers',
      text: "Pick the archboss weapons, Heroic weapons, Heroic armor and Heroic accessories you're working on. Each one tracks how many of its shard you still need: 90 for an archboss weapon, 60 for a Heroic weapon, 30 for Heroic armor or an accessory.",
    },
    {
      title: 'Tag each item',
      text: "Mark it PvP or PvE, and pick the class you'll play it on.",
    },
    {
      title: 'By Member and By Weapon',
      text: "See each person's list with the guild's total demand per shard, or who wants which item.",
    },
    {
      title: 'Shards you receive come off your list',
      text: "When an officer gives you shards, your count goes down by that amount, and anything you've finished drops off.",
    },
    {
      officer: true,
      title: 'Priority tab',
      text: 'One give-out list across every shard and both builds, with attendance, recent loot and "still needs N" confirmations beside each member. Preview it and post it to a Discord channel.',
    },
    {
      officer: true,
      title: 'Choose who goes first',
      text: "Set High/Normal/Low on anyone's item, rank weapons guild-wide, and pick which item a grant goes toward on Lucent & Shards.",
    },
  ],
  action: {
    label: 'Open Shards',
    to: '/shards',
    note: 'Link what you\'re working toward and set how many you still need, not how many you have. Your old counts are kept as "not linked" until you do.',
  },
};
