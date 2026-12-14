// Send a message to a tab's content script through the background worker.
//
// The background injects the content script when it is missing. That happens
// whenever the extension is installed or reloaded while the page is already
// open (Chrome and Firefox do not inject into existing tabs). The popup can
// then work without telling the user to reload the page.
export function sendToTab(tabId: number, message: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ action: "sendToContent", tabId, message }, (res: any) => {
        if (chrome.runtime.lastError) return resolve(undefined);
        resolve(res && res.status === "success" ? res.data : undefined);
      });
    } catch (e) {
      resolve(undefined);
    }
  });
}
