import { ArrowRight, CheckCircle2, Film, Scissors, CalendarClock } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { activeFirebaseProjectId } from '../services/firebase';
import { BrandMark } from './BrandMark';

export function AuthGate() {
  const { signInWithGoogle, signingIn, authError } = useAuth();
  const isUnauthorizedDomain = Boolean(
    authError && authError.includes('not authorized in Firebase Authentication')
  );
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';

  return (
    <div className="min-h-screen bg-[#0B0D10] text-slate-100 flex flex-col">
      <header className="border-b border-white/[0.08] px-6 py-4 flex items-center justify-between">
        <BrandMark />
        <button
          type="button"
          onClick={() => void signInWithGoogle()}
          disabled={signingIn}
          className="px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          {signingIn ? 'Signing in...' : 'Sign In'}
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 py-12">
        <div className="max-w-5xl w-full grid grid-cols-1 lg:grid-cols-12 gap-10 items-center">
          <div className="lg:col-span-7 space-y-6">
            <p className="text-xs font-medium tracking-wide text-blue-400">
              AI YouTube Repurposing Studio
            </p>
            <h1 className="font-display text-3xl sm:text-5xl font-semibold tracking-tight text-white leading-[1.12] [text-wrap:balance]">
              One video. Multiple clips. Zero repetitive work.
            </h1>
            <p className="text-base text-slate-300 leading-relaxed max-w-xl">
              Upload long-form recordings, extract high-retention vertical Shorts with FFmpeg and AI highlight detection, and schedule automatic publication to your YouTube channel.
            </p>

            <div className="pt-2 flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={() => void signInWithGoogle()}
                disabled={signingIn}
                className="inline-flex items-center gap-2.5 px-5 py-2.5 text-sm font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white rounded-md transition-colors"
              >
                <span>{signingIn ? 'Connecting Google Account...' : 'Continue with Google'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>
              <span className="text-xs text-slate-400">
                Secured via Firebase Authentication &amp; Cloud Firestore
              </span>
            </div>

            {authError && (
              <div className="p-3.5 rounded-md bg-red-950/40 border border-red-500/30 text-xs text-red-200 space-y-2">
                <p>{authError}</p>
                {isUnauthorizedDomain && (
                  <div className="pt-1 border-t border-red-500/20 text-[11px] text-red-200/85 space-y-1 leading-relaxed">
                    <p>
                      Active Firebase project: <code className="font-mono-tabular text-white">{activeFirebaseProjectId}</code>
                    </p>
                    <p>
                      1. If you own this Firebase project, add <code className="font-mono-tabular text-white">{currentHost}</code> under Firebase Console → Authentication → Settings → Authorized domains.
                    </p>
                    <p>
                      2. If this is the default AI Studio preview project and you don&apos;t have console access to it, create your own Firebase project, enable Google Sign-In + Firestore, add <code className="font-mono-tabular text-white">{currentHost}</code> to Authorized domains, set <code className="font-mono-tabular text-white">VITE_FIREBASE_*</code> and <code className="font-mono-tabular text-white">FIREBASE_PROJECT_ID</code> in Render Environment Variables, and redeploy with &ldquo;Clear build cache &amp; deploy&rdquo;.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="lg:col-span-5 bg-[#12151B] border border-white/[0.08] rounded-lg divide-y divide-white/[0.07]">
            <div className="p-5 flex items-start gap-3.5">
              <Film className="w-5 h-5 text-blue-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-white">01. Server-Side Video Ingestion</h2>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Resilient streaming uploads to disk/S3 storage with automated FFprobe metadata inspection and preview frame extraction.
                </p>
              </div>
            </div>
            <div className="p-5 flex items-start gap-3.5">
              <Scissors className="w-5 h-5 text-blue-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-white">02. Automated Vertical Editing</h2>
                <p className="text-xs text-slate-400 leading-relaxed">
                  AI highlight boundary scoring, 9:16 1080×1920 FFmpeg rendering, synchronized captions, and audio ducking.
                </p>
              </div>
            </div>
            <div className="p-5 flex items-start gap-3.5">
              <CalendarClock className="w-5 h-5 text-blue-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-white">03. Timezone-Aware Auto Publishing</h2>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Resumable YouTube Data API v3 uploads with conflict-free Asia/Kolkata slot scheduling and audit logs.
                </p>
              </div>
            </div>
            <div className="px-5 py-3.5 flex items-center gap-2 text-xs text-emerald-400">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Phase 1 Studio Workspace Ready</span>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
