// Platform operations behind the protocol layer (protocol.cc).
//
// protocol.cc validates every argument BEFORE calling one of these,
// on every platform, so a validation defect cannot reach the OS.
// The Windows implementations live in win/*.cc (compiled only under
// _WIN32); platform_stub.cc implements the same surface for other
// platforms, where every operation reports capability-unavailable —
// that stub is what builds and runs in non-Windows environments, and
// it is what the protocol tests exercise there.
//
// An operation returns its result as a Json object, or throws
// orba::OpError with one of the protocol error codes (protocol.h).
#pragma once

#include "json.h"

namespace orba {

// Capability probe: { platform, available: {displayList, capture,
// windowList, focusInfo, axSnapshot, appList, appLaunch, windowFocus,
// input}, observeLimited }.
Json opProbe();

// { displays: [{ id, bounds: {x, y, width, height}, scaleFactor }] }
Json opDisplayList();

// { windows: [{ handle, appId, title }] }
Json opWindowList();

// { windowHandle, appId, field: { isCredential, role } | null }
// field is null when no element has focus; isCredential is the UIA
// password determination that gates bridge.input.type.
Json opFocusInfo();

// args { windowHandle, maxNodes } -> { nodes: [{ role, text, x, y }] }
Json opAxSnapshot(const Json& args);

// args { kind: "running" | "installed" } -> { apps: [{ id, name, path? }] }
Json opAppList(const Json& args);

// args { appId } -> {}
Json opAppLaunch(const Json& args);

// args { windowHandle } -> {}
Json opWindowFocus(const Json& args);

// args { kind: click|doubleClick|type|key|scroll, windowHandle, ... } -> {}
Json opInput(const Json& args);

// args { held: [string] } -> { released: [string] }
// Releases every key/button this layer may still be holding.
Json opInputRelease(const Json& args);

// Job Object process containment for bridge.term.exec (design §6):
// a child assigned to a job is terminated with the whole tree when
// the job is terminated, and cannot outlive the job handle.
Json opJobCreate();                        // -> { job }
Json opJobAssign(const Json& args);        // { job, pid } -> {}
Json opJobTerminate(const Json& args);     // { job } -> {}
Json opJobClose(const Json& args);         // { job } -> {}

}  // namespace orba
