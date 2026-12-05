import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Unlink,
  Youtube,
} from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useStudioData } from '../hooks/useStudioData';
import {
  disconnectYouTubeChannel,
  fetchYouTubeAuthUrl,
  fetchYouTubeStatus,
  refreshYouTubeToken,
  type YouTubeStatusResponse,
} from '../services/apiClient';
import {
  createPublishingLog,
  deleteYouTubeAccountRecord,
  upsertYouTubeAccountRecord,
} from '../services/firestoreService';

export function YouTubeManagerPage() {
  const { user } = useAuth();
  const { youtubeAccounts, serverHealth } = useStudioData();

  const [statusData, setStatusData] = useState<YouTubeStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setError(null);
    try {
      const next = await fetchYouTubeStatus();
      setStatusData(next);
      if (user && next.connected && next.channel?.channelId) {
        const accountId = `yt_${user.uid}`;
        await upsertYouTubeAccountRecord({
          accountId,
          userId: user.uid,
          channelId: next.channel.channelId,
          channelTitle: next.channel.channelTitle,
          channelHandle: next.channel.channelHandle,
          thumbnailUrl: next.channel.thumbnailUrl,
          status: 'connected',
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to check YouTube connection status.');
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin;
      const isTrusted =
        origin === window.location.origin ||
        origin.endsWith('.onrender.com') ||
        origin.endsWith('.run.app') ||
        origin.startsWith('http://localhost') ||
        origin.startsWith('http://127.0.0.1');
      if (!isTrusted) return;

      const data = event.data as { type?: string; payload?: { error?: string; channelTitle?: string } };
      if (data?.type === 'YOUTUBE_OAUTH_SUCCESS') {
        void (async () => {
          await loadStatus();
          if (user) {
            await createPublishingLog({
              logId: `log_${Date.now()}`,
              userId: user.uid,
              action: 'youtube_connected',
              status: 'success',
              message: `Connected YouTube channel "${data.payload?.channelTitle || 'YouTube'}".`,
            }).catch(() => undefined);
          }
          setBusy(false);
        })();
      } else if (data?.type === 'YOUTUBE_OAUTH_ERROR') {
        setError(data.payload?.error || 'Google OAuth authorization failed.');
        setBusy(false);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [loadStatus, user]);

  const handleConnect = async () => {
    setBusy(true);
    setError(null);
    try {
      const { authUrl } = await fetchYouTubeAuthUrl();
      const popup = window.open(authUrl, 'youtube_oauth', 'width=600,height=720');
      if (!popup) {
        setError('Popup was blocked by your browser. Please allow popups for this site and try again.');
        setBusy(false);
        return;
      }

      const pollTimer = window.setInterval(() => {
        if (popup.closed) {
          window.clearInterval(pollTimer);
          void loadStatus();
          setBusy(false);
        }
      }, 600);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start Google YouTube OAuth flow.');
      setBusy(false);
    }
  };

  const handleRefreshToken = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated = await refreshYouTubeToken();
      setStatusData((prev) => (prev ? { ...prev, ...updated } : updated));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Token refresh failed.');
      await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (!user) return;
    setBusy(true);
    setError(null);
    try {
      await disconnectYouTubeChannel();
      const existingAccount = youtubeAccounts[0];
      await deleteYouTubeAccountRecord(existingAccount?.id || `yt_${user.uid}`).catch(() => undefined);
      await createPublishingLog({
        logId: `log_${Date.now()}`,
        userId: user.uid,
        action: 'youtube_disconnected',
        status: 'info',
        message: 'Disconnected YouTube channel and revoked stored OAuth tokens.',
      }).catch(() => undefined);
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disconnect YouTube channel.');
    } finally {
      setBusy(false);
    }
  };

  const copyUri = async (uri: string) => {
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedUri(uri);
      window.setTimeout(() => setCopiedUri(null), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const browserRedirect = `${window.location.origin}/api/youtube/callback`;
  const activeRedirect = statusData?.redirectUri || browserRedirect;
  const fastapiRedirect = statusData?.fastapiLocalRedirectUri || '';

  return (
    <div className="space-y-8 max-w-4xl">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold text-white tracking-tight">
            YouTube Manager
          </h2>
          <p className="text-sm text-slate-400">
            Connect your YouTube channel using official Google OAuth 2.0 with server-side encrypted refresh-token storage.
          </p>
        </div>

        {!statusData?.connected && (
          <button
            type="button"
            disabled={busy || loading || !statusData?.configured}
            onClick={() => void handleConnect()}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Youtube className="w-4 h-4" />
            <span>{busy ? 'Waiting for Google...' : 'Connect YouTube Channel'}</span>
          </button>
        )}
      </div>

      {error && (
        <div className="p-4 rounded-lg bg-red-950/40 border border-red-500/30 flex items-start gap-3">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <p className="text-xs text-red-200 leading-relaxed">{error}</p>
        </div>
      )}

      {/* Channel Connection Status Panel */}
      <section className="bg-[#12151B] border border-white/[0.08] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">Channel Connection</h3>
          <span
            className={`text-xs font-medium ${
              statusData?.connected
                ? 'text-emerald-400'
                : statusData?.status === 'token_expired'
                  ? 'text-amber-400'
                  : 'text-slate-400'
            }`}
          >
            {loading
              ? 'Checking...'
              : statusData?.connected
                ? 'Connected'
                : statusData?.status === 'token_expired'
                  ? 'Token Expired'
                  : 'Not Connected'}
          </span>
        </div>

        {loading ? (
          <div className="p-6">
            <div className="h-16 bg-white/[0.04] rounded animate-pulse" />
          </div>
        ) : statusData?.connected && statusData.channel ? (
          <div className="p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-6">
            <div className="flex items-center gap-4 min-w-0">
              {statusData.channel.thumbnailUrl ? (
                <img
                  src={statusData.channel.thumbnailUrl}
                  alt={statusData.channel.channelTitle}
                  referrerPolicy="no-referrer"
                  className="w-14 h-14 rounded-full object-cover border border-white/10 shrink-0"
                />
              ) : (
                <div className="w-14 h-14 rounded-full bg-[#1C222D] flex items-center justify-center shrink-0">
                  <Youtube className="w-6 h-6 text-red-400" />
                </div>
              )}
              <div className="min-w-0 space-y-1">
                <p className="text-base font-semibold text-white truncate">
                  {statusData.channel.channelTitle}
                </p>
                <p className="text-xs text-slate-400 flex items-center gap-2 flex-wrap">
                  {statusData.channel.channelHandle && <span>{statusData.channel.channelHandle}</span>}
                  {statusData.channel.channelHandle && <span aria-hidden="true">·</span>}
                  <span className="font-mono-tabular">{statusData.channel.channelId}</span>
                  {statusData.channel.subscriberCount !== null &&
                    statusData.channel.subscriberCount !== undefined && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">
                          {statusData.channel.subscriberCount.toLocaleString()} subscribers
                        </span>
                      </>
                    )}
                </p>
                <p className="text-xs text-emerald-400 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Encrypted refresh token stored server-side</span>
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRefreshToken()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-white rounded-md transition-colors disabled:opacity-50"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Refresh Token</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDisconnect()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-red-600/15 hover:bg-red-600/25 border border-red-500/25 text-red-400 rounded-md transition-colors disabled:opacity-50"
              >
                <Unlink className="w-3.5 h-3.5" />
                <span>Disconnect</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="p-8 space-y-5">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div className="flex items-start gap-3">
                <Youtube className="w-5 h-5 text-slate-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-white">
                    {statusData?.configured
                      ? statusData.status === 'token_expired'
                        ? 'Authorization expired — reconnect required'
                        : 'Ready to authorize your YouTube channel'
                      : 'Server OAuth credentials required'}
                  </p>
                  <p className="text-xs text-slate-400 leading-relaxed max-w-xl">
                    {statusData?.configured
                      ? 'Click "Connect YouTube Channel" to complete real Google OAuth 2.0 authorization. Refresh tokens are encrypted on the backend and never exposed to browser JavaScript.'
                      : 'Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, and TOKEN_ENCRYPTION_KEY in your backend environment / Settings > Secrets before connecting.'}
                  </p>
                </div>
              </div>

              {statusData?.status === 'token_expired' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDisconnect()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-slate-200 rounded-md transition-colors disabled:opacity-50"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  <span>Clear Stale Session</span>
                </button>
              )}
            </div>

            {serverHealth?.youtubeSecrets && (
              <div className="pt-4 border-t border-white/[0.06] flex items-center gap-3 flex-wrap text-xs text-slate-400">
                <span>Backend secrets:</span>
                <span className={serverHealth.youtubeSecrets.clientId ? 'text-emerald-400' : 'text-red-400'}>
                  Client ID {serverHealth.youtubeSecrets.clientId ? 'ready' : 'missing'}
                </span>
                <span aria-hidden="true">·</span>
                <span className={serverHealth.youtubeSecrets.clientSecret ? 'text-emerald-400' : 'text-red-400'}>
                  Client Secret {serverHealth.youtubeSecrets.clientSecret ? 'ready' : 'missing'}
                </span>
                <span aria-hidden="true">·</span>
                <span className={serverHealth.youtubeSecrets.encryptionKey ? 'text-emerald-400' : 'text-red-400'}>
                  Encryption Key {serverHealth.youtubeSecrets.encryptionKey ? 'ready' : 'missing'}
                </span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Google Cloud Console Redirect URI Reference */}
      <section className="bg-[#12151B] border border-white/[0.08] rounded-lg divide-y divide-white/[0.07]">
        <div className="px-5 py-4 flex items-center justify-between gap-4">
          <h3 className="text-sm font-semibold text-white">
            Google Cloud Console Authorized Redirect URIs
          </h3>
          <a
            href="https://console.cloud.google.com/apis/credentials"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300"
          >
            <span>Open Credentials</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <div className="space-y-1.5">
            <p className="text-slate-300 font-medium">
              Active Website Redirect URI (Register this exact URL in Google Cloud Console)
            </p>
            <div className="flex items-center justify-between gap-3 bg-[#0B0D10] border border-blue-500/30 rounded-md px-3.5 py-2.5">
              <code className="font-mono-tabular text-blue-200 break-all">{activeRedirect}</code>
              <button
                type="button"
                onClick={() => void copyUri(activeRedirect)}
                className="inline-flex items-center gap-1 text-slate-400 hover:text-white shrink-0"
              >
                {copiedUri === activeRedirect ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-emerald-400">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {fastapiRedirect && activeRedirect !== fastapiRedirect && (
            <div className="space-y-1.5">
              <p className="text-slate-500">
                Optional Local FastAPI Redirect URI (Only if running standalone Python backend on port 8000)
              </p>
              <div className="flex items-center justify-between gap-3 bg-[#0B0D10] border border-white/[0.06] rounded-md px-3.5 py-2">
                <code className="font-mono-tabular text-slate-400 break-all">{fastapiRedirect}</code>
                <button
                  type="button"
                  onClick={() => void copyUri(fastapiRedirect)}
                  className="inline-flex items-center gap-1 text-slate-400 hover:text-white shrink-0"
                >
                  {copiedUri === fastapiRedirect ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-emerald-400">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          <div className="flex items-center gap-2 text-slate-400">
            <CheckCircle2 className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <span>
              Enable <strong className="text-slate-200 font-medium">YouTube Data API v3</strong> in Google Cloud Console, paste the Active Website Redirect URI above under <strong className="text-slate-200 font-medium">Authorized redirect URIs</strong>, and ensure your Google account is listed under OAuth Consent Screen Test Users if the app is in Testing mode.
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}
