import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sparkles, X } from 'lucide-react';
import { useAuth } from '../auth';
import Modal from './ui/Modal';
import Button from './ui/Button';
import { WHATS_NEW } from '../whatsNew';

// The "what's new" pop-up, shown inside the signed-in shell once per visit
// until the member ticks "Don't show this again" for this update. Content is
// ../whatsNew.js.
//
// Kept in the browser, not the database: dismissing an announcement isn't
// worth a table, and the worst case of a cleared browser is seeing it once
// more. Keyed by update id AND member, so a shared computer doesn't hide it
// from the next person, and a new update id shows to everyone again.
//   localStorage   gh.whatsNew.<id>.<memberId> = '1'   ticked, never again
//   sessionStorage gh.whatsNew.<id>.seen       = '1'   closed, not this visit
// Storage can be missing or refuse (private windows); every touch is guarded,
// and failing open means the pop-up shows, which is harmless.
const dismissKey = (userId) => `gh.whatsNew.${WHATS_NEW.id}.${userId}`;
const seenKey = `gh.whatsNew.${WHATS_NEW.id}.seen`;

const read = (store, key) => { try { return store.getItem(key) === '1'; } catch { return false; } };
const write = (store, key) => { try { store.setItem(key, '1'); } catch { /* not kept; shows again */ } };

export default function WhatsNew() {
  const { user, can } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [dontShow, setDontShow] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    setOpen(!read(localStorage, dismissKey(user.id)) && !read(sessionStorage, seenKey));
  }, [user?.id]);

  const close = () => {
    write(sessionStorage, seenKey);
    if (dontShow && user?.id) write(localStorage, dismissKey(user.id));
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!open) return null;

  const officer = WHATS_NEW.officerCap ? can(WHATS_NEW.officerCap) : false;
  const items = WHATS_NEW.items.filter((i) => !i.officer || officer);
  const action = WHATS_NEW.action;

  return (
    <Modal onClose={close} maxWidth="max-w-xl" scrollable>
      <div role="dialog" aria-modal="true" aria-labelledby="whats-new-title">
        <div className="flex items-start gap-3 mb-1">
          <div className="eyebrow text-brass text-[11px] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5" /> What&apos;s new
            <span className="text-ash normal-case tracking-normal">
              · {new Date(`${WHATS_NEW.date}T12:00:00Z`).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}
            </span>
          </div>
          <button type="button" onClick={close} className="ml-auto text-ash hover:text-bone" aria-label="Close"><X className="w-4 h-4" /></button>
        </div>
        <h2 id="whats-new-title" className="font-display text-xl text-bone tracking-[0.06em] mb-1">{WHATS_NEW.title}</h2>
        {WHATS_NEW.intro && <p className="text-sm text-ash mb-4">{WHATS_NEW.intro}</p>}

        <ul className="space-y-3 mb-4">
          {items.map((i) => (
            <li key={i.title} className="text-sm">
              <div className="text-bone font-semibold flex items-center gap-2">
                {i.title}
                {i.officer && <span className="text-[9px] eyebrow text-brass border border-brass/40 rounded-full px-1.5 py-0.5">Officers</span>}
              </div>
              <div className="text-ash">{i.text}</div>
            </li>
          ))}
        </ul>

        {action?.note && (
          <p className="text-sm text-bone bg-hall border border-line rounded-lg px-3 py-2.5 mb-5">{action.note}</p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-ash cursor-pointer select-none mr-auto">
            <input type="checkbox" checked={dontShow} onChange={(e) => setDontShow(e.target.checked)} className="accent-brass" />
            Don&apos;t show this again
          </label>
          <Button variant="neutral" size="sm" onClick={close}>Close</Button>
          {action?.to && (
            <Button size="sm" onClick={() => { close(); navigate(action.to); }}>{action.label}</Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
