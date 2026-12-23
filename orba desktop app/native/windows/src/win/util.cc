// Windows helper implementations. See util.h.
#ifdef _WIN32

#include "util.h"

#include <cstdio>
#include <cwctype>

namespace orba {
namespace win {

std::string utf8(const std::wstring& wide) {
  if (wide.empty()) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
                              nullptr, 0, nullptr, nullptr);
  std::string out(static_cast<size_t>(n), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
                      out.data(), n, nullptr, nullptr);
  return out;
}

std::wstring widen(const std::string& narrow) {
  if (narrow.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, narrow.data(), static_cast<int>(narrow.size()),
                              nullptr, 0);
  std::wstring out(static_cast<size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, narrow.data(), static_cast<int>(narrow.size()),
                      out.data(), n);
  return out;
}

void ensureCom() {
  thread_local HRESULT initResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(initResult) && initResult != RPC_E_CHANGED_MODE) {
    throw OpError{"os-error", "COM initialization failed"};
  }
}

std::string encodeHandle(HWND hwnd) {
  char buf[40];
  std::snprintf(buf, sizeof(buf), "win:%llX",
                static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(hwnd)));
  return buf;
}

HWND decodeHandle(const std::string& handle) {
  if (handle.rfind("win:", 0) != 0 || handle.size() <= 4) {
    throw OpError{"not-found", "unknown window handle"};
  }
  uintptr_t value = 0;
  for (size_t i = 4; i < handle.size(); ++i) {
    char c = handle[i];
    value <<= 4;
    if (c >= '0' && c <= '9') value |= static_cast<uintptr_t>(c - '0');
    else if (c >= 'A' && c <= 'F') value |= static_cast<uintptr_t>(c - 'A' + 10);
    else if (c >= 'a' && c <= 'f') value |= static_cast<uintptr_t>(c - 'a' + 10);
    else throw OpError{"not-found", "unknown window handle"};
  }
  HWND hwnd = reinterpret_cast<HWND>(value);
  if (!IsWindow(hwnd)) throw OpError{"not-found", "the window no longer exists"};
  return hwnd;
}

std::string appIdForPath(const std::wstring& path) {
  std::wstring lower = path;
  for (auto& c : lower) c = static_cast<wchar_t>(towlower(c));
  uint64_t hash = 1469598103934665603ULL;  // FNV-1a 64 offset basis
  std::string bytes = utf8(lower);
  for (unsigned char b : bytes) {
    hash ^= b;
    hash *= 1099511628211ULL;  // FNV prime
  }
  size_t slash = lower.find_last_of(L"\\/");
  std::wstring base = slash == std::wstring::npos ? lower : lower.substr(slash + 1);
  char suffix[20];
  std::snprintf(suffix, sizeof(suffix), "#%016llx", static_cast<unsigned long long>(hash));
  return utf8(base) + suffix;
}

std::wstring processPath(DWORD pid) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return L"";
  wchar_t buf[1024];
  DWORD size = static_cast<DWORD>(sizeof(buf) / sizeof(buf[0]));
  std::wstring out;
  if (QueryFullProcessImageNameW(process, 0, buf, &size)) out.assign(buf, size);
  CloseHandle(process);
  return out;
}

DWORD processIdForWindow(HWND hwnd) {
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  return pid;
}

bool processIsElevated(DWORD pid) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process) return false;
  HANDLE token = nullptr;
  bool elevated = false;
  if (OpenProcessToken(process, TOKEN_QUERY, &token)) {
    TOKEN_ELEVATION elevation{};
    DWORD size = 0;
    if (GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size)) {
      elevated = elevation.TokenIsElevated != 0;
    }
    CloseHandle(token);
  }
  CloseHandle(process);
  return elevated;
}

bool selfIsElevated() {
  HANDLE token = nullptr;
  bool elevated = false;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    TOKEN_ELEVATION elevation{};
    DWORD size = 0;
    if (GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size)) {
      elevated = elevation.TokenIsElevated != 0;
    }
    CloseHandle(token);
  }
  return elevated;
}

OpError osError(const std::string& what, DWORD err) {
  wchar_t* text = nullptr;
  FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
                     FORMAT_MESSAGE_IGNORE_INSERTS,
                 nullptr, err, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
                 reinterpret_cast<wchar_t*>(&text), 0, nullptr);
  std::string detail = text ? utf8(text) : "unknown error";
  if (text) LocalFree(text);
  while (!detail.empty() && (detail.back() == '\r' || detail.back() == '\n' || detail.back() == ' ')) {
    detail.pop_back();
  }
  return OpError{"os-error", what + ": " + detail};
}

OpError targetElevated() {
  // The design §8 report, verbatim in substance: the bridge does not
  // retry, does not prompt, and does not ask for a relaunch.
  return OpError{"target-elevated",
                 "That application is running as administrator; Orba cannot interact with it."};
}

}  // namespace win
}  // namespace orba

#endif  // _WIN32
