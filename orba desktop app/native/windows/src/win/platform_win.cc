// Windows platform probe. The per-capability implementations live
// in enumerate.cc (displays, windows, apps, launch, focus), uia.cc
// (accessibility snapshot, focus info), input.cc (SendInput) and
// jobs.cc (Job Objects).
//
// capture reports FALSE here on purpose: capture v1 is Electron's
// desktopCapturer (design §9), and the JS adapter composes the two
// layers — this add-on never claims a capability another layer
// actually provides, and per-window capture against add-on window
// handles honestly reports unavailable until Windows Graphics
// Capture lands (plan §2.4).
#ifdef _WIN32

#include "../platform.h"

namespace orba {

Json opProbe() {
  Json caps = Json::makeObj();
  caps.set("displayList", Json::makeBool(true));
  caps.set("capture", Json::makeBool(false));
  caps.set("windowList", Json::makeBool(true));
  caps.set("focusInfo", Json::makeBool(true));
  caps.set("axSnapshot", Json::makeBool(true));
  caps.set("appList", Json::makeBool(true));
  caps.set("appLaunch", Json::makeBool(true));
  caps.set("windowFocus", Json::makeBool(true));
  caps.set("input", Json::makeBool(true));
  Json out = Json::makeObj();
  out.set("platform", Json::makeStr("win32"));
  out.set("available", caps);
  out.set("observeLimited", Json::makeBool(false));
  return out;
}

}  // namespace orba

#endif  // _WIN32
