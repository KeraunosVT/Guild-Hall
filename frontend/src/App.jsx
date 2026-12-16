import { useState } from 'react';
import { BrowserRouter as Router, Routes, Route, Outlet } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth';
import { GuildProvider, useGuild } from './guild';
import Sidebar, { SIDEBAR_COLLAPSE_KEY, getInitialSidebarCollapsed } from './components/Sidebar';
import ErrorBoundary, { RouteErrorBoundary } from './components/ErrorBoundary';
import Topbar from './components/Topbar';
import EliteTimerBar from './components/EliteTimerBar';
import Sigil from './components/Sigil';
import WhatsNew from './components/WhatsNew';
import Home from './pages/Home';
import MatchStats from './pages/MatchStats';
import Roster from './pages/Roster';
import Shards from './pages/Shards';
import Loot from './pages/Loot';
import Login from './pages/Login';
import Admin from './pages/Admin';
import Parties from './pages/Parties';
import Names from './pages/Names';
import LootTally from './pages/LootTally';
import LootItems from './pages/LootItems';
import LootCurrency from './pages/LootCurrency';
import LootRequests from './pages/LootRequests';
import Permissions from './pages/Permissions';
import MyProfile from './pages/MyProfile';
import LootHistory from './pages/LootHistory';
import Attendance from './pages/Attendance';
import PlayerProfile from './pages/PlayerProfile';
import LOA from './pages/LOA';
import Signups from './pages/Signups';
import MyAttendance from './pages/MyAttendance';
import EventAttendance from './pages/EventAttendance';
import EventCalendar from './pages/EventCalendar';
import Classes from './pages/Classes';
import GearLevel from './pages/GearLevel';
import GearLevels from './pages/GearLevels';
import AuditLog from './pages/AuditLog';
import GuildSettings from './pages/GuildSettings';
import ThreatBoard from './pages/ThreatBoard';
import Setup from './pages/Setup';
import StaffGuilds from './pages/StaffGuilds';
import MercApp from './pages/fills/MercApp';
import { FillsMemberPage, FillsAdminPage, FillsAdminDetail } from './pages/fills/GuildHallFills';

// merc.guild-hall.gg is the same build served on a second host: the wargame
// fill pool as its own site, for players who may belong to no guild here. The
// server decides what that host may call (backend/sites.js); this only decides
// what it looks like. Read once — the host can't change without a page load.
const IS_MERC = typeof window !== 'undefined' && window.location.hostname.startsWith('merc.');

function Layout() {
  const [collapsed, setCollapsed] = useState(getInitialSidebarCollapsed);

  const toggleSidebar = () => {
    setCollapsed((c) => {
      const next = !c;
      localStorage.setItem(SIDEBAR_COLLAPSE_KEY, String(next));
      return next;
    });
  };

  return (
    <div className="h-screen bg-ink text-bone flex shell-vignette">
      <Sidebar collapsed={collapsed} />
      <div className="flex-1 min-w-0 flex flex-col">
        <EliteTimerBar />
        <Topbar collapsed={collapsed} onToggleSidebar={toggleSidebar} />
        {/* Around the page, not the shell: a page that throws while rendering
            leaves the sidebar and topbar standing, so there's somewhere to go.
            It clears itself when the route changes. */}
        <main className="flex-1 overflow-y-auto">
          <RouteErrorBoundary>
            <Outlet />
          </RouteErrorBoundary>
        </main>
      </div>
      {/* Inside the signed-in, guild-loaded shell only: never on the login
          screen or the public pages. */}
      <WhatsNew />
    </div>
  );
}

function Splash({ label = 'Verifying standing…' }) {
  return (
    <div className="min-h-screen bg-ink flex flex-col items-center justify-center gap-5">
      <Sigil className="w-12 h-16 text-brass rise" />
      <div className="eyebrow text-[10px] text-ash">{label}</div>
    </div>
  );
}

// Nothing renders until the active guild's identity and time rules have landed.
// This is not politeness: daySlot(), todayInGuildTz() and the schedule views
// read the guild-night rollover live, so a page painted before configuration
// would show the fallback rollover and quietly place events on the wrong night.
function GuildGate({ children }) {
  const { loading, error, guild, needsReauth } = useGuild();
  const { login, user } = useAuth();

  if (loading) return <Splash label="Entering the hall…" />;
  if (error || !guild) {
    return (
      <div className="min-h-screen bg-ink text-bone flex flex-col items-center justify-center gap-4 px-6 text-center">
        <Sigil className="w-12 h-16 text-brass" />
        <div className="font-display tracking-[0.12em]">
          {needsReauth ? 'Your session is out of date' : (error || 'No guild available.')}
        </div>
        <p className="text-ash text-sm max-w-sm">
          {needsReauth
            ? 'Sessions now carry which houses you belong to. Sign in again to continue — nothing has been lost.'
            : 'Your account may not belong to a house this hall serves yet.'}
        </p>
        {/* Not every signed-in account has a house: Guild Hall staff can sign in
            without belonging to any tenant, and land here. The threat board is
            the surface that exists for exactly that case, so offer it rather
            than leaving a valid session staring at a dead end. */}
        {!needsReauth && (
          <a href="/threat-board" className="text-brass hover:text-brassbright text-sm underline underline-offset-4">
            Go to the Americas Threat Board
          </a>
        )}
        {!needsReauth && user?.staff && (
          <a href="/staff/guilds" className="text-brass hover:text-brassbright text-sm underline underline-offset-4">
            Staff: manage all guilds
          </a>
        )}
        {needsReauth && (
          <button
            onClick={login}
            className="mt-2 px-6 py-3 rounded-lg font-semibold tracking-wide text-white transition-colors"
            style={{ backgroundColor: '#5865F2' }}
          >
            Sign in again
          </button>
        )}
      </div>
    );
  }
  return children;
}

// Full login wall. A pathless layout route, so everything nested under it is
// gated and everything declared outside it is not — the router itself now sits
// above this, which is what lets a public route exist at all.
function Gate() {
  const { user, loading } = useAuth();
  if (loading) return <Splash />;
  if (!user) return <Login />;
  return <GuildGate><Outlet /></GuildGate>;
}

// The outermost floor: the shell itself, the login screen, the guild gate, the
// public pages and the fill-pool site. Nothing to navigate to from here, so it
// is fullscreen and offers a reload. Pages inside the shell get their own
// boundary (Layout above), so this one only catches what that one can't.
function App() {
  return <ErrorBoundary fullscreen><AppRoutes /></ErrorBoundary>;
}

function AppRoutes() {
  // No GuildProvider: the fill pool has no active guild, and most of its users
  // have none at all.
  if (IS_MERC) return <AuthProvider><MercApp /></AuthProvider>;

  return (
    <AuthProvider>
      <GuildProvider>
        <Router>
          <Routes>
            {/* PUBLIC — outside Gate, so no session is required, and outside
                GuildGate, so no guild is resolved for it. The threat board
                describes the whole Americas server and belongs to no house; it
                is linkable by anyone. Keep it declared here rather than nesting
                it below, or it silently becomes members-only. */}
            <Route path="/threat-board" element={<ThreatBoard />} />
            {/* PUBLIC for the same reason: whoever is adding a guild has none
                yet, so there is no session to gate on. See backend/onboarding.js. */}
            <Route path="/setup" element={<Setup />} />
            {/* Staff: every tenant. Outside the guild gate because staff may
                belong to no guild; the page and the API both check staff. */}
            <Route path="/staff/guilds" element={<StaffGuilds />} />

            <Route element={<Gate />}>
              <Route element={<Layout />}>
                <Route path="/" element={<Home />} />
                <Route path="/war-record" element={<MatchStats />} />
                <Route path="/roster" element={<Roster />} />
                <Route path="/roster/:name" element={<PlayerProfile />} />
                <Route path="/me" element={<MyProfile />} />
                <Route path="/shards" element={<Shards />} />
                <Route path="/loot" element={<Loot />} />
                <Route path="/loa" element={<LOA />} />
                {/* Member page with officer controls gated inline, same as /loa —
                    not under /admin, because signing up is something everyone does. */}
                <Route path="/signups" element={<Signups />} />
                {/* The member's own attendance and the late-request button. The
                    officer surface is /admin/attendance — a different page, because
                    taking attendance and asking about it are different jobs. */}
                <Route path="/attendance" element={<MyAttendance />} />
                {/* The week ahead. Declared before /attendance/:id for readability —
                    React Router ranks a static segment above a dynamic one either
                    way, so "calendar" is never read as an event id. */}
                <Route path="/attendance/calendar" element={<EventCalendar />} />
                {/* One logged night, in full. Member-visible with officer controls
                    inline — reading the record is not an officer action, and this is
                    where a member notices they are missing from it. */}
                <Route path="/attendance/:id" element={<EventAttendance />} />
                <Route path="/classes" element={<Classes />} />
                <Route path="/gear" element={<GearLevel />} />
                {/* Wargame fills — the same pages merc.guild-hall.gg serves, inside
                    the sidebar. The pool itself is cross-guild; see backend/wargameFills.js. */}
                <Route path="/fills" element={<FillsMemberPage />} />
                <Route path="/fills/invites" element={<FillsMemberPage />} />
                <Route path="/admin" element={<Admin />} />
                <Route path="/admin/parties" element={<Parties />} />
                <Route path="/admin/names" element={<Names />} />
                <Route path="/admin/loot" element={<LootTally />} />
                <Route path="/admin/loot/items" element={<LootItems />} />
                <Route path="/admin/loot/currency" element={<LootCurrency />} />
                <Route path="/admin/loot/requests" element={<LootRequests />} />
                <Route path="/admin/loot/history" element={<LootHistory />} />
                <Route path="/admin/attendance" element={<Attendance />} />
                <Route path="/admin/gear-levels" element={<GearLevels />} />
                <Route path="/admin/fills" element={<FillsAdminPage />} />
                <Route path="/admin/fills/:id" element={<FillsAdminDetail />} />
                <Route path="/admin/permissions" element={<Permissions />} />
                <Route path="/admin/audit-log" element={<AuditLog />} />
                <Route path="/admin/settings" element={<GuildSettings />} />
                {/* Legacy aliases kept so old links still resolve */}
                <Route path="/dashboard" element={<MatchStats />} />
                <Route path="/match-stats" element={<MatchStats />} />
              </Route>
            </Route>
          </Routes>
        </Router>
      </GuildProvider>
    </AuthProvider>
  );
}

export default App;
