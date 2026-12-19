import { useEffect, useState } from 'react';
import { 
  Settings as SettingsIcon, 
  Save, 
  RefreshCw, 
  Eye, 
  Sparkles, 
  User, 
  ExternalLink, 
  CreditCard, 
  CheckCircle2, 
  AlertCircle,
  Key
} from 'lucide-react';
import type { AppSettings, SubscriptionState } from '../App';
import { DEPLOYED_API_URL, DEPLOYED_API_URL_2, LOCAL_API_URL, WEB_APP_URL } from '../backend';

interface SettingsProps {
  settings: AppSettings;
  onSave: (settings: AppSettings) => void;
  subscription?: SubscriptionState;
  onSyncSubscription?: () => Promise<SubscriptionState>;
}

export default function Settings({ settings, onSave, subscription, onSyncSubscription }: SettingsProps) {
  const [enableText, setEnableText] = useState(settings.enableTextScan);
  const [enableImage, setEnableImage] = useState(settings.enableImageScan);
  const [enableVideo, setEnableVideo] = useState(settings.enableVideoScan);
  const [sensitivity, setSensitivity] = useState(settings.sensitivity);
  const [inlineBadges, setInlineBadges] = useState(settings.showInlineBadges);
  const [autoImageOverlays, setAutoImageOverlays] = useState(settings.autoImageOverlays !== undefined ? settings.autoImageOverlays : false);
  const [rescanShortcut, setRescanShortcut] = useState(settings.rescanShortcut || 'Alt+Shift+R');
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [apiMode, setApiMode] = useState(settings.apiMode);
  const [apiTarget, setApiTarget] = useState(settings.apiTarget || 'deployed');
  const [apiUrl, setApiUrl] = useState(settings.apiUrl || DEPLOYED_API_URL);
  const [apiKey, setApiKey] = useState(settings.apiKey);
  const [apiUrl2, setApiUrl2] = useState(settings.apiUrl2 || DEPLOYED_API_URL_2);
  const [apiKey2, setApiKey2] = useState(settings.apiKey2 || '');
  const [webAppUrl, setWebAppUrl] = useState(settings.webAppUrl || WEB_APP_URL);
  const [authToken, setAuthToken] = useState(settings.authToken || '');
  // Account state written by the background worker after the browser sign-in.
  const [account, setAccount] = useState<{
    signedIn: boolean;
    isPaying?: boolean;
    email?: string;
    plan?: string;
    usage?: { allowances?: Record<string, { included: boolean; max: number | null; used: number; remaining: number | null; unit: string }> } | null;
  }>({ signedIn: Boolean(settings.authToken), isPaying: subscription?.isPaying || false, email: '', plan: subscription?.plan || 'free' });

  useEffect(() => {
    try {
      chrome.storage.local.get(['extensionAuth'], (result: Record<string, unknown>) => {
        const auth = result.extensionAuth as typeof account | undefined;
        if (auth) setAccount(auth);
      });
    } catch {
      // Standalone preview: no extension storage
    }
  }, []);
  
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleSave = () => {
    onSave({
      enableTextScan: enableText,
      enableImageScan: enableImage,
      enableVideoScan: enableVideo,
      sensitivity: sensitivity,
      showInlineBadges: inlineBadges,
      autoImageOverlays: autoImageOverlays,
      showVibecodedAlert: false,
      rescanShortcut: rescanShortcut,
      apiMode: apiMode,
      apiTarget: apiTarget,
      apiUrl: apiUrl,
      apiKey: apiKey,
      apiUrl2: apiUrl2,
      apiKey2: apiKey2,
      webAppUrl: webAppUrl,
      authToken: authToken
    });

    setSavedSuccess(true);
    setTimeout(() => setSavedSuccess(false), 2000);
  };

  const handleReset = () => {
    setEnableText(true);
    setEnableImage(true);
    setEnableVideo(true);
    setSensitivity(50);
    setInlineBadges(true);
    setAutoImageOverlays(false);
    setRescanShortcut('Alt+Shift+R');
    setApiMode('cloud');
    setApiTarget('deployed');
    setApiUrl(DEPLOYED_API_URL);
    setApiKey('');
    setApiUrl2(DEPLOYED_API_URL_2);
    setApiKey2('');
    setWebAppUrl(WEB_APP_URL);
    setAuthToken('');
  };

  const handleSync = async () => {
    if (!onSyncSubscription) return;
    setSyncing(true);
    setSyncResult(null);
    try {
      // First save the current auth token / webAppUrl
      onSave({
        enableTextScan: enableText,
        enableImageScan: enableImage,
        enableVideoScan: enableVideo,
        sensitivity: sensitivity,
        showInlineBadges: inlineBadges,
        autoImageOverlays: autoImageOverlays,
        showVibecodedAlert: false,
        rescanShortcut: rescanShortcut,
        apiMode: apiMode,
        apiTarget: apiTarget,
        apiUrl: apiUrl,
        apiKey: apiKey,
        apiUrl2: apiUrl2,
        apiKey2: apiKey2,
        webAppUrl: webAppUrl,
        authToken: authToken
      });

      const updated = await onSyncSubscription();
      try {
        chrome.storage.local.get(['extensionAuth'], (result: Record<string, unknown>) => {
          const auth = result.extensionAuth as typeof account | undefined;
          if (auth) setAccount(auth);
        });
      } catch {
        // Standalone preview
      }
      if (updated.isPaying) {
        setSyncResult({
          type: 'success',
          message: `Synced: ${updated.plan.toUpperCase()} Plan active`
        });
      } else if (authToken) {
        setSyncResult({
          type: 'error',
          message: 'Free accounts cannot use extension scanning. Upgrade required.'
        });
      } else {
        setSyncResult({
          type: 'success',
          message: 'Status checked (Free Tier)'
        });
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Failed to connect to web app';
      setSyncResult({
        type: 'error',
        message: msg
      });
    } finally {
      setSyncing(false);
      setTimeout(() => setSyncResult(null), 4000);
    }
  };

  const handleConnect = () => {
    try {
      chrome.runtime.sendMessage({ action: 'openConnectPage' });
    } catch {
      // Standalone preview: nothing to connect
    }
  };

  const handleDisconnect = () => {
    setAuthToken('');
    try {
      chrome.runtime.sendMessage({ action: 'disconnectAccount' }, () => {
        setAccount({ signedIn: false, email: '', plan: 'free', usage: null });
      });
    } catch {
      setAccount({ signedIn: false, email: '', plan: 'free', usage: null });
    }
  };

  // "Text 18k words left · Images 12 left · Videos 20 left"
  const usageLine = (() => {
    const allowances = account.usage?.allowances;
    if (!allowances) return null;
    const names: Record<string, string> = { text: 'Text', image: 'Images', video: 'Videos' };
    return (['text', 'image', 'video'] as const)
      .map((mode) => {
        const allowance = allowances[mode];
        if (!allowance) return null;
        if (!allowance.included) return `${names[mode]}: not in plan`;
        if (allowance.remaining === null) return `${names[mode]}: unlimited`;
        const unit = allowance.unit === 'words' ? ' words' : '';
        return `${names[mode]}: ${allowance.remaining.toLocaleString()}${unit} left`;
      })
      .filter(Boolean)
      .join(' · ');
  })();

  const accountPaying = Boolean(
    account.signedIn &&
      (account.isPaying || (account.plan && account.plan.toLowerCase() !== 'free'))
  );
  const isPaying = Boolean(subscription?.isPaying || accountPaying);
  const currentPlan = subscription?.plan || account.plan || 'free';
  const expiresAt = subscription?.expiresAt ? new Date(subscription.expiresAt).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  }) : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', flex: '1', minHeight: '0', overflowY: 'auto', paddingRight: '2px' }}>
      
      {/* Account & Subscription Section */}
      <div className="glass" style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border-color)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <User size={14} color="var(--primary)" />
            <h4 style={{ fontSize: '13px', fontWeight: '700' }}>Account & Subscription</h4>
          </div>
          <span 
            style={{ 
              fontSize: '10px', 
              fontWeight: '700',
              padding: '2px 8px',
              borderRadius: '9999px',
              background: isPaying ? 'rgba(5, 150, 105, 0.12)' : 'rgba(15, 23, 42, 0.05)',
              color: isPaying ? '#059669' : 'var(--text-muted)',
              border: isPaying ? '1px solid rgba(5, 150, 105, 0.25)' : '1px solid rgba(15, 23, 42, 0.08)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px'
            }}
          >
            {isPaying ? <Sparkles size={10} color="#059669" /> : null}
            {isPaying ? `${currentPlan.toUpperCase()} ACTIVE` : 'FREE PLAN'}
          </span>
        </div>

        <div style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {/* Plan Status Banner */}
          <div 
            style={{ 
              padding: '12px', 
              borderRadius: '10px', 
              background: isPaying ? 'rgba(5, 150, 105, 0.06)' : 'rgba(15, 23, 42, 0.02)',
              border: isPaying ? '1px solid rgba(5, 150, 105, 0.2)' : '1px solid var(--border-color)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between'
            }}
          >
            <div>
              <div style={{ fontSize: '12px', fontWeight: '700', color: isPaying ? '#059669' : 'var(--text-primary)' }}>
                {isPaying ? `${currentPlan.toUpperCase()} Member` : 'Free Tier'}
              </div>
              <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginTop: '2px' }}>
                {isPaying && expiresAt 
                  ? `Renews / valid until ${expiresAt}`
                  : isPaying
                  ? 'Unlimited scanning active'
                  : 'Standard offline heuristics enabled'}
              </div>
            </div>
            
            <div style={{ display: 'flex', gap: '6px' }}>
              {isPaying ? (
                <a
                  href={`${webAppUrl}/account`}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-secondary"
                  style={{ padding: '5px 10px', fontSize: '11px', textDecoration: 'none' }}
                >
                  <CreditCard size={12} />
                  <span>Manage</span>
                </a>
              ) : (
                <a
                  href={`${webAppUrl}/pricing`}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-primary"
                  style={{ padding: '5px 12px', fontSize: '11px', textDecoration: 'none' }}
                >
                  <Sparkles size={12} />
                  <span>Upgrade</span>
                </a>
              )}
            </div>
          </div>

          {/* RINSE account — sign-in happens in the browser */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label style={{ fontSize: '11.5px', fontWeight: '600', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                <Key size={12} />
                <span>RINSE account</span>
              </label>
              <span style={{ fontSize: '10px', fontWeight: '700', color: account.signedIn ? 'var(--success)' : 'var(--text-muted)' }}>
                {account.signedIn ? 'CONNECTED' : 'NOT CONNECTED'}
              </span>
            </div>

            {account.signedIn ? (
              <>
                <div style={{ fontSize: '11.5px', fontWeight: '600', color: 'var(--text-primary)' }}>
                  {account.email || 'Signed in'} · {(account.plan || 'free').toUpperCase()}
                </div>
                {usageLine && (
                  <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                    {usageLine}
                  </div>
                )}
                <button
                  type="button"
                  onClick={handleDisconnect}
                  className="btn btn-secondary"
                  style={{ padding: '7px 12px', fontSize: '11px', alignSelf: 'flex-start' }}
                >
                  Disconnect
                </button>
              </>
            ) : (
              <>
                <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                  The extension needs a RINSE account on a paid plan. Sign in on the
                  real RINSE website; the browser session is checked there and the
                  extension connects automatically. Free accounts cannot use extension
                  scanning.
                </div>
                <button
                  type="button"
                  onClick={handleConnect}
                  className="btn btn-primary"
                  style={{ padding: '7px 12px', fontSize: '11px', alignSelf: 'flex-start' }}
                >
                  <ExternalLink size={12} />
                  <span>Sign in with RINSE</span>
                </button>
              </>
            )}

            <input
              type="text"
              className="input-text"
              placeholder="Web app URL (e.g. https://app.getrinse.tech)"
              value={webAppUrl}
              onChange={(e) => setWebAppUrl(e.target.value)}
              style={{ fontSize: '11px', marginTop: '4px' }}
            />

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <button
                type="button"
                onClick={handleSync}
                disabled={syncing}
                className="btn btn-secondary"
                style={{ padding: '7px 12px', fontSize: '11px', whiteSpace: 'nowrap' }}
              >
                <RefreshCw size={11} className={syncing ? 'pulse-glow' : ''} />
                <span>{syncing ? 'Checking...' : 'Refresh usage'}</span>
              </button>
            </div>

            {syncResult && (
              <div
                style={{
                  fontSize: '11px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  color: syncResult.type === 'success' ? 'var(--success)' : 'var(--danger)',
                  marginTop: '2px'
                }}
              >
                {syncResult.type === 'success' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                <span>{syncResult.message}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Content Scanners */}
      <div className="glass" style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border-color)', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <SettingsIcon size={14} color="var(--primary)" />
          <h4 style={{ fontSize: '13px', fontWeight: '700' }}>Active Content Scanning</h4>
        </div>
        
        <div className="switch-row">
          <div>
            <div style={{ fontSize: '12px', fontWeight: '700' }}>Scan Page Text</div>
            <div style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>Runs semantic and pattern heuristics on text blocks</div>
          </div>
          <label className="switch">
            <input 
              type="checkbox" 
              checked={enableText} 
              onChange={(e) => setEnableText(e.target.checked)} 
            />
            <span className="slider"></span>
          </label>
        </div>

        <div className="switch-row">
          <div>
            <div style={{ fontSize: '12px', fontWeight: '700' }}>Scan Page Images</div>
            <div style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>Audits EXIF tags and runs visual noise assessments</div>
          </div>
          <label className="switch">
            <input 
              type="checkbox" 
              checked={enableImage} 
              onChange={(e) => setEnableImage(e.target.checked)} 
            />
            <span className="slider"></span>
          </label>
        </div>

        <div className="switch-row">
          <div>
            <div style={{ fontSize: '12px', fontWeight: '700' }}>Scan Page Videos</div>
            <div style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>Flags synthetic structures and deepfake patterns</div>
          </div>
          <label className="switch">
            <input 
              type="checkbox" 
              checked={enableVideo} 
              onChange={(e) => setEnableVideo(e.target.checked)} 
            />
            <span className="slider"></span>
          </label>
        </div>
      </div>

      {/* Interface options */}
      <div className="glass" style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border-color)', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Eye size={14} color="var(--primary)" />
          <h4 style={{ fontSize: '13px', fontWeight: '700' }}>Display Preferences</h4>
        </div>

        <div className="switch-row">
          <div>
            <div style={{ fontSize: '12px', fontWeight: '700' }}>Show Inline Badges & HUD</div>
            <div style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>Injects floating overlays and badge tags on scanned assets</div>
          </div>
          <label className="switch">
            <input 
              type="checkbox" 
              checked={inlineBadges} 
              onChange={(e) => setInlineBadges(e.target.checked)} 
            />
            <span className="slider"></span>
          </label>
        </div>

        <div className="switch-row">
          <div>
            <div style={{ fontSize: '12px', fontWeight: '700' }}>Show Image Overlays Automatically</div>
            <div style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>Displays AI image boxes on load (if off, hold Option/Alt key to show)</div>
          </div>
          <label className="switch">
            <input 
              type="checkbox" 
              checked={autoImageOverlays} 
              onChange={(e) => setAutoImageOverlays(e.target.checked)} 
            />
            <span className="slider"></span>
          </label>
        </div>

        <div className="switch-row">
          <div style={{ flex: '1' }}>
            <div style={{ fontSize: '12px', fontWeight: '700' }}>Rescan Shortcut</div>
            <div style={{ fontSize: '10px', color: 'var(--text-secondary)' }}>
              Click the box and press the key combination. It rescans the page and
              instantly hides the AI items found by the previous scan.
            </div>
          </div>
          <input
            readOnly
            value={recordingShortcut ? 'Press keys…' : rescanShortcut}
            onClick={() => setRecordingShortcut(true)}
            onBlur={() => setRecordingShortcut(false)}
            onKeyDown={(e) => {
              if (!recordingShortcut) return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Escape') {
                setRecordingShortcut(false);
                return;
              }
              if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
              const parts: string[] = [];
              if (e.ctrlKey) parts.push('Ctrl');
              if (e.altKey) parts.push('Alt');
              if (e.shiftKey) parts.push('Shift');
              if (e.metaKey) parts.push('Meta');
              // A plain letter would fire while typing on a page.
              if (!parts.length) return;
              const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
              parts.push(key);
              setRescanShortcut(parts.join('+'));
              setRecordingShortcut(false);
            }}
            style={{
              width: '132px',
              padding: '6px 8px',
              fontSize: '11px',
              fontWeight: '600',
              textAlign: 'center',
              color: 'var(--text-primary)',
              background: 'rgba(255,255,255,0.06)',
              border: '1px solid var(--border-color)',
              borderRadius: '6px',
              cursor: 'pointer',
              outline: 'none'
            }}
          />
        </div>

        {/* Sensitivity slider */}
        <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', fontWeight: '700' }}>Heuristic Sensitivity</span>
            <span style={{ fontSize: '12px', fontWeight: '700', color: 'var(--primary)' }}>{sensitivity}%</span>
          </div>
          <input 
            type="range" 
            min="10" 
            max="90" 
            value={sensitivity} 
            onChange={(e) => setSensitivity(parseInt(e.target.value))}
            style={{ 
              width: '100%', 
              accentColor: 'var(--primary)', 
              background: 'rgba(255,255,255,0.1)', 
              height: '4px', 
              borderRadius: '2px',
              outline: 'none',
              cursor: 'pointer'
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '9px', color: 'var(--text-muted)' }}>
            <span>CONSERVATIVE</span>
            <span>BALANCED</span>
            <span>AGGRESSIVE</span>
          </div>
        </div>
      </div>

      {/* Cloud Model / API Configuration */}
      <div className="glass" style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--border-color)', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Sparkles size={14} color="var(--primary)" />
          <h4 style={{ fontSize: '13px', fontWeight: '700' }}>Engine Core Settings</h4>
        </div>

        <div style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={() => setApiMode('local')}
              className={`btn ${apiMode === 'local' ? 'btn-primary' : 'btn-secondary'}`}
              style={{ flex: '1', padding: '6px 12px', fontSize: '11px', boxShadow: 'none' }}
            >
              Heuristics (Offline)
            </button>
            <button
              onClick={() => setApiMode('cloud')}
              className={`btn ${apiMode === 'cloud' ? 'btn-primary' : 'btn-secondary'}`}
              style={{ flex: '1', padding: '6px 12px', fontSize: '11px', boxShadow: 'none' }}
            >
              Cloud Detector (API)
            </button>
          </div>

          {apiMode === 'cloud' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }}>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  onClick={() => setApiTarget('deployed')}
                  className={`btn ${apiTarget === 'deployed' ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ flex: '1', padding: '6px 10px', fontSize: '11px', boxShadow: 'none' }}
                >
                  Deployed Server
                </button>
                <button
                  onClick={() => setApiTarget('local')}
                  className={`btn ${apiTarget === 'local' ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ flex: '1', padding: '6px 10px', fontSize: '11px', boxShadow: 'none' }}
                >
                  Local Server
                </button>
              </div>

              {apiTarget === 'deployed' ? (
                <input
                  type="text"
                  className="input-text"
                  placeholder={DEPLOYED_API_URL}
                  value={apiUrl}
                  onChange={(e) => setApiUrl(e.target.value)}
                  style={{ fontSize: '11.5px' }}
                  title="Deployed server URL"
                />
              ) : (
                <div style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                  Local server:{' '}
                  <code style={{ background: 'rgba(0,0,0,0.25)', padding: '1px 4px', borderRadius: '3px' }}>{LOCAL_API_URL}</code>
                </div>
              )}

              <input
                type="password"
                className="input-text"
                placeholder="Enter API Key / Bearer Token"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                style={{ fontSize: '11.5px' }}
              />

              {apiTarget === 'deployed' && (
                <>
                  <div style={{ fontSize: '10px', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                    Second server (optional). Scans alternate between both servers and use the other
                    one when one is asleep or down.
                  </div>
                  <input
                    type="text"
                    className="input-text"
                    placeholder={DEPLOYED_API_URL_2}
                    value={apiUrl2}
                    onChange={(e) => setApiUrl2(e.target.value)}
                    style={{ fontSize: '11.5px' }}
                    title="Second deployed server URL"
                  />
                  <input
                    type="password"
                    className="input-text"
                    placeholder="Second server API key"
                    value={apiKey2}
                    onChange={(e) => setApiKey2(e.target.value)}
                    style={{ fontSize: '11.5px' }}
                  />
                </>
              )}

              <div style={{ fontSize: '10px', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                The deployed Space requires its <strong>API_KEY</strong> secret as the bearer token above.
                A local server accepts any token when it runs without <code style={{ background: 'rgba(0,0,0,0.25)', padding: '1px 4px', borderRadius: '3px' }}>API_KEY</code> set.
              </div>
              <div style={{ fontSize: '10px', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                Text sandbox uses the <strong>StoryScope</strong> narrative detector (arXiv:2604.03136) via
                <code style={{ background: 'rgba(0,0,0,0.25)', padding: '1px 4px', borderRadius: '3px' }}> /predict/storyscope</code>.
                The server runs an <strong>offline rule-based engine by default</strong> — no API key needed, ~10 ms per story.
                For higher accuracy, set <code style={{ background: 'rgba(0,0,0,0.25)', padding: '1px 4px', borderRadius: '3px' }}>STORYSCOPE_MODE=llm</code> and
                <code style={{ background: 'rgba(0,0,0,0.25)', padding: '1px 4px', borderRadius: '3px' }}>STORYSCOPE_LLM_API_KEY</code> (or OPENAI/ANTHROPIC/GOOGLE key) on the server.
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Footer controls */}
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', marginTop: 'auto', paddingTop: '10px' }}>
        <button 
          onClick={handleReset} 
          className="btn btn-secondary"
          style={{ padding: '8px 14px' }}
        >
          <RefreshCw size={13} />
          <span>Reset Default</span>
        </button>
        
        <button 
          onClick={handleSave} 
          className="btn btn-primary"
          style={{ padding: '8px 20px', background: savedSuccess ? 'var(--success)' : '' }}
        >
          <Save size={13} />
          <span>{savedSuccess ? 'Settings Saved!' : 'Save Settings'}</span>
        </button>
      </div>

    </div>
  );
}
