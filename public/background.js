// RINSE - Background Service Worker

// On-device image detector (public/ai-image-detector.js): AI watermark and
// provenance markers in the file bytes, plus the ported pixel classifier. It
// is loaded here for the marker scan, and in the content script for pixel
// scoring. In Chrome's service worker it comes in through importScripts; in
// Firefox the manifest background scripts list loads it first.
try {
  if (typeof importScripts === "function") importScripts("ai-image-detector.js");
} catch (e) { /* loaded by the manifest instead */ }

function localImageDetector() {
  return typeof RINSE_LOCAL_AI_IMAGE !== "undefined" ? RINSE_LOCAL_AI_IMAGE : null;
}

function bytesToBase64(bytes) {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// Download the bytes the page is already showing. Extension fetches are not
// subject to the page's CORS rules, so hotlink-protected CDNs work here.
function fetchImageBytes(url) {
  return fetch(url)
    .then((res) => (res.ok ? res.blob() : null))
    .then(async (blob) => {
      if (!blob || blob.size > 16 * 1024 * 1024) return null;
      const mime = blob.type && blob.type.startsWith("image/") ? blob.type : "image/png";
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime };
    })
    .catch(() => null);
}

// Returns { dataUrl, marker } or null. marker.hit means the file itself says an
// AI tool made it (C2PA trainedAlgorithmicMedia, SynthID, generator name in
// XMP/EXIF) - that is proof, not a guess.
function relayImage(url) {
  return fetchImageBytes(url).then((got) => {
    if (!got) return null;
    return {
      dataUrl: `data:${got.mime};base64,${bytesToBase64(got.bytes)}`,
      marker: scanImageMarkers(got.bytes)
    };
  });
}

function scanImageMarkers(bytes) {
  const detector = localImageDetector();
  if (!detector || !bytes || !bytes.length) return { hit: false };
  try {
    return detector.scanMarkers(bytes);
  } catch (e) {
    return { hit: false };
  }
}

// A watermark marker in the file is a finished verdict: report it without
// spending a metered backend scan.
function markerVerdictResponse(marker, url) {
  return {
    status: "success",
    found: true,
    score: 99,
    tier: "synthetic",
    confidence: 99,
    reasons: [marker.reason || `AI watermark marker found (${marker.provider || "generator"}).`],
    provider: marker.provider,
    providerBlocked: true,
    onDevice: true,
    url: url
  };
}

// Backend targets. "deployed" is the hosted Hugging Face Space; "local" is the
// developer server on this machine. Settings/popup store the user's choice.
const DEPLOYED_API_URL = "https://senkmonkham-rinse-detector.hf.space";
// A second hosted Space (same code, own API key) can be set in Settings
// (settings.apiUrl2 / settings.apiKey2). Scans then spread over both and one
// Space being asleep or down does not stop scans.
const LOCAL_API_URL = "http://localhost:5001";
// Second hosted Space, built in. Scans spread over both Spaces once its key
// is entered in Settings (settings.apiKey2); no URL to type.
const SECOND_API_URL = "https://senkmonkham-rinse-detector-2.hf.space";
// The RINSE web app. Every cloud scan goes through it with the signed-in
// user's extension token, so plan allowances and usage are counted in one
// place. Local metadata checks never call it and cost nothing.
const WEB_APP_URL = "https://app.getrinse.tech";

// A packaged extension (Chrome adds update_url) talks to production; an
// unpacked development build talks to the local Next.js server by default.
// The URL stays editable in the popup.
function defaultWebAppUrl() {
  try {
    const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : null;
    return manifest && manifest.update_url ? WEB_APP_URL : "http://localhost:3000";
  } catch (e) {
    return WEB_APP_URL;
  }
}

// --- Deployed-backend keep-alive -------------------------------------------
// Hugging Face Spaces sleep after a few minutes without traffic. A periodic
// /health ping on a Chrome alarm keeps the Space warm even when no tab is being
// scanned and the popup is closed (alarms wake the service worker).
const KEEPALIVE_ALARM = "rinseBackendKeepAlive";
const KEEPALIVE_PERIOD_MINUTES = 3;

function deployedHealthUrl(settings) {
  let base = String((settings && settings.apiUrl) || "").trim();
  base = base.replace(/\/predict(\/.*)?$/, "").replace(/\/+$/, "");
  // A loopback or empty URL is not something that can sleep — ping the Space.
  if (!base || base === LOCAL_API_URL || /localhost|127\.0\.0\.1/.test(base)) {
    base = DEPLOYED_API_URL;
  }
  return `${base}/health`;
}

function ensureKeepAliveAlarm() {
  chrome.alarms.get(KEEPALIVE_ALARM, (alarm) => {
    if (!alarm) {
      chrome.alarms.create(KEEPALIVE_ALARM, {
        delayInMinutes: 1,
        periodInMinutes: KEEPALIVE_PERIOD_MINUTES
      });
    }
  });
}

function pingDeployedBackend() {
  chrome.storage.local.get(["settings"], (result) => {
    const settings = result.settings || {};
    // Keep every configured Space awake, not just the active one.
    const urls = new Set();
    if (resolveBackendBaseUrl(settings) !== LOCAL_API_URL) {
      backendTargets(settings).forEach((t) => urls.add(t.base));
    }
    urls.add(new URL(deployedHealthUrl(settings)).origin);
    urls.forEach((base) => {
      const url = `${base}/health`;
      fetch(url, { method: "GET", cache: "no-store" })
        .then((res) => console.log(`RINSE keep-alive: ${url} -> HTTP ${res.status}`))
        .catch((err) => console.warn(`RINSE keep-alive failed: ${url} (${err.message})`));
    });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) pingDeployedBackend();
});
chrome.runtime.onInstalled.addListener(ensureKeepAliveAlarm);
chrome.runtime.onStartup.addListener(ensureKeepAliveAlarm);
ensureKeepAliveAlarm();

// Initialize state and listeners
chrome.runtime.onInstalled.addListener(() => {
  console.log("RINSE (Remove Inauthentic Noise) extension installed.");
  
  // Set default settings if not already set
  chrome.storage.local.get(["settings", "subscriptionState"], (result) => {
    if (!result.settings) {
      chrome.storage.local.set({
        settings: {
          enableTextScan: true,
          enableImageScan: true,
          enableVideoScan: true,
          sensitivity: 50, // 0 to 100
          showInlineBadges: true,
          autoImageOverlays: false,
          showVibecodedAlert: false,
          rescanShortcut: "Alt+Shift+R",
          apiMode: "cloud", // "local" (offline heuristics) or "cloud" (backend)
          apiTarget: "deployed", // "deployed" (hosted Space) or "local" (localhost:5001)
          apiUrl: DEPLOYED_API_URL,
          apiKey: "",
          // Optional second Space for load balancing / failover.
          apiUrl2: SECOND_API_URL,
          apiKey2: "",
          webAppUrl: defaultWebAppUrl(),
          authToken: ""
        },
        scanHistory: [],
        devStats: {
          totalScans: 0,
          totalTextFlags: 0,
          totalImageFlags: 0,
          totalVideoFlags: 0,
          totalScoreSum: 0,
          lastScanAt: null,
          lastScanUrl: ""
        }
      });
    }

    // Older installs have no web app URL saved. Fill in the product host;
    // a localhost URL is deliberately kept for local testing.
    if (result.settings) {
      const fallback = defaultWebAppUrl();
      const storedUrl = result.settings.webAppUrl;
      // Fill a missing URL. A development build that still carries the
      // production URL from an earlier default also moves to localhost, as
      // long as no account is connected yet.
      const shouldReplace =
        !storedUrl ||
        (fallback !== WEB_APP_URL && storedUrl === WEB_APP_URL && !result.settings.authToken);
      if (shouldReplace) {
        chrome.storage.local.set({
          settings: { ...result.settings, webAppUrl: fallback }
        });
      }
    }

    if (!result.subscriptionState) {
      chrome.storage.local.set({
        subscriptionState: {
          isPaying: false,
          plan: "free",
          status: "inactive",
          expiresAt: null,
          licenseKey: null,
          lastChecked: null
        }
      });
    }
  });

  // Schedule periodic subscription status check (every 6 hours)
  chrome.alarms.create("checkSubscription", { periodInMinutes: 360 });

  // Initial subscription check
  checkSubscriptionStatus();

  // Create context menu entries
  chrome.contextMenus.create({
    id: "rinseScanSelectedText",
    title: "Scan selection for AI patterns",
    contexts: ["selection"]
  });

  chrome.contextMenus.create({
    id: "rinseScanSelectedImage",
    title: "Scan image for AI markers",
    contexts: ["image"]
  });

  chrome.contextMenus.create({
    id: "rinseToggleHideAI",
    title: "Hide AI Generated Content",
    contexts: ["page"]
  });
});

// Periodic alarm listener
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "checkSubscription") {
    checkSubscriptionStatus();
  }
});

// Extension startup listener
chrome.runtime.onStartup.addListener(() => {
  checkSubscriptionStatus();
});

// Update context menu title to reflect current tab's hide state when the user switches tabs
chrome.tabs.onActivated.addListener((activeInfo) => {
  const storageKey = `hideAI_${activeInfo.tabId}`;
  chrome.storage.local.get([storageKey], (result) => {
    const isHidden = Boolean(result[storageKey]);
    chrome.contextMenus.update("rinseToggleHideAI", {
      title: isHidden ? "Show AI Generated Content" : "Hide AI Generated Content"
    });
  });
});

// Resolve the backend base URL from settings. The user picks where verdicts
// come from: the deployed Hugging Face Space ("deployed", the default) or the
// dev server on this machine ("local"). settings.apiUrl holds the deployed
// Space URL so it stays editable; the local URL is fixed. The health probe
// always lives at {base}/health.
function resolveBackendBaseUrl(settings) {
  settings = settings || {};
  // Legacy settings saved before apiTarget existed: honour a loopback apiUrl.
  const target =
    settings.apiTarget === "local" ||
    (!settings.apiTarget && /localhost|127\.0\.0\.1/.test(settings.apiUrl || ""))
      ? "local"
      : "deployed";
  const fallback = target === "local" ? LOCAL_API_URL : DEPLOYED_API_URL;
  let base = (target === "local" ? LOCAL_API_URL : (settings.apiUrl || DEPLOYED_API_URL)).trim();
  base = base.replace(/\/predict(\/.*)?$/, ""); // strip /predict or /predict/... suffixes
  base = base.replace(/\/+$/, "");
  return base || fallback;
}

// --- Backend pool: round-robin load balancing + failover -------------------
// The extension keeps an ordered list of backends. Each scan starts at the next
// one in the list (round-robin) and moves to the next backend when a request
// fails or times out, so a sleeping Space never blocks a scan.
let backendCursor = 0;

function normalizeBackendBase(url) {
  let base = String(url || "").trim();
  base = base.replace(/\/predict(\/.*)?$/, "");
  base = base.replace(/\/+$/, "");
  return base;
}

// Backends usable for scans. "local" mode has exactly one. Deployed mode
// always has the primary Space; the second Space joins when settings.apiUrl2
// is set (Settings shows the URL to paste).
function backendTargets(settings) {
  settings = settings || {};
  if (resolveBackendBaseUrl(settings) === LOCAL_API_URL) {
    return [{ base: LOCAL_API_URL, key: settings.apiKey || "" }];
  }
  const list = [];
  const add = (url, key) => {
    const base = normalizeBackendBase(url);
    if (!base) return;
    if (list.some((t) => t.base === base)) return;
    list.push({ base, key: String(key || "").trim() });
  };
  add(settings.apiUrl || DEPLOYED_API_URL, settings.apiKey);
  // The second Space is read-only without its key, so it only joins the pool
  // when a key was entered (a loopback server may stay open).
  const secondBase = normalizeBackendBase(settings.apiUrl2 || SECOND_API_URL);
  if (secondBase && (settings.apiKey2 || /localhost|127\.0\.0\.1/.test(secondBase))) {
    add(secondBase, settings.apiKey2);
  }
  return list.length ? list : [{ base: DEPLOYED_API_URL, key: settings.apiKey || "" }];
}

// Rotate the start position so consecutive scans alternate between backends.
function backendOrder(settings) {
  const targets = backendTargets(settings);
  const start = backendCursor++ % targets.length;
  return targets.slice(start).concat(targets.slice(0, start));
}

// POST a JSON payload to the detector, trying each backend in turn. Resolves
// with the parsed verdict from the first backend that answers; rejects with the
// last error when every backend failed.
function postToBackend(settings, path, payload, timeoutMs = 150000) {
  const targets = backendOrder(settings);
  return new Promise((resolve, reject) => {
    const tryAt = (i, lastErr) => {
      if (i >= targets.length) {
        reject(lastErr || new Error("All detection backends failed."));
        return;
      }
      const target = targets[i];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      fetch(`${target.base}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(target.key ? { "Authorization": `Bearer ${target.key}` } : {})
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      })
        .then(async (res) => {
          clearTimeout(timer);
          if (!res.ok) {
            let msg = `Server returned HTTP ${res.status}.`;
            try {
              const j = await res.json();
              if (j && j.error) msg = j.error + (j.hint ? ` (${j.hint})` : "");
            } catch { /* non-JSON error body */ }
            throw new Error(msg);
          }
          return res.json();
        })
        .then(resolve)
        .catch((err) => {
          clearTimeout(timer);
          const reason = err && err.name === "AbortError" ? "timeout" : (err && err.message) || "request failed";
          console.warn(`RINSE backend ${target.base} failed (${reason}); trying the next backend.`);
          tryAt(i + 1, new Error(reason));
        });
    };
    tryAt(0, null);
  });
}

// POST one scan to the RINSE web app. The web app authenticates the signed-in
// user, enforces the plan allowance, meters the scan, and calls the detector.
// Local metadata triage in content.js never reaches this function, so it is
// never counted.
let quotaBlockedUntil = 0;
let quotaBlockedMessage = "";

function postScanViaWeb(settings, mode, payload, timeoutMs = 180000) {
  const token = extensionToken(settings);
  if (!token) {
    const err = new Error("Sign in to RINSE to scan.");
    err.unauthorized = true;
    return Promise.reject(err);
  }
  // The plan is exhausted: do not hammer the web app with more requests for
  // the rest of this page scan. Allowances reset on their own period, so the
  // block is short and re-checked.
  if (Date.now() < quotaBlockedUntil) {
    const err = new Error(quotaBlockedMessage || "Your RINSE plan allowance is used up.");
    err.quota = true;
    return Promise.reject(err);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(`${webAppBase(settings)}/api/v1/extension/scan`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ mode, ...payload }),
    signal: controller.signal,
    cache: "no-store"
  })
    .then(async (res) => {
      clearTimeout(timer);
      let data = null;
      try { data = await res.json(); } catch { /* non-JSON error body */ }
      if (res.ok) {
        quotaBlockedUntil = 0;
        if (data && data.usage) rememberScanUsage(data.usage);
        return data;
      }
      if (res.status === 401) {
        clearExtensionAuth();
        const err = new Error("Sign in to RINSE to scan.");
        err.unauthorized = true;
        throw err;
      }
      if (data && data.used !== undefined && data.limit !== undefined) {
        rememberScanUsage(data);
      }
      const err = new Error((data && data.error) || `Scan failed (HTTP ${res.status}).`);
      err.quota = Boolean(data && (data.code === "quota_exceeded" || data.code === "plan_required"));
      err.status = res.status;
      if (err.quota) {
        quotaBlockedUntil = Date.now() + 10 * 60_000;
        quotaBlockedMessage = err.message;
      }
      throw err;
    })
    .catch((err) => {
      clearTimeout(timer);
      throw err;
    });
}

// Cache the last allowance the web app reported, so the popup can show how
// many scans are left without another request.
function rememberScanUsage(usage) {
  if (!usage) return;
  chrome.storage.local.set({ scanQuota: { ...usage, updatedAt: Date.now() } });
}

// Normalize a detector verdict (from the web app or the local server) into the
// shape the content script expects.
function verdictResponse(data, url) {
  const verdict = (data && data.verdict) || data;
  if (!verdict || typeof verdict.score !== "number") {
    throw new Error("Backend returned an invalid verdict.");
  }
  return {
    status: "success",
    found: true,
    score: verdict.score,
    tier: verdict.tier,
    confidence: verdict.confidence,
    reasons: verdict.reasons || ["Analyzed via the cloud forensic ensemble."],
    pwtf_metrics: verdict.pwtf_metrics,
    url: url
  };
}

// Map the image payload the detector accepts onto the web app's field names.
function imageScanPayload(payload) {
  const out = {};
  if (payload.image_url) out.imageUrl = payload.image_url;
  if (payload.image_base64) out.imageBase64 = payload.image_base64;
  if (payload.alt_text) out.altText = payload.alt_text;
  if (payload.page_title) out.pageTitle = payload.page_title;
  if (payload.page_url) out.pageUrl = payload.page_url;
  if (payload.page_context) out.pageContext = payload.page_context;
  return out;
}

// Ping one backend's /health endpoint, measure latency, and return the status
// object. Never throws — an unreachable host is a valid "not connected" answer.
function probeBackend(base, callback) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  const startedAt = performance.now();

  fetch(`${base}/health`, { method: "GET", signal: controller.signal })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      clearTimeout(timeout);
      callback({
        connected: true,
        url: base,
        latencyMs: Math.round(performance.now() - startedAt),
        server: data,
        error: null,
        checkedAt: Date.now()
      });
    })
    .catch((err) => {
      clearTimeout(timeout);
      callback({
        connected: false,
        url: base,
        latencyMs: null,
        server: null,
        error: err.name === "AbortError" ? "timeout" : err.message,
        checkedAt: Date.now()
      });
    });
}

// Probe the active backend (stored as backendStatus), plus the deployed HF Space
// (deployedBackendStatus) and the local dev server (localBackendStatus), so the
// popup can show "HF backend: Connected" and "Local: Not connected" side by
// side regardless of which target is selected.
function checkBackendHealth(sendResponse) {
  chrome.storage.local.get(["settings"], (result) => {
    const settings = result.settings || {};
    const activeBase = resolveBackendBaseUrl(settings);

    // The deployed Space URL stays editable, so keep it handy even when the
    // local server is the active target.
    const deployedBase = (() => {
      if (activeBase !== LOCAL_API_URL) return activeBase;
      let base = (settings.apiUrl || DEPLOYED_API_URL).trim();
      base = base.replace(/\/predict(\/.*)?$/, "").replace(/\/+$/, "");
      return !base || base === LOCAL_API_URL ? DEPLOYED_API_URL : base;
    })();

    const statuses = {};
    const probes = [];

    // Active target (drives scan routing).
    probes.push([activeBase, (status) => { statuses.backendStatus = status; }]);

    // Deployed HF Space — always its own line in the popup.
    if (deployedBase !== activeBase) {
      probes.push([deployedBase, (status) => { statuses.deployedBackendStatus = status; }]);
    }

    // Local dev server — always its own line in the popup.
    if (activeBase !== LOCAL_API_URL) {
      probes.push([LOCAL_API_URL, (status) => { statuses.localBackendStatus = status; }]);
    }

    let remaining = probes.length;
    const done = () => {
      if (--remaining > 0) return;
      // Clone the active target's result onto its own-line field.
      if (deployedBase === activeBase) statuses.deployedBackendStatus = statuses.backendStatus;
      if (activeBase === LOCAL_API_URL) statuses.localBackendStatus = statuses.backendStatus;
      chrome.storage.local.set(statuses, () => {
        console.log("RINSE backend health:", statuses);
        if (sendResponse) sendResponse({ status: "success", data: statuses.backendStatus });
      });
    };

    probes.forEach(([base, assign]) => {
      probeBackend(base, (status) => {
        assign(status);
        done();
      });
    });
  });
}

// Resolve whether the backend is currently reachable. Uses the cached /health
// result when it is fresh (< 30s old); otherwise re-probes. Every analysis
// request is gated on this so an unreachable backend is reported honestly
// ("not connected") instead of silently falling back to local scanning.
function ensureBackendConnected(callback) {
  chrome.storage.local.get(["backendStatus"], (result) => {
    const cached = result.backendStatus;
    if (cached && cached.checkedAt && (Date.now() - cached.checkedAt) < 30000) {
      callback({ connected: Boolean(cached.connected), server: cached.server, error: cached.error || null });
      return;
    }
    checkBackendHealth((res) => {
      const status = res && res.data ? res.data : null;
      callback({
        connected: Boolean(status && status.connected),
        server: status ? status.server : null,
        error: status ? status.error : "health check failed"
      });
    });
  });
}

// Reachability gate for scans: true when ANY configured backend answers (or
// one answered within the last 30s). A down primary with a live second Space
// must not block the scan.
function ensureAnyBackendConnected(settings, callback) {
  // Cloud scans go through the RINSE web app, which owns the detector; the
  // only gate that matters is a signed-in account.
  if (resolveBackendBaseUrl(settings) !== LOCAL_API_URL) {
    if (!extensionToken(settings)) {
      callback({ connected: false, server: null, error: "sign-in required" });
      return;
    }
    callback({ connected: true, server: null, error: null });
    return;
  }
  chrome.storage.local.get(["backendStatus"], (result) => {
    const cached = result.backendStatus;
    if (cached && cached.checkedAt && Date.now() - cached.checkedAt < 30000 && cached.connected) {
      callback({ connected: true, server: cached.server || null, error: null });
      return;
    }
    const targets = backendTargets(settings);
    let i = 0;
    const next = () => {
      if (i >= targets.length) {
        callback({ connected: false, server: null, error: "no detection backend answered" });
        return;
      }
      const target = targets[i++];
      probeBackend(target.base, (status) => {
        if (status.connected) {
          chrome.storage.local.set({ backendStatus: status });
          callback({ connected: true, server: status.server, error: null });
          return;
        }
        next();
      });
    };
    next();
  });
}

// Base URL of the RINSE web app (no trailing slash).
function webAppBase(settings) {
  const raw = String((settings && settings.webAppUrl) || defaultWebAppUrl()).trim();
  return (raw || defaultWebAppUrl()).replace(/\/+$/, "");
}

// The signed-in user's extension token, minted by the web app after the user
// signs in there. Empty means "not connected".
function extensionToken(settings) {
  return String((settings && settings.authToken) || "").trim();
}

// Tell every open tab that the account state changed so the content script can
// stop (or resume) scanning without a page reload.
function broadcastAuthChanged(auth) {
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, { action: "authChanged", auth }).catch(() => {});
      }
    }
  });
}

function freeSubscriptionState() {
  return {
    isPaying: false,
    plan: "free",
    status: "inactive",
    expiresAt: null,
    licenseKey: null,
    lastChecked: Date.now()
  };
}

// Drop the stored token and mark the extension signed out.
function clearExtensionAuth(sendResponse) {
  chrome.storage.local.get(["settings"], (result) => {
    const settings = { ...(result.settings || {}), authToken: "" };
    const auth = {
      signedIn: false,
      email: "",
      plan: "free",
      usage: null,
      error: "Sign in to RINSE to use the extension.",
      checkedAt: Date.now()
    };
    chrome.storage.local.set(
      { settings, subscriptionState: freeSubscriptionState(), extensionAuth: auth },
      () => {
        broadcastAuthChanged(auth);
        if (sendResponse) sendResponse({ status: "unauthorized", data: freeSubscriptionState(), auth });
      }
    );
  });
}

// Verify the signed-in state against the web app and refresh plan + usage.
// The web app is the only place that decides which plan a user has.
function checkSubscriptionStatus(sendResponse) {
  chrome.storage.local.get(["settings", "subscriptionState"], (result) => {
    const settings = result.settings || {};
    const token = extensionToken(settings);

    if (!token) {
      const auth = {
        signedIn: false,
        email: "",
        plan: "free",
        usage: null,
        error: null,
        checkedAt: Date.now()
      };
      chrome.storage.local.set(
        { subscriptionState: freeSubscriptionState(), extensionAuth: auth },
        () => {
          if (sendResponse) sendResponse({ status: "success", data: freeSubscriptionState(), auth, unauthenticated: true });
        }
      );
      return;
    }

    // The web app moved its account routes: /api/v1/me carries the plan and
    // the old /api/v1/extension/me path now answers 404. Ask the current route
    // first, then the legacy one, so an older deployment still works.
    const profileRoutes = ["/api/v1/me", "/api/v1/extension/me"];
    const askProfile = (index, lastStatus) => {
      if (index >= profileRoutes.length) {
        const err = new Error(lastStatus === 401 ? "unauthorized" : "No account route answered.");
        if (lastStatus === 401) err.unauthorized = true;
        throw err;
      }
      return fetch(`${webAppBase(settings)}${profileRoutes[index]}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store"
      }).then(async (res) => {
        // A 404 means this deployment does not have the route; try the next.
        // A 401 is only treated as a dead token when no later route answers.
        if (res.status === 404 || res.status === 401) return askProfile(index + 1, res.status);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      });
    };

    Promise.resolve()
      .then(() => askProfile(0))
      .then(async (data) => {
        // The web app answers with the plan name (free, starter, plus, pro).
        // Older responses nested it under the user or a subscription object.
        const plan =
          data.plan ||
          (data.user && data.user.plan) ||
          (data.subscription && data.subscription.plan) ||
          "free";
        const isPaying = Boolean(
          data.is_paying ?? data.isPaying ?? data.subscription?.active ?? (plan !== "free")
        );
        // /api/v1/me carries the plan; the usage counters live at /api/v1/usage.
        let usage = data.usage || data.user?.usage || null;
        if (!usage) {
          try {
            const ures = await fetch(`${webAppBase(settings)}/api/v1/usage`, {
              method: "GET",
              headers: { Authorization: `Bearer ${token}` },
              cache: "no-store"
            });
            if (ures.ok) usage = await ures.json();
          } catch (e) {
            // Usage is optional; the plan still renders without it.
          }
        }
        const state = {
          isPaying,
          plan,
          status: isPaying ? "active" : "inactive",
          expiresAt: data.expires_at || null,
          licenseKey: null,
          lastChecked: Date.now()
        };
        const auth = {
          signedIn: true,
          email: (data.user && data.user.email) || data.email || "",
          name: (data.user && data.user.name) || data.name || "",
          plan,
          usage,
          error: null,
          checkedAt: Date.now()
        };
        chrome.storage.local.set({ subscriptionState: state, extensionAuth: auth }, () => {
          console.log("RINSE account:", auth.email, plan);
          broadcastAuthChanged(auth);
          if (sendResponse) sendResponse({ status: "success", data: state, auth });
        });
      })
      .catch((err) => {
        if (err && err.unauthorized) {
          clearExtensionAuth(sendResponse);
          return;
        }
        console.warn("Failed to check account status:", err.message);
        const auth = {
          signedIn: Boolean(token),
          email: "",
          name: "",
          plan: "free",
          usage: null,
          error: err.message,
          checkedAt: Date.now()
        };
        chrome.storage.local.get(["extensionAuth"], (stored) => {
          const previous = (stored && stored.extensionAuth) || {};
          const merged = { ...previous, ...auth, plan: previous.plan || auth.plan };
          chrome.storage.local.set({ extensionAuth: merged }, () => {
            broadcastAuthChanged(merged);
            if (sendResponse) sendResponse({ status: "success", auth: merged });
          });
        });
      });
  });
}

// Broadcast extensionEnabled state to all tabs when storage changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.extensionEnabled) {
    const enabled = changes.extensionEnabled.newValue !== false;
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (tab.id) {
          chrome.tabs.sendMessage(tab.id, {
            action: enabled ? "enableExtension" : "disableExtension",
          }).catch(() => {}); // Ignore tabs without content script
        }
      }
    });
  }
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  
  if (info.menuItemId === "rinseScanSelectedText") {
    chrome.tabs.sendMessage(tab.id, {
      action: "scanSelectedText",
      text: info.selectionText
    });
  } else if (info.menuItemId === "rinseScanSelectedImage") {
    chrome.tabs.sendMessage(tab.id, {
      action: "scanSelectedImage",
      url: info.srcUrl
    });
  } else if (info.menuItemId === "rinseToggleHideAI") {
    const tabId = tab.id;
    // Read current per-tab hide state, toggle it, and notify the content script
    const storageKey = `hideAI_${tabId}`;
    chrome.storage.local.get([storageKey], (result) => {
      const currentlyHidden = Boolean(result[storageKey]);
      const nextHidden = !currentlyHidden;
      chrome.storage.local.set({ [storageKey]: nextHidden });
      chrome.tabs.sendMessage(tabId, {
        action: "applyHideAI",
        hide: nextHidden
      });
      chrome.contextMenus.update("rinseToggleHideAI", {
        title: nextHidden ? "Show AI Generated Content" : "Hide AI Generated Content"
      });
    });
  }
});

// Listener for runtime messages
// Deliver a message to a tab's content script. If the script is not there
// (the extension was installed or reloaded after the page loaded), inject it
// and try once more instead of telling the user to reload the page.
function injectContentScripts(tabId) {
  return new Promise((resolve) => {
    if (!chrome.scripting || !chrome.scripting.executeScript) return resolve(false);
    chrome.scripting.executeScript(
      { target: { tabId }, files: ["ai-image-detector.js", "content.js"] },
      () => resolve(!chrome.runtime.lastError)
    );
  });
}

function sendToTab(tabId, message, attempt) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (!chrome.runtime.lastError) return resolve({ response });
      if (attempt > 0) {
        return resolve({ error: chrome.runtime.lastError.message || "no content script" });
      }
      injectContentScripts(tabId).then((ok) => {
        if (!ok) return resolve({ error: "This page cannot run the scanner." });
        setTimeout(() => sendToTab(tabId, message, attempt + 1).then(resolve), 200);
      });
    });
  });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "sendToContent") {
    const tabId = request.tabId;
    if (!tabId) {
      sendResponse({ status: "error", error: "No active tab." });
      return false;
    }
    sendToTab(tabId, request.message || {}, 0).then((result) => {
      if (result.error) {
        sendResponse({ status: "error", error: result.error });
        return;
      }
      sendResponse({ status: "success", data: result.response });
    });
    return true; // async response
  }

  if (request.action === "updateBadge") {
    const tabId = sender.tab ? sender.tab.id : request.tabId;
    if (tabId) {
      const count = request.count;
      const text = count > 0 ? count.toString() : "";
      
      chrome.action.setBadgeText({ tabId: tabId, text: text });
      
      // Select badge color based on count and risk
      let badgeColor = "#10B981"; // Green for clean
      if (count > 5) {
        badgeColor = "#EF4444"; // Red for high danger
      } else if (count > 0) {
        badgeColor = "#F59E0B"; // Amber for warning
      }
      
      chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: badgeColor });
    }
    sendResponse({ status: "success" });
  }
  
  else if (request.action === "saveScan") {
    chrome.storage.local.get(["scanHistory", "devStats"], (result) => {
      let history = result.scanHistory || [];
      
      // Prevent duplicates of the same URL by removing prior entries
      history = history.filter(item => item.url !== request.data.url);
      
      // Add new scan to start of history
      history.unshift({
        url: request.data.url,
        title: request.data.title,
        score: request.data.score,
        stats: request.data.stats,
        timestamp: Date.now()
      });
      
      // Limit history to last 50 items
      if (history.length > 50) {
        history = history.slice(0, 50);
      }
      
      // Cumulative dev counters (survive the 50-item history cap)
      const stats = request.data.stats || {};
      const prev = result.devStats || {};
      // A scan "found AI" when at least one item was flagged at 55+ (the
      // badge/flagging threshold) - text, image, or video.
      const foundAi = (stats.textCount || 0) + (stats.imageCount || 0) + (stats.videoCount || 0) > 0;
      const devStats = {
        totalScans: (prev.totalScans || 0) + 1,
        totalTextFlags: (prev.totalTextFlags || 0) + (stats.textCount || 0),
        totalImageFlags: (prev.totalImageFlags || 0) + (stats.imageCount || 0),
        totalVideoFlags: (prev.totalVideoFlags || 0) + (stats.videoCount || 0),
        scansWithAi: (prev.scansWithAi || 0) + (foundAi ? 1 : 0),
        totalScoreSum: (prev.totalScoreSum || 0) + (request.data.score || 0),
        lastScanAt: Date.now(),
        lastScanUrl: request.data.url || ""
      };
      
      chrome.storage.local.set({ scanHistory: history, devStats: devStats }, () => {
        sendResponse({ status: "success", history: history });
      });
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "checkBackend") {
    checkBackendHealth((response) => {
      sendResponse(response);
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "getDevStats") {
    chrome.storage.local.get(["devStats", "scanHistory", "settings", "extensionEnabled", "backendStatus", "deployedBackendStatus", "localBackendStatus"], (result) => {
      const devStats = result.devStats || {};
      const settings = result.settings || {};
      const activeBase = resolveBackendBaseUrl(settings);
      sendResponse({
        status: "success",
        data: {
          backend: result.backendStatus || null,
          deployedBackend: result.deployedBackendStatus || null,
          localBackend: result.localBackendStatus || null,
          extensionEnabled: result.extensionEnabled !== false,
          apiMode: settings.apiMode || "cloud",
          apiTarget: activeBase === LOCAL_API_URL ? "local" : "deployed",
          apiUrl: activeBase,
          localUrl: LOCAL_API_URL,
          deployedUrl: DEPLOYED_API_URL,
          sensitivity: settings.sensitivity ?? 50,
          stats: {
            totalScans: devStats.totalScans || 0,
            totalTextFlags: devStats.totalTextFlags || 0,
            totalImageFlags: devStats.totalImageFlags || 0,
            totalVideoFlags: devStats.totalVideoFlags || 0,
            scansWithAi: devStats.scansWithAi || 0,
            totalScoreSum: devStats.totalScoreSum || 0,
            lastScanAt: devStats.lastScanAt || null,
            lastScanUrl: devStats.lastScanUrl || "",
            recentScans: (result.scanHistory || []).length
          }
        }
      });
    });
    return true; // Keep message channel open for async response
  }
  
  // Bytes for the on-device detector when a page image taints the canvas
  // (cross-origin CDN without CORS). No backend call, so no scan is counted.
  else if (request.action === "fetchImageForLocalScan") {
    const localUrl = request.url;
    if (!localUrl || !/^https?:/i.test(localUrl)) {
      sendResponse({ status: "error", error: "unsupported URL" });
      return false;
    }
    relayImage(localUrl).then((relay) => {
      if (!relay || relay.dataUrl.length > 12 * 1024 * 1024) {
        sendResponse({ status: "error", error: "image bytes unavailable" });
        return;
      }
      sendResponse({ status: "success", dataUrl: relay.dataUrl, marker: relay.marker });
    });
    return true; // Keep the message channel open for the async response
  }

  else if (request.action === "fetchImageMetadata") {
    // The full forensic ensemble runs on the backend. The on-device detector
    // only adds two free, local signals (a watermark/marker hit and a pixel
    // score capped at SUSPICIOUS); it never replaces the backend verdict.
    const imgUrl = request.url;
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};

      if (settings.apiMode !== "cloud") {
        sendResponse({
          status: "backend_offline",
          found: false,
          connected: false,
          url: imgUrl,
          error: "Heuristics (Offline) mode does not scan images — switch to Cloud Detector mode in Settings."
        });
        return;
      }

      const base = resolveBackendBaseUrl(settings);

      // Guard: blob: URLs are session-local references the backend cannot
      // fetch, and anything that is not http(s)/data: would be rejected 400.
      if (imgUrl.startsWith("blob:") || (!imgUrl.startsWith("data:") && !imgUrl.startsWith("http://") && !imgUrl.startsWith("https://"))) {
        sendResponse({
          status: "error",
          found: false,
          url: imgUrl,
          error: "This image uses a blob:/unsupported URL the backend cannot fetch — open it in a tab and scan it from the Playground."
        });
        return;
      }

      // The request goes through the backend pool (round-robin + failover),
      // so a sleeping primary Space does not block the scan.
      const body = imgUrl.startsWith("data:")
        ? { image_base64: imgUrl }
        : { image_url: imgUrl };
      // Page-declared provenance context (alt text, caption, page title/URL,
      // surrounding post text) rides along; the backend's AI-metadata layer
      // scans it as provenance evidence. Sanitized to plain strings.
      const ctx = request.context && typeof request.context === "object" ? request.context : {};
      const pickStr = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
      if (pickStr(ctx.alt_text, 400)) body.alt_text = pickStr(ctx.alt_text, 400);
      if (pickStr(ctx.page_title, 200)) body.page_title = pickStr(ctx.page_title, 200);
      if (pickStr(ctx.page_url, 500)) body.page_url = pickStr(ctx.page_url, 500);
      if (pickStr(ctx.page_context, 1500)) body.page_context = pickStr(ctx.page_context, 1500);

      // Health gate: confirm at least one backend is live before scanning
      // (cached /health result when fresh, else probe each backend in turn).
      ensureAnyBackendConnected(settings, (health) => {
        if (!health.connected) {
          const signedOut = health.error === "sign-in required";
          sendResponse({
            status: "backend_offline",
            found: false,
            connected: false,
            url: imgUrl,
            error: signedOut
              ? "Sign in to RINSE to scan images."
              : `Not connected to the internet — no detection backend is reachable (${health.error || "no response"}). No local scanning is performed.`
          });
          return;
        }

        // Cloud scans go through the RINSE web app (metered, plan-checked);
        // the local developer server is called directly.
        const cloud = resolveBackendBaseUrl(settings) !== LOCAL_API_URL;
        const postPredict = async (payload) => {
          const data = cloud
            ? await postScanViaWeb(settings, "image", imageScanPayload(payload), 150000)
            : await postToBackend(settings, "/predict", payload, 150000);
          return verdictResponse(data, imgUrl);
        };

        (async () => {
          let lastErr = null;
          // Relay the bytes from the browser first when the page URL is a
          // normal http(s) image. Some CDNs (pbs.twimg.com and other social
          // media hosts) reject the backend's server-side download while the
          // browser already has the image. The backend still runs 100% of the
          // analysis; sending the bytes guarantees every visible image is
          // really scanned instead of failing quietly.
          // The same bytes are checked for AI watermark/C2PA markers first: a
          // marker hit is a finished verdict and costs no scan allowance.
          if (!imgUrl.startsWith("data:")) {
            const relay = await relayImage(imgUrl);
            if (relay && relay.marker && relay.marker.hit) {
              sendResponse(markerVerdictResponse(relay.marker, imgUrl));
              return;
            }
            if (relay) {
              try {
                sendResponse(await postPredict({ image_base64: relay.dataUrl, ...body }));
                return;
              } catch (err) {
                // An auth or quota refusal is final: do not retry it as a URL.
                if (!(err && (err.unauthorized || err.quota))) lastErr = err;
                else {
                  sendResponse({
                    status: err.unauthorized ? "backend_offline" : "error",
                    found: false,
                    connected: !err.unauthorized,
                    url: imgUrl,
                    error: err.message
                  });
                  return;
                }
              }
            }
          }
          try {
            sendResponse(await postPredict(body));
            return;
          } catch (err) {
            lastErr = err;
          }
          // NOTE: the byte-relay fallback below must keep the context fields -
          // it rebuilds the payload as { image_base64: dataUrl, ...body } so
          // alt/caption context survives the relay.
          const serverFetchFailed = lastErr &&
            /failed to load image|failed to download|http 40[134]|forbidden|connection|timed? ?out|timeout/i
              .test(lastErr.message || "");
          if (!imgUrl.startsWith("data:") && serverFetchFailed) {
            const relay = await relayImage(imgUrl);
            if (relay) {
              try {
                sendResponse(await postPredict({ image_base64: relay.dataUrl, ...body }));
                return;
              } catch (err2) {
                lastErr = err2;
              }
            }
          }
          sendResponse({
            status: "error",
            found: false,
            connected: true,
            url: imgUrl,
            error: lastErr && lastErr.message ? lastErr.message : "Image analysis request failed."
          });
        })();
      });
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "analyzeVideoFrames") {
    // Cloud-mode video analysis: send browser-extracted frames to the backend's
    // /predict/video/deep endpoint for the full spatio-temporal ensemble. The
    // frames are a contiguous native-rate capture and frameIntervalSeconds is
    // the real per-frame spacing - without it the backend disables the
    // temporal layers rather than voting on aliased data.
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};
      const frames = request.frames || [];
      if (settings.apiMode !== "cloud" || frames.length < 3) {
        sendResponse({ status: "success", found: false });
        return;
      }
      const payload = { frames_base64: frames };
      if (typeof request.frameIntervalSeconds === "number" &&
          isFinite(request.frameIntervalSeconds) && request.frameIntervalSeconds > 0 &&
          request.frameIntervalSeconds <= 0.5) {
        payload.frame_interval_seconds = request.frameIntervalSeconds;
      }
      // Stable identity so a repeat scan of the same video hits the scan cache
      // even though the captured frame bytes differ every time.
      if (typeof request.videoSource === "string" && request.videoSource) {
        payload.video_source = request.videoSource.slice(0, 800);
      }
      if (typeof request.videoDurationSeconds === "number" &&
          isFinite(request.videoDurationSeconds) && request.videoDurationSeconds > 0) {
        payload.video_duration_seconds = request.videoDurationSeconds;
      }
      const cloud = resolveBackendBaseUrl(settings) !== LOCAL_API_URL;
      const analysis = cloud
        ? postScanViaWeb(settings, "video", {
            framesBase64: frames,
            frameIntervalSeconds: payload.frame_interval_seconds,
            videoSource: payload.video_source,
            videoDurationSeconds: payload.video_duration_seconds
          }, 180000)
        : postToBackend(settings, "/predict/video/deep", payload, 180000);
      analysis
        .then((data) => {
          sendResponse(verdictResponse(data, request.url));
        })
        .catch((err) => {
          const detail = err && err.message ? err.message : "Video analysis failed.";
          console.warn("Cloud video analysis failed:", detail);
          sendResponse({ status: "success", found: false, error: detail });
        });
    });
    return true; // Keep message channel open for async response
  }

  else if (request.action === "analyzeVideoUrl") {
    // Cloud-mode fallback for videos whose frames cannot be extracted in the
    // browser (CORS-tainted cross-origin players). The backend fetches the
    // source itself and resolves platform pages via yt-dlp when installed.
    chrome.storage.local.get(["settings"], (result) => {
      const settings = result.settings || {};
      if (settings.apiMode !== "cloud" || !request.url) {
        sendResponse({ status: "success", found: false });
        return;
      }
      // Forward page context for AI-provenance metadata detection (caption,
      // page title, URL) - matches the image scan context behavior.
      const ctx = request.context && typeof request.context === "object" ? request.context : {};
      const pickStr = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
      const payload = { video_url: request.url };
      if (pickStr(ctx.source_caption, 2000)) payload.source_caption = pickStr(ctx.source_caption, 2000);
      if (pickStr(ctx.page_title, 200)) payload.page_title = pickStr(ctx.page_title, 200);
      if (pickStr(ctx.page_url, 500)) payload.page_url = pickStr(ctx.page_url, 500);
      if (pickStr(ctx.page_context, 1500)) payload.page_context = pickStr(ctx.page_context, 1500);
      const cloud = resolveBackendBaseUrl(settings) !== LOCAL_API_URL;
      const analysis = cloud
        ? postScanViaWeb(settings, "video", {
            videoUrl: request.url,
            sourceCaption: payload.source_caption,
            pageTitle: payload.page_title,
            pageUrl: payload.page_url,
            pageContext: payload.page_context
          }, 180000)
        : postToBackend(settings, "/predict/video/deep", payload, 180000);
      analysis
        .then((data) => {
          sendResponse(verdictResponse(data, request.url));
        })
        .catch((err) => {
          const detail = err && err.message ? err.message : "Server-side video fetch failed.";
          console.warn("Cloud video URL analysis failed:", detail);
          sendResponse({ status: "success", found: false, error: detail });
        });
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "getAuthState") {
    // A stored token means "connected": the web app checks it on every scan,
    // so a failed profile refresh (sleeping server, offline network) must not
    // switch the extension off. Only a 401 clears the token.
    chrome.storage.local.get(["extensionAuth", "settings", "scanQuota"], (result) => {
      const settings = result.settings || {};
      const auth = result.extensionAuth || {};
      const token = extensionToken(settings);
      if (sendResponse) {
        sendResponse({
          status: "success",
          data: {
            signedIn: Boolean(token),
            email: auth.email || "",
            name: auth.name || "",
            plan: auth.plan || "free",
            usage: auth.usage || null,
            quota: result.scanQuota || null,
            error: auth.error || null,
            checkedAt: auth.checkedAt || null
          }
        });
      }
      const stale = !auth.checkedAt || Date.now() - auth.checkedAt > 10 * 60_000;
      if (token && stale) {
        // Refresh the plan and usage in the background; the answer above does
        // not wait for the network.
        checkSubscriptionStatus();
      }
    });
    return true;
  }

  else if (request.action === "openConnectPage") {
    chrome.storage.local.get(["settings"], (result) => {
      const url = `${webAppBase(result.settings)}/extension/connect`;
      chrome.tabs.create({ url }, () => {
        if (sendResponse) sendResponse({ status: "success", url });
      });
    });
    return true;
  }

  else if (request.action === "extensionAuthToken") {
    const token = String(request.token || "").trim();
    if (!token) {
      if (sendResponse) sendResponse({ status: "error", error: "Empty token." });
      return true;
    }
    chrome.storage.local.get(["settings"], (result) => {
      const settings = { ...(result.settings || {}), authToken: token };
      chrome.storage.local.set({ settings }, () => {
        console.log("RINSE account connected.");
        checkSubscriptionStatus((res) => {
          if (sendResponse) sendResponse(res || { status: "success" });
        });
      });
    });
    return true;
  }

  else if (request.action === "disconnectAccount") {
    clearExtensionAuth((res) => {
      if (sendResponse) sendResponse({ status: "success", auth: res && res.auth });
    });
    return true;
  }

  else if (request.action === "syncSubscription") {
    checkSubscriptionStatus((response) => {
      sendResponse(response);
    });
    return true; // Keep message channel open for async response
  }
  
  else if (request.action === "getSubscriptionState") {
    chrome.storage.local.get(["subscriptionState"], (result) => {
      sendResponse({
        status: "success",
        data: result.subscriptionState || {
          isPaying: false,
          plan: "free",
          status: "inactive",
          expiresAt: null,
          licenseKey: null,
          lastChecked: null
        }
      });
    });
    return true;
  }
  
  return true; // Keep channel open
});
