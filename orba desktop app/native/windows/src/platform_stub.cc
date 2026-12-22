// Non-Windows platform surface. Compiled everywhere _WIN32 is not
// defined (including this repository's Linux development machines):
// the probe honestly reports every capability unavailable and every
// operation refuses with capability-unavailable. Argument validation
// in protocol.cc runs BEFORE these are reached, so the protocol and
// serialization layers are fully exercised against this stub.
#ifndef _WIN32

#include "platform.h"
#include "protocol.h"

namespace orba {
namespace {

[[noreturn]] void unavailable(const char* what) {
  throw capabilityUnavailable(std::string(what) + " is not available on this platform");
}

Json falseCaps() {
  Json caps = Json::makeObj();
  for (const char* name : {"displayList", "capture", "windowList", "focusInfo", "axSnapshot",
                          "appList", "appLaunch", "windowFocus", "input"}) {
    caps.set(name, Json::makeBool(false));
  }
  return caps;
}

}  // namespace

Json opProbe() {
  Json out = Json::makeObj();
  out.set("platform",
          Json::makeStr(
#if defined(__linux__)
              "linux"
#elif defined(__APPLE__)
              "darwin"
#else
              "unknown"
#endif
              ));
  out.set("available", falseCaps());
  out.set("observeLimited", Json::makeBool(true));
  return out;
}

Json opDisplayList() { unavailable("display.list"); }
Json opWindowList() { unavailable("window.list"); }
Json opFocusInfo() { unavailable("window.focusInfo"); }
Json opAxSnapshot(const Json&) { unavailable("ax.snapshot"); }
Json opAppList(const Json&) { unavailable("app.list"); }
Json opAppLaunch(const Json&) { unavailable("app.launch"); }
Json opWindowFocus(const Json&) { unavailable("window.focus"); }
Json opInput(const Json&) { unavailable("input"); }
Json opInputRelease(const Json&) {
  // Nothing can be held on a platform with no input: an honest
  // empty release, matching the null adapter's behaviour.
  Json out = Json::makeObj();
  out.set("released", Json::makeArr());
  return out;
}
Json opJobCreate() { unavailable("job.create"); }
Json opJobAssign(const Json&) { unavailable("job.assign"); }
Json opJobTerminate(const Json&) { unavailable("job.terminate"); }
Json opJobClose(const Json&) { unavailable("job.close"); }

}  // namespace orba

#endif  // !_WIN32
