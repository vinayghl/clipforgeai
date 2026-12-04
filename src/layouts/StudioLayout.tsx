import React, { useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import {
  BarChart3,
  CalendarClock,
  Cpu,
  Film,
  LayoutDashboard,
  LogOut,
  Menu,
  Music,
  Scissors,
  Settings,
  Sliders,
  Upload,
  X,
  Youtube,
} from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useStudioData } from '../hooks/useStudioData';
import { BrandMark } from '../components/BrandMark';

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/upload', label: 'Video Upload', icon: Upload },
  { to: '/library', label: 'Video Library', icon: Film },
  { to: '/processing', label: 'AI Processing', icon: Cpu },
  { to: '/clips', label: 'My Clips', icon: Scissors },
  { to: '/editor', label: 'Clip Editor', icon: Sliders },
  { to: '/scheduler', label: 'Publishing Scheduler', icon: CalendarClock },
  { to: '/youtube', label: 'YouTube Manager', icon: Youtube },
  { to: '/analytics', label: 'Analytics', icon: BarChart3 },
  { to: '/music', label: 'Music Library', icon: Music },
  { to: '/settings', label: 'Settings', icon: Settings },
];

export function StudioLayout({ children }: { children: React.ReactNode }) {
  const { user, signOutUser } = useAuth();
  const { activeUploads, cancelVideoUpload, dismissUploadItem } = useStudioData();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const location = useLocation();

  const currentNav = NAV_ITEMS.find((item) =>
    item.to === '/' ? location.pathname === '/' : location.pathname.startsWith(item.to)
  );
  const pageTitle = currentNav?.label ?? 'Studio';

  const runningUploads = activeUploads.filter(
    (u) => u.phase === 'uploading' || u.phase === 'inspecting'
  );

  const sidebarContent = (
    <div className="flex flex-col h-full">
      <div className="h-16 px-5 border-b border-white/[0.08] flex items-center justify-between">
        <Link to="/" onClick={() => setMobileNavOpen(false)}>
          <BrandMark />
        </Link>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          className="lg:hidden p-1.5 text-slate-400 hover:text-white rounded-md"
          aria-label="Close navigation menu"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-0.5" aria-label="Primary studio navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              onClick={() => setMobileNavOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-2 text-[13px] font-medium rounded-md transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-blue-600/15 text-blue-400'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.04]'
                }`
              }
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="truncate">{item.label}</span>
            </NavLink>
          );
        })}
      </nav>

      <div className="p-4 border-t border-white/[0.08] space-y-3">
        <div className="flex items-center gap-3 min-w-0">
          {user?.photoURL ? (
            <img
              src={user.photoURL}
              alt={user.displayName || 'Creator'}
              referrerPolicy="no-referrer"
              className="w-8 h-8 rounded-full object-cover shrink-0 border border-white/10"
            />
          ) : (
            <div className="w-8 h-8 rounded-full bg-[#1C222D] border border-white/10 flex items-center justify-center text-xs font-semibold text-white shrink-0">
              {(user?.displayName || user?.email || 'C').charAt(0).toUpperCase()}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-white truncate">
              {user?.displayName || 'Creator Account'}
            </p>
            <p className="text-[11px] text-slate-400 truncate">{user?.email}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void signOutUser()}
          className="w-full flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] rounded-md transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign Out</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#0B0D10] text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 bg-[#0F1217] border-r border-white/[0.08] sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/70"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-64 max-w-[82vw] bg-[#0F1217] border-r border-white/[0.08] h-full z-10">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 px-4 sm:px-8 border-b border-white/[0.08] bg-[#0B0D10]/90 backdrop-blur-sm sticky top-0 z-30 flex items-center justify-between gap-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-400 hover:text-white rounded-md"
              aria-label="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-500 hidden sm:inline whitespace-nowrap">Studio</span>
              <span className="text-slate-600 hidden sm:inline" aria-hidden="true">/</span>
              <h1 className="font-display text-sm sm:text-base font-semibold text-white truncate">
                {pageTitle}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <Link
              to="/upload"
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload Video</span>
            </Link>
          </div>
        </header>

        {/* Persistent Background Upload Banner */}
        {runningUploads.length > 0 && (
          <div className="bg-[#12161F] border-b border-blue-500/25 px-4 sm:px-8 py-2.5">
            <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <span className="text-xs font-medium text-blue-400 whitespace-nowrap">
                  {runningUploads[0].phase === 'uploading' ? 'Uploading' : 'Inspecting Video'}
                </span>
                <span className="text-xs text-slate-300 truncate max-w-xs sm:max-w-md">
                  {runningUploads[0].filename}
                </span>
                <span className="text-xs font-mono-tabular text-slate-400">
                  {runningUploads[0].progress}%
                </span>
              </div>
              <div className="flex items-center gap-3">
                <div className="w-28 h-1.5 bg-white/10 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all duration-150"
                    style={{ width: `${runningUploads[0].progress}%` }}
                  />
                </div>
                {runningUploads[0].phase === 'uploading' ? (
                  <button
                    type="button"
                    onClick={() => cancelVideoUpload(runningUploads[0].videoId)}
                    className="text-xs text-red-400 hover:text-red-300 font-medium whitespace-nowrap"
                  >
                    Cancel
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => dismissUploadItem(runningUploads[0].videoId)}
                    className="text-xs text-slate-400 hover:text-white whitespace-nowrap"
                  >
                    Hide
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        <main className="flex-1 px-4 sm:px-8 py-6 sm:py-8">
          <div className="max-w-7xl mx-auto">{children}</div>
        </main>
      </div>
    </div>
  );
}
