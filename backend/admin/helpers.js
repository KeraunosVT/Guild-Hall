// backend/admin/helpers.js — small helpers more than one admin feature file uses.
const multer = require('multer');

const norm = (s) => (s || '').trim().toLowerCase();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB
});

const clean = (v) => {
  const s = String(v ?? '').trim();
  return s === '' ? null : s;
};

module.exports = { norm, upload, clean };
