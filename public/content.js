// RINSE - Content Script for Webpage DOM Injection

// Global state for scanning
let scanResults = {
  text: [],
  images: [],
  videos: [],
  score: 100,
  scannedAt: null,
  vibecoded: {
    isVibecoded: false,
    reasons: [],
    hasPurpleGradient: false,
    hasBubbleHeader: false
  }
};

let scanInProgress = false;
let sideDrawerElement = null;
let laserScannerElement = null;
let floatingTooltipElement = null;

// Sensitivity from settings (10-90), used to tune the text flagging threshold
let scanSensitivity = 50;

// Extension enabled state — when false, scanning and badges are suppressed
let extensionEnabled = true;

// Keep extensionEnabled in sync with chrome.storage.local so that
// toggling from the popup works even if the sendMessage delivery fails.
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.extensionEnabled) {
      extensionEnabled = changes.extensionEnabled.newValue !== false;
    }
  });
} catch (e) {
  // Not in an extension context
}

// ── Account state ──────────────────────────────────────────────────────
// The extension only scans while a RINSE account is connected. The background
// service worker holds the token and this flag mirrors it.
let authState = { signedIn: false, checkedAt: 0, email: "", plan: "free" };

const requestAuthState = () => new Promise((resolve) => {
  try {
    chrome.runtime.sendMessage({ action: "getAuthState" }, (res) => {
      const data = res && (res.data || res.auth);
      if (chrome.runtime.lastError || !data) {
        resolve(authState);
        return;
      }
      authState = { ...data, checkedAt: Date.now() };
      resolve(authState);
    });
  } catch (e) {
    resolve(authState);
  }
});

const getAuthState = async () => {
  if (authState.checkedAt && Date.now() - authState.checkedAt < 30000) return authState;
  return requestAuthState();
};

// Only a signed-in account on a paid plan may use scanning features.
const isAccountPaying = (auth) => {
  if (!auth || !auth.signedIn) return false;
  const plan = String(auth.plan || "free").trim().toLowerCase();
  return Boolean(auth.isPaying === true || (plan && plan !== "free"));
};

// ── Real RINSE website session bridge ──────────────────────────────────
// The extension sends the user to the real site to sign in. On that site the
// content script can call the website's own same-origin account and scan
// routes with the normal sign-in cookie. No extra website page is needed.
const isRinseAppHost = () => {
  try {
    const host = window.location.hostname.toLowerCase();
    if (host === "app.getrinse.tech") return true;
    return (host === "localhost" || host === "127.0.0.1") && window.location.port === "3000";
  } catch (e) {
    return false;
  }
};

let webAccountCache = { signedIn: false, email: "", name: "", plan: "free", isPaying: false, usage: null, checkedAt: 0 };
let webSessionBusy = false;

const fetchWebAccount = async () => {
  try {
    const sessionRes = await fetch("/api/auth/session", { credentials: "include", cache: "no-store" });
    if (!sessionRes.ok) return { signedIn: false };
    const session = await sessionRes.json().catch(() => null);
    const user = session && session.user;
    if (!user) return { signedIn: false };
    let plan = "free";
    let isPaying = false;
    let usage = null;
    try {
      const meRes = await fetch("/api/v1/me", { credentials: "include", cache: "no-store" });
      if (meRes.ok) {
        const me = await meRes.json().catch(() => null);
        if (me) {
          plan = String(me.plan || (me.user && me.user.plan) || "free").toLowerCase();
          isPaying = Boolean(me.is_paying === true || me.isPaying === true || (plan && plan !== "free"));
        }
      }
    } catch (e) { /* plan check failed; keep free */ }
    try {
      const usageRes = await fetch("/api/v1/usage", { credentials: "include", cache: "no-store" });
      if (usageRes.ok) usage = await usageRes.json().catch(() => null);
    } catch (e) { /* usage is optional */ }
    return {
      signedIn: true,
      email: user.email || "",
      name: user.name || "",
      plan,
      isPaying,
      usage
    };
  } catch (e) {
    return { signedIn: false };
  }
};

const sendWebAccount = (account) => {
  try {
    chrome.runtime.sendMessage({
      action: "webSessionUpdate",
      signedIn: Boolean(account && account.signedIn),
      email: (account && account.email) || "",
      name: (account && account.name) || "",
      plan: (account && account.plan) || "free",
      isPaying: Boolean(account && account.isPaying),
      usage: (account && account.usage) || null
    }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* extension context gone */ }
};

const syncWebSession = async (force) => {
  if (!isRinseAppHost() || webSessionBusy) return;
  const now = Date.now();
  if (!force && webAccountCache.checkedAt && now - webAccountCache.checkedAt < 2000) return;
  webSessionBusy = true;
  try {
    const sessionRes = await fetch("/api/auth/session", { credentials: "include", cache: "no-store" });
    const session = sessionRes.ok ? await sessionRes.json().catch(() => null) : null;
    const user = session && session.user;
    if (!user) {
      if (webAccountCache.signedIn) {
        webAccountCache = { signedIn: false, email: "", name: "", plan: "free", isPaying: false, usage: null, checkedAt: now };
        sendWebAccount(webAccountCache);
      } else {
        webAccountCache.checkedAt = now;
      }
      return;
    }
    // The signed-in user is already known and checked within 15s: skip the
    // account route to avoid needless database reads.
    if (!force && webAccountCache.signedIn && now - webAccountCache.checkedAt < 15000) return;
    const account = await fetchWebAccount();
    webAccountCache = { ...account, checkedAt: Date.now() };
    sendWebAccount(webAccountCache);
  } catch (e) {
    webAccountCache.checkedAt = now;
  } finally {
    webSessionBusy = false;
  }
};

const startWebSessionBridge = () => {
  if (!isRinseAppHost()) return;
  syncWebSession(true);
  setInterval(() => syncWebSession(false), 2500);
};

// The web app's /extension/connect page posts the signed-in token here. Only
// the page's own window may send it; the token is verified by the web app, so
// a forged message can only produce an invalid token.
window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (!data || data.source !== "rinse-web" || data.type !== "RINSE_EXTENSION_TOKEN") return;
  if (typeof data.token !== "string" || !data.token) return;
  try {
    chrome.runtime.sendMessage({
      action: "extensionAuthToken",
      token: data.token,
      user: data.user || null,
      plan: data.plan || null
    }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res && (res.status === "success" || res.status === "unauthorized")) {
        requestAuthState().then((auth) => {
          if (auth.signedIn) {
            scanResults.scannedAt = null;
            performPageScan();
          }
        });
      }
    });
  } catch (e) {
    // Extension context gone
  }
});

// Hover-Hotkey variables
let hoveredElement = null;
let mouseX = 0;
let mouseY = 0;
let lastClientX = 0;
let lastClientY = 0;

// ── Skipped-host rule ──────────────────────────────────────────────────
// RINSE must never scan the RINSE website itself (getrinse.tech). The site
// legitimately contains self-referential "AI 87%"-style demo copy, pricing
// language and how-it-works bullets that every heuristic here is built to
// flag, so running the scanner on it produces guaranteed false positives.
const SKIPPED_HOSTS = [
  "getrinse.tech",
  "www.getrinse.tech"
];

const isSkippedHost = () => {
  try {
    const host = new URL(window.location.href).hostname.toLowerCase();
    // Exact match on the marketing domains...
    if (SKIPPED_HOSTS.includes(host)) return true;
    // ...and any subdomain of the production domain (app.getrinse.tech, etc.)
    if (host.endsWith(".getrinse.tech")) return true;

    // Local/dev deployments of the marketing site (localhost:3000 etc.):
    // only skip when the page actually looks like the RINSE site, so ordinary
    // localhost development is still scanned normally.
    if (host === "localhost" || host === "127.0.0.1") {
      const title = (document.title || "").toLowerCase();
      const h1 = document.querySelector("h1");
      const h1Text = h1 ? h1.textContent.toLowerCase() : "";
      return title.includes("rinse") || h1Text.includes("rinse");
    }

    return false;
  } catch (e) {
    return false;
  }
};

// Standard "we deliberately did not scan this page" result. Shaped exactly
// like a real result (per-type arrays + integrity score) so the popup, badge
// and history code can consume it without special cases. `skipped: true`
// marks it as a deliberate skip; `scannedAt: null` keeps it out of the
// "had results" code paths.
const skippedPageResult = () => ({
  text: [],
  images: [],
  videos: [],
  score: 100,
  scannedAt: null,
  skipped: true,
  skipReason: "RINSE does not scan its own website (getrinse.tech).",
  vibecoded: {
    isVibecoded: false,
    reasons: [],
    hasPurpleGradient: false,
    hasBubbleHeader: false
  }
});

// Dynamic style sheet injection
const injectStyles = () => {
  if (document.getElementById("aegis-styles")) return;

  const style = document.createElement("style");
  style.id = "aegis-styles";
  style.textContent = `
    /* RINSE Badge Styling */
    .aegis-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6px;
      margin: 0 4px;
      border-radius: 4px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      cursor: pointer;
      user-select: none;
      vertical-align: middle;
      transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
      border: 1px solid transparent;
      z-index: 9999;
    }
    
    .aegis-badge-ai {
      background: rgba(220, 38, 38, 0.15) !important;
      color: #F87171 !important;
      border-color: rgba(220, 38, 38, 0.4) !important;
      box-shadow: 0 0 8px rgba(220, 38, 38, 0.2);
    }
    
    .aegis-badge-ai:hover {
      background: rgba(220, 38, 38, 0.3) !important;
      box-shadow: 0 0 12px rgba(220, 38, 38, 0.4);
      transform: scale(1.05);
    }
    
    .aegis-badge-suspected {
      background: rgba(245, 158, 11, 0.15) !important;
      color: #FBBF24 !important;
      border-color: rgba(245, 158, 11, 0.4) !important;
      box-shadow: 0 0 8px rgba(245, 158, 11, 0.2);
    }
    
    .aegis-badge-suspected:hover {
      background: rgba(245, 158, 11, 0.3) !important;
      box-shadow: 0 0 12px rgba(245, 158, 11, 0.4);
      transform: scale(1.05);
    }

    /* Highlighted Elements */
    .aegis-highlight-ai {
      position: relative;
      background-color: rgba(220, 38, 38, 0.05) !important;
      border-left: 3px solid #EF4444 !important;
      padding-left: 6px !important;
    }

    .aegis-highlight-suspected {
      position: relative;
      background-color: rgba(245, 158, 11, 0.05) !important;
      border-left: 3px solid #F59E0B !important;
      padding-left: 6px !important;
    }

    .aegis-image-highlight-ai {
      outline: 4px solid #EF4444 !important;
      outline-offset: -4px !important;
      box-shadow: 0 0 12px rgba(220, 38, 38, 0.4) !important;
    }

    .aegis-image-highlight-suspected {
      outline: 4px solid #F59E0B !important;
      outline-offset: -4px !important;
      box-shadow: 0 0 12px rgba(245, 158, 11, 0.4) !important;
    }

    body.aegis-hide-ai-active .aegis-highlight-ai,
    body.aegis-hide-ai-active .aegis-highlight-suspected,
    body.aegis-hide-ai-active .aegis-badge,
    body.aegis-hide-ai-active .aegis-image-overlay-text {
      display: none !important;
    }

    body.aegis-hide-ai-active .aegis-image-highlight-ai,
    body.aegis-hide-ai-active .aegis-image-highlight-suspected {
      display: none !important;
    }

    /* Hide the whole media tile (the <figure>/<a>/<picture> that wraps the
       image). Hiding only the <img> leaves an empty box on grid pages like
       Google Images and social feeds. */
    body.aegis-hide-ai-active .aegis-ai-media-box,
    body.aegis-hide-ai-active .aegis-ai-media-box img {
      display: none !important;
    }

    body.aegis-hide-ai-active .aegis-ai-media-box .aegis-badge,
    body.aegis-hide-ai-active .aegis-ai-media-box .aegis-image-overlay-text {
      display: none !important;
    }

    body.aegis-hide-ai-active .aegis-media-overlay-badge {
      display: none !important;
    }

    /* The red square that covers an AI image. Its text comes from CSS, so it
       never enters the page text (captions, alt text, post context). */
    .aegis-ai-overlay {
      position: absolute !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      box-sizing: border-box !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 3px solid #EF4444 !important;
      background: rgba(220, 38, 38, 0.35) !important;
      pointer-events: none !important;
      z-index: 9998 !important;
    }

    .aegis-ai-overlay::after {
      content: "AI";
      display: block;
      padding: 5px 12px;
      border-radius: 8px;
      background: rgba(220, 38, 38, 0.92);
      color: #FFFFFF;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: var(--rinse-overlay-font, 22px);
      font-weight: 800;
      letter-spacing: 0.08em;
      line-height: 1;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
    }

    .aegis-ai-overlay-suspected {
      border-color: #F59E0B !important;
      background: rgba(245, 158, 11, 0.3) !important;
    }

    .aegis-ai-overlay-suspected::after {
      content: "AI?";
      background: rgba(217, 119, 6, 0.95);
    }

    body.aegis-hide-ai-active .aegis-ai-overlay {
      display: none !important;
    }

    /* A named AI image generator (Nano Banana, Midjourney, FLUX, ...) is
       marked, not hidden: nothing is removed from the page while "Hide AI
       Content" is off. The class sits on the <img> and on its tile, and only
       the hide switch removes them. */
    body.aegis-hide-ai-active .aegis-provider-blocked,
    body.aegis-hide-ai-active .aegis-provider-blocked img,
    body.aegis-hide-ai-active .aegis-provider-blocked video {
      display: none !important;
    }

    .aegis-hover-focus {
      outline: 2px dashed #06B6D4 !important;
      outline-offset: 2px !important;
      box-shadow: 0 0 15px rgba(6, 182, 212, 0.3) !important;
      transition: all 0.2s ease;
    }

    /* The small AI label that sits on the image. It is NOT part of the
       optional overlay banner, so the "image overlays" setting never hides
       it - before this class existed, every image label was invisible while
       overlays were off (the default). */
    .aegis-media-badge {
      position: absolute;
      top: 8px;
      left: 8px;
      z-index: 10000;
      display: inline-flex;
      align-items: center;
    }

    .aegis-media-overlay-badge {
      position: absolute;
      top: 8px;
      left: 8px;
      z-index: 10000;
    }
    
    /* HUD Control Panel */
    .aegis-hud {
      position: fixed;
      bottom: 24px;
      right: 24px;
      width: 60px;
      height: 60px;
      border-radius: 50%;
      background: rgba(15, 23, 42, 0.85);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.1);
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.1);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 999999;
      transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
    }
    
    .aegis-hud:hover {
      transform: scale(1.08) rotate(90deg);
      border-color: rgba(6, 182, 212, 0.4);
      box-shadow: 0 0 20px rgba(6, 182, 212, 0.3), 0 8px 32px rgba(0, 0, 0, 0.4);
    }

    .aegis-hud svg {
      width: 24px;
      height: 24px;
      stroke: #06B6D4;
      stroke-width: 2;
      fill: none;
      transition: all 0.3s;
    }

    /* Laser Scanner Overlay */
    .aegis-laser-scanner {
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 4px;
      background: linear-gradient(90deg, rgba(6, 182, 212, 0) 0%, rgba(6, 182, 212, 1) 50%, rgba(6, 182, 212, 0) 100%);
      box-shadow: 0 0 15px rgba(6, 182, 212, 0.8), 0 0 30px rgba(6, 182, 212, 0.5);
      z-index: 999998;
      pointer-events: none;
      animation: aegis-laser-scan 3s ease-in-out infinite;
      display: none;
    }

    @keyframes aegis-laser-scan {
      0% { top: 0%; opacity: 0; }
      5% { opacity: 1; }
      95% { opacity: 1; }
      100% { top: 100%; opacity: 0; }
    }

    /* Floating Diagnostic Drawer */
    .aegis-drawer {
      position: fixed;
      top: 0;
      right: -420px;
      width: 380px;
      height: 100%;
      background: #0F172A !important;
      opacity: 1 !important;
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      border-left: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: -10px 0 40px rgba(0, 0, 0, 0.55);
      z-index: 9999999;
      transition: right 0.4s cubic-bezier(0.16, 1, 0.3, 1);
      color: #E2E8F0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      padding: 24px;
      box-sizing: border-box;
    }

    .aegis-drawer.open {
      right: 0;
    }

    .aegis-drawer-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
      padding-bottom: 16px;
      margin-bottom: 20px;
    }

    .aegis-drawer-title {
      font-size: 18px;
      font-weight: 700;
      color: #F8FAFC;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .aegis-drawer-close {
      background: none;
      border: none;
      color: #94A3B8;
      cursor: pointer;
      font-size: 20px;
      padding: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 4px;
      transition: background 0.2s;
    }

    .aegis-drawer-close:hover {
      background: rgba(255, 255, 255, 0.05);
      color: #F8FAFC;
    }

    .aegis-drawer-content {
      flex: 1;
      overflow-y: auto;
    }

    .aegis-card {
      background: #1E293B !important;
      border: 1px solid rgba(148, 163, 184, 0.22) !important;
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
    }

    .aegis-risk-meter {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 20px;
    }

    .aegis-risk-bar-container {
      width: 100%;
      height: 8px;
      background: rgba(255, 255, 255, 0.1);
      border-radius: 4px;
      overflow: hidden;
    }

    .aegis-risk-bar {
      height: 100%;
      border-radius: 4px;
      transition: width 0.8s ease-in-out;
    }

    .aegis-risk-red {
      background: linear-gradient(90deg, #EF4444, #DC2626);
      box-shadow: 0 0 8px rgba(239, 68, 68, 0.5);
    }
    
    .aegis-risk-yellow {
      background: linear-gradient(90deg, #F59E0B, #EAB308);
      box-shadow: 0 0 8px rgba(245, 158, 11, 0.5);
    }

    .aegis-metric-row {
      display: flex;
      justify-content: space-between;
      margin-bottom: 8px;
      font-size: 13px;
    }

    .aegis-metric-label {
      color: #94A3B8;
    }

    .aegis-metric-value {
      font-weight: 600;
      color: #F8FAFC;
    }

    .aegis-snippet {
      font-size: 13px;
      line-height: 1.5;
      color: #CBD5E1;
      background: #0B1220 !important;
      padding: 10px;
      border-radius: 6px;
      border-left: 2px solid rgba(255,255,255,0.2);
      margin-top: 10px;
      word-break: break-word;
    }
    
    .aegis-log-title {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #64748B;
      margin-bottom: 8px;
      font-weight: 700;
    }

    /* Floating Cursor Tooltip Bubble — SOLID background so the verdict is
       always legible, even over dark backgrounds, images or busy gradients
       (backdrop-filter blur alone disappears on dark pages). */
    .aegis-floating-tooltip {
      position: absolute;
      width: 280px;
      background: #1E293B !important;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 12px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6) !important;
      color: #E2E8F0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 12px;
      z-index: 2147483647;
      pointer-events: auto;
      opacity: 0;
      transform: scale(0.95) translateY(5px);
      transition: opacity 0.2s ease, transform 0.2s ease;
    }

    .aegis-floating-tooltip.show {
      opacity: 1;
      transform: scale(1) translateY(0);
    }

    .aegis-tooltip-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid rgba(255,255,255,0.08);
    }

    /* Topbar notification warning for vibecoded websites */
    .aegis-vibecoded-topbar {
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      background: #ffffff !important;
      border-bottom: 2px solid #cbd5e1 !important;
      box-shadow: 0 4px 15px rgba(0, 0, 0, 0.05) !important;
      z-index: 999999999 !important;
      color: #0f172a !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif !important;
      font-size: 13px !important;
      font-weight: 600 !important;
      padding: 12px 24px !important;
      box-sizing: border-box !important;
      display: flex !important;
      justify-content: space-between !important;
      align-items: center !important;
      gap: 16px !important;
      backdrop-filter: blur(10px) !important;
      -webkit-backdrop-filter: blur(10px) !important;
      transition: transform 0.4s cubic-bezier(0.16, 1, 0.3, 1) !important;
      transform: translateY(-100%);
    }
    
    .aegis-vibecoded-topbar.show {
      transform: translateY(0) !important;
    }
    
    .aegis-vibecoded-close {
      background: #f1f5f9 !important;
      border: 1px solid #cbd5e1 !important;
      color: #0f172a !important;
      cursor: pointer !important;
      font-size: 11px !important;
      font-weight: 700 !important;
      padding: 6px 12px !important;
      border-radius: 6px !important;
      transition: background 0.2s !important;
      flex-shrink: 0 !important;
    }
    
    .aegis-vibecoded-close:hover {
      background: #e2e8f0 !important;
    }
  `;
  document.head.appendChild(style);
};

// ──────────────────────────────────────────────────────────────────────────────
// Video URL Detection (mirrors the backend detectAIVideo logic)
// ──────────────────────────────────────────────────────────────────────────────

/** Parse video URL and extract platform/source info */
const parseVideoUrl = (url) => {
  if (!url) return { source: "unknown", id: null, url };

  // YouTube patterns
  const ytMatch = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/v\/)([a-zA-Z0-9_-]{11})/);
  if (ytMatch) return { source: "youtube", id: ytMatch[1], url };

  // Bare YouTube ID
  const bareId = url.match(/^([a-zA-Z0-9_-]{11})$/);
  if (bareId) return { source: "youtube", id: bareId[1], url };

  // Instagram patterns
  const igMatch = url.match(/instagram\.com\/reel\/([a-zA-Z0-9_-]+)/);
  if (igMatch) return { source: "instagram", id: igMatch[1], url };

  const igPostMatch = url.match(/instagram\.com\/p\/([a-zA-Z0-9_-]+)/);
  if (igPostMatch) return { source: "instagram", id: igPostMatch[1], url };

  const igTvMatch = url.match(/instagram\.com\/tv\/([a-zA-Z0-9_-]+)/);
  if (igTvMatch) return { source: "instagram", id: igTvMatch[1], url };

  // TikTok patterns
  const tikMatch = url.match(/tiktok\.com\/.*\/video\/(\d+)/);
  if (tikMatch) return { source: "tiktok", id: tikMatch[1], url };

  const tikShortMatch = url.match(/tiktok\.com\/@[^\/]+\/video\/(\d+)/);
  if (tikShortMatch) return { source: "tiktok", id: tikShortMatch[1], url };

  // Vimeo
  const vmMatch = url.match(/vimeo\.com\/(\d+)/);
  if (vmMatch) return { source: "vimeo", id: vmMatch[1], url };

  return { source: "unknown", id: null, url };
};

/** Check if video URL contains AI video platform indicators */
const checkAiVideoHosts = (url) => {
  const flags = [];
  let score = 0;
  const lower = url.toLowerCase();

  const aiVideoHosts = [
    { host: "sora", label: "OpenAI Sora" },
    { host: "openai-sora", label: "OpenAI Sora" },
    { host: "runwayml", label: "Runway ML" },
    { host: "runway", label: "Runway" },
    { host: "gen-2", label: "Runway Gen-2" },
    { host: "pika-ai", label: "Pika Labs" },
    { host: "pika", label: "Pika" },
    { host: "pikart", label: "Pika RT" },
    { host: "lumaai", label: "Luma Dream Machine" },
    { host: "lumalabs", label: "Luma Labs" },
    { host: "luma", label: "Luma AI" },
    { host: "dream-machine", label: "Dream Machine" },
    { host: "kaiber", label: "Kaiber" },
    { host: "deforum", label: "Deforum (Stable Diffusion)" },
    { host: "stable-video-diffusion", label: "Stable Video Diffusion" },
    { host: "zeroscope", label: "ZeroScope" },
    { host: "moondream", label: "MoonDream" },
    { host: "klingai", label: "Kling AI" },
    { host: "kling", label: "Kling" },
    { host: "hailuo", label: "Hailuo AI" },
    { host: "minimax", label: "MiniMax" },
    { host: "higgsfield", label: "Higgsfield" },
    { host: "genjutsu", label: "Higgsfield Genjutsu" },
    { host: "veo", label: "Google Veo" },
  ];

  for (const { host, label } of aiVideoHosts) {
    if (lower.includes(host)) {
      score = Math.max(score, 85);
      flags.push(`AI video platform: ${label}`);
    }
  }

  // Known AI video generation terms in URL
  const aiVideoTerms = [
    { pattern: /gen(-|_)?video/i, label: "generative video" },
    { pattern: /ai(-|_)?generated/i, label: "AI-generated marker" },
    { pattern: /synthetic(-|_)?media/i, label: "synthetic media" },
    { pattern: /deep(-|_)?fake/i, label: "deepfake indicator" },
    { pattern: /stable(-|_)?diff/i, label: "Stable Diffusion" },
    { pattern: /midjourney/i, label: "Midjourney" },
    { pattern: /dall(-|_)?e/i, label: "DALL-E" },
    { pattern: /\bgenAIC|\bai-video|\bcontent-ai/i, label: "domain suggests AI content" },
  ];

  for (const { pattern, label } of aiVideoTerms) {
    if (pattern.test(lower)) {
      score = Math.max(score, 70);
      flags.push(`URL contains: ${label}`);
    }
  }

  return { score, flags };
};

/** Get YouTube thumbnail URL from video ID */
const getYouTubeThumbnail = (videoId, quality = "default") => {
  const qualityMap = { default: "default.jpg", medium: "mqdefault.jpg", high: "hqdefault.jpg" };
  return `https://img.youtube.com/vi/${videoId}/${qualityMap[quality]}`;
};

const YOUTUBE_HOST_RE = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;

/** Read an 11-character YouTube video ID from a URL. */
const getYouTubeIdFromUrl = (url) => {
  if (!url || typeof url !== "string") return "";
  const match = url.match(/(?:youtube\.com\/(?:watch\?[^#]*\bv=|shorts\/|embed\/|live\/|v\/)|youtube-nocookie\.com\/embed\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
  return match ? match[1] : "";
};

/** Return the YouTube thumbnail scan target for an element, or null. */
const getYouTubeThumbnailTarget = (element) => {
  if (!element || element.nodeType !== 1) return null;
  // Embedded YouTube players on any site.
  const frame = element.tagName === "IFRAME" ? element : (element.closest && element.closest("iframe"));
  if (frame) {
    const id = getYouTubeIdFromUrl(frame.src || frame.getAttribute("src") || "");
    if (id) return { id, thumbnailUrl: getYouTubeThumbnail(id, "high") };
  }
  // A YouTube page player. YouTube blocks downloads, so scan the thumbnail.
  if (!YOUTUBE_HOST_RE.test(location.hostname || "")) return null;
  const inPlayer = element.tagName === "VIDEO" ||
    (element.closest && element.closest("ytd-player, #movie_player, #shorts-player, .html5-video-player, ytd-shorts"));
  if (!inPlayer) return null;
  let id = getYouTubeIdFromUrl(location.href);
  if (!id) {
    try { id = new URL(location.href).searchParams.get("v") || ""; } catch (e) { id = ""; }
  }
  if (!id || !/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
  return { id, thumbnailUrl: getYouTubeThumbnail(id, "high") };
};

/** Detect AI-generated videos by URL analysis */
const detectAIVideo = (url) => {
  const flags = [];
  let score = 0;

  const parsed = parseVideoUrl(url);
  const urlLower = url.toLowerCase();

  // 1. Check AI video hosts/terms
  const aiHostCheck = checkAiVideoHosts(url);
  score += aiHostCheck.score;
  flags.push(...aiHostCheck.flags);

  // 2. Platform-specific analysis
  if (parsed.source === "youtube" && parsed.id) {
    flags.push("YouTube video detected");
    flags.push(`Video ID: ${parsed.id}`);
    flags.push(`Thumbnail: ${getYouTubeThumbnail(parsed.id)}`);
    score = Math.max(score, 10); // YouTube is neutral
  } else if (parsed.source === "instagram" && parsed.id) {
    flags.push("Instagram video/reel detected");
    flags.push(`Media ID: ${parsed.id}`);
    score = Math.max(score, 15); // Instagram is slightly suspicious (lots of AI content)
  } else if (parsed.source === "vimeo" && parsed.id) {
    flags.push("Vimeo video detected");
    score = Math.max(score, 10);
  } else if (parsed.source === "unknown") {
    flags.push("Unrecognized video URL format");
    score = Math.max(score, 25); // Unknown sources are suspicious

    // Check if it might be a direct video file
    if (/\\\.(mp4|webm|ogg|mov|avi|mkv)/i.test(url)) {
      flags.push("Direct video file URL");
      flags.push("Cannot verify source authenticity");
      score = Math.max(score, 30);
    }
  }

  // 3. Check for short URL services that hide the real source
  const shorteners = ["bit.ly", "tinyurl", "t.co", "buff.ly", "ow.ly", "qr.io", "rb.gy", "shorturl.at"];
  if (shorteners.some((s) => urlLower.includes(s))) {
    flags.push("URL uses shortener service — actual source hidden");
    score += 20;
  }

  // 4. TikTok detection (often has AI-generated content)
  if (parsed.source === "tiktok" || /tiktok\.com/i.test(url)) {
    flags.push("TikTok video detected");
    flags.push("TikTok has high volume of AI-generated content");
    score = Math.max(score, 25);
    if (parsed.id) {
      flags.push(`Video ID: ${parsed.id}`);
    }
  }

  const tier =
    score >= 80 ? "AI_DEFINITE" :
    score >= 55 ? "AI_LIKELY" :
    score >= 30 ? "SUSPICIOUS" : "AUTHENTIC";

  return {
    score: Math.min(99, score),
    tier,
    flags: flags.length > 0 ? flags : ["No AI indicators found in video URL"]
  };
};

// Check if a URL points to an AI generative domain/tool
const isAIGenerativeUrl = (urlStr) => {
  if (!urlStr) return false;
  const lowerUrl = urlStr.toLowerCase();

  // Specific domains/keywords
  const aiKeywords = ["chatgpt", "claude", "deepseek", "gemini", "openai", "midjourney", "suno", "elevenlabs", "copilot", "perplexity", "v0.dev"];
  for (const kw of aiKeywords) {
    if (lowerUrl.includes(kw)) {
      return true;
    }
  }

  // General "anything with AI" in domain
  try {
    const urlObj = new URL(urlStr);
    const host = urlObj.hostname;
    if (host.endsWith(".ai") ||
      host.includes("ai.") ||
      host.includes(".ai-") ||
      host.startsWith("ai-") ||
      host.includes("-ai-") ||
      host.endsWith("-ai") ||
      /\bai\b/.test(host)) {
      return true;
    }
  } catch (e) {
    if (lowerUrl.includes(".ai") || lowerUrl.includes("/ai/")) {
      return true;
    }
  }

  return false;
};

// Check if a string contains typical AI buzzwords, emojis, lists, or hyphen compounds
const analyzeTextHeuristics = (text) => {
  const cleanText = text.trim();
  if (cleanText.length < 15) return null; // Very short text — need at least a sentence

  let score = 0;
  const reasons = [];

  // ── SHORT-TEXT AI DETECTION ──────────────────────────────────────────
  // Patterns that identify AI-generated text even in very short snippets
  // (15-200 chars) where narrative classifiers can't operate.
  if (cleanText.length < 200) {
    // A1. Overly polished greeting + formal structure in short text
    //     Real short messages are casual; AI short messages are formal.
    const shortFormalGreeting = /^(Dear|Hello|Hi there|Greetings|Good (morning|afternoon|evening)),?\s/i.test(cleanText);
    const shortFormalClosing = /(Best regards|Sincerely|Kind regards|Thank you|Cheers),?\s*$/i.test(cleanText);
    if (shortFormalGreeting && shortFormalClosing && cleanText.length < 300) {
      score += 30;
      reasons.push("Short-Text AI: Formal greeting + formal closing in short text — AI mimics email structure even in brief messages");
    }

    // A2. Perfect grammar + no contractions in casual context
    const hasNoContractions = !/\b(can't|won't|don't|isn't|aren't|wasn't|weren't|hasn't|haven't|hadn't|couldn't|wouldn't|shouldn't|I'm|I've|I'd|I'll|we're|we've|we'd|we'll|they're|they've|they'd|they'll|that's|there's|here's|let's|what's|who's|how's)\b/i.test(cleanText);
    const hasFullFormNegations = /\b(do not|does not|did not|cannot|could not|would not|should not|will not|have not|has not|had not|is not|are not|was not|were not)\b/i.test(cleanText);
    const wordCount = cleanText.split(/\s+/).length;
    if (hasNoContractions && hasFullFormNegations && wordCount >= 5 && wordCount <= 50) {
      score += 25;
      reasons.push("Short-Text AI: Full-form negations without contractions in short text — AI over-formalizes brief messages");
    }

    // A3. Buzzword density in short text
    const shortBuzzwords = /\b(leverage|synerg(y|ize)|streamline|optimize|enhance|revolutionize|transform|innovate|empower|unleash|unlock|elevate|accelerate|holistic|paradigm|ecosystem|seamless|cutting.edge|game.changing|best.in.class|world.class|industry.leading)\b/gi;
    const buzzMatches = cleanText.match(shortBuzzwords) || [];
    if (buzzMatches.length >= 2 && wordCount <= 50) {
      score += 25;
      reasons.push(`Short-Text AI: ${buzzMatches.length} corporate buzzwords in ${wordCount} words — AI loads short text with marketing jargon`);
    }

    // A4. Sentence-level uniformity in short text
    const shortSentences = cleanText.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 0);
    if (shortSentences.length >= 2 && shortSentences.length <= 6) {
      const sLens = shortSentences.map(s => s.split(/\s+/).length);
      const avg = sLens.reduce((a, b) => a + b, 0) / sLens.length;
      const maxDev = Math.max(...sLens.map(l => Math.abs(l - avg)));
      if (maxDev < avg * 0.2 && avg >= 5) {
        score += 20;
        reasons.push("Short-Text AI: Uniform sentence lengths in short text — humans vary more even in brief messages");
      }
    }

    // A5. No typos, no informal markers
    const hasInformalMarkers = /\b(lol|omg|btw|tbh|imo|imo|ngl|smh|fwiw|fyi|idk|brb|ttyl|gotta|wanna|gonna|kinda|sorta|dunno|y'all|ain't)\b/i.test(cleanText);
    const hasTypo = /\b(teh|hte|adn|nad|fo|ot|taht|thn|bcuase|beacuse|alot|definately|occured|recieve|seperate|accomodate)\b/i.test(cleanText);
    if (!hasInformalMarkers && !hasTypo && wordCount >= 8 && wordCount <= 40 && !cleanText.includes('\n')) {
      score += 15;
      reasons.push("Short-Text AI: Perfect grammar with no informal markers in short text — suspiciously polished");
    }

    // A6. Formulaic short AI patterns
    const formulaicShort = [
      { pattern: /\bI'd be happy to\b/i, label: "Formulaic AI offer: 'I'd be happy to'" },
      { pattern: /\bHere'?s? (a |an |the )?(summary|overview|breakdown|list)\b/i, label: "Formulaic AI structure: 'Here's a [noun]'" },
      { pattern: /\bLet me (help|assist|explain|clarify|show)\b/i, label: "Formulaic AI offer: 'Let me [verb]'" },
      { pattern: /\bCertainly[!]?\s/i, label: "AI affirmative: 'Certainly!'" },
      { pattern: /\bGreat question[!]?\s/i, label: "AI deflection: 'Great question!'" },
      { pattern: /\bHere (are|is) (the |some |a )?\d+\b/i, label: "AI list format: 'Here are [N]...'" },
      { pattern: /\bIn (summary|conclusion|essence),?\b/i, label: "AI conclusion marker" },
      { pattern: /\bWould you like me to\b/i, label: "AI offer: 'Would you like me to'" },
    ];
    let formulaicHits = 0;
    formulaicShort.forEach(item => {
      if (item.pattern.test(cleanText)) {
        formulaicHits++;
        reasons.push(`Short-Text AI: ${item.label}`);
      }
    });
    if (formulaicHits >= 1) {
      score += 20 * formulaicHits;
    }

    // A7. Emoji-only or emoji-heavy short text
    const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2700}-\u{27BF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}]/gu;
    const emojis = cleanText.match(emojiRegex) || [];
    const nonEmojiWords = cleanText.replace(emojiRegex, '').trim().split(/\s+/).filter(w => w.length > 0).length;
    if (emojis.length >= 3 && nonEmojiWords <= 10) {
      score += 20;
      reasons.push(`Short-Text AI: ${emojis.length} emojis with only ${nonEmojiWords} words — AI-generated reaction content`);
    }
  }

  // 1. Emoji density and AI/corporate patterns
  // Emojis: Spaceship (🚀), Sparkles (✨), Brain (🧠), Lightbulb (💡), Target (🎯), Briefcase (💼), Handshake (🤝), fire (🔥), chart (📈)
  const corporateEmojis = [
    { char: "🚀", label: "Spaceship emoji (hype indicator)" },
    { char: "✨", label: "Sparkles emoji (standard AI aesthetic)" },
    { char: "💼", label: "Briefcase emoji (corporate post indicator)" },
    { char: "🤝", label: "Handshake emoji (generic connection post)" },
    { char: "🧠", label: "Brain emoji (AI intelligence pitch)" },
    { char: "💡", label: "Lightbulb emoji (typical solution pitch)" },
    { char: "🎯", label: "Target emoji (corporate marketing format)" },
    { char: "📈", label: "Chart emoji (growth pitch)" },
    { char: "🔥", label: "Fire emoji (hype descriptor)" }
  ];

  let emojiScore = 0;
  let matchedEmojis = [];
  corporateEmojis.forEach(emoji => {
    const regex = new RegExp(emoji.char, "g");
    const count = (cleanText.match(regex) || []).length;
    if (count > 0) {
      emojiScore += 15 * Math.min(count, 2);
      matchedEmojis.push(emoji.char);
      reasons.push(`Emoji detected: ${emoji.char} - ${emoji.label}`);
    }
  });

  if (matchedEmojis.length > 2) {
    emojiScore += 10;
    reasons.push("Multiple corporate/hype emojis (highly generative layout signature)");
  }

  // 2. Bold bullet lists headers (**Title:** description) - Typical GPT formatting
  // Matches structural outlines like: "* **Key Factor:** This is..."
  const boldBulletPattern = /(\*|-|\d+\.)\s+\*\*[^*]+\*\*:/g;
  const boldBulletMatches = cleanText.match(boldBulletPattern);
  if (boldBulletMatches) {
    const count = boldBulletMatches.length;
    score += 20 * Math.min(count, 3);
    reasons.push(`Generative formatting template: Bolded list headers (e.g. **Title**: details) (x${count})`);
  } else {
    // Check if plain bold headers followed by colons exist
    const plainBoldHeader = /\*\*[^*]+\*\*:/g;
    const plainMatches = cleanText.match(plainBoldHeader);
    if (plainMatches && plainMatches.length > 1) {
      score += 15;
      reasons.push("Overuse of bold inline headings with colons");
    }
  }

  // 3. Hyphenated descriptive compounds
  // e.g., cutting-edge, result-oriented, thought-provoking, state-of-the-art, game-changing, decision-making, value-added, end-to-end, real-time, user-friendly, cost-effective
  const targetHyphens = [
    { term: "cutting-edge", label: "descriptive compound ('cutting-edge')" },
    { term: "state-of-the-art", label: "descriptive compound ('state-of-the-art')" },
    { term: "game-changing", label: "descriptive compound ('game-changing')" },
    { term: "thought-provoking", label: "descriptive compound ('thought-provoking')" },
    { term: "decision-making", label: "process compound ('decision-making')" },
    { term: "user-friendly", label: "descriptive compound ('user-friendly')" },
    { term: "cost-effective", label: "descriptive compound ('cost-effective')" },
    { term: "value-added", label: "business compound ('value-added')" },
    { term: "result-oriented", label: "descriptive compound ('result-oriented')" },
    { term: "end-to-end", label: "structure compound ('end-to-end')" },
    { term: "real-time", label: "process compound ('real-time')" }
  ];

  targetHyphens.forEach(item => {
    const regex = new RegExp(`\\b${item.term}\\b`, "gi");
    const matches = cleanText.match(regex);
    if (matches) {
      score += 15 * matches.length;
      reasons.push(`Hyphenated descriptor: '${item.term}' (${item.label})`);
    }
  });

  // Generic dash check between word letters: e.g. "word-word"
  // Counts overall hyphenated descriptive compound density
  const generalHyphenRegex = /[a-zA-Z]+-[a-zA-Z]+/g;
  const generalHyphens = cleanText.match(generalHyphenRegex) || [];
  // If we have high density of hyphenated words (e.g. more than 3 hyphens in a short text segment)
  if (generalHyphens.length >= 3) {
    const uniqueHyphens = [...new Set(generalHyphens.map(s => s.toLowerCase()))];
    // Filter out common simple hyphens if any, but general density in AI summaries is very high
    score += 10;
    reasons.push(`High density of hyphenated word compounds (${uniqueHyphens.length} unique)`);
  }

  // Em-dash & En-dash transition checks: "—" or "–"
  // Highly characteristic of machine summaries separating side notes
  const dashRegex = /[\u2014\u2013]/g;
  const dashCount = (cleanText.match(dashRegex) || []).length;
  if (dashCount > 0) {
    score += 20 * Math.min(dashCount, 2);
    reasons.push(`Generative punctuation: Detected Em-dash or En-dash ('—' / '–') as clause separator`);
  }

  // 4. Overused AI Corporate Speak & Buzzwords
  const aiBuzzwords = [
    { term: /as an ai language model/i, points: 50, label: "AI model disclaimer boilerplate" },
    { term: /\bdelve\b/i, points: 20, label: "Unusual vocabulary preference ('delve')" },
    { term: /\btapestry\b/i, points: 20, label: "Unusual metaphor choice ('tapestry')" },
    { term: /\btestament to\b/i, points: 15, label: "Repetitive writing pattern ('testament to')" },
    { term: /\bsynergy\b/i, points: 15, label: "Corporate buzzword ('synergy')" },
    { term: /\belevate\b/i, points: 15, label: "AI transition word ('elevate')" },
    { term: /\bfoster\b/i, points: 12, label: "AI transition word ('foster')" },
    { term: /\bseamlessly\b/i, points: 12, label: "AI descriptive buffer ('seamlessly')" },
    { term: /\brevolutionize\b/i, points: 15, label: "Hype pitch verb ('revolutionize')" },
    { term: /\buncover\b/i, points: 10, label: "AI transition word ('uncover')" },
    { term: /\bimportant to note\b/i, points: 10, label: "Structural transition phrase" },
    { term: /\bin conclusion\b/i, points: 10, label: "Generic conclusion format" },
    { term: /\buncomfortable truth\b/i, points: 20, label: "AI copywriting template cliché" },
    { term: /\bno longer optional\b/i, points: 15, label: "AI pitch transition boilerplate" },
    { term: /\bunderestimate this\b/i, points: 15, label: "AI copywriting hook formula" }
  ];

  aiBuzzwords.forEach(item => {
    const matches = cleanText.match(item.term);
    if (matches) {
      score += item.points * matches.length;
      const termStr = item.term.toString().replace(/\\b|\/gi|\/i|\//g, "");
      reasons.push(`AI Buzzword/Phrase: '${termStr}' - ${item.label}`);
    }
  });

  // 5. LinkedIn/AI Hook: Robot, alert, or corporate emoji in the first line
  const lines = cleanText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length > 0) {
    const firstLine = lines[0];
    const containsQuestion = firstLine.includes('?');
    const containsEmoji = /[\u{1F300}-\u{1F9FF}\u{2700}-\u{27BF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}]/u.test(firstLine);
    if (containsQuestion && containsEmoji) {
      emojiScore += 30;
      reasons.push("AI Hook Style: Text starts with a rhetorical question containing an emoji");
    }

    // Check for robot, alert, or corporate emojis in the first line specifically
    const targetEmojis = /🤖|🌐|💻|📢|🚀|✨|💡|🎯|📈|💼|🤝|🚨|⚠️|✅|❌|🔍|📊|😵|🔥|💥|🌟|⚡|👇/u;
    if (targetEmojis.test(firstLine)) {
      emojiScore += 45;
      reasons.push("AI Hook Style: First line starts with or contains a robot, warning, or corporate emoji");
    }
  }

  // 5b. Paragraphs starting with emojis (typical AI list/bullet spacing structure)
  const emojiStartLines = lines.filter(line => /^(🤖|🌐|💻|📢|🚀|✨|💡|🎯|📈|💼|🤝|🚨|⚠️|✅|❌|🔍|📊|😵|🔥|💥|🌟|⚡|👇)/u.test(line));
  if (emojiStartLines.length >= 2) {
    emojiScore += 30;
    reasons.push(`AI Formatting Structure: Multiple paragraphs start with corporate/robot emojis (x${emojiStartLines.length})`);
  }

  // Capping emoji score if no primary LLM emojis are present
  const hasLlmEmojis = /🚀|✅|✨|💡/u.test(cleanText);
  if (!hasLlmEmojis && emojiScore > 20) {
    emojiScore = 20;
    reasons.push("Emoji score capped at 20 (no primary LLM emojis like 🚀, ✅, ✨, or 💡 present)");
  }
  score += emojiScore;

  // 6. Concluding call to engagement question
  if (lines.length > 2) {
    const lastLine = lines[lines.length - 1];
    const isEngagementQuestion = lastLine.endsWith('?') || (lastLine.includes('?') && lastLine.length < 120);
    if (isEngagementQuestion) {
      score += 20;
      reasons.push("AI Closing: Text concludes with an engagement driving question");
    }
  }

  // 7. General Bullet points check (normal humans don't use bullet points very often)
  const bulletLines = lines.filter(line => /^(•|-|\*|→|▪|▫|◦|■|□|✔|✓|\d+\.)\s+/.test(line));
  if (bulletLines.length >= 2) {
    score += Math.min(bulletLines.length * 15, 45);
    reasons.push(`AI Formatting Structure: Text contains structured bullet points (x${bulletLines.length})`);
  }

  // 8. Generative case study metrics transition: "from X hours/days to Y/zero"
  const metricPattern = /from\s+\d+\s+(hour|day|week|month)s?\s+(down\s+)?to\s+(\d+|zero)/gi;
  const metricMatches = cleanText.match(metricPattern);
  if (metricMatches) {
    score += 25;
    reasons.push(`AI Narrative Metric Pattern: Overused metric reduction template ('from X hours to Y/zero')`);
  }

  // 9. AI Copywriting / Broetry Cadence Analysis
  const paragraphs = cleanText.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
  if (paragraphs.length >= 4) {
    let singleSentenceCount = 0;
    let ultraShortCount = 0;
    paragraphs.forEach(p => {
      const sentences = p.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 0);
      if (sentences.length === 1) {
        singleSentenceCount++;
      }
      const words = p.split(/\s+/).filter(w => w.length > 0);
      if (words.length >= 1 && words.length <= 4) {
        ultraShortCount++;
      }
    });

    const singleRatio = singleSentenceCount / paragraphs.length;
    if (singleRatio >= 0.70) {
      score += 35;
      reasons.push(`AI Copywriting Layout: High density of isolated single-sentence paragraphs (${Math.round(singleRatio * 100)}% of blocks)`);
    }

    if (ultraShortCount >= 3) {
      score += 25;
      reasons.push(`AI Copywriting Layout: Multiple choppy, ultra-short lines (1-4 words) used for dramatic pacing`);
    }

    // 10. Rhetorical Repetitive Starters (Anaphora)
    const firstWords = paragraphs
      .map(p => p.split(/\s+/)[0])
      .filter(w => w && w.length > 1)
      .map(w => w.toLowerCase().replace(/[^a-z]/g, ''));
    
    const wordFreq = {};
    firstWords.forEach(w => {
      wordFreq[w] = (wordFreq[w] || 0) + 1;
    });

    let maxRepetition = 0;
    let repeatedWord = "";
    for (const w in wordFreq) {
      if (wordFreq[w] > maxRepetition) {
        maxRepetition = wordFreq[w];
        repeatedWord = w;
      }
    }

    if (maxRepetition >= 3 && ["your", "the", "proof", "build", "this", "clean", "good"].includes(repeatedWord)) {
      score += 25;
      reasons.push(`AI Copywriting Hook: Anaphora layout detected (multiple blocks start with repetitive word '${repeatedWord}')`);
    }
  }

  // 11. General AI Narrative / Personal Essay Patterns
  // Catches AI-generated personal narratives, application essays, and reflective
  // prose that lack the typical LinkedIn/corporate markers but still exhibit
  // mechanical smoothness characteristic of LLM output.

  // A. AI Transition Phrase Overuse — LLMs favor structured connectors to bridge
  //    ideas. Humans use them occasionally; AI over-uses them.
  const aiTransitions = [
    { pattern: /\bThis led me to\b/gi, label: "'This led me to' (formulaic causal bridge)" },
    { pattern: /\bBecause of this\b/gi, label: "'Because of this' (formulaic causal bridge)" },
    { pattern: /\bThat whole experience taught me\b/gi, label: "'That whole experience taught me' (template reflection)" },
    { pattern: /\btaught me a big lesson\b/gi, label: "'taught me a big lesson' (template reflection)" },
    { pattern: /\bcompletely changed my\b/gi, label: "'completely changed my' (formulaic transformation)" },
    { pattern: /\bI do not want\b/gi, label: "'I do not want' (formal contraction in personal register)" },
    { pattern: /\bmy passion was always there\b/gi, label: "'my passion was always there' (AI resolution cliché)" },
    { pattern: /\bwalked away from\b/gi, label: "'walked away from' (formulaic distancing)" },
    { pattern: /\btruly matter\b/gi, label: "'truly matter' (AI intensifier phrase)" },
    { pattern: /\bBack in \d{4}\b/gi, label: "'Back in [year]' (formulaic temporal opener)" },
    { pattern: /\btricked me\b/gi, label: "'tricked me' (overly dramatic causal attribution)" },
    { pattern: /\bthe thing I loved doing most\b/gi, label: "'the thing I loved doing most' (template phrasing)" },
    { pattern: /\bjust could not stay away\b/gi, label: "'just could not stay away' (formulaic turning point)" },
    { pattern: /\bI want to make.*stronger.*easier\b/gi, label: "'I want to make...stronger...easier' (template mission statement)" },
    { pattern: /\bno one else gets tricked\b/gi, label: "'no one else gets tricked' (template mission closure)" },
    { pattern: /\bthe way I did\b/gi, label: "'the way I did' (template reflective closure)" },
  ];
  let transitionHits = 0;
  aiTransitions.forEach(item => {
    const matches = cleanText.match(item.pattern);
    if (matches) {
      transitionHits += matches.length;
      reasons.push(`AI Narrative Transition: ${item.label} (x${matches.length})`);
    }
  });
  if (transitionHits >= 3) {
    score += 10 * Math.min(transitionHits, 6);
    reasons.push(`AI Narrative Transitions: ${transitionHits} formulaic connector phrases detected — LLMs over-use structured causal bridges to link ideas`);
  }

  // B. Causal Connector Density — AI text chains cause-effect statements with
  //    high frequency ('because', 'led to', 'so', 'taught me', 'resulted in').
  const causalWords = cleanText.toLowerCase().match(/\b(because|therefore|thus|hence|consequently|led to|resulted in|taught me|made me|caused me|this led|so I|so it)\b/g) || [];
  const textSentences = cleanText.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 0);
  const causalDensity = causalWords.length / Math.max(1, textSentences.length);
  if (causalDensity > 0.25 && textSentences.length >= 3) {
    score += 20;
    reasons.push(`AI Narrative Structure: High causal connector density (${causalWords.length} connectors across ${textSentences.length} sentences) — AI chains cause-effect at an unnatural rate`);
  } else if (causalDensity > 0.15 && textSentences.length >= 5) {
    score += 10;
    reasons.push(`AI Narrative Structure: Elevated causal connector density (${causalWords.length} connectors)`);
  }

  // C. Uniform Sentence Length (Burstiness) — Human writing alternates short
  //    punchy sentences with longer complex ones. AI tends toward uniform length.
  if (textSentences.length >= 4) {
    const wc = textSentences.map(s => s.split(/\s+/).length);
    const wordAvg = wc.reduce((a, b) => a + b, 0) / wc.length;
    const maxDev = Math.max(...wc.map(w => Math.abs(w - wordAvg)));
    const uniformity = maxDev / Math.max(1, wordAvg);
    if (uniformity < 0.25) {
      score += 20;
      reasons.push(`AI Narrative Cadence: Highly uniform sentence length (max deviation ${Math.round(uniformity * 100)}% from mean) — human writing varies sentence length dramatically`);
    } else if (uniformity < 0.35) {
      score += 10;
      reasons.push(`AI Narrative Cadence: Moderately uniform sentence length (max deviation ${Math.round(uniformity * 100)}% from mean)`);
    }
  }

  // D. Template-like Emotional Progression — AI narratives follow a predictable
  //    emotional arc: setup(fear/doubt) → struggle → return → resolution → mission.
  const arcPhases = [
    { pattern: /\b(scared|afraid|worried|doubt|fear|anxious|nervous)\b/gi, phase: "fear" },
    { pattern: /\b(walked away|moved on|gave up|left|turned away|stepped away)\b/gi, phase: "departure" },
    { pattern: /\b(could not stay|came back|returned|started again|couldn't stay away|drew me back)\b/gi, phase: "return" },
    { pattern: /\b(passion was always|always there|never left|always loved|deep down)\b/gi, phase: "rediscovery" },
    { pattern: /\b(changed my|transformed|lesson|taught me|big lesson)\b/gi, phase: "lesson" },
    { pattern: /\b(no one else|don't want anyone|prevent|stop|make sure)\b/gi, phase: "mission" },
  ];
  const phasesFound = arcPhases.filter(p => { p.pattern.lastIndex = 0; return p.pattern.test(cleanText); }).map(p => p.phase);
  if (phasesFound.length >= 4) {
    score += 25;
    reasons.push(`AI Narrative Arc: ${phasesFound.length}-phase template emotional arc detected (${phasesFound.join(' → ')}) — AI generates textbook problem→struggle→return→mission arcs`);
  } else if (phasesFound.length >= 3) {
    score += 12;
    reasons.push(`AI Narrative Arc: ${phasesFound.length}-phase emotional arc detected (${phasesFound.join(' → ')}) — common in AI-generated personal narratives`);
  }

  // E. Overly Smooth Sentence Openers — Humans vary sentence beginnings; AI
  //    often uses pronoun-heavy, subject-first openings (I, My, This, That).
  if (textSentences.length >= 5) {
    const openers = textSentences.map(s => {
      const w = s.split(/\s+/)[0]?.toLowerCase().replace(/[^a-z]/g, '');
      return w || '';
    }).filter(w => w.length > 0);
    const pronounOpeners = openers.filter(w => ['i', 'my', 'this', 'that', 'still', 'however', 'because'].includes(w));
    const pronounRatio = pronounOpeners.length / openers.length;
    if (pronounRatio > 0.6) {
      score += 15;
      reasons.push(`AI Narrative Voice: ${Math.round(pronounRatio * 100)}% of sentences open with pronouns or formulaic starters (I/My/This/That/Still/However) — humans vary openings more`);
    }
  }

  // F. Perfect Grammar with Formal Register in Personal Text — AI-generated
  //    personal narratives often use full contractions ('do not' vs 'don't')
  //    and avoid contractions entirely in informal contexts.
  const fullFormNegations = cleanText.match(/\b(do not|does not|did not|cannot|could not|would not|should not|will not|have not|has not|had not|was not|were not|is not|are not)\b/gi) || [];
  const contractionMatches = cleanText.match(/\b(don't|doesn't|didn't|can't|couldn't|wouldn't|shouldn't|won't|haven't|hasn't|hadn't|wasn't|weren't|isn't|aren't|I'm|I've|I'd|I'll)\b/gi) || [];
  const isPersonalNarrative = /\bI (was|am|have|had|started|began|felt|wanted|loved|decided|learned|built|chose)\b/i.test(cleanText);
  if (isPersonalNarrative && fullFormNegations.length >= 3 && contractionMatches.length <= fullFormNegations.length) {
    score += 15;
    reasons.push(`AI Narrative Register: ${fullFormNegations.length} full-form negations ('do not', 'did not', etc.) vs ${contractionMatches.length} contractions — AI over-formalizes personal narrative text`);
  }

  // G. AI Phishing / Scam Email Patterns — AI-generated phishing emails and
  //    scam messages use specific urgency/fear tactics and formulaic praise that
  //    differ from human-written spam (which is often poorly written).
  const phishingPatterns = [
    { pattern: /\bspecial reward\b/gi, points: 15, label: "Scam lure: 'special reward'" },
    { pattern: /\bcash prize\b/gi, points: 15, label: "Scam lure: 'cash prize'" },
    { pattern: /\bselected (you|from)\b/gi, points: 12, label: "Scam lure: 'selected you/from'" },
    { pattern: /\bhard work and contributions\b/gi, points: 12, label: "Scam lure: generic praise template" },
    { pattern: /\bnot a joke and it is not a trick\b/gi, points: 18, label: "Scam tell: redundant legitimacy assertion" },
    { pattern: /\bnot a trick\b/gi, points: 12, label: "Scam tell: 'not a trick' defensiveness" },
    { pattern: /\bact fast\b/gi, points: 15, label: "Scam urgency: 'act fast'" },
    { pattern: /\bonly (open|available) for a short time\b/gi, points: 15, label: "Scam urgency: artificial time pressure" },
    { pattern: /\bjust need to confirm\b/gi, points: 10, label: "Scam call-to-action: minimizes effort" },
    { pattern: /\bonly take(s)? (two|2|a couple) minutes?\b/gi, points: 10, label: "Scam call-to-action: trivializes effort" },
    { pattern: /\bclick the link below\b/gi, points: 15, label: "Scam call-to-action: link click pressure" },
    { pattern: /\bfill out the form\b/gi, points: 10, label: "Scam call-to-action: form filling" },
    { pattern: /\byour name came up\b/gi, points: 12, label: "Scam lure: impersonal selection claim" },
    { pattern: /\bchosen from a small group\b/gi, points: 12, label: "Scam lure: exclusivity appeal" },
    { pattern: /\bwe want to give this to you\b/gi, points: 12, label: "Scam lure: unsolicited gift framing" },
    { pattern: /\bconfirm your details\b/gi, points: 12, label: "Scam call-to-action: personal data request" },
    { pattern: /\bsend you the full details\b/gi, points: 10, label: "Scam lure: deferred information" },
    { pattern: /\bwe are excited to\b/gi, points: 8, label: "Scam tone: forced enthusiasm" },
    { pattern: /\blook(s)? forward to\b/gi, points: 8, label: "Scam tone: formulaic closing" },
    { pattern: /\bwell known company\b/gi, points: 12, label: "Scam lure: vague authority appeal" },
    { pattern: /\bindustry leaders\b/gi, points: 10, label: "Scam lure: prestige appeal" },
    { pattern: /\byour potential\b/gi, points: 10, label: "Scam lure: flattery appeal" },
    { pattern: /\bprivate event\b/gi, points: 10, label: "Scam lure: exclusivity appeal" },
    { pattern: /\breward includes\b/gi, points: 10, label: "Scam lure: benefit enumeration" },
    { pattern: /\breply to this email\b/gi, points: 10, label: "Scam call-to-action: email reply pressure" },
    { pattern: /\bthe selection team\b/gi, points: 12, label: "Scam tell: anonymous authority signature" },
  ];

  let phishingScore = 0;
  let phishingHits = 0;
  phishingPatterns.forEach(item => {
    const matches = cleanText.match(item.pattern);
    if (matches) {
      phishingScore += item.points * matches.length;
      phishingHits += matches.length;
      reasons.push(`AI Phishing Pattern: ${item.label} (x${matches.length})`);
    }
  });
  // Phishing patterns are highly specific — multiple hits strongly indicate AI-generated scam content
  if (phishingHits >= 3) {
    score += phishingScore;
  } else if (phishingHits === 2) {
    score += Math.min(phishingScore, 25);
  } else if (phishingHits === 1) {
    score += Math.min(phishingScore, 15);
  }

  // H. Conversational AI Text Patterns — Catches AI-generated text that avoids
  //    typical LLM buzzwords but still exhibits mechanical smoothness.
  //    This catches phishing emails, scam letters, and plain AI prose.

  // Overly formal register in short personal/business text
  const formalPatterns = [
    { pattern: /\bI am writing to (tell|inform|let you know)\b/gi, points: 12, label: "Overly formal opener: 'I am writing to...'" },
    { pattern: /\bPlease reply to this\b/gi, points: 8, label: "Formulaic closing: 'Please reply to this'" },
    { pattern: /\bWe think you deserve\b/gi, points: 10, label: "Formulaic praise: 'We think you deserve'" },
    { pattern: /\bWe see your potential\b/gi, points: 10, label: "Formulaic flattery: 'We see your potential'" },
    { pattern: /\bThis is not a\b/gi, points: 5, label: "Defensive framing: 'This is not a...'" },
    { pattern: /\bBest regards,?\b/gi, points: 5, label: "Formulaic email closing: 'Best regards'" },
    { pattern: /\bPlease (reply|respond|confirm|click|fill|provide)\b/gi, points: 5, label: "Formulaic request: 'Please [action]'" },
    { pattern: /\bif you have any questions\b/gi, points: 8, label: "Formulaic offer: 'if you have any questions'" },
    { pattern: /\bwe (are|will|have)\b/gi, points: 3, label: "Corporate 'we' voice (institutional impersonal)" },
  ];

  let formalScore = 0;
  let formalHits = 0;
  formalPatterns.forEach(item => {
    const matches = cleanText.match(item.pattern);
    if (matches) {
      formalScore += item.points * matches.length;
      formalHits += matches.length;
      reasons.push(`AI Conversational Pattern: ${item.label} (x${matches.length})`);
    }
  });
  // High formal pattern density in short text indicates AI generation
  const wordCount = cleanText.split(/\s+/).length;
  if (formalHits >= 3) {
    score += formalScore;
  } else if (formalHits === 2 && wordCount < 500) {
    score += Math.min(formalScore, 20);
  }

  // I. Plain-text AI Cadence — Even without buzzwords, AI text exhibits
  //    predictable sentence structure. Check for repetitive sentence starters
  //    and uniform paragraph length in non-corporate text.
  if (textSentences.length >= 4 && wordCount >= 100) {
    const starters = textSentences.map(s => {
      const words = s.split(/\s+/).slice(0, 3).join(' ').toLowerCase();
      return words;
    });
    const starterFreq = {};
    starters.forEach(s => { starterFreq[s] = (starterFreq[s] || 0) + 1; });
    let maxStarterRepeat = 0;
    for (const k in starterFreq) {
      if (starterFreq[k] > maxStarterRepeat) maxStarterRepeat = starterFreq[k];
    }
    if (maxStarterRepeat >= 3) {
      score += 15;
      reasons.push(`AI Text Pattern: Repetitive sentence opening structure (${maxStarterRepeat}x same 3-word start)`);
    }
  }

  // Track whether social-engineering patterns fired — if so, we suppress the
  //  humanScoreReduction because those 'human indicators' (lowercase sentences,
  //  lowercase 'i', casual tone) are exactly what humanized phishing deliberately
  //  uses to appear authentic.
  let socialEngineeringDetected = false;

  // N. Humanized Phishing Detection — Catches phishing/scam emails that have
  //    been rewritten to bypass naive AI detectors. Even when humanized with
  //    personality, specific details, and varied sentence structure, these emails
  //    retain core social-engineering patterns that differ from legitimate
  //    business communication.

  // N1. Urgency + Benefit Combo — The core social engineering tactic: promise
  //     something valuable with artificial time pressure. Legitimate event
  //     invitations rarely combine "money" with "deadline" in the same email.
  const hasBenefit = /\b(stipend|money|cash|prize|reward|payment|honorarium|compensation)\b/i.test(cleanText);
  const hasUrgency = /\b(act fast|deadline|only (open|available)|spots? left|time is running|limited (time|spots?|space)|closing soon|final (day|call)|last chance|by friday|end of (the week|this week)|48 hours|before it.?s? (too late|gone))\b/i.test(cleanText);
  if (hasBenefit && hasUrgency) {
    score += 20;
    socialEngineeringDetected = true;
    reasons.push("Humanized Phishing: Combines benefit promise (money/reward) with artificial urgency — classic social engineering combo rarely seen in legitimate emails");
  }

  // N2. Unrequested Opportunity with CTA — A stranger emails you offering
  //     something valuable and asks you to fill out a form or click a link.
  //     Legitimate business emails from known contacts don't need to justify
  //     their own existence ("this is not a joke").
  const hasCTA = /\b(fill out|click the|follow the link|sign up|register|submit|apply|confirm your|verify your|provide your|link below|form (linked|at the|below)|takes (a |about a )?minute)\b/i.test(cleanText);
  const hasUnsolicited = /\b(your name came up|stopped on your name|you (were|have been) (selected|chosen|picked|nominated|shortlisted)|we (found|noticed|discovered) you|your (profile|work|profile came|name came|name (was|is))|pulled up.*your name|reached? out to you)\b/i.test(cleanText);
  if (hasCTA && hasUnsolicited) {
    score += 18;
    socialEngineeringDetected = true;
    reasons.push("Humanized Phishing: Unsolicited opportunity combined with a call-to-action (form/link) — hallmark of social engineering emails");
  }

  // N3. Pre-emptive Trust Building — Legitimate emails don't need to insist
  //     they're real. Phishing emails often include trust-defusing phrases.
  const trustBuilding = [
    { pattern: /\b(nothing creepy\b|not (a )?(joke|trick|scam|spam))/gi, label: "Pre-emptive trust assertion" },
    { pattern: /\b(i (actually|genuinely|really) (read|check|respond))/gi, label: "Over-proactive responsiveness claim" },
    { pattern: /\b(this is (my )?(personal|real|actual))/gi, label: "Identity authenticity claim" },
    { pattern: /\b(don'?t (ask|worry|fret)|nothing (weird|creepy|strange))\b/gi, label: "Suspicion deflection" },
  ];
  let trustHits = 0;
  trustBuilding.forEach(item => {
    if (item.pattern.test(cleanText)) {
      trustHits++;
      reasons.push(`Humanized Phishing: ${item.label} — legitimate senders don't preemptively defend against suspicion`);
    }
  });
  if (trustHits >= 2) {
    score += 15;
  }

  // N4. Vague Authority + Deferred Details — The sender references an
  //     authority figure (boss, colleague) but can't provide specifics about
  //     the opportunity, budget, or logistics. "I don't know" repeated about
  //     key details is a phishing hallmark (prevents fact-checking).
  const vagueAuthority = /\b(my (boss|manager|director|colleague|coworker|team lead)|she'?s? (handling|managing|in charge of|controlling))\b/i.test(cleanText);
  const deferredDetails = [
    /\b(i (don'?t know|have no idea|can'?t (remember|recall|confirm|say)))/gi,
    /\b(don'?t (ask|quote) me)/gi,
    /\b(i (would|'?ll?) have to (check|verify|look|ask))/gi,
    /\b(she'?s? (said|mentioned) (that )?(it (might|could|would) be|around))/gi,
  ];
  let deferredHits = 0;
  deferredDetails.forEach(p => { deferredHits += (cleanText.match(p) || []).length; });
  if (vagueAuthority && deferredHits >= 2) {
    score += 15;
    reasons.push(`Humanized Phishing: Defers to unnamed authority and can't confirm key details (${deferredHits} uncertainty statements) — prevents recipient from fact-checking`);
  }

  // N5. Excessive Self-Deprecation as Social Lubricant — Humanized phishing
  //     emails overuse self-deprecation to build false rapport and disarm
  //     suspicion. Real business emails are brief and don't apologize for
  //     their own length.
  const selfDeprecation = [
    /\b(i'?m (terrible|bad|awful|the worst) at (writing|emails?|being concise|communicating))/gi,
    /\b(sorry (this is|if (this is|it'?s) )?(so |really )?(long|verbose|a lot))/gi,
    /\b(my (girlfriend|boyfriend|partner|wife|husband|friend) (says|told|tells) (me|i))/gi,
    /\b(i (keep )?(meaning to|meant to|was (going to|supposed to)))/gi,
  ];
  let selfDepHits = 0;
  selfDeprecation.forEach(p => { selfDepHits += (cleanText.match(p) || []).length; });
  if (selfDepHits >= 2) {
    score += 12;
    reasons.push(`Humanized Phishing: ${selfDepHits} self-deprecating / rapport-building phrases — overuse of social lubricant to disarm suspicion`);
  }

  // N6. Perfect Narrative Embedded in Email Format — The email tells a
  //     complete story with named characters, specific locations, and a
  //     chronological arc. Real business emails are transactional, not
  //     narrative. This catches "humanized" phishing that wraps the scam
  //     in a story to bypass pattern detectors.
  const namedCharacters = cleanText.match(/\b[A-Z][a-z]+ (said|told|asked|showed|handed|pulled|reminded|mentioned|wanted|organized|booked|finalized)/g) || [];
  const specificLocations = cleanText.match(/\b(street|avenue|road|boulevard|plaza|drive|lane|floor|building|room|venue|coworking|office)\b/gi) || [];
  const dialogueQuotes = cleanText.match(/"[^"]{10,}"/g) || [];
  if (namedCharacters.length >= 2 && dialogueQuotes.length >= 2) {
    score += 18;
    reasons.push(`Humanized Phishing: Email contains a narrative with ${namedCharacters.length} named characters and ${dialogueQuotes.length} dialogue quotes — legitimate business emails are transactional, not story-driven`);
  }

  // N7. Form/Link + Scarcity Combo — Asking someone to fill out a form while
  //     simultaneously claiming limited availability is the signature of
  //     social engineering. The form is the payload delivery mechanism.
  const hasForm = /\b(google form|form|link below|link at the|click the link|sign-up|registration form|form linked|form is linked)\b/i.test(cleanText);
  const hasScarcity = /\b(\d+ (of|out of|spots?|seats?|places?|slots?) left|room for|only (a few|\d+)|filling (fast|up)|limited (availability|spots?|space)|\d+ (already )?(confirmed|filled|taken)|headcount|finalize.*(headcount|catering|number)|by (friday|monday|end of))\b/i.test(cleanText);
  if (hasForm && hasScarcity) {
    score += 15;
    socialEngineeringDetected = true;
    reasons.push("Humanized Phishing: Combines form/link request with scarcity claim — social engineering payload delivery with artificial pressure");
  }

  // N8. Reluctant Sender Frame — "I was asked to send this" / "here I am"
  //     creates false authenticity. Real reluctant senders just don't send.
  const reluctantFrame = /\b(here I am|she (said|told) me to|i (was (told|asked|instructed) to|had to|needed to)|someone (told|asked|made) me|making me do this|she (made|forced|asked|told) me)/i.test(cleanText);
  if (reluctantFrame) {
    score += 10;
    socialEngineeringDetected = true;
    reasons.push("Humanized Phishing: 'Reluctant sender' frame — the sender claims they were told/forced to send this, creating false authenticity");
  }

  // N9. Email That Tells Its Own Origin Story — Legitimate business emails
  //     are transactional: state purpose, ask for action. They don't narrate
  //     how they came to be written. When an email explains its own genesis
  //     (who found the name, how the list was made, what happened at the
  //     meetup), it's a humanization tactic wrapping social engineering.
  const originStory = [
    /\b(it (started|began|came about) (when|because|at|from|with))/gi,
    /\b(she (said|told|showed|handed|pulled|pointed))/gi,
    /\b(he (said|told|showed|handed|pulled|pointed))/gi,
    /\b(afterward|meanwhile|after that|before that|then she|then he)/gi,
    /\b(subscriber list|mailing list|email list|csv file|spreadsheet)/gi,
  ];
  let originHits = 0;
  originStory.forEach(p => { originHits += (cleanText.match(p) || []).length; });
  if (originHits >= 3) {
    score += 20;
    socialEngineeringDetected = true;
    reasons.push(`Humanized Phishing: Email narrates its own origin story (${originHits} origin phrases) — legitimate emails are transactional, not self-referential`);
  }

  // N10. Multi-Character Coordination Narrative — Multiple named people
  //      coordinating to reach the recipient constructs a false provenance
  //      chain. Real invitations don't explain their selection process.
  const coordinationVerbs = cleanText.match(/\b[A-Z][a-z]+ (said|told|asked|showed|handed|pulled|reminded|mentioned|wanted|organized|booked|finalized|pushed|reorganized|moved|confirmed)\b/g) || [];
  const uniqueNames = [...new Set(coordinationVerbs.map(m => m.split(/\s+/)[0]))];
  if (uniqueNames.length >= 3 && originHits >= 2) {
    score += 15;
    socialEngineeringDetected = true;
    reasons.push(`Humanized Phishing: ${uniqueNames.length}-person coordination narrative (${uniqueNames.join(', ')}) — false provenance chain`);
  }

  // Capitalization & Grammar Checks (Human Indicators)
  let humanScoreReduction = 0;
  
  // A. Check if sentences start with a lowercase letter
  const sentences = cleanText.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 0);
  let lowerCaseStarts = 0;
  sentences.forEach(s => {
    const firstCharMatch = s.match(/[a-zA-Z]/);
    if (firstCharMatch) {
      const firstChar = firstCharMatch[0];
      if (firstChar === firstChar.toLowerCase()) {
        lowerCaseStarts++;
      }
    }
  });
  if (lowerCaseStarts > 0) {
    humanScoreReduction += 25 * Math.min(lowerCaseStarts, 2);
    reasons.push(`Human indicator: Sentences starting with lowercase letter (x${lowerCaseStarts})`);
  }

  // B. Check for lowercase 'i' pronouns (i, i'm, i'd, i've, i'll)
  const lowercaseIPattern = /\b(i|i'm|i'd|i've|i'll)\b/g;
  const lowercaseIMatches = cleanText.match(lowercaseIPattern);
  if (lowercaseIMatches) {
    humanScoreReduction += 15 * Math.min(lowercaseIMatches.length, 2);
    reasons.push(`Human indicator: Lowercase 'i' pronoun usage (x${lowercaseIMatches.length})`);
  }

  // C. Check for missing terminal punctuation
  const hasTerminalPunctuation = /[.!?]$/.test(cleanText);
  if (cleanText.length > 20 && !hasTerminalPunctuation) {
    humanScoreReduction += 15;
    reasons.push("Human indicator: Casual punctuation (missing terminal period/question/exclamation)");
  }

  if (humanScoreReduction > 0) {
    // When social engineering patterns are detected, the 'human indicators'
    //  (lowercase sentences, casual 'i', missing punctuation) are likely
    //  deliberate humanization tactics — reduce their penalty significantly.
    if (socialEngineeringDetected) {
      score = Math.max(1, score - Math.floor(humanScoreReduction * 0.15));
      reasons.push("Note: 'Human indicators' (casual tone, lowercase) suppressed — likely deliberate humanization to bypass detection");
    } else {
      score = Math.max(1, score - humanScoreReduction);
    }
  }

  // Cap score at 99
  const finalScore = Math.min(score, 99);

  // Sensitivity-driven flag threshold: higher sensitivity flags more aggressively
  const flagThreshold = Math.max(5, Math.min(30, 32 - scanSensitivity * 0.25));
  if (finalScore >= flagThreshold) {
    return {
      score: finalScore,
      reasons: reasons,
      text: cleanText.substring(0, 150) + (cleanText.length > 150 ? "..." : "")
    };
  }

  return null;
};

// Scan an image against the backend. ALL image analysis runs server-side —
// this function never scores an image locally. When the backend is not
// reachable the promise resolves with a connected:false result carrying the
// "not connected" explanation instead of a fabricated score.
// Collect page-declared provenance context for ONE image and send it with
// the backend scan: alt/title text, figcaption, the document title, the page
// URL and the surrounding post/article text. This is what the server's
// AI-provenance metadata layer scans (generator names in a caption or alt
// label are strong provenance evidence; surrounding text is context only).
const collectImagePageContext = (img) => {
  if (!img) return {};
  const ctx = {};
  const altParts = [];
  if (img.alt && img.alt.trim()) altParts.push(img.alt.trim());
  if (img.title && img.title.trim()) altParts.push(img.title.trim());
  const figure = img.closest('figure');
  if (figure) {
    const cap = figure.querySelector('figcaption');
    if (cap) {
      const capText = stripOwnUi(cap.innerText || cap.textContent || '').trim();
      if (capText) altParts.push(capText);
    }
  }
  if (altParts.length) ctx.alt_text = altParts.join(' | ').slice(0, 400);
  if (document.title && document.title.trim()) ctx.page_title = document.title.trim().slice(0, 200);
  try { ctx.page_url = window.location.href.slice(0, 500); } catch (e) { /* sandboxed */ }
  // Surrounding post/article text (context only on the server): the nearest
  // article/post container if any, else the figure's parent section text.
  const container = img.closest('article, [class*="post"], [data-testid="post-container"], [class*="feed-shared-update"], section') || figure;
  if (container) {
    const text = stripOwnUi(container.innerText || container.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length > 3) ctx.page_context = text.slice(0, 1500);
  }
  return ctx;
};

const inspectImageMetadata = async (imgUrl, pageContext, opts = {}) => {
  if (!imgUrl) return null;

  // Resolve relative URLs to absolute. The backend only accepts http(s) URLs;
  // relative paths like '/images/photo.jpg' cause a 400 rejection.
  let absoluteUrl = imgUrl;
  if (!imgUrl.startsWith("http://") && !imgUrl.startsWith("https://") && !imgUrl.startsWith("data:")) {
    try {
      absoluteUrl = new URL(imgUrl, window.location.href).href;
    } catch (e) {
      return null;
    }
  }

  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ action: "fetchImageMetadata", url: absoluteUrl, context: pageContext || {}, directHf: Boolean(opts.directHf) }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            score: null,
            unscanned: true,
            reasons: ["Not connected to the internet — the detection backend could not be reached."],
            url: imgUrl
          });
          return;
        }
        if (response && response.status === "backend_offline") {
          resolve({
            score: null,
            unscanned: true,
            connected: false,
            reasons: [response.error || "Not connected to the internet — the detection backend is unreachable."],
            url: imgUrl
          });
        } else if (response && response.status === "error") {
          resolve({
            score: null,
            unscanned: true,
            reasons: [response.error || "The backend could not analyze this image."],
            url: imgUrl
          });
        } else if (response && response.status === "success" && response.found) {
          resolve({
            score: response.score,
            tier: response.tier,
            confidence: response.confidence,
            reasons: response.reasons,
            url: imgUrl,
            provider: response.provider,
            providerBlocked: response.providerBlocked,
            onDevice: response.onDevice
          });
        } else {
          resolve(null);
        }
      });
    } catch (err) {
      resolve({
        score: null,
        unscanned: true,
        reasons: ["Not connected to the internet — the detection backend could not be reached."],
        url: imgUrl
      });
    }
  });
};

// ── AI image generator names ───────────────────────────────────────────
// If an image or the post around it names one of these generators, the image
// is blocked at once (hidden), without waiting for the detector. Keep this
// list current: every popular text-to-image tool belongs here.
// Patterns must use non-capturing groups only (the matcher merges them).
const AI_IMAGE_PROVIDERS = [
  { name: "Nano Banana Pro", pattern: /nano[\s_-]*banana(?:[\s_-]*(?:pro|2|3))?|gemini\s*(?:2\.5|3)\s*(?:pro\s*)?(?:flash\s*)?image/i },
  { name: "Google Imagen", pattern: /google\s*imagen|\bimagen\s*[3-5]\b/i },
  { name: "DALL-E", pattern: /dall[\s.·-]*e\b|dalle|openai\s*dall/i },
  { name: "GPT Image", pattern: /gpt[\s-]*image|chatgpt\s*(?:image|imagine)|openai\s*image\s*gen/i },
  { name: "Midjourney", pattern: /midjourney|\bniji\s*journey\b/i },
  { name: "Stable Diffusion", pattern: /stable[\s-]*diffusion|\bsdxl\b|\bsd3(?:\.5)?\b|\bsdturbo\b|stability\s*ai/i },
  { name: "FLUX", pattern: /flux[\s.-]?(?:1|pro|dev|schnell|kontext|redux)|\bblack\s*forest\s*labs\b/i },
  { name: "Adobe Firefly", pattern: /adobe\s*firefly/i },
  { name: "Firefly", pattern: /\bfirefly\s*(?:ai|image|art|generator)\b/i },
  { name: "Leonardo AI", pattern: /leonardo\s*\.?\s*ai\b/i },
  { name: "Ideogram", pattern: /\bideogram\b/i },
  { name: "Recraft", pattern: /\brecraft\b/i },
  { name: "Bing Image Creator", pattern: /bing\s*image\s*creator|microsoft\s*designer/i },
  { name: "Copilot Image", pattern: /copilot\s*(?:image|designer|creative)/i },
  { name: "Meta AI", pattern: /meta\s*ai\s*(?:image|imagine)|imagine\s*with\s*meta/i },
  { name: "Grok Imagine", pattern: /grok\s*imagine|\bgrok\s*(?:image|3|4)\b/i },
  { name: "Qwen Image", pattern: /qwen[\s-]*image/i },
  { name: "Seedream", pattern: /seedream|seededit|bytedance\s*seed/i },
  { name: "Hunyuan Image", pattern: /\bhunyuan\b[\s-]*(?:image|dit|video)?/i },
  { name: "Wan (Alibaba)", pattern: /wanx|\bwan\s*2(?:\.\d)?\b|alibaba\s*wan/i },
  { name: "Kolors", pattern: /\bkolors\b/i },
  { name: "CogView", pattern: /cogview|cogvideo/i },
  { name: "Janus (DeepSeek)", pattern: /\bjanus\b[\s-]*(?:pro|flow)\b|deepseek\s*(?:image|janus)/i },
  { name: "Lumina", pattern: /\blumina\s*(?:image|2|next)\b/i },
  { name: "Playground AI", pattern: /playground\s*\.?\s*ai/i },
  { name: "DreamStudio", pattern: /dream\s*studio/i },
  { name: "DeepAI", pattern: /deepai\.org|\bdeep\s*ai\b/i },
  { name: "NightCafe", pattern: /night\s*cafe/i },
  { name: "Artbreeder", pattern: /artbreeder/i },
  { name: "Mage.space", pattern: /mage\.\s*space/i },
  { name: "Tensor.Art", pattern: /tensor\.\s*art/i },
  { name: "SeaArt", pattern: /seaart/i },
  { name: "Civitai", pattern: /civitai/i },
  { name: "ComfyUI", pattern: /comfy\s*ui|comfyworkflows/i },
  { name: "Automatic1111", pattern: /automatic1111|a1111|stable\s*diffusion\s*webui/i },
  { name: "InvokeAI", pattern: /invoke\s*ai/i },
  { name: "Fooocus", pattern: /fooocus/i },
  { name: "NovelAI", pattern: /novel\s*ai\b/i },
  { name: "Krea", pattern: /\bkrea\b/i },
  { name: "Freepik AI", pattern: /freepik\s*(?:ai|image)/i },
  { name: "Canva Magic Media", pattern: /canva\s*magic|magic\s*media/i },
  { name: "OpenArt", pattern: /\bopenart\b/i },
  { name: "getimg.ai", pattern: /getimg/i },
  { name: "StarryAI", pattern: /starry\s*ai/i },
  { name: "Wombo Dream", pattern: /wombo\s*dream|\bwombo\b/i },
  { name: "PicLumen", pattern: /piclumen/i },
  { name: "PixAI", pattern: /\bpixai\b/i },
  { name: "Pollinations", pattern: /\bpollinations\b/i },
  { name: "Pixelcut", pattern: /\bpixelcut\b/i },
  { name: "EaseMate", pattern: /\beasemate\b/i },
  { name: "Imagine Art", pattern: /imagine\s*\.?\s*art\b/i },
  { name: "MiniMax / Hailuo", pattern: /hailuo|minimax\s*(?:image|video)?/i },
  { name: "Vidu", pattern: /\bvidu\s*(?:ai|com)?\b/i },
  { name: "Photoroom", pattern: /\bphotoroom\b/i },
  { name: "Lummi", pattern: /\blummi\b\s*\.?\s*ai?/i },
  // A file served from a generator product page (…/ai-generator/styles/x.webp)
  // is a sample made by that generator.
  { name: "AI generator site", pattern: /\/ai[-_]?(?:image[-_]?|photo[-_]?|art[-_]?)?generator/
  }
];

// One precompiled alternation for the common "no provider named" case, so a
// page full of normal images does not run 40 regexes per image.
const AI_PROVIDER_PATTERN = new RegExp(
  AI_IMAGE_PROVIDERS.map((p) => `(?:${p.pattern.source})`).join("|"),
  "i"
);

// Search engines and galleries hide the real image URL behind a proxy: Brave
// serves "imgs.search.brave.com/<hash>/rs:fit:.../g:ce/<base64 of the URL>" and
// the base64 holds the host that really delivers the picture. With the wrapper
// unread, an image from pixelcut.ai or piclumen.com looks like it comes from
// Brave itself, so its generator name was never seen.
const MAX_PROXY_DECODE_DEPTH = 3;

const decodeBase64Url = (value) => {
  let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  try {
    return atob(b64);
  } catch (e) {
    return "";
  }
};

// Brave splits the encoded URL across path segments
// ("g:ce/aHR0cHM6Ly93d3cu/pGl4ZWxjdXQuYWkv/..."), so the chunks are joined
// again before the decode. Only the host and path matter, so the few junk
// characters a joined tail can add do not hurt the match.
const decodeProxiedImageUrl = (url) => {
  let current = String(url || "");
  for (let depth = 0; depth < MAX_PROXY_DECODE_DEPTH; depth += 1) {
    const start = current.indexOf("aHR0c");
    if (start === -1) break;
    const chunks = current
      .slice(start)
      .split("/")
      .filter((chunk) => chunk && /^[A-Za-z0-9_+=-]+$/.test(chunk));
    let decoded = "";
    for (let take = chunks.length; take > 0 && !decoded; take -= 1) {
      const attempt = decodeBase64Url(chunks.slice(0, take).join(""));
      if (attempt && /^https?:\/\//i.test(attempt)) decoded = attempt;
    }
    if (!decoded || decoded === current) break;
    current = decoded;
  }
  return current;
};

// Return the generator name when the text names one, else null.
const matchAiImageProvider = (text) => {
  if (!text || typeof text !== "string") return null;
  const value = text.length > 4000 ? text.slice(0, 4000) : text;
  if (!AI_PROVIDER_PATTERN.test(value)) return null;
  for (const provider of AI_IMAGE_PROVIDERS) {
    if (provider.pattern.test(value)) return provider.name;
  }
  return "AI image generator";
};

// DOM-context signals ONLY (alt text / captions / URL markers visible on the
// page). This performs no image analysis: it never inspects pixels, metadata
// or headers — every actual image scan happens on the backend via
// inspectImageMetadata. These are page-declared labels, not forensic results.
// Compiled once: this regex ran on every image, every scan (and on long post
// text), so rebuilding it per call was pure waste.
const AI_LABEL_REGEX = /(\bai[- ]generated\b|\bai content\b|\bai info\b|\bai[- ]label\b|\bedited (?:with|by) ai\b|\bgenerative ai\b|\bmidjourney(?:\s*v[3-7])?\b|\bdall[-.· ]?e\b|\bdalle\b|\bstable[- ]diffusion\b|\bsdturbo\b|\bsdxl\b|\bstable[- ]video[- ]diffusion\b|\bsvd\b|\bflux[-.]1\b|\bflux[.\-_ ]?[012]\b|\bblack[- ]forest\b|\badobe[- ]firefly\b|\bfirefly\b|\bdeepai\b|\bleonardo[-.]ai\b|\bleonardo\.ai\b|\bcivitai\b|\bcreated (?:with|by) ai\b|\bmade (?:with|by) ai\b|\bnovelai\b|\brunway(?:ml)?\b|\bpika\b|\bluma\b|\bsora\b|\bveo\b|\bkling\b|\bhiggsfield\b|\bgenjutsu\b|\bimagen\b|\bideogram\b|\brecraft\b|\bcomfyui\b|\bautomatic1111\b|\binvokeai\b|\bfooocus\b)/i;

// A standalone platform attribution label (for example Instagram's
// "AI info" / "AI content" line under the username). Matched against a small
// leaf element so ordinary sentences that mention "AI content" do not count.
const AI_STANDALONE_LABEL_REGEX = /^\s*(?:ai\s+(?:content|info|label|details|generated|created)|ai[- ]generated(?:\s+content)?|ai[- ]created|generated (?:by|with) ai|created (?:with|by) ai|made (?:with|by) ai|edited (?:with|by) ai)\s*$/i;

// Strip zero-width characters and decorative punctuation from a label before
// matching it, so icon wrappers and RTL/emoji nodes do not hide the text.
const normalizeLabelText = (value) =>
  String(value || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[•·\-\s]+|[•·\-\s]+$/g, "")
    .trim();

// Links that identify a single post/reel/tweet. A container that holds more
// than one distinct post link (a feed or profile grid) is not a safe scope:
// its label may belong to a different post.
const POST_LINK_SELECTOR = 'a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/status/"], a[href*="/tv/"]';

const isSinglePostRoot = (node) => {
  try {
    return Boolean(node && node.matches && node.matches('article, [data-testid="tweet"], [data-testid="post-container"], [role="dialog"]'));
  } catch (e) {
    return false;
  }
};

const isMultiPostScope = (node) => {
  if (!node) return false;
  try {
    if (node.querySelectorAll("article").length > 1) return true;
    if (node.querySelectorAll('[role="dialog"]').length > 1) return true;
    const links = node.querySelectorAll(POST_LINK_SELECTOR);
    if (links.length > 1) {
      const seen = new Set();
      for (const a of links) {
        const href = a.getAttribute("href") || "";
        const match = href.match(/\/(?:p|reel|reels|status|tv)\/([A-Za-z0-9_-]+)/);
        if (match) seen.add(match[0]);
      }
      if (seen.size > 1) return true;
    }
  } catch (e) { /* detached */ }
  return false;
};

// Find a standalone AI label element inside the media's own post/tile: walk
// up from the media and stop at a container that holds several posts (a
// profile grid or feed), so another post's label never flags this media.
// Containers that hold reader comments, replies, or suggested/related posts.
// Text in these is written by other people (or another post) and must never
// count as an AI attribution for the media it sits beside.
const COMMENT_SCOPE_SELECTOR =
  'ul, ol, [class*="comment" i], [class*="reply" i], [class*="replies" i], [class*="suggest" i], [data-testid*="comment" i], [aria-label*="comment" i]';

// Collect visible text that belongs to the post itself (caption/body), while
// skipping comments, replies, related posts, and hidden elements. On sites like
// Instagram a post is opened in a dialog that also contains the comments and
// the rest of the feed; reading the whole dialog flags clean media whenever a
// comment mentions AI.
const postOwnText = (box) => {
  if (!box) return "";
  const parts = [];
  try {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const el = node.parentElement;
        if (!el) return NodeFilter.FILTER_REJECT;
        const tag = el.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") {
          return NodeFilter.FILTER_REJECT;
        }
        if (el.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-hud, .aegis-badge, .aegis-ai-overlay")) {
          return NodeFilter.FILTER_REJECT;
        }
        if (el.closest(COMMENT_SCOPE_SELECTOR)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode())) {
      const text = (node.nodeValue || "").trim();
      if (text) parts.push(text);
      if (parts.join(" ").length > 3000) break;
    }
  } catch (e) { /* detached or sandboxed DOM */ }
  return parts.join(" ");
};

const findAiLabelElementNear = (media) => {
  if (!media) return null;
  let node = media.parentElement;
  for (let depth = 0; node && depth < 20 && node !== document.body && node !== document.documentElement; depth += 1, node = node.parentElement) {
    try {
      // Stop at a grid/feed container that holds several posts, so another
      // post's label never flags this media. A single post root (article,
      // tweet, dialog) is still searched even when it holds more than one link.
      const multiPost = isMultiPostScope(node);
      if (multiPost && !isSinglePostRoot(node)) break;
      const candidates = node.querySelectorAll("span, div, p, a, small, strong, button, [role='button'], [aria-label]");
      for (const el of candidates) {
        if (el.children && el.children.length > 2) continue;
        if (el.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-hud, .aegis-badge, .aegis-ai-overlay")) continue;
        if (el.closest(COMMENT_SCOPE_SELECTOR)) continue;
        const rawTexts = [
          el.textContent || "",
          el.getAttribute("aria-label") || "",
          el.getAttribute("title") || ""
        ];
        let text = "";
        for (const raw of rawTexts) {
          const candidate = normalizeLabelText(stripOwnUi(raw));
          if (!candidate || candidate.length > 60) continue;
          if (!AI_STANDALONE_LABEL_REGEX.test(candidate)) continue;
          text = candidate;
          break;
        }
        if (!text) continue;
        try {
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") continue;
        } catch (e) { /* ignore */ }
        return { el, text };
      }
      if (multiPost) break;
    } catch (e) { /* detached */ }
  }
  return null;
};

// Extra short labels that only count on the image's own label (alt text, title,
// link label), not on surrounding article text. Search result tiles often say
// "AI anime girl" or "anime AI art" instead of "AI-generated".
const AI_OWN_LABEL_REGEX = new RegExp(
  AI_LABEL_REGEX.source +
  "|\\bai[- ]+(?:art|artwork|anime|illustration|portrait|girl|boy|character|scene|generator)\\b" +
  "|\\b(?:anime|art|artwork|illustration)\\s+ai\\b",
  "i"
);

// RINSE's own badge and overlay wording lives inside the post it labels. Read
// back as page text it looks like a declared AI label ("AI Generated Image",
// "AI IMAGE 91%") and would push every rescan of that post to a higher score.
const OWN_UI_TEXT = /\bai (?:image|video)\s*\d{1,3}%\b|\bsuspected ai (?:image|video)\b|\bai[- ]generated (?:image|video)\b/gi;
const stripOwnUi = (text) => (typeof text === "string" ? text.replace(OWN_UI_TEXT, " ") : "");

// Social feeds put a post's text around its media. That text is evidence for
// the post, but NOT for every image inside a long article: a GitHub README or
// a blog post that mentions an AI tool is not claiming its pictures are AI.
// A bare <article> therefore only counts on sites whose articles are posts;
// elsewhere only feed-specific markup counts.
const SOCIAL_HOSTS = /(?:^|\.)(?:x\.com|twitter\.com|reddit\.com|linkedin\.com|facebook\.com|instagram\.com|threads\.net|bsky\.app|mastodon\.social|tumblr\.com|pinterest\.com)$/i;
const POST_SELECTOR = '[data-testid="tweet"], [data-testid="post-container"], [class*="post"], [class*="tweet"], [id*="post"], [id*="tweet"], [class*="feed-shared-update"], [data-view-name*="feed-item"], [class*="update-v2"]';
const isSocialHost = () => {
  try { return SOCIAL_HOSTS.test(window.location.hostname); } catch (e) { return false; }
};
const findPostContainer = (el) => {
  if (!el) return null;
  const specific = el.closest(POST_SELECTOR);
  if (specific) return specific;
  // Social sites (Instagram, Threads, X, TikTok, ...) open a post in a modal
  // dialog; the caption with the AI label sits in that dialog, not in an
  // <article> wrapper around the image.
  if (isSocialHost()) return el.closest('article, [role="dialog"][aria-modal="true"], [role="dialog"]');
  return null;
};

const inspectImageDOMContext = (img) => {
  if (!img) return null;
  
  const reasons = [];
  let score = 0;

  // A named AI image generator on the image or its post is a direct
  // attribution: score 99 and block the image at once.
  let providerName = "";
  const noteProvider = (text, where) => {
    const provider = matchAiImageProvider(text);
    if (!provider) return false;
    if (!providerName) providerName = provider;
    score = Math.max(score, 99);
    reasons.push(`AI image generator named in ${where}: "${provider}"`);
    return true;
  };

  const alt = (img.alt || '').trim();
  const title = (img.title || '').trim();
  const src = img.src || (img.dataset && img.dataset.rinseBgUrl) || resolveImageUrl(img) || '';
  const aiKeywordRegex = AI_LABEL_REGEX;
  const ownLabelRegex = AI_OWN_LABEL_REGEX;

  // Social sites (Instagram, X, ...): only an explicit platform AI label or
  // page markup counts. Captions, hashtags and post text mention AI all the
  // time without the image being AI, so they are never evidence here. The
  // on-device detector is what flags AI images with no label.
  if (isSocialHost()) {
    try {
      const markers = [
        img.getAttribute('data-ai'),
        img.getAttribute('data-generated'),
        img.getAttribute('data-synthetic')
      ].filter(Boolean);
      if (markers.some((m) => /^(true|1|yes|ai|generated|synthetic)$/i.test(String(m).trim()))) {
        score = Math.max(score, 90);
        reasons.push('Page markup declares this image as AI generated.');
      }
    } catch (e) { /* sandboxed or malformed DOM */ }
    try {
      const labelEl = findAiLabelElementNear(img);
      if (labelEl) {
        score = Math.max(score, 95);
        reasons.push(`AI attribution label next to the image: "${labelEl.text}"`);
      }
    } catch (e) { /* detached */ }
    try {
      const anchor = img.closest('a');
      const ariaLabel = anchor ? normalizeLabelText(anchor.getAttribute('aria-label') || '') : '';
      if (ariaLabel && AI_STANDALONE_LABEL_REGEX.test(ariaLabel)) {
        score = Math.max(score, 92);
        reasons.push(`AI attribution in the link label: "${ariaLabel.slice(0, 120)}"`);
      }
    } catch (e) { /* detached */ }
    return score > 0 ? {
      score: score,
      reasons: reasons,
      provider: providerName || undefined,
      providerBlocked: Boolean(providerName)
    } : null;
  }

  // Accessible labels on the surrounding link (Google Images tiles, social
  // cards) and explicit page markup markers.
  try {
    const anchor = img.closest('a');
    const ariaLabel = anchor ? (anchor.getAttribute('aria-label') || '') : '';
    if (ariaLabel.trim() && ownLabelRegex.test(ariaLabel)) {
      score = Math.max(score, 90);
      reasons.push(`AI attribution in the link label: "${ariaLabel.trim().slice(0, 120)}"`);
    }
    noteProvider(ariaLabel, "the link label");
    const markers = [
      img.getAttribute('data-ai'),
      img.getAttribute('data-generated'),
      img.getAttribute('data-synthetic')
    ].filter(Boolean);
    if (markers.some((m) => /^(true|1|yes|ai|generated|synthetic)$/i.test(String(m).trim()))) {
      score = Math.max(score, 90);
      reasons.push('Page markup declares this image as AI generated.');
    }
  } catch (e) { /* sandboxed or malformed DOM */ }

  // AI attribution declared by the page itself (alt text, title attribute).
  // The backend never sees these page-local labels, so they are surfaced here
  // as context — they are the page's own claims, not a scan result.
  if (alt && ownLabelRegex.test(alt)) {
    score = Math.max(score, 98);
    reasons.push(`AI attribution in alt text (page-declared, not a scan): "${alt}"`);
  }
  noteProvider(alt, "the alt text");
  if (title && ownLabelRegex.test(title)) {
    score = Math.max(score, 98);
    reasons.push(`AI attribution in title attribute (page-declared, not a scan): "${title}"`);
  }
  noteProvider(title, "the title attribute");

  const figure = img.closest('figure');
  if (figure) {
    const figcaption = figure.querySelector('figcaption');
    if (figcaption) {
      const capText = stripOwnUi(figcaption.innerText || figcaption.textContent || '').trim();
      if (aiKeywordRegex.test(capText)) {
        score = Math.max(score, 95);
        reasons.push(`AI attribution in image caption: "${capText}"`);
      }
      noteProvider(capText, "the image caption");
    }
  }
  
  let sibling = img.nextElementSibling;
  while (sibling && (sibling.tagName === 'SPAN' || sibling.tagName === 'P' || sibling.tagName === 'DIV' || sibling.tagName === 'SMALL')) {
    const text = stripOwnUi(sibling.innerText || sibling.textContent || '').trim();
    if (text.length < 150 && aiKeywordRegex.test(text)) {
      score = Math.max(score, 95);
      reasons.push(`AI attribution in neighboring text: "${text}"`);
      break;
    }
    if (text.length < 150 && noteProvider(text, "neighboring text")) break;
    sibling = sibling.nextElementSibling;
  }
  
  const classStr = (img.className && typeof img.className === 'string') ? img.className : '';
  const idStr = img.id || '';
  if (/(\bai[-_]image\b|generative|synth[-_]image)/i.test(classStr)) {
    score = Math.max(score, 85);
    reasons.push(`Class styling signature indicates generative assets: '${classStr}'`);
  }
  if (/(\bai[-_]image\b|generative|synth[-_]image)/i.test(idStr)) {
    score = Math.max(score, 85);
    reasons.push(`Element identifier indicates generative assets: '${idStr}'`);
  }

  // Page-declared URL markers only. The backend already inspects the actual
  // image (metadata, pixels, forensics) — this is context about where the
  // asset is hosted, visible in the page source itself. Skipped for data:/
  // blob: sources, which are not URLs and were already sent to the backend.
  // The proxied URL is unwrapped once here: every URL check below looks at the
  // real address as well as the one the page shows.
  const realSrc = decodeProxiedImageUrl(src);
  if (!src.startsWith("data:") && !src.startsWith("blob:")) {
  const lowerSrc = (src + " " + realSrc).toLowerCase();

  // Social media post context checker (e.g. Twitter/X articles, Reddit posts, LinkedIn updates)
  const postContainer = findPostContainer(img);
  if (postContainer) {
    const postText = stripOwnUi(postOwnText(postContainer)).toLowerCase();

    // Check for hashtags or explicit AI mentions in the post text
    const postKeywords = [
      "ai content", "ai info", "ai-generated", "ai generated", "midjourney", "dall-e", "dalle", 
      "stable diffusion", "stable-diffusion", "generative ai", "flux.1", 
      "flux 1", "flux ai", "made with ai", "created with ai", "generated by ai", 
      "ai art", "ai-art", "aiart", "#ai", "#midjourney", "#dalle", 
      "#stablediffusion", "#aiart", "generated using ai", "ai illustration",
      "synthetic media", "synthesized image", "deepseek", "gemini-generated",
      "artificial intelligence", "#generativeai", "#aiartcommunity", "created by ai"
    ];
    
    for (const kw of postKeywords) {
      if (kw.startsWith("#") ? (postText.includes(kw) || postText.includes(kw + " ")) : new RegExp(`(?:^|\\b)${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|\\b)`).test(postText)) {
        score = Math.max(score, 95);
        reasons.push(`AI keyword/hashtag in containing post: "${kw}"`);
        break;
      }
    }
    // X/Twitter and similar sites put the generator name in the post body.
    noteProvider(postText, "the containing post");
  }

  // Expanded CDN & host domains
  const aiKeywords = [
    "midjourney", "stability", "dalle", "deepai", "generated.photos", "firefly", "copilot", 
    "leonardo", "synth", "generative", "replicate.delivery", "civitai", "flux-ai", 
    "leonardo-cdn", "lexica.art", "playgroundai", "bing.com/images/create"
  ];
  for (const kw of aiKeywords) {
    if (lowerSrc.includes(kw)) {
      score = Math.max(score, 92);
      reasons.push(`External CDN Host contains AI generative directory keywords: '${kw}'`);
    }
  }

  // Midjourney and generic generator filename signature check
  const uuidRegex = /([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i;
  const isMidjourneyPattern = lowerSrc.includes("_grid_") || lowerSrc.includes("_v6_") || lowerSrc.includes("_v5_");
  if (uuidRegex.test(src) && (isMidjourneyPattern || lowerSrc.includes("discordapp") || lowerSrc.includes("prompt"))) {
    score = Math.max(score, 90);
    reasons.push("Image filename matches generative platform ID signature pattern (UUID + platform tag)");
  }
  }

  // The image file name/URL can carry the generator name too (for example
  // "nano-banana-pro-output.png").
  if (src && !src.startsWith("data:")) {
    const candidates = [src];
    if (realSrc && realSrc !== src) candidates.push(realSrc);
    for (const candidate of candidates) {
      try {
        noteProvider(decodeURIComponent(candidate), "the image URL");
      } catch (e) {
        noteProvider(candidate, "the image URL");
      }
    }
  }

  if (score > 0) {
    return {
      score: score,
      reasons: reasons,
      provider: providerName || undefined,
      providerBlocked: Boolean(providerName)
    };
  }
  return null;
};

// Post/tweet containers on social sites (X, Instagram, Reddit, LinkedIn).
// Used to read the page-declared label of a VIDEO without a network call.
const POST_CONTAINER_SELECTOR =
  '[data-testid="tweet"], figure, [class*="post"], [class*="tweet"], [id*="post"], [data-testid="post-container"], [class*="feed-shared-update"], [data-view-name*="feed-item"], [class*="update-v2"]';

// Local triage for a <video>: player label, page markup and a standalone
// platform attribution label (for example Instagram's "AI content" line).
// Captions, post text, and comments never count toward flagging a video.
// No frames are read and nothing is sent, so this answers at once.
const inspectVideoDOMContext = (vid) => {
  if (!vid) return null;
  const reasons = [];
  let score = 0;

  // A video is flagged only by an explicit AI label or attribution. Captions,
  // data-caption text and post text are never evidence for a video.
  const ownLabels = [
    vid.getAttribute("aria-label"),
    vid.getAttribute("title")
  ].map((t) => normalizeLabelText(t)).filter(Boolean);
  for (const ownLabel of ownLabels) {
    if (AI_STANDALONE_LABEL_REGEX.test(ownLabel)) {
      score = Math.max(score, 95);
      reasons.push(`AI attribution on the player label: "${ownLabel.slice(0, 120)}"`);
      break;
    }
  }

  const markers = [
    vid.getAttribute("data-ai"),
    vid.getAttribute("data-generated"),
    vid.getAttribute("data-synthetic")
  ].filter(Boolean);
  if (markers.some((m) => /^(true|1|yes|ai|generated|synthetic)$/i.test(String(m).trim()))) {
    score = Math.max(score, 95);
    reasons.push("Page markup declares this video as AI generated.");
  }

  try {
    // Platforms such as Instagram put the attribution line ("AI content")
    // beside the username, outside the player wrapper. Find that standalone
    // label in the media's own post/tile.
    if (score < 95) {
      const labelEl = findAiLabelElementNear(vid);
      if (labelEl) {
        score = Math.max(score, 95);
        reasons.push(`AI attribution label next to the video: "${labelEl.text}"`);
      }
    }
    const anchor = vid.closest('a');
    const aria = anchor ? normalizeLabelText(anchor.getAttribute("aria-label") || "") : "";
    // Only an exact standalone platform label on the link counts. Link labels
    // can repeat the caption, and the caption must not flag the video.
    if (aria && AI_STANDALONE_LABEL_REGEX.test(aria)) {
      score = Math.max(score, 92);
      reasons.push(`AI attribution in the link label: "${aria.slice(0, 120)}"`);
    }
  } catch (e) { /* sandboxed or malformed DOM */ }

  return score > 0 ? { score, reasons } : null;
};

// Ask the background for a verdict and resolve null when it cannot answer.
const sendRuntimeMessage = (message) => new Promise((resolve) => {
  try {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) resolve(null);
      else resolve(response || null);
    });
  } catch (e) {
    resolve(null);
  }
});

// ── Local text detector ────────────────────────────────────────────────
// Page text and selected text are scored inside the extension with the local
// writing-pattern rules. No website request and no detector server is used.
// The backend StoryScope endpoint is not called from this path.
const STORYSCOPE_MIN_CHARS = 80;
const LOCAL_TEXT_MIN_CHARS = 10;
const analyzeTextWithStoryScope = async (text) => {
  const trimmed = (text || "").trim();
  if (trimmed.length < LOCAL_TEXT_MIN_CHARS) {
    return {
      status: "error",
      score: null,
      reasons: [`Local text scan needs at least ${LOCAL_TEXT_MIN_CHARS} characters of text (got ${trimmed.length}).`]
    };
  }
  const local = analyzeTextHeuristics(trimmed.slice(0, 100000));
  const score = local && typeof local.score === "number" ? local.score : 8;
  const reasons = local && Array.isArray(local.reasons) && local.reasons.length
    ? local.reasons
    : ["Local text scan found no strong AI writing patterns."];
  return {
    status: "success",
    score,
    label: score >= 60 ? "AI-like writing" : score >= 30 ? "Some AI patterns" : "Human-like writing",
    reasons,
    storyscope: {
      engine: "rinse-local",
      mode: "local heuristics",
      feature_source: "extension local rules"
    }
  };
};

// Trigger local scan on context menu or hotkey
const triggerLocalScan = async (element, selectedText) => {
  if (!element) return;

  // RINSE never scans its own website (demo copy reads as AI by design).
  if (isSkippedHost()) {
    injectStyles();
    showDiagnosticFloatingTooltip({
      score: null,
      reasons: [skippedPageResult().skipReason],
      title: "SCAN SKIPPED",
      details: `Domain: ${window.location.hostname}`
    }, mouseX, mouseY);
    return;
  }

  injectStyles();

  // No account, no scan. Say so instead of showing a made-up verdict.
  const auth = await getAuthState();
  if (!auth.signedIn) {
    showDiagnosticFloatingTooltip({
      score: null,
      reasons: ["Sign in to RINSE to scan this page. Open the RINSE popup and connect your account."],
      title: "SCAN BLOCKED — NOT SIGNED IN",
      details: "The extension needs a RINSE account."
    }, mouseX, mouseY);
    return;
  }
  if (!isAccountPaying(auth)) {
    showDiagnosticFloatingTooltip({
      score: null,
      reasons: ["RINSE scanning needs a paid plan. Upgrade your account on the RINSE website."],
      title: "SCAN BLOCKED — PAID PLAN REQUIRED",
      details: "Free accounts cannot use extension scanning."
    }, mouseX, mouseY);
    return;
  }

  // CAPTCHA images (text where you enter letters or numbers) are never
  // scanned, judged, or hidden.
  if (isCaptchaTarget(element)) return;

  // Flash highlighting border
  element.classList.add("aegis-hover-focus");
  setTimeout(() => {
    element.classList.remove("aegis-hover-focus");
  }, 1000);

  // A. Check if current domain is an AI generative workbench (ChatGPT, Claude, Gemini, DeepSeek, etc.)
  if (isAIGenerativeUrl(window.location.href)) {
    showDiagnosticFloatingTooltip({
      score: 99,
      reasons: [
        `Active tab is running on a known AI generative workbench: '${window.location.hostname}'`,
        "Safety score set to 0% (100% AI generated / AI interface workspace)."
      ],
      title: "HOST INTEGRITY AUDIT",
      details: `Domain: ${window.location.hostname}`
    }, mouseX, mouseY);
    return;
  }

  // B. Check if element is a link or inside a link pointing to an AI generative portal
  const anchor = element.closest("a");
  if (anchor && anchor.href) {
    if (isAIGenerativeUrl(anchor.href)) {
      showDiagnosticFloatingTooltip({
        score: 99,
        reasons: [
          `Destination hyperlink points to an AI generative engine/portal: '${anchor.href}'`,
          "Safety score forced to 0% (100% AI-related destination)."
        ],
        title: "HYPERLINK INTEGRITY AUDIT",
        details: `Href: ${anchor.href.substring(0, 35)}...`
      }, mouseX, mouseY);
      return;
    }
  }

  // 0. YouTube: scan the video thumbnail. YouTube no longer allows downloads.
  const ytTarget = getYouTubeThumbnailTarget(element);
  if (ytTarget) {
    showFloatingScannerTooltip("Analyzing YouTube thumbnail...", mouseX, mouseY);
    const thumbContext = {
      alt_text: ("YouTube video thumbnail | " + (document.title || "")).slice(0, 400),
      page_title: (document.title || "").slice(0, 200),
      page_url: (window.location.href || "").slice(0, 500)
    };
    const ytResult = await inspectImageMetadata(ytTarget.thumbnailUrl, thumbContext);
    if (!ytResult || ytResult.score === null) {
      showDiagnosticFloatingTooltip({
        score: null,
        reasons: (ytResult && ytResult.reasons) || ["Could not scan this YouTube thumbnail."],
        title: "VIDEO VERIFICATION — NOT SCANNED",
        details: `Thumbnail for video ${ytTarget.id} was not analyzed.`
      }, mouseX, mouseY);
      return;
    }
    showDiagnosticFloatingTooltip({
      score: ytResult.score,
      reasons: ytResult.reasons,
      title: "VIDEO VERIFICATION — YOUTUBE THUMBNAIL",
      details: `Thumbnail for video ${ytTarget.id}. YouTube downloads are not used.`
    }, mouseX, mouseY);
    return;
  }

  // 1. Image checks — all actual analysis happens on the backend. DOM-context
  // labels (page-declared AI attributions) may supplement the server verdict,
  // but never replace it. Offline images are reported as "not connected".
  if (element.tagName === "IMG") {
    showFloatingScannerTooltip("Analyzing image...", mouseX, mouseY);
    let imgResult = await inspectImageMetadata(resolveImageUrl(element) || element.src, collectImagePageContext(element));
    if (imgResult && imgResult.score === null) {
      // Backend unreachable, quota refusal, or request failed — say so, no fabricated score.
      showDiagnosticFloatingTooltip({
        score: null,
        reasons: imgResult.reasons,
        title: "IMAGE VERIFICATION — NOT SCANNED",
        details: "No verdict was returned. Check your connection, plan, or allowance."
      }, mouseX, mouseY);
      return;
    }
    if (!imgResult) {
      imgResult = inspectImageDOMContext(element);
    } else {
      const domResult = inspectImageDOMContext(element);
      if (domResult) {
        imgResult.score = Math.max(imgResult.score, domResult.score);
        imgResult.reasons = [...new Set([...imgResult.reasons, ...domResult.reasons])];
      }
    }
    
    if (imgResult) {
      showDiagnosticFloatingTooltip({
        score: imgResult.score,
        reasons: imgResult.reasons,
        title: "IMAGE VERIFICATION",
        details: `Dimensions: ${element.naturalWidth || element.width}x${element.naturalHeight || element.height}px`
      }, mouseX, mouseY);
    } else {
      showDiagnosticFloatingTooltip({
        score: 8,
        reasons: ["Backend scan complete: no AI forensics flagged by the server, and no page-declared AI labels found."],
        title: "IMAGE VERIFICATION",
        details: "Cloud forensic ensemble: clean."
      }, mouseX, mouseY);
    }
    return;
  }

  // 2. Video checks — page-declared AI labels first (free), then the backend.
  if (element.tagName === "VIDEO") {
    const label = inspectVideoDOMContext(element);
    if (label && label.score >= 90) {
      showDiagnosticFloatingTooltip({
        score: label.score,
        reasons: label.reasons,
        title: "VIDEO VERIFICATION",
        details: "Page-declared AI attribution — no frames sent."
      }, mouseX, mouseY);
      return;
    }

    const src = element.currentSrc || element.src ||
      (element.querySelector("source") ? element.querySelector("source").src : "");
    showFloatingScannerTooltip("Reading video frames...", mouseX, mouseY);

    let response = null;
    const capture = await extractVideoElementFrames(element).catch(() => null);
    if (capture && capture.frames && capture.frames.length >= 6) {
      response = await sendRuntimeMessage({
        action: "analyzeVideoFrames",
        frames: capture.frames,
        url: src,
        frameIntervalSeconds: capture.meanIntervalSeconds,
        videoSource: videoCacheIdentity(element, src),
        videoDurationSeconds: capture.durationSeconds || undefined
      });
    } else if (src && !src.startsWith("blob:") && !src.startsWith("data:")) {
      response = await sendRuntimeMessage({
        action: "analyzeVideoUrl",
        url: src,
        context: {
          source_caption: (element.getAttribute("aria-label") || element.getAttribute("title") || "").slice(0, 1000),
          page_title: (document.title || "").slice(0, 200),
          page_url: (window.location.href || "").slice(0, 500)
        }
      });
    }

    if (response && response.found && typeof response.score === "number") {
      showDiagnosticFloatingTooltip({
        score: response.score,
        reasons: response.reasons || [],
        title: "VIDEO VERIFICATION",
        details: response.tier ? `Verdict: ${response.tier}` : "Cloud spatio-temporal ensemble."
      }, mouseX, mouseY);
    } else {
      const reason = (response && response.error) ||
        "This video could not be read in the browser, and the backend could not fetch it.";
      showDiagnosticFloatingTooltip({
        score: null,
        reasons: [reason],
        title: "VIDEO VERIFICATION — NOT SCANNED",
        details: src ? `Source: ${String(src).slice(0, 40)}...` : "No playable source."
      }, mouseX, mouseY);
    }
    return;
  }

  // 3. Text checks — local writing-pattern rules
  const text = selectedText || element.innerText || element.textContent || "";
  if (text.trim().length > 10) {
    showFloatingScannerTooltip("Analyzing text locally...", mouseX, mouseY);

    const result = await analyzeTextWithStoryScope(text);
    if (result.status === "success") {
      showDiagnosticFloatingTooltip({
        score: result.score,
        reasons: result.reasons.slice(0, 5),
        title: "TEXT INTEGRITY SCAN — LOCAL",
        details: `Length: ${text.trim().length} chars | local heuristics engine`
      }, mouseX, mouseY);
    } else {
      showDiagnosticFloatingTooltip({
        score: null,
        reasons: result.reasons,
        title: "TEXT INTEGRITY SCAN — NOT SCANNED",
        details: `Length: ${text.trim().length} chars`
      }, mouseX, mouseY);
    }
  } else {
    showFloatingScannerTooltip("Content too short to audit.", mouseX, mouseY);
    setTimeout(() => removeFloatingTooltip(), 1500);
  }
};

const detectPurpleGradient = () => {
  const candidates = document.querySelectorAll('body, header, section, [class*="hero"], [class*="header"], [class*="banner"], h1, h2, [id*="hero"], [id*="header"]');
  const topDivs = Array.from(document.querySelectorAll('div')).slice(0, 50);
  const elementsToCheck = new Set([...candidates, ...topDivs]);

  const isPurpleRGB = (r, g, b) => {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) {
        h = (g - b) / d + (g < b ? 6 : 0);
      } else if (max === g) {
        h = (b - r) / d + 2;
      } else if (max === b) {
        h = (r - g) / d + 4;
      }
      h /= 6;
    }
    const hDeg = h * 360;
    // Expanded range to cover blue, indigo, purple, violet, magenta, pink (200 - 345)
    return hDeg >= 200 && hDeg <= 345 && s >= 0.25 && l >= 0.15 && l <= 0.85;
  };

  const parseGradients = (styleStr) => {
    if (!styleStr || !styleStr.includes('gradient')) return false;
    const rgbRegex = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/g;
    let match;
    let purpleCount = 0;
    while ((match = rgbRegex.exec(styleStr)) !== null) {
      const r = parseInt(match[1], 10);
      const g = parseInt(match[2], 10);
      const b = parseInt(match[3], 10);
      if (isPurpleRGB(r, g, b)) {
        purpleCount++;
      }
    }
    if (purpleCount > 0) return true;

    const lowerStyle = styleStr.toLowerCase();
    const fallbackKeywords = ["purple", "violet", "indigo", "magenta", "fuchsia", "deeppink", "blue", "cyan", "skyblue", "royalblue"];
    for (const kw of fallbackKeywords) {
      if (lowerStyle.includes(kw)) return true;
    }
    const hexRegex = /#([0-9a-f]{6})/g;
    let hexMatch;
    while ((hexMatch = hexRegex.exec(lowerStyle)) !== null) {
      const hex = hexMatch[1];
      const r = parseInt(hex.substring(0, 2), 16);
      const g = parseInt(hex.substring(2, 4), 16);
      const b = parseInt(hex.substring(4, 6), 16);
      if (isPurpleRGB(r, g, b)) {
        return true;
      }
    }
    return false;
  };

  for (const el of elementsToCheck) {
    if (!el) continue;
    try {
      const styles = window.getComputedStyle(el);
      const bgImg = styles.backgroundImage || '';
      const bg = styles.background || '';
      const classStr = (el.className && typeof el.className === 'string') ? '.' + el.className.trim().split(/\s+/).join('.') : '';

      if (parseGradients(bgImg) || parseGradients(bg)) {
        return {
          detected: true,
          element: el.tagName.toLowerCase() + classStr,
          style: bgImg || bg
        };
      }

      const textFill = styles.webkitTextFillColor || styles.textFillColor || '';
      if ((textFill === 'transparent' || styles.color === 'transparent') && parseGradients(bgImg)) {
        return {
          detected: true,
          element: el.tagName.toLowerCase() + classStr + ' (Text Gradient)',
          style: bgImg
        };
      }
    } catch (e) {
      // Ignore
    }
  }
  return { detected: false };
};

const detectBubbleHeader = () => {
  // Bound the DOM walk: pages with thousands of nodes shouldn't thrash layout.
  const elements = Array.from(document.querySelectorAll('a, span, div, p')).slice(0, 800);
  const h1El = document.querySelector('h1');
  const h1Top = h1El ? h1El.getBoundingClientRect().top + window.scrollY : 99999;

  for (const el of elements) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;

    const top = rect.top + window.scrollY;
    if (top > 450) continue;

    try {
      const style = window.getComputedStyle(el);
      const borderRadiusStr = style.borderRadius || '';

      let hasPillBorderRadius = false;
      if (borderRadiusStr.includes('9999') || borderRadiusStr.includes('50%')) {
        hasPillBorderRadius = true;
      } else {
        const numbers = borderRadiusStr.match(/\d+/g);
        if (numbers) {
          hasPillBorderRadius = numbers.some(n => parseInt(n, 10) >= 12);
        }
      }

      if (!hasPillBorderRadius) continue;

      const h = rect.height;
      const w = rect.width;
      if (h < 18 || h > 55 || w < 70 || w > 550) continue;

      const text = (el.innerText || el.textContent || '').trim();
      if (text.length === 0 || text.length > 100) continue;

      const hasDotChar = /[●•🟢🔴🟡🔵⚫⚪🟣·]/.test(text) || text.includes('·');

      let hasDotChild = false;
      const children = el.querySelectorAll('*');
      for (const child of children) {
        const childRect = child.getBoundingClientRect();
        if (childRect.width > 0 && childRect.width <= 16 && Math.abs(childRect.width - childRect.height) < 4) {
          const childStyle = window.getComputedStyle(child);
          const childRad = childStyle.borderRadius;
          if (childRad.includes('50%') || childRad.includes('9999') || parseInt(childRad) >= 4) {
            hasDotChild = true;
            break;
          }
        }
      }

      const isAnnouncementText =
        hasDotChar ||
        hasDotChild ||
        /^(new|introducing|announcing|launching|just released|read our|join|latest|v\d+|beta|check out|whats new|update|hid)/i.test(text) ||
        /introducing|announcing|whats new/i.test(text) ||
        /[\u{1F300}-\u{1F9FF}\u{2700}-\u{27BF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}]/u.test(text) ||
        text.includes('✨') || text.includes('🚀') || text.includes('🎉') || text.includes('📢') || text.includes('→') || text.includes('⚡') ||
        el.closest('[class*="hero"]') ||
        (top < h1Top);

      if (!isAnnouncementText) continue;

      const bg = style.backgroundColor;
      const border = style.borderWidth;
      const hasBg = bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)';
      const hasBorder = border && border !== '0px' && style.borderColor !== 'transparent';

      if (hasBg || hasBorder) {
        const classStr = (el.className && typeof el.className === 'string') ? '.' + el.className.trim().split(/\s+/).join('.') : '';
        return {
          detected: true,
          text: text,
          element: el.tagName.toLowerCase() + classStr
        };
      }
    } catch (e) {
      // Ignore
    }
  }
  return { detected: false };
};

const showVibecodedNotification = () => {
  const existing = document.getElementById("aegis-vibecoded-top-bar");
  if (existing) return;

  injectStyles();

  const topBar = document.createElement("div");
  topBar.id = "aegis-vibecoded-top-bar";
  topBar.className = "aegis-vibecoded-topbar";
  topBar.innerHTML = `
    <div style="display:flex; align-items:center; gap:8px;">
      <span style="font-size: 12px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%; border: 1.5px solid #7f1d1d; color: #7f1d1d; font-weight: 800; font-family: sans-serif; line-height: 1;">!</span>
      <span style="text-align: left; font-weight: 700;">This site may be VibeCoded. Proceed with caution.</span>
    </div>
    <button class="aegis-vibecoded-close" id="aegis-vibecoded-close-btn">Dismiss</button>
  `;

  document.body.appendChild(topBar);

  setTimeout(() => {
    topBar.classList.add("show");
    document.body.style.transition = "margin-top 0.4s cubic-bezier(0.16, 1, 0.3, 1)";
    document.body.style.marginTop = `${topBar.offsetHeight}px`;
  }, 100);

  document.getElementById("aegis-vibecoded-close-btn").addEventListener("click", () => {
    topBar.classList.remove("show");
    document.body.style.marginTop = "0px";
    document.body.style.transition = "";
    setTimeout(() => topBar.remove(), 400);
  });
};

// Scan the whole DOM
// Capture a CONTIGUOUS run of frames from a <video> element for cloud video
// analysis. The backend's temporal forensics (PwTF-DVD, temporal coherence)
// require frames spaced at the video's native frame rate: uniformly-spaced
// seeks across a clip alias real motion into high temporal frequencies and
// span scene cuts, which fabricates exactly the artifacts the detector looks
// for. So we play the video (muted) and grab every presented frame via
// requestVideoFrameCallback, recording the real per-frame intervals.
//
// Returns { frames: [...dataURLs], meanIntervalSeconds, droppedIntervals } or
// null on CORS-taint (cross-origin media without CORS headers), decode errors,
// or when the video has too little playable content. Pauses/resumes playback
// and restores the original position/time so the scan doesn't disrupt the page.
// Stable identity for a <video> element across scans. The captured frames
// change every scan, so the backend caches the verdict on this identity in
// addition to the frame count (see _video_cache_bytes in server.py).
function videoCacheIdentity(videoEl, src) {
  let base = "";
  try { base = new URL(src || "", window.location.href).href; } catch (e) { base = src || ""; }
  base = base.split("#")[0].split("?")[0];
  if (!base || base.startsWith("blob:") || base.startsWith("data:")) {
    // Session-local stream: fall back to the page URL + element position.
    let page = "";
    try { page = window.location.href.split("#")[0].split("?")[0]; } catch (e) { /* ignore */ }
    let idx = -1;
    try { idx = Array.from(document.querySelectorAll("video")).indexOf(videoEl); } catch (e) { /* ignore */ }
    base = page + "#video-" + (idx >= 0 ? idx : 0);
  }
  return base;
}

async function extractVideoElementFrames(videoEl, maxFrames = 32) {
  if (!videoEl || videoEl.tagName !== "VIDEO" || !videoEl.currentSrc) return null;
  if (videoEl.readyState < 2 || videoEl.error) return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  const duration = isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0;
  if (duration && duration < 2.0) return null; // too short for a meaningful window

  const wasPlaying = !videoEl.paused && !videoEl.ended;
  const originalTime = videoEl.currentTime;
  const originalVolume = videoEl.volume;
  const originalMuted = videoEl.muted;
  const frames = [];
  const intervals = [];
  let lastCaptureTime = null;

  const supportsRVFC = typeof videoEl.requestVideoFrameCallback === "function";

  try {
    if (!duration) return null; // live/stream sources have no seekable window
    videoEl.muted = true;
    const scale = Math.min(1, 320 / Math.max(videoEl.videoWidth || 320, videoEl.videoHeight || 320));
    canvas.width = Math.max(2, Math.round((videoEl.videoWidth || 320) * scale));
    canvas.height = Math.max(2, Math.round((videoEl.videoHeight || 320) * scale));

    // Start inside the clip (skip common intros/fades), leave headroom at the end.
    const startTime = Math.min(duration * 0.2, Math.max(0, duration - (maxFrames / 24 + 0.5)));
    await new Promise((resolve) => {
      const done = () => {
        videoEl.removeEventListener("seeked", done);
        resolve();
      };
      videoEl.addEventListener("seeked", done);
      videoEl.currentTime = startTime;
      setTimeout(done, 2500); // seek timeout guard
    });

    const capture = () => {
      try {
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        // Throws on a CORS-tainted canvas - caught below, returns null.
        frames.push(canvas.toDataURL("image/jpeg", 0.8));
        const now = videoEl.currentTime;
        if (lastCaptureTime !== null) intervals.push(now - lastCaptureTime);
        lastCaptureTime = now;
      } catch (e) {
        throw e;
      }
    };

    if (supportsRVFC) {
      // Native-rate capture: one frame per presented video frame.
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) { done = true; resolve(); }
        };
        const step = () => {
          if (done || frames.length >= maxFrames) return finish();
          capture();
          if (frames.length >= maxFrames) return finish();
          videoEl.requestVideoFrameCallback(step);
        };
        videoEl.requestVideoFrameCallback(step);
        videoEl.play().catch(finish);
        // Hard cap ~8s of wall time regardless of capture progress.
        setTimeout(finish, 8000);
      });
    } else {
      // Legacy fallback: play + timed grabs at ~30fps. Intervals are wall-clock
      // based and only meaningful when playback runs at 1x; still contiguous.
      await videoEl.play().catch(() => {});
      const grabInterval = setInterval(capture, 33);
      const started = Date.now();
      while (frames.length < maxFrames && !videoEl.ended && Date.now() - started < 8000) {
        await new Promise((r) => setTimeout(r, 30));
      }
      clearInterval(grabInterval);
    }
  } catch (e) {
    return null;
  } finally {
    try { videoEl.pause(); } catch { /* ignore */ }
    videoEl.muted = originalMuted;
    videoEl.volume = originalVolume;
    try { videoEl.currentTime = originalTime; } catch { /* ignore */ }
    if (wasPlaying) {
      try { videoEl.play(); } catch { /* ignore */ }
    }
  }

  if (frames.length < 12) return null; // too few frames for the temporal FFT
  const meanInterval = intervals.length
    ? intervals.reduce((a, b) => a + b, 0) / intervals.length
    : null;
  const droppedIntervals = intervals.filter((dt) => dt > (meanInterval || 0.05) * 2.5).length;
  return {
    frames,
    meanIntervalSeconds: meanInterval,
    droppedIntervals,
    durationSeconds: isFinite(videoEl.duration) ? videoEl.duration : null
  };
}

// ── Batched media scanning + lazy-content support ───────────────────────
// Scans run in parallel (bounded), not one by one: a Google Images results
// page holds 100+ images and a sequential loop took many minutes.
const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i], i);
      }
    }
  );
  await Promise.all(workers);
  return results;
};

// Largest candidate from a srcset string (Google Images and news sites keep
// the full-size file there while src holds a small thumbnail).
const largestSrcsetUrl = (srcset) => {
  if (!srcset) return "";
  let best = "";
  let bestWeight = -1;
  for (const part of String(srcset).split(",")) {
    const bits = part.trim().split(/\s+/);
    const url = bits[0];
    if (!url) continue;
    const desc = bits[1] || "";
    let weight = 1;
    if (/^\d+w$/.test(desc)) weight = parseInt(desc, 10);
    else if (/^[\d.]+x$/.test(desc)) weight = parseFloat(desc) * 1000;
    if (weight > bestWeight) {
      bestWeight = weight;
      best = url;
    }
  }
  return best;
};

// Read a CSS background-image URL. Social feeds (stories, cards, some ad and
// video tiles) paint the picture on a <div role="img"> or an inline style
// instead of an <img>, so an image-only scan never sees them.
const cssBackgroundImageUrl = (el) => {
  if (!el || el.tagName === "IMG") return "";
  try {
    const bg = window.getComputedStyle(el).backgroundImage;
    if (!bg || bg === "none") return "";
    const match = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(bg);
    if (!match || !match[2]) return "";
    const value = match[2].trim();
    if (!value || value.startsWith("blob:")) return "";
    return value;
  } catch (e) {
    return "";
  }
};

const normalizeImageCandidate = (raw) => {
  if (!raw) return "";
  const value = String(raw).trim();
  if (!value) return "";
  if (value.startsWith("data:image/")) return value;
  if (value.startsWith("blob:")) return "";
  if (value.startsWith("http://") || value.startsWith("https://")) return value;
  if (value.startsWith("//")) return `${window.location.protocol}${value}`;
  try {
    return new URL(value, window.location.href).href;
  } catch (e) {
    return "";
  }
};

// True for a CSS background-image target collected on a social page.
const isBackgroundImageTarget = (el) =>
  Boolean(el && el.tagName !== "IMG" && el.dataset && el.dataset.rinseBgUrl);

// Resolve the best URL for an image target: srcset, lazy-load attributes, then
// src. CSS background-image targets carry their URL in data-rinse-bg-url.
const resolveImageUrl = (img) => {
  if (!img) return "";
  if (img.tagName !== "IMG") {
    return normalizeImageCandidate(img.dataset && img.dataset.rinseBgUrl);
  }
  const candidates = [];
  const big = largestSrcsetUrl(img.getAttribute("srcset") || img.getAttribute("data-srcset"));
  if (big) candidates.push(big);
  candidates.push(
    img.currentSrc,
    img.getAttribute("data-iurl"),
    img.getAttribute("data-src"),
    img.getAttribute("data-original"),
    img.getAttribute("data-lazy-src"),
    img.getAttribute("src")
  );
  for (const raw of candidates) {
    const value = normalizeImageCandidate(raw);
    if (value) return value;
  }
  return "";
};

// CAPTCHA widgets use distorted text images. Their pixel statistics can look
// synthetic to an AI image detector, so the extension must never judge, label,
// or hide them. Detect CAPTCHA images from their URL, DOM markers, nearby
// text, and nearby answer input.
const CAPTCHA_URL_RE = /captcha|recaptcha|hcaptcha|turnstile|funcaptcha|arkoselabs|geetest|keycaptcha|verify[-_]?(?:image|human)|image[-_]?verification/i;
const CAPTCHA_HINT_RE = /captcha|recaptcha|hcaptcha|turnstile|funcaptcha|arkose|geetest|keycaptcha|verification[-_ ]?(?:code|image)|image[-_ ]?verification|security[-_ ]?(?:code|check)|human[-_ ]?verification|robot[-_ ]?check|anti[-_ ]?bot/i;
const CAPTCHA_TEXT_RE = /\b(?:captcha|recaptcha|hcaptcha|i(?:'m| am) not a robot|not a robot|human verification|image verification|security check|verification code|security code|enter (?:the |this )?(?:code|characters|letters|numbers|digits|text|word)|type (?:the |these )?(?:code|characters|letters|numbers|digits|text|word)|what (?:does|do) (?:this|the) (?:image|picture|text) (?:say|read)|solve (?:the |this )?(?:puzzle|captcha)|prove (?:that )?you(?:'re| are) human)\b/i;
const CAPTCHA_ATTRS = ["id", "class", "name", "alt", "title", "aria-label", "data-testid", "data-sitekey", "placeholder"];

const captchaAttrsMatch = (el) => {
  if (!el || !el.getAttribute) return false;
  for (const attr of CAPTCHA_ATTRS) {
    const value = el.getAttribute(attr);
    if (value && CAPTCHA_HINT_RE.test(value)) return true;
  }
  return false;
};

const isCaptchaTarget = (el) => {
  if (!el || el.nodeType !== 1) return false;
  try {
    const host = (window.location && window.location.hostname) || "";
    if (/recaptcha|hcaptcha|turnstile|captcha|funcaptcha|arkoselabs|geetest/i.test(host)) return true;
    const url = resolveImageUrl(el) || "";
    if (url && !url.startsWith("data:") && CAPTCHA_URL_RE.test(url)) return true;
    if (captchaAttrsMatch(el)) return true;
    let node = el;
    for (let depth = 0; depth < 4 && node; depth++) {
      const parent = node.parentElement;
      if (!parent) break;
      if (captchaAttrsMatch(parent)) return true;
      let text = "";
      try { text = parent.textContent || ""; } catch (e) { text = ""; }
      if (text.length <= 700 && CAPTCHA_TEXT_RE.test(text)) return true;
      const fields = parent.querySelectorAll ? parent.querySelectorAll("input, textarea, select") : [];
      for (const field of fields) {
        if (captchaAttrsMatch(field)) return true;
        const ph = field.getAttribute("placeholder") || "";
        if (ph && CAPTCHA_TEXT_RE.test(ph)) return true;
        const ac = field.getAttribute("autocomplete") || "";
        if (/captcha/i.test(ac)) return true;
      }
      node = parent;
    }
  } catch (e) { /* keep scanning on DOM errors */ }
  return false;
};

const imageDimensions = (img) => {
  if (!img) return { width: 0, height: 0 };
  let rect = { width: 0, height: 0 };
  try { rect = img.getBoundingClientRect(); } catch (e) { /* not laid out */ }
  return {
    width: img.naturalWidth || img.width || Math.round(rect.width) || 0,
    height: img.naturalHeight || img.height || Math.round(rect.height) || 0
  };
};

const isScannableImage = (img) => {
  if (!img || (img.tagName !== "IMG" && !isBackgroundImageTarget(img))) return false;
  if (img.dataset.rinseImgScanned === "1") return false;
  if (img.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-hud")) return false;
  if (img.tagName === "IMG") {
    // Do not scan an image before its pixels have loaded. A lazy/profile-grid
    // image scanned while still loading would be judged on a blank canvas and
    // marked done forever; wait for the load event to trigger the scan.
    if (!img.complete) return false;
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (w < 50 || h < 50) return false;
    if (!resolveImageUrl(img) || isCaptchaTarget(img)) return false;
    return true;
  }
  // CSS background-image targets have no natural size: use their layout box.
  let rw = 0;
  let rh = 0;
  try {
    const rect = img.getBoundingClientRect();
    rw = rect.width || 0;
    rh = rect.height || 0;
  } catch (e) { /* not laid out */ }
  if (rw < 50 || rh < 50) return false;
  if (!resolveImageUrl(img) || isCaptchaTarget(img)) return false;
  return true;
};

// ── Shadow DOM ────────────────────────────────────────────────────────
// Brave Search, Google and many web components keep their image grids inside
// shadow roots. A plain document query cannot see them, and the observer on
// <body> never fires for them - which is why a detail view opened from a
// search result could show pictures that were never scanned.
const seenShadowRoots = new WeakSet();
let shadowObserver = null;

const watchShadowRoot = (root) => {
  if (typeof MutationObserver === "undefined") return;
  try {
    if (!shadowObserver) {
      shadowObserver = new MutationObserver(() => scheduleNewMediaScan());
    }
    shadowObserver.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset"]
    });
  } catch (e) { /* closed or unsupported root */ }
};

// CSS-painted pictures on social feeds: <div role="img">, inline style
// background-image, etc. Skip wrappers that already contain an <img> so the
// same picture is not scanned twice.
const collectBackgroundImages = (scope) => {
  const out = [];
  let candidates = [];
  try {
    candidates = scope.querySelectorAll('[role="img"], [style*="background-image"], [style*="background:"]');
  } catch (e) {
    return out;
  }
  for (const el of candidates) {
    if (!el || el.tagName === "IMG") continue;
    if (el.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-hud, .aegis-ai-overlay")) continue;
    const bg = cssBackgroundImageUrl(el);
    if (!bg) {
      if (el.dataset && el.dataset.rinseBgUrl) delete el.dataset.rinseBgUrl;
      continue;
    }
    if (el.dataset) el.dataset.rinseBgUrl = bg;
    if (isScannableImage(el)) out.push(el);
  }
  return out;
};

// Every image target on the page (real <img> and CSS background images),
// including the ones inside open shadow roots.
const collectAllImages = (root, out) => {
  const list = out || [];
  const scope = root || document;
  try {
    const imgs = scope.querySelectorAll("img");
    for (const img of imgs) list.push(img);
    for (const bgEl of collectBackgroundImages(scope)) list.push(bgEl);
    const all = scope.querySelectorAll("*");
    for (const el of all) {
      const shadow = el.shadowRoot;
      if (!shadow) continue;
      if (!seenShadowRoots.has(shadow)) {
        seenShadowRoots.add(shadow);
        watchShadowRoot(shadow);
      }
      collectAllImages(shadow, list);
    }
  } catch (e) { /* detached root */ }
  return list;
};

const collectScannableImages = () => collectAllImages().filter(isScannableImage);

// Mark the media tile so "Hide AI content" hides the whole card, not just the
// <img> (which would leave an empty box behind).
const markImageContainer = (img, score, isFlagged) => {
  img.classList.add(score >= IMAGE_AI_THRESHOLD ? "aegis-image-highlight-ai" : "aegis-image-highlight-suspected");
  if (!isFlagged) return;
  let box = img.closest("figure, picture, a");
  if (!box) {
    const parent = img.parentElement;
    if (parent && parent.querySelectorAll("img").length === 1) {
      box = parent;
    }
  }
  if (box && box !== img && !box.classList.contains("aegis-ai-media-box")) {
    box.classList.add("aegis-ai-media-box");
  }
};

// One-time visible notice when the backend refuses the request (wrong or
// missing API key, forbidden origin). Without it a rejected key looks exactly
// like "nothing was AI", which is worse than an error.
let backendErrorNoticeShown = false;
const showBackendErrorNotice = (message) => {
  if (backendErrorNoticeShown) return;
  backendErrorNoticeShown = true;
  try {
    injectStyles();
    const el = document.createElement("div");
    el.className = "aegis-backend-error";
    el.textContent = `RINSE detector error: ${message}`;
    el.style.cssText = "position:fixed;bottom:20px;left:20px;z-index:2147483647;max-width:420px;padding:10px 14px;border-radius:8px;background:rgba(17,24,39,0.96);color:#FCA5A5;font:12px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,0.35);border:1px solid rgba(220,38,38,0.5)";
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 12000);
  } catch (e) { /* page blocked DOM changes */ }
};

// Badge/overlay nodes are reused per image, so a page-label hit followed by a
// detector confirmation updates the label instead of stacking a second badge.
const imageDomRefs = new WeakMap();
// The verdict that produced an image's badge, so a page that re-renders a tile
// (React, virtual lists) can get its badge and hide classes back without a new
// scan and without asking the user to reload.
const imageVerdicts = new WeakMap();
// Retry bookkeeping for images that could not be scanned yet.
const imageScanTries = new WeakMap();
const imageScanRetryAt = new WeakMap();
const IMAGE_SCAN_MAX_TRIES = 6;
const IMAGE_RETRY_DELAY_MS = 8000;

// Images that carry a red square, so the live tick can keep the square the
// same size as the image after the page reflows.
const overlaidImages = new Set();

// The square covers exactly the painted image, not the whole wrapper: grid
// tiles and tweets often hold padding, a caption or a second image.
const refreshImageOverlay = (img) => {
  const refs = imageDomRefs.get(img);
  if (!refs || (!refs.overlay && !refs.badge)) return;
  if (!img.isConnected || !img.parentElement) {
    overlaidImages.delete(img);
    return;
  }
  const box = img.parentElement.getBoundingClientRect();
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) {
    if (refs.overlay) refs.overlay.style.display = "none";
    if (refs.badge) refs.badge.style.display = "none";
    return;
  }
  if (refs.overlay) {
    refs.overlay.style.display = "flex";
    refs.overlay.style.top = `${rect.top - box.top}px`;
    refs.overlay.style.left = `${rect.left - box.left}px`;
    refs.overlay.style.width = `${rect.width}px`;
    refs.overlay.style.height = `${rect.height}px`;
    refs.overlay.style.setProperty("--rinse-overlay-font", `${Math.round(Math.min(30, Math.max(11, rect.height * 0.2)))}px`);
  }
  if (refs.badge) {
    refs.badge.style.display = "inline-flex";
    refs.badge.style.top = `${rect.top - box.top + 8}px`;
    refs.badge.style.left = `${rect.left - box.left + 8}px`;
  }
};

// An image gets an AI label from the SUSPICIOUS tier (69+): amber "AI?" for
// 69-79, red "AI" for 80+ (or a named generator / watermark marker).
// Clean images get no label.
const IMAGE_FLAG_THRESHOLD = 69;
const IMAGE_AI_THRESHOLD = 80;
const imageFlagThreshold = () => IMAGE_FLAG_THRESHOLD;

const renderImageVerdict = (img, item, showBadges, restamp) => {
  const score = typeof item.score === "number" ? item.score : 0;
  const isFlagged = score >= imageFlagThreshold() || Boolean(item.providerBlocked);
  const isAi = score >= IMAGE_AI_THRESHOLD || Boolean(item.providerBlocked);
  imageVerdicts.set(img, item);
  if (item.src) img.dataset.rinseScanUrl = item.src;

  if (!isFlagged) {
    // Clean or uncertain verdict: remove any earlier AI mark on this node.
    img.classList.remove("aegis-provider-blocked", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
    delete img.dataset.rinseProvider;
    let refs = imageDomRefs.get(img);
    if (refs && refs.overlay) {
      try { refs.overlay.remove(); } catch (e) { /* detached */ }
      refs.overlay = null;
    }
    const box = img.closest("figure, picture, a");
    if (box && box !== img) {
      box.classList.remove("aegis-provider-blocked", "aegis-ai-media-box", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
    }
    if (refs && refs.badge) {
      try { refs.badge.remove(); } catch (e) { /* detached */ }
      refs.badge = null;
    }
    if (!refs || (!refs.overlay && !refs.badge)) imageDomRefs.delete(img);
    overlaidImages.delete(img);
    return;
  }

  markImageContainer(img, score, true);
  // A named generator blocks the image on sight, independently of the
  // "Hide AI Content" switch. The tile wrapper is blocked too, so social
  // feeds do not leave an empty media card behind.
  if (item.providerBlocked) {
    img.classList.add("aegis-provider-blocked");
    img.dataset.rinseProvider = item.provider || "AI image generator";
    let box = img.closest("figure, picture, a");
    if (!box) {
      const parent = img.parentElement;
      if (parent && parent.querySelectorAll("img").length === 1) box = parent;
    }
    if (box && box !== img) box.classList.add("aegis-provider-blocked");
  }
  // A restamp only restores what the page dropped - it must not write the
  // scan memory again on every live tick.
  if (!restamp) rememberAi("images", imageFingerprint(img), item);
  if (!showBadges) return;
  const parent = img.parentElement;
  if (!parent || parent.classList.contains("aegis-media-container")) return;

  let refs = imageDomRefs.get(img);
  if (refs && refs.badge) {
    try { refs.badge.remove(); } catch (e) { /* detached */ }
    refs.badge = null;
  }
  // A rescan removes the overlay node, so a remembered one can be detached.
  if (refs && (!refs.overlay || !refs.overlay.isConnected)) {
    if (refs.overlay) refs.overlay = null;
  }
  if (!refs || !refs.overlay) {
    const overlay = document.createElement("div");
    overlay.setAttribute("data-rinse-ui", "overlay");
    if (getComputedStyle(parent).position === "static") {
      parent.style.position = "relative";
    }
    parent.appendChild(overlay);
    if (!refs) { refs = {}; imageDomRefs.set(img, refs); }
    refs.overlay = overlay;
    overlaidImages.add(img);
  }
  refs.overlay.className = `aegis-ai-overlay ${isAi ? "aegis-ai-overlay-ai" : "aegis-ai-overlay-suspected"}`;
  refs.overlay.title = `${isAi ? "AI generated" : "Suspected AI"} image - ${score}% confidence (RINSE).`;
  refreshImageOverlay(img);
};

// One image, in two stages:
//   1. Cheap local triage - alt text, caption, hashtags, link label, filename,
//      URL, page markup. If the page itself declares AI, the media is marked
//      and hidden at once, without waiting for the network.
//   2. Detector verdict - only then is the image sent to the detector; its
//      reading is merged with the page label and the badge updated in place.
//
// The on-device detector (public/ai-image-detector.js) runs between the two:
// it reads AI watermark/provenance markers out of the file bytes and scores
// the pixels with a small local model. Both are free (no scan allowance) and
// paint a badge before the network answers. Only a marker hit or a named
// generator blocks an image outright; the local pixel score is capped at
// SUSPICIOUS (79) because that head is a triage signal, not proof.
const LOCAL_IMAGE_MIN_SCORE = 55;
// Refilled by the live scanner, so local checks never stop for good.
let localImageScansLeft = 16;

const localImageDetector = () =>
  typeof RINSE_LOCAL_AI_IMAGE !== "undefined" ? RINSE_LOCAL_AI_IMAGE : null;

const requestLocalImageBytes = (url) =>
  new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ action: "fetchImageForLocalScan", url }, (response) => {
        if (chrome.runtime.lastError || !response || response.status !== "success") {
          resolve(null);
          return;
        }
        resolve(response);
      });
    } catch (e) {
      resolve(null);
    }
  });

const loadImageFromDataUrl = (dataUrl) =>
  new Promise((resolve) => {
    try {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = dataUrl;
    } catch (e) {
      resolve(null);
    }
  });

// { score, p } from the pixel model, { marker } from the file bytes, or null.
// A tainted canvas (cross-origin image without CORS) falls back to the bytes
// the background can fetch for the extension.
const scoreImageOnDevice = async (img, imageUrl) => {
  const detector = localImageDetector();
  if (!detector || localImageScansLeft <= 0) return null;
  localImageScansLeft--;
  try {
    let result = detector.scoreImage(img);
    if (result && result.tainted) {
      const bytes = await requestLocalImageBytes(imageUrl);
      if (!bytes) return null;
      if (bytes.marker && bytes.marker.hit) return { marker: bytes.marker, score: null };
      const el = await loadImageFromDataUrl(bytes.dataUrl);
      if (!el) return null;
      result = detector.scoreImage(el);
    }
    if (!result || result.tainted || typeof result.score !== "number") return null;
    return result;
  } catch (e) {
    return null;
  }
};

const onDeviceReason = (result) =>
  `On-device AI image model (60 pixel statistics, no network): ${result.score}% AI.`;
// One result entry per image element. A retry updates the existing entry (and
// clears its "unscanned" flag) instead of adding a duplicate to the page
// summary every time the backend was missed.
const imageItems = new WeakMap();
const commitImageItem = (img, item) => {
  const existing = imageItems.get(img);
  if (existing && scanResults.images.indexOf(existing) !== -1) {
    Object.assign(existing, item, { id: existing.id });
    if (typeof item.score === "number") delete existing.unscanned;
    return existing;
  }
  scanResults.images.push(item);
  imageItems.set(img, item);
  return item;
};

// An image that could not be scanned is left unmarked so the live scanner can
// try again; only a permanent refusal stops the retries.
const scheduleImageRetry = (img) => {
  const tries = (imageScanTries.get(img) || 0) + 1;
  imageScanTries.set(img, tries);
  if (tries >= IMAGE_SCAN_MAX_TRIES) return false;
  delete img.dataset.rinseImgScanned;
  imageScanRetryAt.set(img, Date.now() + IMAGE_RETRY_DELAY_MS * tries);
  return true;
};

const scanImageElement = async (img, showBadges) => {
  if (!extensionEnabled || !isAccountPaying(authState)) return null;
  if (!isScannableImage(img) || isCaptchaTarget(img)) return null;
  img.dataset.rinseImgScanned = "1";
  const imageUrl = resolveImageUrl(img);
  img.dataset.rinseScanUrl = imageUrl || "";

  // Automatic page scans stay entirely local: DOM/page labels plus the
  // on-device marker and pixel model. No website, HF, or localhost request.
  const local = inspectImageDOMContext(img);
  let item = null;
  if (local && local.score >= 90) {
    item = {
      id: "img-" + Math.random().toString(36).substr(2, 9),
      score: local.score,
      reasons: local.reasons,
      src: imageUrl,
      ...imageDimensions(img),
      page_label: true,
      provider: local.provider,
      providerBlocked: Boolean(local.providerBlocked)
    };
    item = commitImageItem(img, item);
    renderImageVerdict(img, item, showBadges);
    return item;
  }

  const onDevice = item || img.tagName !== "IMG" ? null : await scoreImageOnDevice(img, imageUrl);
  if (onDevice && onDevice.marker && onDevice.marker.hit) {
    item = {
      id: "img-" + Math.random().toString(36).substr(2, 9),
      score: 99,
      reasons: [onDevice.marker.reason],
      src: imageUrl,
      ...imageDimensions(img),
      provider: onDevice.marker.provider,
      providerBlocked: true,
      onDevice: true
    };
    item = commitImageItem(img, item);
    renderImageVerdict(img, item, showBadges);
    return item;
  }

  let score = 8;
  let reasons = ["Local image scan: no AI markers or strong signals found."];
  if (local) {
    score = Math.max(score, local.score);
    reasons = [...local.reasons];
  }
  if (onDevice && typeof onDevice.score === "number" && onDevice.score >= LOCAL_IMAGE_MIN_SCORE) {
    score = Math.max(score, onDevice.score);
    reasons = [...new Set([...(local ? local.reasons : []), onDeviceReason(onDevice)])];
  }

  item = {
    id: "img-" + Math.random().toString(36).substr(2, 9),
    score,
    reasons,
    src: imageUrl,
    ...imageDimensions(img),
    provider: local && local.provider ? local.provider : undefined,
    providerBlocked: Boolean(local && local.providerBlocked),
    onDevice: Boolean(onDevice),
    localOnly: true
  };
  item = commitImageItem(img, item);
  renderImageVerdict(img, item, showBadges);
  return item;
};

// ── Viewport scan queue ────────────────────────────────────────────────
// Only images near the screen are sent to the detector. Scrolling loads the
// rest. This keeps a 100-image search page down to the ~10 actually seen.
let showInlineBadgesPref = true;
const IMAGE_QUEUE_CONCURRENCY = 6;
const imageQueue = [];
const imageInFlight = new Set();
let imageScanActive = 0;

const pumpImageQueue = () => {
  while (imageScanActive < IMAGE_QUEUE_CONCURRENCY && imageQueue.length) {
    const img = imageQueue.shift();
    if (!img || !isScannableImage(img)) {
      imageInFlight.delete(img);
      continue;
    }
    imageScanActive++;
    scanImageElement(img, showInlineBadgesPref)
      .catch(() => null)
      .finally(() => {
        imageScanActive--;
        imageInFlight.delete(img);
        try {
          chrome.runtime.sendMessage({
            action: "updateBadge",
            count: scanResults.images.filter((i) => i.score && i.score >= imageFlagThreshold()).length
          });
        } catch (e) { /* extension context gone */ }
        pumpImageQueue();
      });
  }
};

const enqueueImageScan = (img) => {
  if (!extensionEnabled || !isAccountPaying(authState)) return;
  if (!img || imageInFlight.has(img) || !isScannableImage(img)) return;
  imageInFlight.add(img);
  imageQueue.push(img);
  pumpImageQueue();
};

let imageViewportObserver = null;
const observeImagesForScan = (images) => {
  if (!images || !images.length) return;
  if (typeof IntersectionObserver === "undefined") {
    images.forEach(enqueueImageScan);
    return;
  }
  if (!imageViewportObserver) {
    imageViewportObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        imageViewportObserver.unobserve(entry.target);
        enqueueImageScan(entry.target);
      }
    }, { rootMargin: "300px" });
  }
  images.forEach((img) => imageViewportObserver.observe(img));
};

// Lazy-loaded images (Google Images, infinite social feeds) are not in the DOM
// at scan time. Watch for new nodes and scan them in the background.
let mediaObserver = null;
let newMediaTimer = null;

const scanNewMedia = () => {
  if (!extensionEnabled || !isAccountPaying(authState)) return;
  scheduleVideoLabelScan();
  const images = collectScannableImages();
  if (!images.length) return;
  // Near-viewport images are queued; the rest wait for a scroll.
  observeImagesForScan(images);
};

const scheduleNewMediaScan = () => {
  clearTimeout(newMediaTimer);
  newMediaTimer = setTimeout(scanNewMedia, 900);
};

const observeNewMedia = () => {
  if (mediaObserver || typeof MutationObserver === "undefined" || !document.body) return;
  mediaObserver = new MutationObserver((mutations) => {
    let mediaChanged = false;
    for (const m of mutations) {
      if (m.addedNodes && m.addedNodes.length) {
        mediaChanged = true;
      } else if (m.type === "attributes" && m.target && m.target.tagName === "IMG") {
        // Infinite feeds reuse one <img> node and swap its src: the old verdict
        // no longer describes the picture on screen, so scan again.
        mediaChanged = true;
      }
    }
    // Posts and videos on X mount late or get re-rendered while scrolling;
    // check them right away instead of waiting for the slow live-scan tick.
    scheduleVideoLabelScan();
    if (mediaChanged) scheduleNewMediaScan();
  });
  mediaObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "srcset"]
  });
};

// Images that were still loading when the page was scanned are skipped by the
// size check, and a node added early never fires again. Scan again when any
// image finishes decoding (X, Instagram and other infinite feeds attach the
// real image long after the element enters the DOM).
document.addEventListener(
  "load",
  (event) => {
    const el = event.target;
    if (!el || el.tagName !== "IMG") return;
    if (el.dataset.rinseImgScanned === "1") return;
    scheduleNewMediaScan();
  },
  true
);

// ── Scan memory ────────────────────────────────────────────────────────
// Everything a scan flags is remembered per page. A rescan (shortcut or the
// popup button) hides those items at once with the old verdict, instead of
// showing the page clean until the detector answers again.
const AI_MEMORY_KEY = "aiMemory";
const AI_MEMORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AI_MEMORY_MAX_PAGES = 50;
let aiMemory = {};
let aiMemoryLoaded = false;
let aiMemorySaveTimer = null;

const currentPageKey = () => {
  try {
    return `${window.location.origin}${window.location.pathname}`;
  } catch (e) {
    return window.location.href;
  }
};

const imageFingerprint = (img) => {
  const url = resolveImageUrl(img);
  return url ? url.split("#")[0] : "";
};

const videoFingerprint = (vid) => {
  const src = vid.currentSrc || vid.src || "";
  return videoCacheIdentity(vid, src);
};

const textFingerprint = (text) => (text || "").replace(/\s+/g, " ").trim().slice(0, 160);

const loadAiMemory = () => new Promise((resolve) => {
  try {
    chrome.storage.local.get([AI_MEMORY_KEY], (res) => {
      aiMemory = (res && res[AI_MEMORY_KEY]) || {};
      aiMemoryLoaded = true;
      resolve(aiMemory);
    });
  } catch (e) {
    aiMemoryLoaded = true;
    resolve(aiMemory);
  }
});

const saveAiMemory = () => {
  clearTimeout(aiMemorySaveTimer);
  aiMemorySaveTimer = setTimeout(() => {
    const keys = Object.keys(aiMemory);
    if (keys.length > AI_MEMORY_MAX_PAGES) {
      keys
        .sort((a, b) => (aiMemory[b].updatedAt || 0) - (aiMemory[a].updatedAt || 0))
        .slice(AI_MEMORY_MAX_PAGES)
        .forEach((k) => delete aiMemory[k]);
    }
    try {
      chrome.storage.local.set({ [AI_MEMORY_KEY]: aiMemory });
    } catch (e) { /* extension context gone */ }
  }, 1200);
};

const rememberAi = (kind, fp, item) => {
  if (!aiMemoryLoaded || !fp || !item || !(item.score > 0)) return;
  const key = currentPageKey();
  const page = aiMemory[key] || (aiMemory[key] = { images: {}, videos: {}, text: {} });
  if (!page[kind]) page[kind] = {};
  page[kind][fp] = {
    at: Date.now(),
    item: {
      score: item.score,
      reasons: item.reasons || [],
      tier: item.tier,
      src: item.src,
      snippet: item.snippet,
      provider: item.provider,
      providerBlocked: item.providerBlocked,
      label: item.label,
      storyscope: item.storyscope
    }
  };
  page.updatedAt = Date.now();
  saveAiMemory();
};

const rememberedEntry = (kind, fp) => {
  if (!aiMemoryLoaded || !fp) return null;
  const page = aiMemory[currentPageKey()];
  const entry = page && page[kind] ? page[kind][fp] : null;
  if (!entry || Date.now() - (entry.at || 0) > AI_MEMORY_MAX_AGE_MS) return null;
  return entry;
};

// Draw/update the video badge and mark the video tile so "Hide AI content"
// removes the whole player, not just the pixels. Badge nodes are reused per
// player, so a second verdict updates the label instead of stacking badges.
const videoDomRefs = new WeakMap();
const videoVerdicts = new WeakMap();
const renderVideoVerdict = (vid, item) => {
  if (!vid || !item || !(item.score > 0)) return;
  const tier = item.tier || "";
  vid.dataset.rinseVideoScore = String(item.score);
  vid.dataset.rinseVideoSrc = vid.currentSrc || vid.src || (vid.querySelector("source") ? vid.querySelector("source").src : "");
  videoVerdicts.set(vid, item);
  markVideoContainer(vid, item.score);
  rememberAi("videos", videoFingerprint(vid), item);
  if (!showInlineBadgesPref) return;

  let badge = videoDomRefs.get(vid);
  if (!badge || !badge.isConnected) {
    const parent = vid.parentElement;
    if (!parent) return;
    if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
    badge = document.createElement("span");
    badge.className = "aegis-badge aegis-media-badge";
    badge.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openDiagnosticDrawer(item, "video");
    });
    parent.appendChild(badge);
    videoDomRefs.set(vid, badge);
  }
  const isAi = tier === "SYNTHETIC_AI" || item.score >= 70;
  badge.className = `aegis-badge ${isAi ? "aegis-badge-ai" : "aegis-badge-suspected"} aegis-media-badge`;
  badge.textContent = `AI VIDEO ${item.score}%`;
};

// Drop everything a previous verdict painted on this video node. Used when a
// feed reuses the same <video> element for a different clip.
const resetVideoVerdict = (vid) => {
  const badge = videoDomRefs.get(vid);
  if (badge) {
    try { badge.remove(); } catch (e) { /* detached */ }
    videoDomRefs.delete(vid);
  }
  videoVerdicts.delete(vid);
  delete vid.dataset.rinseVideoChecked;
  delete vid.dataset.rinseVideoScore;
  delete vid.dataset.rinseVideoSrc;
  const box = vid.closest("figure, picture, [data-testid='tweet'], article");
  if (box && box !== vid) {
    box.classList.remove("aegis-image-highlight-ai", "aegis-image-highlight-suspected", "aegis-ai-media-box");
  }
};

// Automatic page-declared video label check (no frames, no network). This is
// what flags a Reel/Short as soon as the platform's own "AI content" label is
// visible, even though automatic full video scanning stays on-demand.
const scanVideoLabels = () => {
  if (!extensionEnabled) return 0;
  let count = 0;
  let videos = [];
  try { videos = Array.from(document.querySelectorAll("video")); } catch (e) { return 0; }
  for (const vid of videos) {
    try {
      if (vid.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-hud")) continue;
      const srcNow = vid.currentSrc || vid.src || (vid.querySelector("source") ? vid.querySelector("source").src : "");
      // The same node now plays a different clip: forget the old verdict.
      if (vid.dataset.rinseVideoSrc && srcNow && vid.dataset.rinseVideoSrc !== srcNow) {
        resetVideoVerdict(vid);
      }
      // X and other feeds replace the player wrapper while scrolling and drop
      // the badge. Put back the verdict we already have for this element.
      const known = videoVerdicts.get(vid);
      if (known && known.score > 0) {
        const badge = videoDomRefs.get(vid);
        if (!badge || !badge.isConnected) {
          renderVideoVerdict(vid, known);
          count += 1;
        }
      }
      const labelHit = inspectVideoDOMContext(vid);
      if (!labelHit || labelHit.score < 90) continue;
      const existingScore = Number(vid.dataset.rinseVideoScore || 0);
      const existingBadge = videoDomRefs.get(vid);
      if (existingScore >= labelHit.score && existingBadge && existingBadge.isConnected) continue;
      const src = vid.currentSrc || vid.src || (vid.querySelector("source") ? vid.querySelector("source").src : "");
      const item = {
        id: "vid-" + Math.random().toString(36).substr(2, 9),
        score: labelHit.score,
        reasons: labelHit.reasons,
        src: src,
        page_label: true,
        width: vid.videoWidth || vid.width || 640,
        height: vid.videoHeight || vid.height || 360
      };
      const prev = scanResults.videos.find((i) => i && i.page_label && i.src === item.src);
      if (prev) Object.assign(prev, item, { id: prev.id });
      else scanResults.videos.push(item);
      renderVideoVerdict(vid, item);
      vid.dataset.rinseVideoChecked = "1";
      count += 1;
    } catch (e) { /* detached or malformed player */ }
  }
  try { scanResults.stats.videos = Math.max(scanResults.stats.videos || 0, videos.length); } catch (e) {}
  return count;
};

// Resolve when the player has decoded data, or when the wait runs out.
// Debounced trigger for the checks above. X mounts tweets and videos late and
// re-renders them during scroll, so waiting for the 2 s live tick leaves a
// video unflagged until the next pass.
let videoLabelScanTimer = null;
const scheduleVideoLabelScan = (delay = 250) => {
  if (!extensionEnabled) return;
  if (videoLabelScanTimer) return;
  videoLabelScanTimer = setTimeout(() => {
    videoLabelScanTimer = null;
    if (!extensionEnabled || !isAccountPaying(authState)) return;
    scanVideoLabels();
  }, delay);
};

try {
  window.addEventListener("scroll", () => scheduleVideoLabelScan(300), { passive: true });
} catch (e) { /* page blocked listeners */ }

const waitForVideoReady = (vid, timeoutMs) => new Promise((resolve) => {
  if (vid.readyState >= 2 && !vid.error) return resolve(true);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    vid.removeEventListener("loadeddata", finish);
    vid.removeEventListener("canplay", finish);
    vid.removeEventListener("error", finish);
    resolve(vid.readyState >= 2 && !vid.error);
  };
  const timer = setTimeout(finish, timeoutMs);
  vid.addEventListener("loadeddata", finish);
  vid.addEventListener("canplay", finish);
  vid.addEventListener("error", finish);
});

// A <video> with no source yet gets one later (X attaches the stream after the
// post enters the viewport). Scan the page once more when that happens.
const videosWaitingForSource = new WeakSet();
let videoSourceRetryTimer = null;

const scheduleVideoSourceRetry = () => {
  if (videoSourceRetryTimer) return;
  videoSourceRetryTimer = setTimeout(() => {
    videoSourceRetryTimer = null;
    if (!extensionEnabled) return;
    performPageScan({ text: true, images: true, videos: true }).catch(() => {});
  }, 1500);
};

const watchVideoUntilReady = (vid) => {
  if (videosWaitingForSource.has(vid)) return;
  videosWaitingForSource.add(vid);
  const retry = () => {
    delete vid.dataset.rinseVideoChecked;
    scheduleVideoSourceRetry();
  };
  vid.addEventListener("loadeddata", retry, { once: true });
  vid.addEventListener("canplay", retry, { once: true });
};

const markVideoContainer = (vid, score) => {
  let box = vid.closest("figure, picture, [data-testid='tweet'], article");
  if (!box) box = vid.parentElement;
  if (!box || box === vid) return;
  box.classList.add(score >= 60 ? "aegis-image-highlight-ai" : "aegis-image-highlight-suspected");
  box.classList.add("aegis-ai-media-box");
};

// Re-apply remembered verdicts before any network work starts.
const applyRememberedAi = (options) => {
  if (!aiMemoryLoaded) return 0;
  let applied = 0;

  if (options.images) {
    for (const img of collectAllImages()) {
      if (!isScannableImage(img)) continue;
      const entry = rememberedEntry("images", imageFingerprint(img));
      if (!entry) continue;
      renderImageVerdict(img, { ...entry.item, id: "img-mem", src: imageFingerprint(img) }, showInlineBadgesPref);
      applied++;
    }
  }

  if (options.videos) {
    for (const vid of Array.from(document.querySelectorAll("video"))) {
      const entry = rememberedEntry("videos", videoFingerprint(vid));
      if (!entry) continue;
      const item = { ...entry.item, id: "vid-mem" };
      renderVideoVerdict(vid, item);
      if (scanResults && scanResults.videos) scanResults.videos.push(item);
      applied++;
    }
  }

  return applied;
};

// ── Live scanner ───────────────────────────────────────────────────────
// Pages keep changing after the first pass: feeds append cards, lazy images
// swap their src on reused nodes, and re-rendered tiles drop the badge and
// hide classes. A slow tick keeps the page covered, so the user never has to
// reload to get a badge or a hidden image.
const LIVE_SCAN_INTERVAL_MS = 2000;
const LOCAL_SCAN_PER_TICK = 16;
let liveScanTimer = null;

const needsRestamp = (img, item) => {
  if (!img.isConnected || !item) return false;
  if (item.providerBlocked && !img.classList.contains("aegis-provider-blocked")) return true;
  if (item.score >= imageFlagThreshold()) {
    const cls = item.score >= IMAGE_AI_THRESHOLD ? "aegis-image-highlight-ai" : "aegis-image-highlight-suspected";
    if (!img.classList.contains(cls)) return true;
    if (showInlineBadgesPref) {
      const refs = imageDomRefs.get(img);
      if (!refs || !refs.overlay || !refs.overlay.isConnected) return true;
    }
    // While "Hide AI Content" is on, the tile wrapper must carry the class
    // too, or a re-rendered card shows the image again.
    if (document.body.classList.contains("aegis-hide-ai-active")) {
      const box = img.closest("figure, picture, a");
      if (box && box !== img && !box.classList.contains("aegis-ai-media-box")) return true;
    }
  }
  return false;
};

// Drop everything the previous verdict painted on this node. Used when the
// same <img> now shows a different picture (infinite feeds swap src).
const resetImageVerdict = (img) => {
  delete img.dataset.rinseImgScanned;
  delete img.dataset.rinseScanUrl;
  delete img.dataset.rinseUnscannedUrl;
  imageVerdicts.delete(img);
  imageScanTries.delete(img);
  imageScanRetryAt.delete(img);
  img.classList.remove("aegis-provider-blocked", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
  const refs = imageDomRefs.get(img);
  if (refs) {
    try { refs.overlay.remove(); } catch (e) { /* detached */ }
    imageDomRefs.delete(img);
  }
  overlaidImages.delete(img);
  const box = img.closest("figure, picture, a");
  if (box && box !== img) {
    box.classList.remove("aegis-provider-blocked", "aegis-ai-media-box", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
  }
};

// Search engines and single-page apps open a result or a detail view without a
// page load. The URL changes, the view is replaced, and the old verdicts no
// longer describe what is on screen. A fresh pass keeps the new view covered.
let lastPageHref = null;
let pageChangeTimer = null;

const checkPageChange = () => {
  const href = location.href;
  if (lastPageHref === null) {
    lastPageHref = href;
    return false;
  }
  if (href === lastPageHref) return false;
  lastPageHref = href;
  if (pageChangeTimer) clearTimeout(pageChangeTimer);
  pageChangeTimer = setTimeout(() => {
    pageChangeTimer = null;
    if (!extensionEnabled) return;
    performPageScan().catch(() => {});
  }, 800);
  return true;
};

const liveScanTick = () => {
  if (!extensionEnabled || document.visibilityState === "hidden") return;
  if (!isAccountPaying(authState)) return;
  checkPageChange();
  // The on-device model gets a fresh budget each tick instead of a hard total
  // cap, so a long-lived page keeps its local checks.
  localImageScansLeft = LOCAL_SCAN_PER_TICK;
  const now = Date.now();
  const images = collectAllImages();
  for (const img of images) {
    if (!img || (img.tagName !== "IMG" && !isBackgroundImageTarget(img))) continue;
    if (img.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-hud")) continue;
    const currentUrl = resolveImageUrl(img);
    if (!currentUrl) continue;
    if (isCaptchaTarget(img)) {
      if (img.dataset.rinseImgScanned === "1" || imageVerdicts.has(img) ||
          img.classList.contains("aegis-image-highlight-ai") ||
          img.classList.contains("aegis-image-highlight-suspected") ||
          img.classList.contains("aegis-provider-blocked")) {
        resetImageVerdict(img);
      }
      continue;
    }
    const scannedUrl = img.dataset.rinseScanUrl;
    if (scannedUrl && scannedUrl !== currentUrl) resetImageVerdict(img);

    const memoryEntry = aiMemoryLoaded ? rememberedEntry("images", imageFingerprint(img)) : null;
    const verdict = imageVerdicts.get(img) || (memoryEntry && memoryEntry.item) || null;

    // Give back anything the page dropped, even while a retry is pending: the
    // badge and the hide classes belong to the verdict we already have.
    if (verdict && needsRestamp(img, verdict)) {
      renderImageVerdict(img, verdict, showInlineBadgesPref, true);
    }
    if (img.dataset.rinseImgScanned === "1") continue;
    if (now < (imageScanRetryAt.get(img) || 0)) continue;
    if (!isScannableImage(img)) continue;
    enqueueImageScan(img);
  }
  // Keep page-declared video labels flagged when the label/player mounts late
  // or the feed re-renders the post.
  scanVideoLabels();
  // Keep every red square the same size as its image after a reflow, and
  // forget the ones whose image left the page.
  for (const img of overlaidImages) {
    if (!img.isConnected) {
      overlaidImages.delete(img);
      continue;
    }
    refreshImageOverlay(img);
  }
};

const startLiveScan = () => {
  if (liveScanTimer || !extensionEnabled) return;
  liveScanTimer = setInterval(liveScanTick, LIVE_SCAN_INTERVAL_MS);
};

const stopLiveScan = () => {
  if (!liveScanTimer) return;
  clearInterval(liveScanTimer);
  liveScanTimer = null;
};

try {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") liveScanTick();
  });
} catch (e) { /* page blocked listeners */ }

try {
  window.addEventListener("resize", () => {
    for (const img of overlaidImages) refreshImageOverlay(img);
  }, { passive: true });
} catch (e) { /* page blocked listeners */ }

const performPageScan = async (options = { text: true, images: true, videos: true }) => {
  // RINSE's own website is full of self-referential demo copy ("AI 87%" badges,
  // how-it-works bullets) that every heuristic here is built to flag — never
  // scan it, and report the skip instead of a fabricated clean page.
  if (isSkippedHost()) {
    scanResults = skippedPageResult();
    try {
      chrome.runtime.sendMessage({ action: "updateBadge", count: 0 });
    } catch (e) {
      // Extension context gone — nothing to update
    }
    return scanResults;
  }

  // A signed-in RINSE account on a paid plan is required. Without one the
  // extension does nothing on the page — no metadata triage, no badges, no hiding.
  const auth = await getAuthState();
  if (!auth.signedIn) {
    scanResults = {
      text: [],
      images: [],
      videos: [],
      score: 100,
      scannedAt: null,
      notSignedIn: true,
      vibecoded: {
        isVibecoded: false,
        reasons: [],
        hasPurpleGradient: false,
        hasBubbleHeader: false
      }
    };
    document.querySelectorAll(".aegis-badge, .aegis-image-overlay-text, .aegis-ai-overlay").forEach(e => e.remove());
    document.body.classList.remove("aegis-hide-ai-active");
    try {
      chrome.runtime.sendMessage({ action: "updateBadge", count: 0 });
    } catch (e) {
      // Extension context gone
    }
    return scanResults;
  }
  if (!isAccountPaying(auth)) {
    scanResults = {
      text: [],
      images: [],
      videos: [],
      score: 100,
      scannedAt: null,
      notPaying: true,
      vibecoded: {
        isVibecoded: false,
        reasons: [],
        hasPurpleGradient: false,
        hasBubbleHeader: false
      }
    };
    document.querySelectorAll(".aegis-badge, .aegis-image-overlay-text, .aegis-ai-overlay").forEach(e => e.remove());
    document.querySelectorAll(".aegis-highlight-ai, .aegis-highlight-suspected, .aegis-image-highlight-ai, .aegis-image-highlight-suspected").forEach(e => {
      e.classList.remove("aegis-highlight-ai", "aegis-highlight-suspected", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
    });
    document.body.classList.remove("aegis-hide-ai-active");
    try {
      chrome.runtime.sendMessage({ action: "updateBadge", count: 0 });
    } catch (e) {
      // Extension context gone
    }
    return scanResults;
  }

  injectStyles();
  const purpleGradientResult = detectPurpleGradient();
  const bubbleHeaderResult = detectBubbleHeader();
  const isVibecoded = purpleGradientResult.detected || bubbleHeaderResult.detected;

  const vibecodedData = {
    isVibecoded: isVibecoded,
    reasons: [],
    hasPurpleGradient: purpleGradientResult.detected,
    hasBubbleHeader: bubbleHeaderResult.detected
  };

  if (purpleGradientResult.detected) {
    vibecodedData.reasons.push(`Purple/violet CSS gradient styling on '${purpleGradientResult.element}'`);
  }
  if (bubbleHeaderResult.detected) {
    vibecodedData.reasons.push(`Rounded pill/bubble announcement header in hero: "${bubbleHeaderResult.text}"`);
  }

  const settingsResult = await new Promise((resolve) => {
    try {
      chrome.storage.local.get(["settings"], (res) => resolve(res ? res.settings : null));
    } catch (e) {
      resolve(null);
    }
  });
  if (settingsResult && typeof settingsResult.sensitivity === "number") {
    scanSensitivity = settingsResult.sensitivity;
  }
  const showVibe = (settingsResult && settingsResult.showVibecodedAlert !== undefined) ? settingsResult.showVibecodedAlert : false;
  const showBadges = (settingsResult && settingsResult.showInlineBadges !== undefined) ? settingsResult.showInlineBadges : true;

  const existingVibeBar = document.getElementById("aegis-vibecoded-top-bar");
  if (existingVibeBar && (!isVibecoded || !showVibe)) {
    existingVibeBar.remove();
    document.body.style.marginTop = "0px";
    document.body.style.transition = "";
  }

  if (isVibecoded && showVibe) {
    showVibecodedNotification();
  }

  scanResults = {
    text: [],
    images: [],
    videos: [],
    score: 100,
    scannedAt: Date.now(),
    // What the pass actually touched, so the popup can show that images were
    // sent to the detector (and not silently skipped).
    stats: { images: 0, imageErrors: 0, videos: 0 },
    vibecoded: vibecodedData
  };

  // Images that were already scanned are skipped on this pass (they keep
  // their badge), so their verdicts are carried over. Without this a rescan
  // left the page summary empty while the badges stayed on screen.
  for (const img of collectAllImages()) {
    const item = imageItems.get(img);
    if (item && img.isConnected) scanResults.images.push(item);
  }

  // A rescan clears the old badges so each image is rendered again. An image
  // already marked as scanned is not scanned a second time, so its badge is
  // kept - removing it would leave the media unlabelled. A video that turns
  // ready on the page triggers exactly this rescan, and social feeds are full
  // of them.
  document.querySelectorAll(".aegis-badge, .aegis-image-overlay-text, .aegis-ai-overlay").forEach((e) => {
    const host = e.parentElement;
    if (host && host.querySelector('img[data-rinse-img-scanned="1"]')) return;
    e.remove();
  });
  document.querySelectorAll(".aegis-highlight-ai, .aegis-highlight-suspected, .aegis-image-highlight-ai, .aegis-image-highlight-suspected").forEach(e => {
    e.classList.remove("aegis-highlight-ai", "aegis-highlight-suspected", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
  });

  // Instant pass: content flagged by an earlier scan of this page is hidden
  // again before the detector is asked anything.
  showInlineBadgesPref = showBadges;
  applyRememberedAi(options);

  let scannedCount = 0;
  let flaggedCount = 0;

  // A. Check if current domain is an AI generative workbench (ChatGPT, Claude, Gemini, DeepSeek, etc.)
  const isAiWorkbench = isAIGenerativeUrl(window.location.href);
  if (isAiWorkbench) {
    flaggedCount++;
    scanResults.text.push({
      id: "ai-workbench-flag",
      score: 100,
      reasons: [
        `Active browser domain matches known AI generative system: '${window.location.hostname}'`,
        "This portal is primarily used to converse with generative AI models or host AI-synthesized assets.",
        "Integrity score set to 0% (100% AI generated / AI interface workspace)."
      ],
      snippet: `Page loaded from ${window.location.hostname} (AI generative system).`,
      tagName: "body"
    });
  }

  // Text Scanner — StoryScope narrative-feature detector on the backend.
  if (options.text) {
    const textNodes = [];
    const elements = document.querySelectorAll("p, blockquote, article, li, span, h1, h2, h3");

    elements.forEach(el => {
      if (el.closest("header") || el.closest("footer") || el.closest("nav") || el.closest(".aegis-drawer") || el.classList.contains("aegis-badge") || el.closest(".aegis-floating-tooltip")) {
        return;
      }
      // Skip outer containers when a scanned descendant holds the text, so
      // each passage is sent to StoryScope once instead of once per wrapper.
      if (el.querySelector("p, blockquote, article, li, h1, h2, h3")) return;

      const text = el.innerText || el.textContent;
      if (text && text.trim().length >= STORYSCOPE_MIN_CHARS) {
        textNodes.push({ element: el, text: text });
      }
    });

    // Bound the number of StoryScope requests per page pass.
    const nodesToScan = textNodes.slice(0, 40);
    let textBackendFailed = false;
    const scanOneNode = async (node) => {
      scannedCount++;
      const remembered = rememberedEntry("text", textFingerprint(node.text));
      if (remembered) {
        return { node, item: { ...remembered.item, id: "text-mem" }, remembered: true };
      }
      if (textBackendFailed) return null;
      const result = await analyzeTextWithStoryScope(node.text);
      if (result.status !== "success") {
        // Stop after the first transport failure instead of firing 40 timeouts.
        if (!/too short|needs at least/i.test((result.reasons || []).join(" "))) textBackendFailed = true;
        return null;
      }
      if (!(result.score >= 50)) return null;
      const item = {
        id: "text-" + Math.random().toString(36).substr(2, 9),
        score: result.score,
        label: result.label,
        reasons: result.reasons,
        storyscope: result.storyscope,
        snippet: node.text.trim().slice(0, 150),
        tagName: node.element.tagName.toLowerCase()
      };
      return { node, item, remembered: false };
    };

    const outcomes = await mapLimit(nodesToScan, 2, scanOneNode);
    for (const outcome of outcomes) {
      if (!outcome || !outcome.item) continue;
      const { node, item, remembered } = outcome;
      if (outcome.item.id === "text-mem") {
        scanResults.text.push(item);
        node.element.classList.add(item.score >= 60 ? "aegis-highlight-ai" : "aegis-highlight-suspected");
      } else {
        flaggedCount++;
        scanResults.text.push(item);
        rememberAi("text", textFingerprint(node.text), item);
        node.element.classList.add(item.score >= 60 ? "aegis-highlight-ai" : "aegis-highlight-suspected");
      }
      if (showBadges) {
        const badge = document.createElement("span");
        badge.className = `aegis-badge ${item.score >= 60 ? "aegis-badge-ai" : "aegis-badge-suspected"}`;
        badge.textContent = `AI ${item.score}%`;
        badge.addEventListener("click", (e) => {
          e.stopPropagation();
          openDiagnosticDrawer(item, "text");
        });
        node.element.prepend(badge);
      }
    }
  }

  // Image Scanner - local only. Page labels, file markers, and the on-device
  // pixel model score every image. No website, HF, or localhost request.
  if (options.images) {
   try {
    showInlineBadgesPref = showBadges;
    const images = collectScannableImages();
    localImageScansLeft = Math.max(localImageScansLeft, images.length);
    scannedCount += images.length;
    scanResults.stats.images = images.length;
    const inViewport = (img) => {
      try {
        const r = img.getBoundingClientRect();
        return r.bottom > -300 && r.top < window.innerHeight + 300 && r.right > 0 && r.left < window.innerWidth;
      } catch (e) {
        return true;
      }
    };
    const visible = [];
    const later = [];
    images.forEach((img) => (inViewport(img) ? visible : later).push(img));
    // Scan every image now, starting with the ones on screen. Earlier versions
    // only scanned the first screen and left the rest waiting for a scroll, so
    // a 50-image results page reported about 20 findings.
    await mapLimit([...visible, ...later], IMAGE_QUEUE_CONCURRENCY, async (img) => {
      const item = await scanImageElement(img, showBadges);
      if (item && item.score >= imageFlagThreshold()) flaggedCount++;
    });
    scanResults.stats.imageErrors = scanResults.images.filter((i) => i.unscanned).length;
   } catch (imgErr) {
     console.warn("RINSE image pass failed:", imgErr && imgErr.message);
   }
  }

  // Page-declared AI labels on videos (e.g. Instagram's "AI content" line)
  // are detected automatically, without reading frames or calling the backend.
  if (options.videos) {
    scanVideoLabels();
  }

  // Video Scanner - automatic page scans skip videos. Videos are scanned only
  // on demand with Alt/Option + pointer, which uses a metered RINSE scan.
  if (options.videos && options.videoBackendScan === true) {
   try {
    const videos = Array.from(document.querySelectorAll("video, iframe"));
    scanResults.stats.videos = videos.length;

    // Cloud mode: the backend runs the full spatio-temporal ensemble on frames
    // extracted from real <video> elements. Local mode keeps the URL-substring
    // check below (the only offline signal available without a frame decoder).
    let cloudMode = false;
    try {
      const vSettings = await new Promise((resolve) => {
        chrome.storage.local.get(["settings"], (res) => resolve(res ? res.settings : null));
      });
      cloudMode = Boolean(vSettings && vSettings.apiMode === "cloud");
    } catch { cloudMode = false; }

    for (const vid of videos) {
      const src = vid.currentSrc || vid.src ||
        (vid.querySelector("source") ? vid.querySelector("source").src : "");

      scannedCount++;

      // 1. Local triage: page-declared AI labels (post text, player label,
      //    page markup). No frames and no network, so it hides at once.
      const labelHit = inspectVideoDOMContext(vid);
      if (labelHit && labelHit.score >= 90) {
        flaggedCount++;
        const labelItem = {
          id: "vid-" + Math.random().toString(36).substr(2, 9),
          score: labelHit.score,
          reasons: labelHit.reasons,
          src: src,
          page_label: true,
          width: vid.videoWidth || vid.width || 640,
          height: vid.videoHeight || vid.height || 360
        };
        scanResults.videos.push(labelItem);
        renderVideoVerdict(vid, labelItem);
        vid.dataset.rinseVideoChecked = "1";
        continue;
      }

      // The stream is attached late on X and similar players. Watch the
      // player and scan again when it has data, instead of dropping it.
      if (!src) {
        watchVideoUntilReady(vid);
        continue;
      }

      // Already flagged by an earlier scan of this page: the remembered verdict
      // is on screen, so do not spend another 20-40 s on the same clip.
      if (rememberedEntry("videos", videoFingerprint(vid))) continue;

      // 2. URL/substring check for known AI video hosts and terms. blob: URLs
      //    carry no host information, so they skip this check.
      const urlDetection = src.startsWith("blob:") || src.startsWith("data:")
        ? { score: 0, flags: [] }
        : detectAIVideo(src);
      const isSuspectVideo = urlDetection.score >= 55 || src.includes("synthesia") || src.includes("heygen");

      if (isSuspectVideo) {
        flaggedCount++;
        const item = {
          id: "vid-" + Math.random().toString(36).substr(2, 9),
          score: urlDetection.score,
          reasons: urlDetection.flags.length > 0
            ? urlDetection.flags
            : ["Injected synthesia/heygen frame container structures."],
          src: src,
          width: vid.width || 640,
          height: vid.height || 360
        };
        scanResults.videos.push(item);
        renderVideoVerdict(vid, item);
        continue;
      }

      // Cloud mode: extract frames from a real <video> element and run the
      // backend's temporal ensemble. Every video that gets a real verdict is
      // recorded; flagging/badging only happens at >= 55. Extraction failures
      // (CORS-tainted cross-origin players, un-decoded videos) are recorded
      // honestly as skipped with a reason instead of vanishing silently.
      if (cloudMode && vid.tagName === "VIDEO" && !vid.dataset.rinseVideoChecked) {
        vid.dataset.rinseVideoChecked = "1";
        // Wait for the player to decode its first frame; on X the blob stream
        // often arrives after the element is already in the DOM. Off-screen
        // players get a short wait so one slow feed cannot stall the scan.
        const readyTimeout = (() => {
          try {
            const r = vid.getBoundingClientRect();
            return r.top < window.innerHeight + 200 && r.bottom > -200 ? 12000 : 4000;
          } catch (e) {
            return 6000;
          }
        })();
        await waitForVideoReady(vid, readyTimeout);
        const capture = await extractVideoElementFrames(vid).catch(() => null);
        const frames = capture ? capture.frames : [];
        if (frames.length >= 6) {
          const res = await new Promise((resolve) => {
            try {
              chrome.runtime.sendMessage({
                action: "analyzeVideoFrames",
                frames,
                url: src,
                frameIntervalSeconds: capture.meanIntervalSeconds,
                videoSource: videoCacheIdentity(vid, src),
                videoDurationSeconds: capture.durationSeconds || undefined
              }, (r) => resolve(r || null));
            } catch { resolve(null); }
          });
          const id = "vid-" + Math.random().toString(36).substr(2, 9);
          const baseItem = {
            id: id,
            score: null,
            reasons: [],
            src: src,
            width: vid.videoWidth || vid.width || 640,
            height: vid.videoHeight || vid.height || 360
          };
          if (res && res.found && typeof res.score === "number") {
            // Only trust the score if we have valid temporal coherence data
            // (pwtf_metrics with coherence_p05). Without this, a high score
            // may be a false positive from compression/motion artifacts.
            const hasValidTemporalData =
              res.pwtf_metrics &&
              res.pwtf_metrics.coherence_p05 !== undefined &&
              res.pwtf_metrics.coherence_p05 !== null;
            
            // If score is in suspicious range (55-65) without valid temporal
            // data, don't flag it - it's likely a false positive.
            const trustScore = (
              res.score < 55 ||
              res.score > 65 ||
              hasValidTemporalData
            );
            
            // If score is suspicious but coherence floor didn't collapse
            // (p05 >= 0.25), don't flag as AI - real footage can trigger this.
            const coherenceCollapsed =
              hasValidTemporalData &&
              res.pwtf_metrics.coherence_p05 < 0.25;
            
            // The backend's tier is the source of truth (SYNTHETIC_AI /
            // SUSPICIOUS / UNCERTAIN / INCONCLUSIVE / AUTHENTIC_HUMAN). It
            // already enforces the false-positive guards before assigning a
            // decisive tier (the coherence floor must actually collapse,
            // corroboration requirements, temporal-evidence requirement for
            // 'authentic'), so flagging is tier-driven here - no duplicated
            // client-side gating that can disagree with the server.
            // The fallback tier computation only serves OLD backends that
            // don't send a tier yet.
            const tier = res.tier || (res.score >= 80 ? "SYNTHETIC_AI"
                          : res.score >= 69 ? "SUSPICIOUS"
                          : res.score >= 55 ? (coherenceCollapsed ? "SUSPICIOUS" : "UNCERTAIN")
                          : res.score >= 35 ? "INCONCLUSIVE"
                          : "AUTHENTIC_HUMAN");
            const shouldFlag = tier === "SYNTHETIC_AI" || tier === "SUSPICIOUS";

            const item = { ...baseItem, score: res.score, tier, confidence: res.confidence, reasons: res.reasons || [] };
            scanResults.videos.push(item);
            
            if (shouldFlag) {
              flaggedCount++;
              renderVideoVerdict(vid, item);
            }
          } else {
            // Backend reachable but analysis failed (undecodable stream,
            // server-side decoder missing, etc.) - show the real error.
            const errMsg = (res && res.error) || "Video analysis failed on the backend.";
            scanResults.videos.push({ ...baseItem, score: 0, reasons: [errMsg] });
            console.warn("RINSE video analysis error:", errMsg);
          }
        } else if (src && !src.startsWith("blob:") && !src.startsWith("data:")) {
          // Browser-side extraction failed (CORS-tainted cross-origin player
          // or an un-decoded <video>). Do not stay silent: send the direct
          // source URL to the backend - yt-dlp resolves platform links and
          // direct file URLs are downloaded and decoded server-side.
          // Collect page context for video provenance detection (matches image scan behavior)
          const videoContext = (() => {
            const ctx = {};
            // Check if video has a caption (e.g., Instagram/TikTok captions in data attributes or sibling elements)
            const parent = vid.parentElement;
            if (parent) {
              // Check for common caption/data attributes
              const captionAttrs = ['data-caption', 'aria-label', 'title'];
              for (const attr of captionAttrs) {
                const val = parent.getAttribute(attr);
                if (val && val.trim()) {
                  ctx.source_caption = val.trim().slice(0, 1000);
                  break;
                }
              }
              // Check for figcaption or sibling text
              const figure = parent.closest('figure');
              if (figure) {
                const cap = figure.querySelector('figcaption');
                if (cap && cap.innerText.trim()) {
                  ctx.source_caption = cap.innerText.trim().slice(0, 1000);
                }
              }
              // Page title as fallback context
              if (document.title && document.title.trim()) {
                ctx.page_title = document.title.trim().slice(0, 200);
              }
              try { ctx.page_url = window.location.href.slice(0, 500); } catch (e) {}
            }
            return ctx;
          })();
          
          const res = await new Promise((resolve) => {
            try {
              chrome.runtime.sendMessage({ 
                action: "analyzeVideoUrl", 
                url: src,
                context: videoContext
              }, (r) => resolve(r || null));
            } catch { resolve(null); }
          });
          if (res && res.found && typeof res.score === "number") {
            const id = "vid-" + Math.random().toString(36).substr(2, 9);
            const tier = res.tier || (res.score >= 80 ? "SYNTHETIC_AI"
                          : res.score >= 69 ? "SUSPICIOUS"
                          : res.score >= 55 ? "UNCERTAIN"
                          : res.score >= 35 ? "INCONCLUSIVE"
                          : "AUTHENTIC_HUMAN");
            const item = {
              id: id,
              score: res.score,
              tier,
              confidence: res.confidence,
              reasons: res.reasons || [],
              src: src,
              width: vid.videoWidth || vid.width || 640,
              height: vid.videoHeight || vid.height || 360
            };
            scanResults.videos.push(item);
                        if (res.score >= 55 && tier !== "INCONCLUSIVE") {
              flaggedCount++;
              renderVideoVerdict(vid, item);
            }
          } else {
            const errMsg = (res && res.error) || "Could not decode this video in the browser (cross-origin frame access is blocked), and server-side fetch failed. Download the clip and use the Playground upload instead.";
            scanResults.videos.push({
              id: "vid-" + Math.random().toString(36).substr(2, 9),
              score: 0,
              reasons: [errMsg],
              src: src,
              width: vid.videoWidth || vid.width || 640,
              height: vid.videoHeight || vid.height || 360
            });
          }
        } else {
          // blob:/data: stream the browser would not hand to the canvas
          // (protected media, no decoded frame). Say so instead of passing
          // the video off as clean.
          scanResults.videos.push({
            id: "vid-" + Math.random().toString(36).substr(2, 9),
            score: null,
            unscanned: true,
            reasons: [
              "This player did not give the extension a readable video stream (protected or not decoded yet), so no frame scan was possible."
            ],
            src: src,
            width: vid.videoWidth || vid.width || 640,
            height: vid.videoHeight || vid.height || 360
          });
        }
      }
    }
   } catch (vidErr) {
     console.warn("RINSE video pass failed:", vidErr && vidErr.message);
   }
  }

  // Integrity Score Calculation
  if (isAiWorkbench) {
    scanResults.score = 0;
  } else {
    // Calculate score based on the WORST detection, not average
    // This prevents dilution from non-suspicious items
    let maxAiScore = 0;
    let totalScanned = 0;
    let totalFlagged = 0;

    const allItems = [...scanResults.text, ...scanResults.images, ...scanResults.videos];
    for (const item of allItems) {
      totalScanned++;
      // INCONCLUSIVE verdicts (backend could not complete a full analysis -
      // e.g. a spatial-only video scan with no temporal evidence) carry a
      // score but must not push the page score toward either extreme: they
      // count as scanned-but-unresolved, not as evidence of authenticity.
      // Unscanned items (score: null — backend offline / request failed) are
      // scan failures, not evidence of authenticity either.
      const itemInconclusive = item.tier === "INCONCLUSIVE" || item.score === null;
      if (item.score > 0 && !itemInconclusive) {
        maxAiScore = Math.max(maxAiScore, item.score);
        if (item.score >= 55) {
          totalFlagged++;
        }
      }
    }

    // Score calculation: focus on the most suspicious content
    let finalScore = 100;

    if (totalScanned > 0) {
      if (totalFlagged > 0) {
        // If we found AI content, the score should reflect the highest AI confidence
        // but weighted by how much of the page is AI content
        const aiRatio = totalFlagged / totalScanned;
        finalScore = Math.round(100 - (maxAiScore * aiRatio * 1.2));

        // Ensure we don't go below 1 for highly AI pages
        if (maxAiScore >= 80 && aiRatio > 0.5) {
          finalScore = Math.min(finalScore, 30);
        }
      } else {
        // No flagged content - check if we scanned anything
        // If we scanned and found nothing suspicious, score stays high
        // But if we couldn't scan (backend offline, CORS issues), be
        // conservative: unscanned content is not evidence of authenticity.
        const hadScanningFailures = allItems.some(item =>
          (item.score === 0 && item.reasons && item.reasons.length > 0) ||
          (item.score === null && item.unscanned)
        );
        if (hadScanningFailures) {
          // We couldn't analyze some content - be slightly conservative
          finalScore = Math.max(70, finalScore - 10);
        }
      }
    }

    // Apply vibecoded penalties
    let vibecodedPenalty = 0;
    if (scanResults.vibecoded && scanResults.vibecoded.hasPurpleGradient) vibecodedPenalty += 15;
    if (scanResults.vibecoded && scanResults.vibecoded.hasBubbleHeader) vibecodedPenalty += 15;

    scanResults.score = Math.max(1, Math.min(100, finalScore - vibecodedPenalty));
  }

  // Keep watching for lazy-loaded media (scroll on Google Images, infinite
  // feeds on X/Instagram) so new content is scanned too.
  if (options.images || options.videos) observeNewMedia();

  try {
    chrome.runtime.sendMessage({ action: "updateBadge", count: flaggedCount });
    chrome.runtime.sendMessage({
      action: "saveScan",
      data: {
        url: window.location.href,
        title: document.title || window.location.hostname,
        score: scanResults.score,
        stats: {
          textCount: scanResults.text.length,
          imageCount: scanResults.images.length,
          videoCount: scanResults.videos.length
        },
        vibecoded: scanResults.vibecoded
      }
    });
  } catch (e) {
    // Catch extension disconnection exceptions
  }

  return scanResults;
};

// Open diagnostic drawer (builds DOM safely; page-derived strings are never parsed as HTML)
const openDiagnosticDrawer = (item, type) => {
  injectStyles();

  if (!sideDrawerElement) {
    sideDrawerElement = document.createElement("div");
    sideDrawerElement.className = "aegis-drawer";
    document.body.appendChild(sideDrawerElement);
  }

  const riskClass = item.score >= 60 ? "aegis-risk-red" : "aegis-risk-yellow";
  const label = type.toUpperCase() + " CONTENT DIAGNOSTICS";

  sideDrawerElement.textContent = "";

  // Header
  const header = document.createElement("div");
  header.className = "aegis-drawer-header";
  const title = document.createElement("div");
  title.className = "aegis-drawer-title";
  const titleText = document.createElement("span");
  titleText.textContent = "RINSE Inspector";
  title.appendChild(titleText);
  const closeBtn = document.createElement("button");
  closeBtn.className = "aegis-drawer-close";
  closeBtn.id = "aegis-drawer-close-btn";
  closeBtn.textContent = "×";
  closeBtn.setAttribute("aria-label", "Close inspector");
  header.appendChild(title);
  header.appendChild(closeBtn);

  const content = document.createElement("div");
  content.className = "aegis-drawer-content";

  const logTitle = document.createElement("div");
  logTitle.className = "aegis-log-title";
  logTitle.textContent = label;
  content.appendChild(logTitle);

  // Risk meter
  const riskCard = document.createElement("div");
  riskCard.className = "aegis-card aegis-risk-meter";
  const metricRow = document.createElement("div");
  metricRow.className = "aegis-metric-row";
  const metricLabel = document.createElement("span");
  metricLabel.className = "aegis-metric-label";
  metricLabel.textContent = "AI Generation Likelihood";
  const metricValue = document.createElement("span");
  metricValue.className = "aegis-metric-value";
  metricValue.style.color = item.score >= 60 ? "#F87171" : "#FBBF24";
  metricValue.textContent = `${item.score}%`;
  metricRow.appendChild(metricLabel);
  metricRow.appendChild(metricValue);
  const barContainer = document.createElement("div");
  barContainer.className = "aegis-risk-bar-container";
  const bar = document.createElement("div");
  bar.className = `aegis-risk-bar ${riskClass}`;
  bar.style.width = "0%";
  barContainer.appendChild(bar);
  riskCard.appendChild(metricRow);
  riskCard.appendChild(barContainer);
  content.appendChild(riskCard);

  // Diagnostics list
  const diagCard = document.createElement("div");
  diagCard.className = "aegis-card";
  const diagTitle = document.createElement("div");
  diagTitle.className = "aegis-log-title";
  diagTitle.textContent = "Detection Diagnostics";
  const ul = document.createElement("ul");
  ul.style.cssText = "padding-left: 20px; margin: 0; font-size: 13px; line-height: 1.6; color: #CBD5E1;";
  (item.reasons || []).forEach(r => {
    const li = document.createElement("li");
    li.textContent = r;
    ul.appendChild(li);
  });
  diagCard.appendChild(diagTitle);
  diagCard.appendChild(ul);
  content.appendChild(diagCard);

  if (type === "text" && item.storyscope) {
    const ss = item.storyscope || {};
    const ssCard = document.createElement("div");
    ssCard.className = "aegis-card";
    const ssTitle = document.createElement("div");
    ssTitle.className = "aegis-log-title";
    ssTitle.textContent = "StoryScope Narrative Analysis";
    ssCard.appendChild(ssTitle);

    const meta = document.createElement("div");
    meta.style.cssText = "font-size: 12px; color: #94A3B8; line-height: 1.6; margin-bottom: 8px;";
    const metaParts = [];
    if (item.label) metaParts.push(`Verdict: ${item.label}`);
    if (ss.mode) metaParts.push(`Engine: ${ss.mode}`);
    if (typeof ss.features_extracted === "number" && typeof ss.features_total === "number") {
      metaParts.push(`Features: ${ss.features_extracted}/${ss.features_total}`);
    }
    if (ss.feature_source) metaParts.push(ss.feature_source);
    meta.textContent = metaParts.join(" · ");
    if (metaParts.length) ssCard.appendChild(meta);

    if (Array.isArray(ss.top_tells) && ss.top_tells.length) {
      const tellsTitle = document.createElement("div");
      tellsTitle.style.cssText = "font-size: 12px; font-weight: 700; color: #E2E8F0; margin: 10px 0 4px;";
      tellsTitle.textContent = "Strongest AI tells";
      ssCard.appendChild(tellsTitle);
      const tellsList = document.createElement("ul");
      tellsList.style.cssText = "padding-left: 18px; margin: 0; font-size: 12px; line-height: 1.5; color: #CBD5E1;";
      ss.top_tells.slice(0, 5).forEach((t) => {
        const li = document.createElement("li");
        li.textContent = `${t.feature || "feature"} = ${t.value || "n/a"} (${t.dimension || "narrative"})`;
        tellsList.appendChild(li);
      });
      ssCard.appendChild(tellsList);
    }

    if (Array.isArray(ss.dimensions) && ss.dimensions.length) {
      const dimTitle = document.createElement("div");
      dimTitle.style.cssText = "font-size: 12px; font-weight: 700; color: #E2E8F0; margin: 10px 0 4px;";
      dimTitle.textContent = "Narrative dimensions leaning AI";
      ssCard.appendChild(dimTitle);
      const dimList = document.createElement("ul");
      dimList.style.cssText = "padding-left: 18px; margin: 0; font-size: 12px; line-height: 1.5; color: #CBD5E1;";
      ss.dimensions.slice(0, 5).forEach((d) => {
        const li = document.createElement("li");
        const assoc = typeof d.mean_assoc_ai === "number" ? ` (${d.mean_assoc_ai >= 0 ? "+" : ""}${d.mean_assoc_ai.toFixed(3)})` : "";
        li.textContent = `${d.name || d.key || "dimension"}${assoc}`;
        dimList.appendChild(li);
      });
      ssCard.appendChild(dimList);
    }

    if (Array.isArray(ss.warnings) && ss.warnings.length) {
      const warn = document.createElement("div");
      warn.style.cssText = "font-size: 11px; color: #94A3B8; line-height: 1.45; margin-top: 10px; font-style: italic;";
      warn.textContent = ss.warnings.join(" ");
      ssCard.appendChild(warn);
    }
    content.appendChild(ssCard);
  }

  if (type === "text") {
    const snippetCard = document.createElement("div");
    snippetCard.className = "aegis-card";
    const snippetTitle = document.createElement("div");
    snippetTitle.className = "aegis-log-title";
    snippetTitle.textContent = "Flagged Content Segment";
    const snippet = document.createElement("div");
    snippet.className = "aegis-snippet";
    snippet.textContent = `"${item.snippet || ""}"`;
    snippetCard.appendChild(snippetTitle);
    snippetCard.appendChild(snippet);
    content.appendChild(snippetCard);
  } else if (type === "image") {
    const previewWrap = document.createElement("div");
    previewWrap.style.cssText = "margin-top: 15px; border-radius: 8px; overflow: hidden; border: 1px solid rgba(255,255,255,0.1); background: rgba(0,0,0,0.3); display: flex; justify-content: center; align-items: center; max-height: 180px;";
    const img = document.createElement("img");
    img.src = item.src || "";
    img.alt = "Scanned image preview";
    img.style.cssText = "max-width: 100%; max-height: 180px; object-fit: contain;";
    previewWrap.appendChild(img);
    content.appendChild(previewWrap);
  }

  sideDrawerElement.appendChild(header);
  sideDrawerElement.appendChild(content);

  setTimeout(() => {
    sideDrawerElement.classList.add("open");
    const barEl = sideDrawerElement.querySelector(".aegis-risk-bar");
    if (barEl) barEl.style.width = `${item.score}%`;
  }, 50);

  closeBtn.addEventListener("click", () => {
    sideDrawerElement.classList.remove("open");
  });
};

// Create floating scanner tooltip (app-controlled text; built with DOM APIs for consistency)
const showFloatingScannerTooltip = (textStr, x, y) => {
  injectStyles();
  removeFloatingTooltip();

  floatingTooltipElement = document.createElement("div");
  floatingTooltipElement.className = "aegis-floating-tooltip";
  floatingTooltipElement.style.left = `${x + 10}px`;
  floatingTooltipElement.style.top = `${y + 10}px`;

  const inner = document.createElement("div");
  inner.style.cssText = "display:flex; align-items:center; gap:8px;";
  const dot = document.createElement("span");
  dot.style.cssText = "display:inline-block; width:8px; height:8px; border-radius:50%; background:#06b6d4; animation:pulse 1s infinite alternate;";
  const label = document.createElement("span");
  label.style.cssText = "font-size:11px; font-weight:700; color:#06b6d4; text-transform:uppercase;";
  label.textContent = textStr;
  inner.appendChild(dot);
  inner.appendChild(label);
  floatingTooltipElement.appendChild(inner);

  document.body.appendChild(floatingTooltipElement);
  setTimeout(() => floatingTooltipElement.classList.add("show"), 50);
};

  // Position the tooltip at the cursor while keeping it fully inside the
  // viewport — at screen edges it would otherwise render half off-screen
  // (a common reason it "does not appear" when pressing Option).
  const positionTooltipInViewport = (el, x, y) => {
    const margin = 12;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const scrollX = window.pageXOffset || document.documentElement.scrollLeft;
    const scrollY = window.pageYOffset || document.documentElement.scrollTop;
    let left = x + 14;
    let top = y + 14;
    if (left + w + margin > scrollX + window.innerWidth) {
      left = Math.max(margin, x - w - 14);
    }
    if (top + h + margin > scrollY + window.innerHeight) {
      top = Math.max(margin, y - h - 14);
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  };

// Create diagnostic floating tooltip (builds DOM safely; page-derived strings are never parsed as HTML)
const showDiagnosticFloatingTooltip = (data, x, y) => {
  injectStyles();
  removeFloatingTooltip();

  floatingTooltipElement = document.createElement("div");
  floatingTooltipElement.className = "aegis-floating-tooltip";
  floatingTooltipElement.style.left = `${x + 10}px`;
  floatingTooltipElement.style.top = `${y + 10}px`;

  const color = typeof data.score === "number" ? (data.score >= 50 ? "#F87171" : "#34D399") : "#64748B";

  // Header
  const header = document.createElement("div");
  header.className = "aegis-tooltip-header";
  const title = document.createElement("span");
  title.style.cssText = "font-size:10px; font-weight:800; color:#64748B;";
  title.textContent = data.title || "";
  const score = document.createElement("span");
  score.style.cssText = `font-size:12px; font-weight:800; color:${color};`;
  // A null score means "deliberately not scanned" — say so instead of showing
  // a fabricated percentage.
  score.textContent = typeof data.score === "number" ? `AI: ${data.score}%` : "not scanned";
  header.appendChild(title);
  header.appendChild(score);

  const details = document.createElement("div");
  details.style.cssText = "font-size:9.5px; color:#94A3B8; margin-bottom:8px; font-style:italic;";
  details.textContent = data.details || "";

  const list = document.createElement("div");
  list.style.cssText = "max-height:100px; overflow-y:auto; padding-right:4px;";
  (data.reasons || []).forEach(r => {
    const row = document.createElement("div");
    row.style.cssText = "display:flex; align-items:flex-start; gap:4px; font-size:10px; line-height:1.3; color:#CBD5E1; margin-bottom:4px;";
    const dot = document.createElement("span");
    dot.style.color = color;
    dot.textContent = "•";
    const text = document.createElement("span");
    text.textContent = r;
    row.appendChild(dot);
    row.appendChild(text);
    list.appendChild(row);
  });

  const footer = document.createElement("div");
  footer.style.cssText = "display:flex; justify-content:space-between; align-items:center; margin-top:8px; border-top:1px solid rgba(255,255,255,0.05); padding-top:6px;";
  const brand = document.createElement("span");
  brand.style.cssText = "font-size:8px; color:#64748B;";
  brand.textContent = "RINSE ON-DEMAND";
  const closeBtn = document.createElement("button");
  closeBtn.id = "aegis-tooltip-close-btn";
  closeBtn.style.cssText = "background:none; border:none; color:#94A3B8; font-size:9px; cursor:pointer; font-weight:700;";
  closeBtn.textContent = "Close";
  footer.appendChild(brand);
  footer.appendChild(closeBtn);

  floatingTooltipElement.appendChild(header);
  floatingTooltipElement.appendChild(details);
  floatingTooltipElement.appendChild(list);
  floatingTooltipElement.appendChild(footer);

  document.body.appendChild(floatingTooltipElement);
  // Measure after insertion, then clamp inside the viewport before showing.
  positionTooltipInViewport(floatingTooltipElement, x, y);
  setTimeout(() => floatingTooltipElement.classList.add("show"), 50);

  closeBtn.addEventListener("click", removeFloatingTooltip);

  // Auto remove after 10 seconds
  const selfElement = floatingTooltipElement;
  setTimeout(() => {
    if (floatingTooltipElement === selfElement) {
      removeFloatingTooltip();
    }
  }, 10000);
};

// Remove tooltip helper
const removeFloatingTooltip = () => {
  const old = document.querySelector(".aegis-floating-tooltip");
  if (old) old.remove();
};

// Track mouse positioning
document.addEventListener("mousemove", (e) => {
  mouseX = e.pageX;
  mouseY = e.pageY;
  lastClientX = e.clientX;
  lastClientY = e.clientY;
});

document.addEventListener("mouseover", (e) => {
  // Track hovered element. Accept ANY meaningful element (not just P/SPAN/IMG
  // …): on modern sites text sits in DIVs, so Option/hotkey scans silently
  // did nothing on most pages. Leaf-ish, visible, non-extension elements only,
  // preferring the deepest one so the tooltip targets what is under the cursor.
  const el = e.target;
  if (!el || el.nodeType !== 1) return;
  if (el.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-badge, .aegis-laser-scanner, #aegis-styles")) return;
  if (!el.offsetParent && getComputedStyle(el).position !== "fixed") return;
  const tag = el.tagName;
  if (tag === "HTML" || tag === "BODY" || tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "META" || tag === "NOSCRIPT") return;
  hoveredElement = el;
});

// A simple, robust hover fallback: track the element under the cursor on every
// move. mouseover events can be missed when the mouse never moves between
// hover and keypress (a common reason the Option popup "does not appear").
document.addEventListener("mousemove", (e) => {
  const el = e.target;
  if (el && el.nodeType === 1 && !el.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-badge, .aegis-laser-scanner, #aegis-styles")) {
    hoveredElement = el;
  }
});

// ── Rescan shortcut ────────────────────────────────────────────────────
// The combination is set in Settings (default Alt+Shift+R). A rescan hides
// every item the previous scan flagged before the detector answers.
let activeRescanShortcut = null;

const parseShortcutSpec = (value) => {
  if (!value || typeof value !== "string") return null;
  const parts = value.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const spec = { ctrl: false, alt: false, shift: false, meta: false, key: "" };
  for (const part of parts) {
    const p = part.toLowerCase();
    if (p === "ctrl" || p === "control") spec.ctrl = true;
    else if (p === "alt" || p === "option") spec.alt = true;
    else if (p === "shift") spec.shift = true;
    else if (p === "meta" || p === "cmd" || p === "command") spec.meta = true;
    else spec.key = p;
  }
  return spec.key ? spec : null;
};

const applyRescanShortcut = (value) => {
  activeRescanShortcut = parseShortcutSpec(value) || parseShortcutSpec("Alt+Shift+R");
};

// A plain modifier press must not fire the shortcut.
document.addEventListener("keydown", (e) => {
  if (e.repeat || !activeRescanShortcut) return;
  const target = e.target;
  if (target && target.closest && target.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")) {
    return;
  }
  const spec = activeRescanShortcut;
  if (spec.ctrl !== e.ctrlKey || spec.alt !== e.altKey || spec.shift !== e.shiftKey || spec.meta !== e.metaKey) {
    return;
  }
  if ((e.key || "").toLowerCase() !== spec.key) return;
  e.preventDefault();
  e.stopPropagation();
  chrome.storage.local.get(["settings", "extensionEnabled"], (res) => {
    if (res && res.extensionEnabled === false) return;
    const s = (res && res.settings) || {};
    performPageScan({
      text: s.enableTextScan !== false,
      images: s.enableImageScan !== false,
      videos: s.enableVideoScan !== false
    }).catch(() => {});
  });
}, true);

// Media elements the on-demand scan knows how to check.
const SCANNABLE_MEDIA = "img, video";

// Find what an Option/Alt press should scan:
//   1. media inside the current text selection,
//   2. the element under the pointer (a video, image, or the block it sits in),
//   3. the last hovered element.
const resolveScanTarget = () => {
  // 1. Selection first — "media that is selected" wins over what is hovered.
  try {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      const container = range.commonAncestorContainer;
      const element = container.nodeType === 1 ? container : container.parentElement;
      if (element && element.closest) {
        const selectedMedia = element.closest(SCANNABLE_MEDIA);
        if (selectedMedia) return { element: selectedMedia, text: "" };
        const inside = element.querySelector ? element.querySelector(SCANNABLE_MEDIA) : null;
        if (inside) return { element: inside, text: "" };
      }
      const selectedText = selection.toString().trim();
      if (selectedText.length > 10 && element) {
        return { element: element, text: selectedText };
      }
    }
  } catch (e) { /* selection unavailable */ }

  // 2. Element under the pointer. elementFromPoint follows the actual cursor,
  // so this works even when no mousemove was seen (touchpad, keyboard focus).
  let element = null;
  try {
    element = document.elementFromPoint(lastClientX, lastClientY);
  } catch (e) { element = null; }
  if (!element) element = hoveredElement;

  if (element && element.nodeType === 1) {
    if (element.closest(".aegis-drawer, .aegis-floating-tooltip, .aegis-badge, .aegis-laser-scanner, #aegis-styles")) {
      return null;
    }
    const media = element.closest(SCANNABLE_MEDIA);
    if (media) return { element: media, text: "" };
    // On YouTube, controls sit above the <video>. Treat the player as the video.
    if (YOUTUBE_HOST_RE.test(location.hostname || "") &&
        element.closest("ytd-player, #movie_player, #shorts-player, .html5-video-player, ytd-shorts")) {
      const ytVideo = document.querySelector("video.html5-main-video, #movie_player video, video");
      if (ytVideo) return { element: ytVideo, text: "" };
    }
    // Embedded YouTube players on other sites.
    const ytFrame = element.tagName === "IFRAME"
      ? element
      : (element.querySelector && element.querySelector('iframe[src*="youtube.com/embed/"], iframe[src*="youtube-nocookie.com/embed/"]'));
    if (ytFrame) {
      const box = ytFrame.getBoundingClientRect ? ytFrame.getBoundingClientRect() : { width: 0, height: 0 };
      if (box.width > 40 && box.height > 40) return { element: ytFrame, text: "" };
    }
    // The cursor may sit on a wrapper or a control overlay (social players put
    // controls above the video). Look one level inside for media.
    if (element.querySelector) {
      const inside = element.querySelector("video, img");
      if (inside && inside.getBoundingClientRect) {
        const box = inside.getBoundingClientRect();
        if (box.width > 40 && box.height > 40) return { element: inside, text: "" };
      }
    }
    return { element: element, text: "" };
  }
  return null;
};

// Option (Alt) or Alt+A. `e.code` is checked because on a Mac Option+A types
// "å", so e.key never equals "a" — the reason the shortcut used to do nothing.
let pendingOptionScan = null;

const cancelPendingOptionScan = () => {
  if (pendingOptionScan) {
    clearTimeout(pendingOptionScan);
    pendingOptionScan = null;
  }
};

const runOptionScan = () => {
  const scanTarget = resolveScanTarget();
  if (!scanTarget) return;
  try {
    chrome.storage.local.get(["extensionEnabled"], (result) => {
      if (result.extensionEnabled === false) return;
      triggerLocalScan(scanTarget.element, scanTarget.text);
    });
  } catch (err) {
    // Extension context gone
  }
};

document.addEventListener("keydown", (e) => {
  if (e.repeat) return;
  const target = e.target;
  if (target && target.closest && target.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")) {
    return;
  }

  // Option+A: scan at once (the rescan shortcut has its own combination).
  if (e.altKey && e.code === "KeyA") {
    cancelPendingOptionScan();
    e.preventDefault();
    runOptionScan();
    return;
  }

  // A lone Option press waits briefly. If another key follows, this was a
  // combination (for example the rescan shortcut) and the scan is dropped.
  if (e.key === "Alt") {
    cancelPendingOptionScan();
    e.preventDefault();
    pendingOptionScan = setTimeout(() => {
      pendingOptionScan = null;
      runOptionScan();
    }, 220);
    return;
  }

  cancelPendingOptionScan();
});

// Removed unused HUD Controls

// Deep scan line animation sweep
const triggerDeepScanAnimation = (callback) => {
  injectStyles();

  if (!laserScannerElement) {
    laserScannerElement = document.createElement("div");
    laserScannerElement.className = "aegis-laser-scanner";
    document.body.appendChild(laserScannerElement);
  }

  laserScannerElement.style.display = "block";
  scanInProgress = true;

  setTimeout(async () => {
    const results = await performPageScan();
    laserScannerElement.style.display = "none";
    scanInProgress = false;
    if (callback) callback(results);
  }, 2500);
};

// Runtime messages from background context menus or popup dashboard
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "webFetchAccount") {
    if (!isRinseAppHost()) {
      sendResponse({ status: "error", error: "Not on the RINSE website." });
      return true;
    }
    fetchWebAccount().then((account) => sendResponse({ status: "success", data: account }));
    return true;
  }

  if (request.action === "webScan") {
    if (!isRinseAppHost()) {
      sendResponse({ ok: false, status: 403, data: { error: "Not on the RINSE website." } });
      return true;
    }
    fetch("/api/scan", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.body || {})
    })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        sendResponse({ ok: res.ok, status: res.status, data });
      })
      .catch((err) => {
        sendResponse({ ok: false, status: 0, data: { error: (err && err.message) || "The RINSE website did not answer." } });
      });
    return true;
  }

  if (request.action === "getPageStatus") {
    if (scanResults.scannedAt) {
      sendResponse({ status: "success", data: scanResults });
    } else if (extensionEnabled) {
      performPageScan().then(results => {
        sendResponse({ status: "success", data: results });
      });
    } else {
      sendResponse({ status: "success", data: { text: [], images: [], videos: [], score: 100, scannedAt: null } });
    }
    return true;
  }

  else if (request.action === "runScan") {
    if (!extensionEnabled) {
      sendResponse({ status: "disabled" });
      return true;
    }
    performPageScan(request.options).then(results => {
      sendResponse({ status: "success", data: results });
    }).catch((err) => {
      sendResponse({ status: "error", error: (err && err.message) || "Scan failed." });
    });
    return true;
  }

  else if (request.action === "runDeepScan") {
    if (!extensionEnabled) {
      sendResponse({ status: "disabled" });
      return true;
    }
    triggerDeepScanAnimation((results) => {
      sendResponse({ status: "success", data: results });
    });
    return true;
  }

  else if (request.action === "scanSelectedText") {
    if (!extensionEnabled) {
      sendResponse({ status: "disabled" });
      return true;
    }
    // Never scan selections on RINSE's own site (demo copy is AI-shaped by design)
    if (isSkippedHost()) {
      sendResponse({ status: "skipped" });
      return true;
    }
    // Context Menu Trigger: analyze selected text segment. Requires the same
    // signed-in account as every other scan.
    getAuthState().then(async (auth) => {
      if (!auth.signedIn) {
        injectStyles();
        showDiagnosticFloatingTooltip({
          score: null,
          reasons: ["Sign in to RINSE to scan this selection."],
          title: "SCAN BLOCKED — NOT SIGNED IN",
          details: "Open the RINSE popup and connect your account."
        }, mouseX, mouseY);
        sendResponse({ status: "unauthorized" });
        return;
      }
      if (!isAccountPaying(auth)) {
        injectStyles();
        showDiagnosticFloatingTooltip({
          score: null,
          reasons: ["RINSE scanning needs a paid plan. Upgrade your account on the RINSE website."],
          title: "SCAN BLOCKED — PAID PLAN REQUIRED",
          details: "Free accounts cannot use extension scanning."
        }, mouseX, mouseY);
        sendResponse({ status: "plan_required" });
        return;
      }
      const textSegment = request.text || "";
      if (textSegment.trim().length > 0) {
        injectStyles();
        showFloatingScannerTooltip("Analyzing narrative structure with StoryScope...", mouseX, mouseY);
        const result = await analyzeTextWithStoryScope(textSegment);
        if (result.status === "success") {
          showDiagnosticFloatingTooltip({
            score: result.score,
            reasons: result.reasons.slice(0, 5),
            title: "SELECTED TEXT AUDIT — STORYSCOPE",
            details: `Segment length: ${textSegment.length} characters | ${result.storyscope.mode || "heuristic"} engine`
          }, mouseX, mouseY);
          const drawerItem = {
            id: "text-" + Math.random().toString(36).substr(2, 9),
            score: result.score,
            label: result.label,
            reasons: result.reasons,
            storyscope: result.storyscope,
            snippet: textSegment.trim().slice(0, 300),
            tagName: "selection"
          };
          openDiagnosticDrawer(drawerItem, "text");
        } else {
          showDiagnosticFloatingTooltip({
            score: null,
            reasons: result.reasons,
            title: "SELECTED TEXT AUDIT — NOT SCANNED",
            details: `Segment length: ${textSegment.length} characters`
          }, mouseX, mouseY);
        }
      }
      sendResponse({ status: "success" });
    });
    return true;
  }

  else if (request.action === "scanSelectedImage") {
    if (!extensionEnabled) {
      sendResponse({ status: "disabled" });
      return true;
    }
    // Never scan images on RINSE's own site (demo badges are AI-shaped by design)
    if (isSkippedHost()) {
      sendResponse({ status: "skipped" });
      return true;
    }
    // Context Menu Trigger: analyze image source url (backend scan only)
    const imageUrl = request.url || "";
    getAuthState().then((auth) => {
      if (!auth.signedIn) {
        injectStyles();
        showDiagnosticFloatingTooltip({
          score: null,
          reasons: ["Sign in to RINSE to scan this image."],
          title: "SCAN BLOCKED — NOT SIGNED IN",
          details: "Open the RINSE popup and connect your account."
        }, mouseX, mouseY);
        sendResponse({ status: "unauthorized" });
        return;
      }
      if (!isAccountPaying(auth)) {
        injectStyles();
        showDiagnosticFloatingTooltip({
          score: null,
          reasons: ["RINSE scanning needs a paid plan. Upgrade your account on the RINSE website."],
          title: "SCAN BLOCKED — PAID PLAN REQUIRED",
          details: "Free accounts cannot use extension scanning."
        }, mouseX, mouseY);
        sendResponse({ status: "plan_required" });
        return;
      }
      if (imageUrl) {
        injectStyles();
        (async () => {
          let score = 8;
          let reasons = ["Local image scan found no AI markers or strong signals."];
          const detector = localImageDetector();
          const existing = Array.from(document.querySelectorAll("img")).find((el) => resolveImageUrl(el) === imageUrl);
          if (existing) {
            localImageScansLeft = Math.max(localImageScansLeft, 1);
            const item = await scanImageElement(existing, false);
            if (item && typeof item.score === "number") {
              score = item.score;
              reasons = item.reasons || reasons;
            }
          } else if (detector) {
            const bytes = await requestLocalImageBytes(imageUrl);
            if (bytes && bytes.marker && bytes.marker.hit) {
              score = 99;
              reasons = [bytes.marker.reason || "AI watermark marker found."];
            } else if (bytes) {
              const el = await loadImageFromDataUrl(bytes.dataUrl);
              const result = el ? detector.scoreImage(el) : null;
              if (result && !result.tainted && typeof result.score === "number") {
                score = Math.max(8, result.score);
                reasons = [onDeviceReason(result)];
              }
            }
          }
          showDiagnosticFloatingTooltip({
            score,
            reasons,
            title: "SELECTED IMAGE AUDIT — LOCAL",
            details: `Source: ${imageUrl.substring(0, 30)}...`
          }, mouseX, mouseY);
        })();
      }
      sendResponse({ status: "success" });
    });
    return true;
  }

  else if (request.action === "toggleHideAI") {
    const hide = request.hide;
    if (hide) {
      document.body.classList.add("aegis-hide-ai-active");
    } else {
      document.body.classList.remove("aegis-hide-ai-active");
    }
    sendResponse({ status: "success", isHidden: hide });
  }

  else if (request.action === "applyHideAI") {
    // Called from background.js context menu: apply or remove the hide state
    const hide = request.hide;
    if (hide) {
      document.body.classList.add("aegis-hide-ai-active");
    } else {
      document.body.classList.remove("aegis-hide-ai-active");
    }
    sendResponse({ status: "success", isHidden: hide });
  }

  else if (request.action === "getHideAIStatus") {
    const isHidden = document.body.classList.contains("aegis-hide-ai-active");
    sendResponse({ status: "success", isHidden: isHidden });
  }

  else if (request.action === "authChanged") {
    authState = { ...(request.auth || {}), checkedAt: Date.now() };
    if (!isAccountPaying(authState)) {
      scanResults.scannedAt = null;
      document.querySelectorAll(".aegis-badge, .aegis-image-overlay-text, .aegis-ai-overlay").forEach(e => e.remove());
      document.querySelectorAll(".aegis-highlight-ai, .aegis-highlight-suspected, .aegis-image-highlight-ai, .aegis-image-highlight-suspected").forEach(e => {
        e.classList.remove("aegis-highlight-ai", "aegis-highlight-suspected", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
      });
      document.body.classList.remove("aegis-hide-ai-active");
      try { chrome.runtime.sendMessage({ action: "updateBadge", count: 0 }); } catch (e) {}
    } else if (!scanResults.scannedAt) {
      performPageScan().catch(() => {});
    }
    if (isAccountPaying(authState)) startLiveScan(); else stopLiveScan();
    sendResponse({ status: "success" });
  }

  else if (request.action === "enableExtension") {
    extensionEnabled = true;
    startLiveScan();
    sendResponse({ status: "success", enabled: true });
  }

  else if (request.action === "disableExtension") {
    extensionEnabled = false;
    stopLiveScan();
    // Remove all badges and highlights when disabling
    document.querySelectorAll(".aegis-badge, .aegis-image-overlay-text, .aegis-ai-overlay").forEach(e => e.remove());
    document.querySelectorAll(".aegis-highlight-ai, .aegis-highlight-suspected, .aegis-image-highlight-ai, .aegis-image-highlight-suspected").forEach(e => {
      e.classList.remove("aegis-highlight-ai", "aegis-highlight-suspected", "aegis-image-highlight-ai", "aegis-image-highlight-suspected");
    });
    document.body.classList.remove("aegis-hide-ai-active");
    sendResponse({ status: "success", enabled: false });
  }

  else if (request.action === "updateSettings") {
    const settings = request.settings;

    // Apply sensitivity changes immediately (not just on the next full scan)
    if (settings && typeof settings.sensitivity === "number") {
      scanSensitivity = settings.sensitivity;
    }
    
    // Show Badges setting: apply it to the page immediately. Turning the
    // switch on re-scans so remembered verdicts get their badges back.
    if (settings && settings.showInlineBadges !== undefined) {
      const showBadges = Boolean(settings.showInlineBadges);
      const changed = showInlineBadgesPref !== showBadges;
      showInlineBadgesPref = showBadges;
      if (!showBadges) {
        document.querySelectorAll(".aegis-badge, .aegis-image-overlay-text, .aegis-ai-overlay").forEach((e) => e.remove());
      } else if (changed && scanResults.scannedAt) {
        performPageScan().catch(() => {});
      }
    }

    // Rescan shortcut
    if (settings && typeof settings.rescanShortcut === "string") {
      applyRescanShortcut(settings.rescanShortcut);
    }

    // VibeCoded alert setting
    const showVibe = (settings && settings.showVibecodedAlert !== undefined) ? settings.showVibecodedAlert : false;
    const existingVibeBar = document.getElementById("aegis-vibecoded-top-bar");
    if (showVibe) {
      if (scanResults.vibecoded && scanResults.vibecoded.isVibecoded) {
        showVibecodedNotification();
      }
    } else {
      if (existingVibeBar) {
        existingVibeBar.classList.remove("show");
        document.body.style.marginTop = "0px";
        document.body.style.transition = "";
        setTimeout(() => existingVibeBar.remove(), 400);
      }
    }

    sendResponse({ status: "success" });
  }
});

// Initialize on page load
try {
  startWebSessionBridge();
  chrome.storage.local.get(["settings", "extensionEnabled"], (result) => {
    const settings = result.settings;
    const enableText = settings ? settings.enableTextScan : true;
    const enableImg = settings ? settings.enableImageScan : true;
    const enableVid = settings ? settings.enableVideoScan : true;
    if (settings && typeof settings.sensitivity === "number") {
      scanSensitivity = settings.sensitivity;
    }

    // Restore the enabled/disabled state from storage
    if (result.extensionEnabled === false) {
      extensionEnabled = false;
    }

    applyRescanShortcut(settings && settings.rescanShortcut);

    injectStyles();

    // Only run the initial scan if the extension is enabled. The scan memory
    // loads first, so earlier AI findings are hidden on the first pass.
    loadAiMemory().then(() => {
      if (extensionEnabled) {
        setTimeout(() => {
          performPageScan({
            text: enableText,
            images: enableImg,
            videos: enableVid
          });
        }, 1500);
        // Keep scanning whatever the page adds or re-renders from now on.
        startLiveScan();
      }
    });
  });
} catch (e) {
  // Silent fail if outside active extension runtime boundaries
}
