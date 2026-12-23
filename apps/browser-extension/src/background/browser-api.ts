/**
 * Browser-API dialect isolation (design §2). Every chrome.* touch in
 * the extension goes through this module so the Firefox (browser.*)
 * and Safari ports change exactly one file.
 */

export const runtime = chrome.runtime;
export const storageSession = chrome.storage.session;
export const storageLocal = chrome.storage.local;
export const tabsApi = chrome.tabs;
export const scriptingApi = chrome.scripting;
export const sidePanelApi = chrome.sidePanel;
export const actionApi = chrome.action;
