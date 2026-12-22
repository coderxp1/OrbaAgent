// Enumeration and app/window management for the Windows layer:
// displays (EnumDisplayMonitors), top-level windows (EnumWindows),
// running and installed apps, app launch, window focus.
//
// App identity: running apps are identified by executable path (see
// util.h appIdForPath); installed apps come from the shell AppsFolder
// and are identified by their AppUserModelID when one exists, since
// that is the identity the shell itself launches by. A launch lookup
// re-enumerates once before reporting not-found, so an app that
// appeared after the last app.list is still launchable.
#ifdef _WIN32

#include <windows.h>
#include <dwmapi.h>
#include <knownfolders.h>
#include <propsys.h>
#include <shellapi.h>
#include <shellscalingapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <shobjidl.h>

#include <algorithm>
#include <map>
#include <mutex>
#include <set>
#include <string>
#include <vector>

#include "../platform.h"
#include "util.h"

// PKEY_AppUserModel_UserModelId {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3, 5}
static const PROPERTYKEY kAumidKey = {
    {0x9F4C2855, 0x9F79, 0x4B39, {0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3}}, 5};

namespace orba {
namespace win {
namespace {

struct LaunchTarget {
  enum class Kind { ExePath, AppUserModelId } kind;
  std::wstring value;  // exe path or AUMID
};

std::mutex g_launchMutex;
std::map<std::string, LaunchTarget> g_launchTargets;

void rememberLaunch(const std::string& id, LaunchTarget target) {
  std::lock_guard<std::mutex> lock(g_launchMutex);
  g_launchTargets[id] = std::move(target);
}

bool findLaunch(const std::string& id, LaunchTarget& out) {
  std::lock_guard<std::mutex> lock(g_launchMutex);
  auto it = g_launchTargets.find(id);
  if (it == g_launchTargets.end()) return false;
  out = it->second;
  return true;
}

std::wstring windowTitle(HWND hwnd) {
  int len = GetWindowTextLengthW(hwnd);
  if (len <= 0) return L"";
  std::wstring title(static_cast<size_t>(len) + 1, L'\0');
  int written = GetWindowTextW(hwnd, title.data(), len + 1);
  title.resize(static_cast<size_t>(std::max(written, 0)));
  if (title.size() > 200) title.resize(200);
  return title;
}

bool isCloaked(HWND hwnd) {
  BOOL cloaked = FALSE;
  if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked)))) {
    return cloaked != FALSE;
  }
  return false;
}

struct WindowInfo {
  HWND hwnd;
  DWORD pid;
  std::wstring path;
  std::wstring title;
};

BOOL CALLBACK enumWindowsProc(HWND hwnd, LPARAM param) {
  auto* out = reinterpret_cast<std::vector<WindowInfo>*>(param);
  if (!IsWindowVisible(hwnd) || isCloaked(hwnd)) return TRUE;
  std::wstring title = windowTitle(hwnd);
  if (title.empty()) return TRUE;
  // Skip the shell's own pseudo-windows and tool windows without an
  // owner-visible presence; the bridge acts on user-facing windows.
  if (GetWindow(hwnd, GW_OWNER) != nullptr && GetWindowLongW(hwnd, GWL_STYLE) & WS_CHILD) {
    return TRUE;
  }
  DWORD pid = processIdForWindow(hwnd);
  out->push_back(WindowInfo{hwnd, pid, processPath(pid), title});
  return TRUE;
}

std::vector<WindowInfo> enumerateWindows() {
  std::vector<WindowInfo> out;
  EnumWindows(enumWindowsProc, reinterpret_cast<LPARAM>(&out));
  return out;
}

std::string appNameFromPath(const std::wstring& path) {
  size_t slash = path.find_last_of(L"\\/");
  std::wstring base = slash == std::wstring::npos ? path : path.substr(slash + 1);
  size_t dot = base.find_last_of(L'.');
  if (dot != std::wstring::npos) base = base.substr(0, dot);
  return utf8(base);
}

Json jsonForWindow(const WindowInfo& w) {
  Json item = Json::makeObj();
  item.set("handle", Json::makeStr(encodeHandle(w.hwnd)));
  item.set("appId", Json::makeStr(w.path.empty() ? "unknown" : appIdForPath(w.path)));
  item.set("title", Json::makeStr(utf8(w.title)));
  // Bounds ride along for tooling (the acceptance driver converts
  // snapshot centres to window-relative click points with them).
  // The bridge's own mapping keeps only handle/appId/title.
  RECT rect{};
  if (GetWindowRect(w.hwnd, &rect)) {
    Json bounds = Json::makeObj();
    bounds.set("x", Json::makeNum(rect.left));
    bounds.set("y", Json::makeNum(rect.top));
    bounds.set("width", Json::makeNum(rect.right - rect.left));
    bounds.set("height", Json::makeNum(rect.bottom - rect.top));
    item.set("bounds", bounds);
  }
  return item;
}

struct MonitorInfo {
  std::wstring device;
  RECT rect;
};

BOOL CALLBACK enumMonitorsProc(HMONITOR monitor, HDC, LPRECT, LPARAM param) {
  auto* out = reinterpret_cast<std::vector<MonitorInfo>*>(param);
  MONITORINFOEXW info{};
  info.cbSize = sizeof(info);
  if (GetMonitorInfoW(monitor, &info)) {
    out->push_back(MonitorInfo{info.szDevice, info.rcMonitor});
  }
  return TRUE;
}

Json listInstalledApps() {
  ensureCom();
  Json apps = Json::makeArr();
  ComPtr<IShellItem> folder;
  if (FAILED(SHGetKnownFolderItem(FOLDERID_AppsFolder, KF_FLAG_DEFAULT, nullptr,
                                  IID_PPV_ARGS(folder.put())))) {
    return apps;
  }
  ComPtr<IShellFolder> shellFolder;
  if (FAILED(folder->BindToHandler(nullptr, BHID_SFObject, IID_PPV_ARGS(shellFolder.put())))) {
    return apps;
  }
  ComPtr<IEnumIDList> enumerator;
  if (FAILED(shellFolder->EnumObjects(nullptr, SHCONTF_NONFOLDERS, enumerator.put())) ||
      !enumerator) {
    return apps;
  }
  std::set<std::string> seen;
  for (;;) {
    LPITEMIDLIST child = nullptr;
    ULONG fetched = 0;
    if (enumerator->Next(1, &child, &fetched) != S_OK || fetched == 0) break;
    std::wstring name;
    STRRET strret{};
    if (SUCCEEDED(shellFolder->GetDisplayNameOf(child, SHGDN_NORMAL, &strret))) {
      wchar_t buf[512];
      if (SUCCEEDED(StrRetToBufW(&strret, child, buf,
                                 static_cast<UINT>(sizeof(buf) / sizeof(buf[0]))))) {
        name = buf;
      }
    }
    // AppUserModelID via the item's property store, reached through
    // the item's absolute parsing name.
    std::wstring aumid;
    ComPtr<IShellItem> item;
    ComPtr<IShellItem2> item2;
    STRRET parseRet{};
    std::wstring parsingName;
    if (SUCCEEDED(shellFolder->GetDisplayNameOf(child, SHGDN_FORPARSING, &parseRet))) {
      wchar_t buf[1024];
      if (SUCCEEDED(StrRetToBufW(&parseRet, child, buf,
                                 static_cast<UINT>(sizeof(buf) / sizeof(buf[0]))))) {
        parsingName = buf;
      }
    }
    if (!parsingName.empty() &&
        SUCCEEDED(SHCreateItemFromParsingName(parsingName.c_str(), nullptr,
                                              IID_PPV_ARGS(item.put()))) &&
        SUCCEEDED(item->QueryInterface(IID_PPV_ARGS(item2.put())))) {
      ComPtr<IPropertyStore> store;
      if (SUCCEEDED(item2->GetPropertyStore(GPS_DEFAULT, IID_PPV_ARGS(store.put())))) {
        PROPVARIANT value;
        PropVariantInit(&value);
        if (SUCCEEDED(store->GetValue(kAumidKey, &value)) && value.vt == VT_LPWSTR) {
          aumid = value.pwszVal;
        }
        PropVariantClear(&value);
      }
    }
    CoTaskMemFree(child);
    if (name.empty()) continue;
    std::string id;
    if (!aumid.empty()) {
      std::string aumidUtf8 = utf8(aumid);
      if (aumidUtf8.size() <= 100) {
        id = "aumid:" + aumidUtf8;
        rememberLaunch(id, LaunchTarget{LaunchTarget::Kind::AppUserModelId, aumid});
      } else {
        // Over-long AUMIDs fall back to a hashed id; they stay
        // listed, and launch resolves through a fresh enumeration.
        std::string hashed = appIdForPath(aumid);
        id = "aumid" + hashed.substr(hashed.find('#'));
        rememberLaunch(id, LaunchTarget{LaunchTarget::Kind::AppUserModelId, aumid});
      }
    } else {
      // No launchable identity: list it (honest inventory) but a
      // launch attempt reports not-launchable rather than guessing.
      id = "appfolder:" + appIdForPath(name);
    }
    if (!seen.insert(id).second) continue;
    Json entry = Json::makeObj();
    entry.set("id", Json::makeStr(id));
    entry.set("name", Json::makeStr(utf8(name)));
    apps.arr.push_back(std::move(entry));
  }
  return apps;
}

}  // namespace
}  // namespace win

Json opDisplayList() {
  std::vector<win::MonitorInfo> monitors;
  EnumDisplayMonitors(nullptr, nullptr, win::enumMonitorsProc,
                      reinterpret_cast<LPARAM>(&monitors));
  Json displays = Json::makeArr();
  for (const auto& m : monitors) {
    Json bounds = Json::makeObj();
    bounds.set("x", Json::makeNum(m.rect.left));
    bounds.set("y", Json::makeNum(m.rect.top));
    bounds.set("width", Json::makeNum(m.rect.right - m.rect.left));
    bounds.set("height", Json::makeNum(m.rect.bottom - m.rect.top));
    double scale = 1.0;
    // DPI awareness: the host process is expected to run
    // per-monitor aware (Electron default); GetDpiForMonitor gives
    // the effective scale for this display.
    HMONITOR handle = MonitorFromRect(&m.rect, MONITOR_DEFAULTTONULL);
    if (handle) {
      UINT dpiX = 96, dpiY = 96;
      if (SUCCEEDED(GetDpiForMonitor(handle, MDT_EFFECTIVE_DPI, &dpiX, &dpiY)) && dpiX > 0) {
        scale = dpiX / 96.0;
      }
    }
    Json item = Json::makeObj();
    item.set("id", Json::makeStr(win::utf8(m.device)));
    item.set("bounds", bounds);
    item.set("scaleFactor", Json::makeNum(scale));
    displays.arr.push_back(std::move(item));
  }
  Json out = Json::makeObj();
  out.set("displays", displays);
  return out;
}

Json opWindowList() {
  Json windows = Json::makeArr();
  for (const auto& w : win::enumerateWindows()) {
    if (!w.path.empty()) {
      win::rememberLaunch(win::appIdForPath(w.path),
                          win::LaunchTarget{win::LaunchTarget::Kind::ExePath, w.path});
    }
    windows.arr.push_back(win::jsonForWindow(w));
  }
  Json out = Json::makeObj();
  out.set("windows", windows);
  return out;
}

Json opAppList(const Json& args) {
  std::string kind = "running";
  args.find("kind") && args.find("kind")->asStr(kind);
  Json out = Json::makeObj();
  if (kind == "installed") {
    out.set("apps", win::listInstalledApps());
    return out;
  }
  Json apps = Json::makeArr();
  std::set<std::string> seen;
  for (const auto& w : win::enumerateWindows()) {
    if (w.path.empty()) continue;
    std::string id = win::appIdForPath(w.path);
    if (!seen.insert(id).second) continue;
    win::rememberLaunch(id, win::LaunchTarget{win::LaunchTarget::Kind::ExePath, w.path});
    Json entry = Json::makeObj();
    entry.set("id", Json::makeStr(id));
    entry.set("name", Json::makeStr(win::appNameFromPath(w.path)));
    entry.set("path", Json::makeStr(win::utf8(w.path)));
    apps.arr.push_back(std::move(entry));
  }
  out.set("apps", apps);
  return out;
}

Json opAppLaunch(const Json& args) {
  std::string appId;
  args.find("appId")->asStr(appId);
  win::LaunchTarget target;
  if (!win::findLaunch(appId, target)) {
    // Re-enumerate once: the app may have appeared since app.list.
    opAppList(Json::makeObj());
    Json installedQuery = Json::makeObj();
    installedQuery.set("kind", Json::makeStr("installed"));
    opAppList(installedQuery);
    if (!win::findLaunch(appId, target)) {
      throw OpError{"not-found", "that app is not in the app list"};
    }
  }
  win::ensureCom();
  if (target.kind == win::LaunchTarget::Kind::AppUserModelId) {
    win::ComPtr<IApplicationActivationManager> manager;
    if (FAILED(CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER,
                                IID_PPV_ARGS(manager.put())))) {
      throw win::osError("app activation is unavailable");
    }
    DWORD pid = 0;
    HRESULT hr = manager->ActivateApplication(target.value.c_str(), nullptr, AO_NONE, &pid);
    if (FAILED(hr)) throw win::osError("the app could not be launched", static_cast<DWORD>(hr));
    return Json::makeObj();
  }
  // Executable path launch at the user's own integrity level.
  std::wstring commandLine = L"\"" + target.value + L"\"";
  std::wstring folder = target.value;
  size_t slash = folder.find_last_of(L"\\/");
  if (slash != std::wstring::npos) folder = folder.substr(0, slash);
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  std::vector<wchar_t> cmd(commandLine.begin(), commandLine.end());
  cmd.push_back(L'\0');
  if (!CreateProcessW(target.value.c_str(), cmd.data(), nullptr, nullptr, FALSE, 0, nullptr,
                      folder.empty() ? nullptr : folder.c_str(), &startup, &process)) {
    throw win::osError("the app could not be launched");
  }
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return Json::makeObj();
}

Json opWindowFocus(const Json& args) {
  std::string handle;
  args.find("windowHandle")->asStr(handle);
  HWND hwnd = win::decodeHandle(handle);
  DWORD pid = win::processIdForWindow(hwnd);
  if (win::processIsElevated(pid) && !win::selfIsElevated()) throw win::targetElevated();
  if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
  BringWindowToTop(hwnd);
  if (!SetForegroundWindow(hwnd) && GetForegroundWindow() != hwnd) {
    throw win::osError("the window could not be focused");
  }
  return Json::makeObj();
}

}  // namespace orba

#endif  // _WIN32
