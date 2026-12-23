// orba-native: N-API entry point (COMPUTER-USE-DESIGN.md §9).
//
// Exports exactly two things:
//   call(method, argsJson) -> Promise<string>   (see protocol.h)
//   protocolVersion: 1
//
// Calls run on the N-API async-work pool so a slow accessibility
// query never blocks the Electron main thread. The promise always
// resolves with the JSON envelope; failures are envelope values,
// never rejections, so the JS adapter has exactly one error path.
//
// This file contains no OS calls and no privilege surface of any
// kind: it parses strings and forwards them to the protocol layer.
#include <node_api.h>

#include <memory>
#include <string>

#include "protocol.h"

namespace {

struct CallWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  std::string method;
  std::string argsJson;
  std::string resultJson;
};

void executeCall(napi_env, void* data) {
  auto* w = static_cast<CallWork*>(data);
  w->resultJson = orba::handleCall(w->method, w->argsJson);
}

void completeCall(napi_env env, napi_status, void* data) {
  std::unique_ptr<CallWork> w(static_cast<CallWork*>(data));
  napi_value result;
  napi_create_string_utf8(env, w->resultJson.c_str(), w->resultJson.size(), &result);
  napi_resolve_deferred(env, w->deferred, result);
  napi_delete_async_work(env, w->work);
}

bool readStringArg(napi_env env, napi_value value, std::string& out) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &len) != napi_ok) return false;
  out.assign(len, '\0');
  size_t written = 0;
  return napi_get_value_string_utf8(env, value, out.data(), len + 1, &written) == napi_ok;
}

napi_value call(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  auto work = std::make_unique<CallWork>();
  if (argc < 1 || !readStringArg(env, argv[0], work->method)) {
    napi_throw_type_error(env, nullptr, "call(method, argsJson): method must be a string");
    return nullptr;
  }
  if (argc >= 2 && argv[1] != nullptr) {
    napi_valuetype type;
    napi_typeof(env, argv[1], &type);
    if (type == napi_string && !readStringArg(env, argv[1], work->argsJson)) {
      napi_throw_type_error(env, nullptr, "argsJson must be a string");
      return nullptr;
    }
  }

  napi_value promise;
  napi_create_promise(env, &work->deferred, &promise);
  napi_value resourceName;
  napi_create_string_utf8(env, "orba-native call", NAPI_AUTO_LENGTH, &resourceName);
  CallWork* raw = work.release();
  napi_create_async_work(env, nullptr, resourceName, executeCall, completeCall, raw, &raw->work);
  napi_queue_async_work(env, raw->work);
  return promise;
}

napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "call", NAPI_AUTO_LENGTH, call, nullptr, &fn);
  napi_set_named_property(env, exports, "call", fn);
  napi_value version;
  napi_create_int32(env, 1, &version);
  napi_set_named_property(env, exports, "protocolVersion", version);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
