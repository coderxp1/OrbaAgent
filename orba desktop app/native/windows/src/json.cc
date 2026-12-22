// JSON parser/serializer implementation. See json.h for the contract.
#include "json.h"

#include <cmath>
#include <cstdio>
#include <cstring>

namespace orba {
namespace {

void appendUtf8(std::string& out, uint32_t cp) {
  if (cp < 0x80) {
    out.push_back(static_cast<char>(cp));
  } else if (cp < 0x800) {
    out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp < 0x10000) {
    out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else {
    out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  }
}

struct Parser {
  const char* p;
  const char* end;
  const char* base;

  [[noreturn]] void fail(const std::string& what) const {
    throw JsonError{what, static_cast<size_t>(p - base)};
  }
  void skipWs() {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) ++p;
  }
  char peek() const { return p < end ? *p : '\0'; }
  bool consume(char c) {
    if (peek() == c) { ++p; return true; }
    return false;
  }
  void expect(char c, const char* what) {
    if (!consume(c)) fail(what);
  }
  void expectLiteral(const char* lit) {
    size_t n = std::strlen(lit);
    if (static_cast<size_t>(end - p) < n || std::memcmp(p, lit, n) != 0) fail("invalid literal");
    p += n;
  }

  uint32_t parseHex4() {
    if (end - p < 4) fail("truncated \\u escape");
    uint32_t v = 0;
    for (int i = 0; i < 4; ++i) {
      char c = *p++;
      v <<= 4;
      if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
      else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(c - 'A' + 10);
      else fail("invalid hex digit in \\u escape");
    }
    return v;
  }

  std::string parseString() {
    expect('"', "expected string");
    std::string out;
    for (;;) {
      if (p >= end) fail("unterminated string");
      char c = *p++;
      if (c == '"') break;
      if (static_cast<unsigned char>(c) < 0x20) fail("control character in string");
      if (c != '\\') { out.push_back(c); continue; }
      if (p >= end) fail("unterminated escape");
      char e = *p++;
      switch (e) {
        case '"': out.push_back('"'); break;
        case '\\': out.push_back('\\'); break;
        case '/': out.push_back('/'); break;
        case 'b': out.push_back('\b'); break;
        case 'f': out.push_back('\f'); break;
        case 'n': out.push_back('\n'); break;
        case 'r': out.push_back('\r'); break;
        case 't': out.push_back('\t'); break;
        case 'u': {
          uint32_t cp = parseHex4();
          if (cp >= 0xD800 && cp <= 0xDBFF) {
            // High surrogate: a low surrogate must follow.
            if (end - p >= 2 && p[0] == '\\' && p[1] == 'u') {
              p += 2;
              uint32_t lo = parseHex4();
              if (lo < 0xDC00 || lo > 0xDFFF) fail("invalid low surrogate");
              cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
            } else {
              fail("unpaired high surrogate");
            }
          } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
            fail("unpaired low surrogate");
          }
          appendUtf8(out, cp);
          break;
        }
        default: fail("invalid escape");
      }
    }
    return out;
  }

  Json parseNumber() {
    const char* start = p;
    if (peek() == '-') ++p;
    if (peek() == '0') {
      ++p;
    } else if (peek() >= '1' && peek() <= '9') {
      while (peek() >= '0' && peek() <= '9') ++p;
    } else {
      fail("invalid number");
    }
    if (peek() == '.') {
      ++p;
      if (!(peek() >= '0' && peek() <= '9')) fail("invalid fraction");
      while (peek() >= '0' && peek() <= '9') ++p;
    }
    if (peek() == 'e' || peek() == 'E') {
      ++p;
      if (peek() == '+' || peek() == '-') ++p;
      if (!(peek() >= '0' && peek() <= '9')) fail("invalid exponent");
      while (peek() >= '0' && peek() <= '9') ++p;
    }
    double v = std::strtod(std::string(start, p).c_str(), nullptr);
    if (!std::isfinite(v)) fail("number out of range");
    return Json::makeNum(v);
  }

  Json parseValue() {
    skipWs();
    char c = peek();
    if (c == '{') {
      ++p;
      Json out = Json::makeObj();
      skipWs();
      if (consume('}')) return out;
      for (;;) {
        skipWs();
        if (peek() != '"') fail("expected object key");
        std::string key = parseString();
        skipWs();
        expect(':', "expected ':' in object");
        out.set(key, parseValue());
        skipWs();
        if (consume('}')) break;
        expect(',', "expected ',' in object");
      }
      return out;
    }
    if (c == '[') {
      ++p;
      Json out = Json::makeArr();
      skipWs();
      if (consume(']')) return out;
      for (;;) {
        out.arr.push_back(parseValue());
        skipWs();
        if (consume(']')) break;
        expect(',', "expected ',' in array");
      }
      return out;
    }
    if (c == '"') return Json::makeStr(parseString());
    if (c == 't') { expectLiteral("true"); return Json::makeBool(true); }
    if (c == 'f') { expectLiteral("false"); return Json::makeBool(false); }
    if (c == 'n') { expectLiteral("null"); return Json(); }
    if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
    fail("unexpected character");
  }
};

void writeEscaped(std::string& out, const std::string& s) {
  out.push_back('"');
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  out.push_back('"');
}

void writeValue(std::string& out, const Json& v) {
  switch (v.type) {
    case Json::Type::Null: out += "null"; break;
    case Json::Type::Bool: out += v.boolean ? "true" : "false"; break;
    case Json::Type::Num: {
      if (v.num == std::floor(v.num) && std::fabs(v.num) < 1e15) {
        char buf[32];
        std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(v.num));
        out += buf;
      } else {
        char buf[32];
        std::snprintf(buf, sizeof(buf), "%.17g", v.num);
        out += buf;
      }
      break;
    }
    case Json::Type::Str: writeEscaped(out, v.str); break;
    case Json::Type::Arr: {
      out.push_back('[');
      bool first = true;
      for (const auto& el : v.arr) {
        if (!first) out.push_back(',');
        first = false;
        writeValue(out, el);
      }
      out.push_back(']');
      break;
    }
    case Json::Type::Obj: {
      out.push_back('{');
      bool first = true;
      for (const auto& kv : v.obj) {
        if (!first) out.push_back(',');
        first = false;
        writeEscaped(out, kv.first);
        out.push_back(':');
        writeValue(out, kv.second);
      }
      out.push_back('}');
      break;
    }
  }
}

}  // namespace

Json parseJson(const std::string& text) {
  Parser parser{text.data(), text.data() + text.size(), text.data()};
  Json value = parser.parseValue();
  parser.skipWs();
  if (parser.p != parser.end) parser.fail("trailing data after document");
  return value;
}

std::string stringifyJson(const Json& value) {
  std::string out;
  writeValue(out, value);
  return out;
}

}  // namespace orba
