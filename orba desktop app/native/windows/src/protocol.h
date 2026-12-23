// orba-native wire protocol, version 1.
//
// The N-API surface is a single function:
//
//   call(method: string, argsJson: string) -> Promise<string>
//
// It always resolves (never rejects) with a JSON envelope:
//
//   { "ok": true,  "result": { ... } }
//   { "ok": false, "error": { "code": "...", "message": "..." } }
//
// Methods mirror the bridge-native.js adapter interface one-to-one
// (plus the job.* family for Job Object containment):
//
//   probe            -> opProbe
//   display.list     -> opDisplayList
//   window.list      -> opWindowList
//   window.focusInfo -> opFocusInfo
//   ax.snapshot      -> opAxSnapshot
//   app.list         -> opAppList
//   app.launch       -> opAppLaunch
//   window.focus     -> opWindowFocus
//   input            -> opInput
//   input.release    -> opInputRelease
//   job.create       -> opJobCreate
//   job.assign       -> opJobAssign
//   job.terminate    -> opJobTerminate
//   job.close        -> opJobClose
//
// Screen capture is deliberately NOT a protocol method in v1: the
// design assigns capture to Electron's desktopCapturer, and the JS
// adapter composes the two (see bridge-native.js).
//
// Error codes: invalid-arguments, unknown-method,
// capability-unavailable, target-elevated, not-found, os-error,
// internal. Argument validation happens here, before any platform
// call, with the same strictness as the JS dispatcher (unknown keys
// refused, enum checks, size caps mirroring bridge.js).
#pragma once

#include <string>

#include "json.h"

namespace orba {

struct OpError {
  std::string code;
  std::string message;
};

inline OpError invalidArgs(const std::string& what) {
  return OpError{"invalid-arguments", what};
}
inline OpError capabilityUnavailable(const std::string& what) {
  return OpError{"capability-unavailable", what};
}

// Validates and dispatches one call. Never throws: every failure is
// returned as an { ok:false, error } envelope value.
Json dispatchCall(const std::string& method, const Json& args);

// Full entry point used by the N-API glue: parses argsJson (empty
// string means {}), dispatches, serializes the envelope.
std::string handleCall(const std::string& method, const std::string& argsJson);

}  // namespace orba
