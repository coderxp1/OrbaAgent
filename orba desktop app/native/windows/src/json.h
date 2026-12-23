// Minimal JSON value, parser and serializer for the orba-native
// protocol layer (see protocol.h). Self-contained on purpose: the
// add-on takes no third-party dependencies, so the exact bytes that
// cross the JS/C++ boundary are auditable in this one file.
//
// Strings are UTF-8. The parser accepts the full JSON grammar
// (including \u escapes with surrogate pairs, which it encodes to
// UTF-8) and rejects trailing data, duplicate handling is
// last-one-wins, and numbers are IEEE doubles (the protocol only
// carries coordinates, counts and pids, all exactly representable).
#pragma once

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace orba {

struct JsonError {
  std::string message;
  size_t position;
};

struct Json {
  enum class Type { Null, Bool, Num, Str, Arr, Obj };

  Type type = Type::Null;
  bool boolean = false;
  double num = 0;
  std::string str;
  std::vector<Json> arr;
  std::vector<std::pair<std::string, Json>> obj;

  static Json makeBool(bool v) { Json j; j.type = Type::Bool; j.boolean = v; return j; }
  static Json makeNum(double v) { Json j; j.type = Type::Num; j.num = v; return j; }
  static Json makeStr(std::string v) { Json j; j.type = Type::Str; j.str = std::move(v); return j; }
  static Json makeArr() { Json j; j.type = Type::Arr; return j; }
  static Json makeObj() { Json j; j.type = Type::Obj; return j; }

  bool isNull() const { return type == Type::Null; }
  bool isBool() const { return type == Type::Bool; }
  bool isNum() const { return type == Type::Num; }
  bool isStr() const { return type == Type::Str; }
  bool isArr() const { return type == Type::Arr; }
  bool isObj() const { return type == Type::Obj; }

  // Object lookup; returns nullptr when absent or not an object.
  const Json* find(const std::string& key) const {
    if (type != Type::Obj) return nullptr;
    for (const auto& kv : obj) {
      if (kv.first == key) return &kv.second;
    }
    return nullptr;
  }
  bool has(const std::string& key) const { return find(key) != nullptr; }
  void set(const std::string& key, Json value) {
    if (type != Type::Obj) { type = Type::Obj; obj.clear(); }
    for (auto& kv : obj) {
      if (kv.first == key) { kv.second = std::move(value); return; }
    }
    obj.emplace_back(key, std::move(value));
  }

  // Typed accessors with explicit success flags; no silent coercion.
  bool asStr(std::string& out) const {
    if (type != Type::Str) return false;
    out = str;
    return true;
  }
  bool asNum(double& out) const {
    if (type != Type::Num) return false;
    out = num;
    return true;
  }
  bool asBool(bool& out) const {
    if (type != Type::Bool) return false;
    out = boolean;
    return true;
  }
};

// Parses exactly one JSON document. Throws JsonError on any defect.
Json parseJson(const std::string& text);

// Serializes compactly (no insignificant whitespace).
std::string stringifyJson(const Json& value);

}  // namespace orba
