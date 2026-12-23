// Protocol validation and dispatch. See protocol.h for the contract.
//
// Validation mirrors bridge.js exactly where the two overlap (chord
// grammar, point bounds, scroll bounds, text cap), so a step the JS
// dispatcher accepted cannot be silently re-interpreted here, and a
// step it would have refused is refused here too — the native layer
// never widens what the bridge asked for.
#include "protocol.h"

#include <cmath>
#include <set>
#include <string>
#include <vector>

#include "platform.h"

namespace orba {
namespace {

constexpr double kTextCap = 4096;
constexpr double kCoordCap = 100000;
constexpr double kScrollCap = 2000;

void requireObject(const Json& args) {
  if (!args.isObj()) throw invalidArgs("arguments must be an object");
}

void rejectUnknownKeys(const Json& args, std::initializer_list<const char*> allowed) {
  std::set<std::string> ok(allowed.begin(), allowed.end());
  for (const auto& kv : args.obj) {
    if (!ok.count(kv.first)) throw invalidArgs("unexpected argument: " + kv.first);
  }
}

std::string reqString(const Json& args, const char* key, size_t maxLen) {
  const Json* v = args.find(key);
  if (!v) throw invalidArgs(std::string("missing argument: ") + key);
  std::string out;
  if (!v->asStr(out) || out.empty() || out.size() > maxLen) {
    throw invalidArgs(std::string("argument must be a non-empty string: ") + key);
  }
  return out;
}

std::string optString(const Json& args, const char* key, size_t maxLen, const std::string& fallback) {
  const Json* v = args.find(key);
  if (!v) return fallback;
  std::string out;
  if (!v->asStr(out) || out.size() > maxLen) {
    throw invalidArgs(std::string("argument must be a string: ") + key);
  }
  return out;
}

double reqNumber(const Json& args, const char* key, double cap) {
  const Json* v = args.find(key);
  if (!v) throw invalidArgs(std::string("missing argument: ") + key);
  double out;
  if (!v->asNum(out) || !std::isfinite(out) || std::fabs(out) > cap) {
    throw invalidArgs(std::string("argument must be a bounded number: ") + key);
  }
  return out;
}

double optNumber(const Json& args, const char* key, double cap, double fallback) {
  const Json* v = args.find(key);
  if (!v) return fallback;
  double out;
  if (!v->asNum(out) || !std::isfinite(out) || std::fabs(out) > cap) {
    throw invalidArgs(std::string("argument must be a bounded number: ") + key);
  }
  return out;
}

// The bridge.js chord grammar: modifiers first, one key last; the key
// is a named key, a modifier, or a single alphanumeric character.
bool validChord(const std::string& chord) {
  static const std::set<std::string> kKeys = {
      "Enter", "Escape", "Tab", "Space", "Backspace", "Delete", "Insert", "Home", "End",
      "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
      "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"};
  static const std::set<std::string> kModifiers = {"Control", "Alt", "Shift", "Meta"};
  if (chord.empty() || chord.size() > 64) return false;
  std::vector<std::string> parts;
  size_t start = 0;
  for (;;) {
    size_t plus = chord.find('+', start);
    if (plus == std::string::npos) {
      parts.push_back(chord.substr(start));
      break;
    }
    parts.push_back(chord.substr(start, plus - start));
    start = plus + 1;
  }
  if (parts.empty() || parts.size() > 5) return false;
  const std::string& key = parts.back();
  bool keyOk = kKeys.count(key) || kModifiers.count(key) ||
               (key.size() == 1 && ((key[0] >= 'a' && key[0] <= 'z') ||
                                    (key[0] >= 'A' && key[0] <= 'Z') ||
                                    (key[0] >= '0' && key[0] <= '9')));
  if (!keyOk) return false;
  for (size_t i = 0; i + 1 < parts.size(); ++i) {
    if (!kModifiers.count(parts[i])) return false;
  }
  return true;
}

Json validateInput(const Json& args) {
  requireObject(args);
  std::string kind = reqString(args, "kind", 32);
  reqString(args, "windowHandle", 200);
  if (kind == "click" || kind == "doubleClick") {
    rejectUnknownKeys(args, {"kind", "windowHandle", "x", "y", "button"});
    reqNumber(args, "x", kCoordCap);
    reqNumber(args, "y", kCoordCap);
    std::string button = optString(args, "button", 16, "left");
    if (button != "left" && button != "right" && button != "middle") {
      throw invalidArgs("button must be left, right or middle");
    }
  } else if (kind == "type") {
    rejectUnknownKeys(args, {"kind", "windowHandle", "text"});
    const Json* text = args.find("text");
    std::string value;
    if (!text || !text->asStr(value) || value.empty() || value.size() > static_cast<size_t>(kTextCap)) {
      throw invalidArgs("text must be a non-empty string within the cap");
    }
  } else if (kind == "key") {
    rejectUnknownKeys(args, {"kind", "windowHandle", "chord", "action"});
    std::string chord = reqString(args, "chord", 64);
    if (!validChord(chord)) throw invalidArgs("malformed chord");
    std::string action = optString(args, "action", 16, "tap");
    if (action != "tap" && action != "press" && action != "release") {
      throw invalidArgs("action must be tap, press or release");
    }
  } else if (kind == "scroll") {
    rejectUnknownKeys(args, {"kind", "windowHandle", "deltaX", "deltaY"});
    optNumber(args, "deltaX", kScrollCap, 0);
    optNumber(args, "deltaY", kScrollCap, 0);
  } else {
    throw invalidArgs("unknown input kind: " + kind);
  }
  return args;
}

Json validateAxSnapshot(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"windowHandle", "maxNodes"});
  reqString(args, "windowHandle", 200);
  const Json* maxNodes = args.find("maxNodes");
  if (maxNodes) {
    double v;
    if (!maxNodes->asNum(v) || v != std::floor(v) || v < 1 || v > 5000) {
      throw invalidArgs("maxNodes must be an integer between 1 and 5000");
    }
  }
  return args;
}

Json validateAppList(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"kind"});
  std::string kind = optString(args, "kind", 16, "running");
  if (kind != "running" && kind != "installed") {
    throw invalidArgs("kind must be running or installed");
  }
  return args;
}

Json validateJobAssign(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"job", "pid"});
  reqString(args, "job", 64);
  const Json* pid = args.find("pid");
  double v;
  if (!pid || !pid->asNum(v) || v != std::floor(v) || v < 1 || v > 2147483647.0) {
    throw invalidArgs("pid must be a positive integer");
  }
  return args;
}

Json validateJobHandle(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"job"});
  reqString(args, "job", 64);
  return args;
}

Json validateInputRelease(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"held"});
  const Json* held = args.find("held");
  if (held) {
    if (!held->isArr()) throw invalidArgs("held must be an array of strings");
    for (const auto& el : held->arr) {
      std::string s;
      if (!el.asStr(s) || s.size() > 80) throw invalidArgs("held entries must be short strings");
    }
  }
  return args;
}

Json validateNoArgs(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {});
  return args;
}

Json validateWindowHandle(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"windowHandle"});
  reqString(args, "windowHandle", 200);
  return args;
}

Json validateAppLaunch(const Json& args) {
  requireObject(args);
  rejectUnknownKeys(args, {"appId"});
  reqString(args, "appId", 512);
  return args;
}

}  // namespace

Json dispatchCall(const std::string& method, const Json& args) {
  try {
    Json result;
    if (method == "probe") {
      validateNoArgs(args);
      result = opProbe();
    } else if (method == "display.list") {
      validateNoArgs(args);
      result = opDisplayList();
    } else if (method == "window.list") {
      validateNoArgs(args);
      result = opWindowList();
    } else if (method == "window.focusInfo") {
      validateNoArgs(args);
      result = opFocusInfo();
    } else if (method == "ax.snapshot") {
      result = opAxSnapshot(validateAxSnapshot(args));
    } else if (method == "app.list") {
      result = opAppList(validateAppList(args));
    } else if (method == "app.launch") {
      result = opAppLaunch(validateAppLaunch(args));
    } else if (method == "window.focus") {
      result = opWindowFocus(validateWindowHandle(args));
    } else if (method == "input") {
      result = opInput(validateInput(args));
    } else if (method == "input.release") {
      result = opInputRelease(validateInputRelease(args));
    } else if (method == "job.create") {
      validateNoArgs(args);
      result = opJobCreate();
    } else if (method == "job.assign") {
      result = opJobAssign(validateJobAssign(args));
    } else if (method == "job.terminate") {
      result = opJobTerminate(validateJobHandle(args));
    } else if (method == "job.close") {
      result = opJobClose(validateJobHandle(args));
    } else {
      throw OpError{"unknown-method", "unknown method: " + method};
    }
    Json envelope = Json::makeObj();
    envelope.set("ok", Json::makeBool(true));
    envelope.set("result", result);
    return envelope;
  } catch (const OpError& e) {
    Json error = Json::makeObj();
    error.set("code", Json::makeStr(e.code));
    error.set("message", Json::makeStr(e.message));
    Json envelope = Json::makeObj();
    envelope.set("ok", Json::makeBool(false));
    envelope.set("error", error);
    return envelope;
  } catch (const std::exception& e) {
    Json error = Json::makeObj();
    error.set("code", Json::makeStr("internal"));
    error.set("message", Json::makeStr(e.what()));
    Json envelope = Json::makeObj();
    envelope.set("ok", Json::makeBool(false));
    envelope.set("error", error);
    return envelope;
  }
}

std::string handleCall(const std::string& method, const std::string& argsJson) {
  Json args;
  if (!argsJson.empty()) {
    try {
      args = parseJson(argsJson);
    } catch (const JsonError& e) {
      Json error = Json::makeObj();
      error.set("code", Json::makeStr("invalid-arguments"));
      error.set("message", Json::makeStr("malformed JSON arguments: " + e.message));
      Json envelope = Json::makeObj();
      envelope.set("ok", Json::makeBool(false));
      envelope.set("error", error);
      return stringifyJson(envelope);
    }
  }
  return stringifyJson(dispatchCall(method, args));
}

}  // namespace orba
