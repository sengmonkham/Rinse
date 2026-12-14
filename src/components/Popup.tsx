import { useState, useEffect, useCallback } from 'react';
import { Scan } from 'lucide-react';
import { DEPLOYED_API_URL, LOCAL_API_URL, WEB_APP_URL, defaultWebAppUrl } from '../backend';
import { sendToTab } from '../tabMessage';

// RINSE never scans its own website — the landing page legitimately contains
// self-referential demo copy ("AI 87%" badges, how-it-works bullets) that the
// heuristics are built to flag, so scanning it would only produce false
// positives. Mirrors the skip list in public/content.js.
const SKIPPED_HOSTS = ['getrinse.tech', 'www.getrinse.tech'];

const isSkippedTabUrl = (url: string): boolean => {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return SKIPPED_HOSTS.includes(host) || host.endsWith('.getrinse.tech');
  } catch {
    return false;
  }
};

interface PopupSettings {
  enableTextScan: boolean;
  enableImageScan: boolean;
  enableVideoScan: boolean;
  showInlineBadges: boolean;
  showVibecodedAlert: boolean;
  sensitivity: number;
  apiMode: string;
  apiTarget: string;
  apiUrl: string;
  webAppUrl?: string;
}

interface UsageAllowance {
  included: boolean;
  max: number | null;
  used: number;
  remaining: number | null;
  unit: 'words' | 'scans';
  period: 'day' | 'month';
}

interface AccountState {
  signedIn: boolean;
  email: string;
  plan: string;
  usage: {
    allowances?: Record<string, UsageAllowance>;
  } | null;
  quota: { used?: number; limit?: number | null; unit?: string; period?: string } | null;
  error: string | null;
}

interface BackendStatus {
  connected: boolean;
  url: string;
  latencyMs: number | null;
  server: {
    server?: string;
    version?: string;
    uptime_seconds?: number;
    mode?: string;
    detectzoo_loaded?: boolean;
    layers?: string[];
  } | null;
  error: string | null;
  checkedAt: number | null;
}

interface DevStatsData {
  backend: BackendStatus | null;
  deployedBackend: BackendStatus | null;
  localBackend: BackendStatus | null;
  extensionEnabled: boolean;
  apiMode: string;
  apiTarget: string;
  apiUrl: string;
  localUrl: string;
  deployedUrl: string;
  sensitivity: number;
  stats: {
    totalScans: number;
    totalTextFlags: number;
    totalImageFlags: number;
    totalVideoFlags: number;
    totalScoreSum: number;
    lastScanAt: number | null;
    lastScanUrl: string;
    recentScans: number;
  };
}

const IS_CHROME_EXT =
  typeof window !== 'undefined' &&
  typeof (window as any).chrome !== 'undefined' &&
  typeof chrome.runtime !== 'undefined' &&
  typeof chrome.runtime.id !== 'undefined';

const DEFAULT_SETTINGS: PopupSettings = {
  enableTextScan: true,
  enableImageScan: true,
  enableVideoScan: true,
  showInlineBadges: true,
  showVibecodedAlert: false,
  sensitivity: 50,
  apiMode: 'cloud',
  apiTarget: 'deployed',
  apiUrl: DEPLOYED_API_URL,
  webAppUrl: defaultWebAppUrl(),
};

export default function Popup() {
  const [extensionEnabled, setExtensionEnabled] = useState(true);
  const [hideAI, setHideAI] = useState(false);
  const [scanCount, setScanCount] = useState(0);
  const [scanStats, setScanStats] = useState<{ images: number; imageErrors: number; videos: number } | null>(null);
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  const [currentTab, setCurrentTab] = useState({ title: '', url: '' });
  const [settings, setSettings] = useState<PopupSettings>(DEFAULT_SETTINGS);
  const [devStats, setDevStats] = useState<DevStatsData>({
    backend: null,
    deployedBackend: null,
    localBackend: null,
    extensionEnabled: true,
    apiMode: 'cloud',
    apiTarget: 'deployed',
    apiUrl: DEPLOYED_API_URL,
    localUrl: LOCAL_API_URL,
    deployedUrl: DEPLOYED_API_URL,
    sensitivity: 50,
    stats: {
      totalScans: 0,
      totalTextFlags: 0,
      totalImageFlags: 0,
      totalVideoFlags: 0,
      totalScoreSum: 0,
      lastScanAt: null,
      lastScanUrl: '',
      recentScans: 0
    }
  });
  const [isSkippedSite, setIsSkippedSite] = useState(false);
  const [webAppUrl, setWebAppUrl] = useState(defaultWebAppUrl());
  const [account, setAccount] = useState<AccountState>({
    signedIn: false,
    email: '',
    plan: 'free',
    usage: null,
    quota: null,
    error: null,
  });

  // Load state on mount
  useEffect(() => {
    if (!IS_CHROME_EXT) return;

    // Load extension enabled state
    chrome.storage.local.get(['extensionEnabled', 'settings'], (result: any) => {
      if (result.extensionEnabled !== undefined) {
        setExtensionEnabled(result.extensionEnabled);
      }
      if (result.settings) {
        setSettings({
          enableTextScan: result.settings.enableTextScan ?? true,
          enableImageScan: result.settings.enableImageScan ?? true,
          enableVideoScan: result.settings.enableVideoScan ?? true,
          showInlineBadges: result.settings.showInlineBadges ?? true,
          showVibecodedAlert: result.settings.showVibecodedAlert ?? false,
          sensitivity: result.settings.sensitivity ?? 50,
          apiMode: result.settings.apiMode ?? 'cloud',
          apiTarget: result.settings.apiTarget ?? 'deployed',
          apiUrl: result.settings.apiUrl || DEPLOYED_API_URL,
          webAppUrl: result.settings.webAppUrl || defaultWebAppUrl(),
        });
        // A development build that still carries the production URL from an
        // earlier default moves to the local server until an account exists.
        const builtIn = defaultWebAppUrl();
        const storedUrl = result.settings.webAppUrl || builtIn;
        setWebAppUrl(
          !result.settings.authToken && storedUrl === WEB_APP_URL && builtIn !== WEB_APP_URL
            ? builtIn
            : storedUrl
        );
      }
    });

    // Load dev stats (backend connection status + cumulative counters)
    chrome.runtime.sendMessage({ action: 'getDevStats' }, (response: MessageResponse) => {
      if (response?.status === 'success' && response.data) {
        setDevStats(response.data as DevStatsData);
      }
    });

    // Probe the active backend and the local dev server so both status lines
    // are current when the popup opens (local status is shown either way).
    chrome.runtime.sendMessage({ action: 'checkBackend' }, (response: MessageResponse) => {
      if (response?.status === 'success' && response.data) {
        setDevStats(prev => ({ ...prev, backend: response.data as BackendStatus }));
      }
      chrome.storage.local.get(['deployedBackendStatus', 'localBackendStatus'], (res: any) => {
        setDevStats(prev => ({
          ...prev,
          deployedBackend: res.deployedBackendStatus ?? prev.deployedBackend,
          localBackend: res.localBackendStatus ?? prev.localBackend,
        }));
      });
    });

    // Account state: the extension only scans for a signed-in user.
    chrome.runtime.sendMessage({ action: 'getAuthState' }, (response: MessageResponse) => {
      if (response?.status === 'success' && response.data) {
        setAccount(response.data as AccountState);
      }
    });
    // Refresh plan + usage from the web app in the background.
    chrome.runtime.sendMessage({ action: 'syncSubscription' }, (response: MessageResponse) => {
      if (response?.auth) setAccount(response.auth as AccountState);
    });

    // Get current tab info
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs: any[]) => {
      const tab = tabs[0];
      if (tab && tab.url) {
        setCurrentTab({ title: tab.title || '', url: tab.url });

        // RINSE's own site is excluded from scanning (self-referential demo
        // content reads as AI by design).
        if (isSkippedTabUrl(tab.url)) {
          setIsSkippedSite(true);
          return;
        }

        // Get scan results count. sendToTab injects the content script when
        // the page was open before the extension loaded.
        sendToTab(tab.id, { action: 'getPageStatus' }).then((data: any) => {
          if (data) {
            const total = (data.text?.length || 0) + (data.images?.length || 0);
            setScanCount(total);
            setScanStats(data.stats || null);
            setScannedAt(data.scannedAt || null);
          }
        });

        // Get hide AI status
        sendToTab(tab.id, { action: 'getHideAIStatus' }).then((data: any) => {
          if (data?.status === 'success') {
            setHideAI(data.isHidden ?? false);
          }
        });
      }
    });
  }, []);

  // Helper: save settings to storage and notify content script
  const updateSetting = useCallback((key: keyof PopupSettings, value: boolean | number | string) => {
    setSettings(prev => {
      const next = { ...prev, [key]: value };
      if (IS_CHROME_EXT) {
        chrome.storage.local.get(['settings'], (result: any) => {
          const updated = { ...(result.settings || {}), [key]: value };
          chrome.storage.local.set({ settings: updated });
          // Notify active tab content script
          chrome.tabs.query({ active: true, currentWindow: true }, (tabs: any[]) => {
            const tab = tabs[0];
            if (tab?.id) {
              chrome.tabs.sendMessage(tab.id, { action: 'updateSettings', settings: updated });
            }
          });
        });
      }
      return next;
    });
  }, []);

  // Switch where scan verdicts come from (deployed Space or local dev server)
  const handleSelectTarget = useCallback((target: 'deployed' | 'local') => {
    setSettings(prev => ({ ...prev, apiTarget: target }));
    if (!IS_CHROME_EXT) return;
    chrome.storage.local.get(['settings'], (result: any) => {
      const updated = { ...(result.settings || {}), apiTarget: target };
      chrome.storage.local.set({ settings: updated });
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs: any[]) => {
        const tab = tabs[0];
        if (tab?.id) {
          chrome.tabs.sendMessage(tab.id, { action: 'updateSettings', settings: updated });
        }
      });
      chrome.runtime.sendMessage({ action: 'checkBackend' }, (response: MessageResponse) => {
        if (response?.status === 'success' && response.data) {
          setDevStats(prev => ({ ...prev, backend: response.data as BackendStatus, apiTarget: target }));
        }
        chrome.storage.local.get(['deployedBackendStatus', 'localBackendStatus'], (res: any) => {
          setDevStats(prev => ({
            ...prev,
            deployedBackend: res.deployedBackendStatus ?? prev.deployedBackend,
            localBackend: res.localBackendStatus ?? prev.localBackend,
          }));
        });
      });
    });
  }, []);

  // Toggle extension on/off
  const handleToggleExtension = useCallback((enabled: boolean) => {
    setExtensionEnabled(enabled);
    if (IS_CHROME_EXT) {
      chrome.storage.local.set({ extensionEnabled: enabled });
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs: any[]) => {
        const tab = tabs[0];
        if (tab?.id) {
          chrome.tabs.sendMessage(tab.id, {
            action: enabled ? 'enableExtension' : 'disableExtension',
          });
        }
      });
    }
  }, []);

  // Toggle hide AI content
  const handleToggleHideAI = useCallback(() => {
    const next = !hideAI;
    setHideAI(next);
    if (IS_CHROME_EXT) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs: any[]) => {
        const tab = tabs[0];
        if (tab?.id) {
          sendToTab(tab.id, { action: 'toggleHideAI', hide: next }).then((data: any) => {
            if (data?.status === 'success') {
              setHideAI(data.isHidden ?? next);
            }
          });
        }
      });
    }
  }, [hideAI]);

  // Open the web app's connect page; it verifies the browser session and
  // hands the extension a token. Save the typed URL first so local testing
  // (http://localhost:3000) works without opening Settings.
  const handleConnect = useCallback(() => {
    if (!IS_CHROME_EXT) return;
    const target = (webAppUrl || defaultWebAppUrl()).trim().replace(/\/+$/, '');
    chrome.storage.local.get(['settings'], (result: any) => {
      const updated = { ...(result.settings || {}), webAppUrl: target };
      chrome.storage.local.set({ settings: updated }, () => {
        chrome.runtime.sendMessage({ action: 'openConnectPage' });
      });
    });
  }, [webAppUrl]);

  const handleDisconnect = useCallback(() => {
    if (!IS_CHROME_EXT) return;
    chrome.runtime.sendMessage({ action: 'disconnectAccount' }, () => {
      setAccount({ signedIn: false, email: '', plan: 'free', usage: null, quota: null, error: null });
    });
  }, []);

  // Any reachable detector counts as connected: the active backend, the
  // deployed Space, or the local dev server.
  const backendConnected = Boolean(
    devStats.backend?.connected ||
    devStats.deployedBackend?.connected ||
    devStats.localBackend?.connected
  );

  const isInternal = currentTab.url?.startsWith('chrome://') || currentTab.url?.startsWith('chrome-extension://');
  const isDisabled = !extensionEnabled || !account.signedIn;

  // "Text 18k words left · Images 12 left · Videos 20 left"
  const usageLine = (() => {
    const allowances = account.usage?.allowances;
    if (!allowances) return null;
    const label: Record<string, string> = { text: 'Text', image: 'Images', video: 'Videos' };
    const parts = (['text', 'image', 'video'] as const).map((mode) => {
      const allowance = allowances[mode];
      if (!allowance) return null;
      if (!allowance.included) return `${label[mode]}: not in plan`;
      if (allowance.remaining === null) return `${label[mode]}: unlimited`;
      const unit = allowance.unit === 'words' ? 'words' : '';
      return `${label[mode]}: ${allowance.remaining.toLocaleString()} ${unit} left`.replace('  ', ' ');
    }).filter(Boolean);
    return parts.length ? parts.join(' · ') : null;
  })();
  // Skipped site: same UX treatment as chrome:// pages — scanning actions are
  // disabled and the button explains why.
  const isExcluded = isInternal || isSkippedSite;

  return (
    <div className="popup-root">
      {/* Header */}
      <div className="popup-header">
        <div className="popup-logo">
          <div>
            <h1 className="popup-title">RINSE</h1>
            <p className="popup-subtitle">Remove Inauthentic Noise</p>
          </div>
        </div>
        <span className="popup-version">v1.0</span>
      </div>

      {/* Master Toggle */}
      <div className="popup-toggle-master">
        <div className="popup-toggle-info">
          <span className="popup-toggle-label">Extension Active</span>
          <span className={`popup-toggle-status ${extensionEnabled ? 'on' : 'off'}`}>
            {extensionEnabled ? 'ON' : 'OFF'}
          </span>
        </div>
        <label className="popup-switch">
          <input
            type="checkbox"
            checked={extensionEnabled}
            onChange={(e) => handleToggleExtension(e.target.checked)}
          />
          <span className="popup-slider" />
        </label>
      </div>

      {/* Backend target — where scan verdicts come from */}
      <div className="popup-target">
        <span className="popup-target-label">Results from</span>
        <div className="popup-target-group">
          <button
            type="button"
            className={`popup-target-btn ${settings.apiTarget === 'deployed' ? 'active' : ''}`}
            onClick={() => handleSelectTarget('deployed')}
            disabled={isDisabled}
          >
            Deployed
          </button>
          <button
            type="button"
            className={`popup-target-btn ${settings.apiTarget === 'local' ? 'active' : ''}`}
            onClick={() => handleSelectTarget('local')}
            disabled={isDisabled}
          >
            Local
          </button>
        </div>
      </div>

      {/* Toggle List */}
      <div className="popup-toggles">
        {/* Text Scanning */}
        <div className="popup-toggle-row">
          <div className="popup-toggle-info">
            <Scan size={13} className="popup-toggle-icon" />
            <div>
              <span className="popup-toggle-label">Text Scanning</span>
              <span className="popup-toggle-desc">Analyze text blocks for AI patterns</span>
            </div>
          </div>
          <label className="popup-switch">
            <input
              type="checkbox"
              checked={settings.enableTextScan}
              onChange={(e) => updateSetting('enableTextScan', e.target.checked)}
              disabled={isDisabled}
            />
            <span className="popup-slider" />
          </label>
        </div>

        {/* Image Scanning */}
        <div className="popup-toggle-row">
          <div className="popup-toggle-info">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="popup-toggle-icon"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
            <div>
              <span className="popup-toggle-label">Image Scanning</span>
              <span className="popup-toggle-desc">Check EXIF metadata and visual markers</span>
            </div>
          </div>
          <label className="popup-switch">
            <input
              type="checkbox"
              checked={settings.enableImageScan}
              onChange={(e) => updateSetting('enableImageScan', e.target.checked)}
              disabled={isDisabled}
            />
            <span className="popup-slider" />
          </label>
        </div>

        {/* Hide AI Content */}
        <div className="popup-toggle-row">
          <div className="popup-toggle-info">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="popup-toggle-icon"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
            <div>
              <span className="popup-toggle-label">Hide AI Content</span>
              <span className="popup-toggle-desc">Automatically hide flagged elements on page</span>
            </div>
          </div>
          <label className="popup-switch">
            <input
              type="checkbox"
              checked={hideAI}
              onChange={handleToggleHideAI}
              disabled={isDisabled}
            />
            <span className="popup-slider" />
          </label>
        </div>

        {/* Show Inline Badges */}
        <div className="popup-toggle-row">
          <div className="popup-toggle-info">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="popup-toggle-icon"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>
            <div>
              <span className="popup-toggle-label">Show Badges</span>
              <span className="popup-toggle-desc">Display AI percentage badges on flagged content</span>
            </div>
          </div>
          <label className="popup-switch">
            <input
              type="checkbox"
              checked={settings.showInlineBadges}
              onChange={(e) => updateSetting('showInlineBadges', e.target.checked)}
              disabled={isDisabled}
            />
            <span className="popup-slider" />
          </label>
        </div>

      </div>

      {scannedAt && !isExcluded && (
        <div className="popup-page-info">
          <span className="popup-page-title">
            {scanCount > 0 ? `${scanCount} item${scanCount === 1 ? '' : 's'} flagged` : 'No AI content found on this page'}
          </span>
          {scanStats && (scanStats.images > 0 || scanStats.imageErrors > 0) && (
            <span className="popup-scan-stats">
              {scanStats.images} image{scanStats.images === 1 ? '' : 's'} checked
              {scanStats.imageErrors > 0 ? ` · ${scanStats.imageErrors} not scanned` : ''}
            </span>
          )}
        </div>
      )}

      {/* Current page info */}
      {currentTab.title && !isExcluded && (
        <div className="popup-page-info">
          <span className="popup-page-title">{currentTab.title}</span>
        </div>
      )}

      {/* Skipped-site notice */}
      {isSkippedSite && (
        <div className="popup-page-info">
          <span className="popup-page-title">
            This is RINSE's website — scanning is skipped here by design, so the
            site's own AI-content demos can't produce false flags.
          </span>
        </div>
      )}

      {/* Detector link state — plain text, not a control */}
      <div className="popup-conn-row">
        <span className={`popup-conn ${backendConnected ? 'on' : 'off'}`}>
          {backendConnected ? 'Connected' : 'Offline'}
        </span>
      </div>

      {/* Account — the extension needs a signed-in RINSE account */}
      <div className="popup-account">
        <div className="popup-account-row">
          <span className="popup-account-email" title={account.email || ''}>
            {account.signedIn ? account.email || 'Signed in' : 'Not signed in'}
          </span>
          {account.signedIn && (
            <span className="popup-account-plan">{account.plan.toUpperCase()}</span>
          )}
        </div>
        {account.signedIn ? (
          <>
            {usageLine && <div className="popup-account-usage">{usageLine}</div>}
            <button type="button" className="popup-account-link" onClick={handleDisconnect}>
              Disconnect
            </button>
          </>
        ) : (
          <>
            <button type="button" className="popup-connect-btn" onClick={handleConnect}>
              Sign in to RINSE
            </button>
            <input
              type="text"
              className="popup-webapp-input"
              value={webAppUrl}
              onChange={(e) => setWebAppUrl(e.target.value)}
              onBlur={() => {
                const target = (webAppUrl || defaultWebAppUrl()).trim().replace(/\/+$/, '');
                setWebAppUrl(target);
                updateSetting('webAppUrl', target);
              }}
              placeholder={WEB_APP_URL}
              title="RINSE web app URL. Use http://localhost:3000 for local testing."
            />
            <div className="popup-webapp-hint">Opens {webAppUrl}/extension/connect</div>
          </>
        )}
      </div>

    </div>
  );
}
