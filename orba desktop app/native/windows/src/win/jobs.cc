// Job Object process containment for bridge.term.exec (design §6).
//
// Each terminal execution gets its own job. The job is configured
// with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so:
//   - terminating the job ends the child AND its whole tree
//     (descendants cannot escape by reparenting), and
//   - closing the last handle — including the add-on's host process
//     exiting — ends everything in the job.
// That replaces the bridge's taskkill fallback on Windows with an
// OS guarantee; the bridge uses these operations only when this
// layer reports them, and keeps its existing behaviour elsewhere.
#ifdef _WIN32

#include <windows.h>

#include <map>
#include <mutex>
#include <string>

#include "../platform.h"
#include "util.h"

namespace orba {
namespace win {
namespace {

struct JobRegistry {
  std::mutex mutex;
  std::map<std::string, HANDLE> jobs;
  unsigned long long next = 1;
};

JobRegistry& registry() {
  static JobRegistry reg;
  return reg;
}

HANDLE lookupJob(const std::string& id) {
  auto& reg = registry();
  std::lock_guard<std::mutex> lock(reg.mutex);
  auto it = reg.jobs.find(id);
  if (it == reg.jobs.end()) throw OpError{"not-found", "unknown job handle"};
  return it->second;
}

}  // namespace
}  // namespace win

Json opJobCreate() {
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) throw win::osError("a job object could not be created");
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits,
                               sizeof(limits))) {
    DWORD err = GetLastError();
    CloseHandle(job);
    throw win::osError("the job object could not be configured", err);
  }
  auto& reg = win::registry();
  std::string id;
  {
    std::lock_guard<std::mutex> lock(reg.mutex);
    id = "job:" + std::to_string(reg.next++);
    reg.jobs[id] = job;
  }
  Json out = Json::makeObj();
  out.set("job", Json::makeStr(id));
  return out;
}

Json opJobAssign(const Json& args) {
  std::string id;
  double pidValue = 0;
  args.find("job")->asStr(id);
  args.find("pid")->asNum(pidValue);
  HANDLE job = win::lookupJob(id);
  HANDLE process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, FALSE,
                               static_cast<DWORD>(pidValue));
  if (!process) throw win::osError("the process could not be opened for job assignment");
  BOOL ok = AssignProcessToJobObject(job, process);
  DWORD err = GetLastError();
  CloseHandle(process);
  if (!ok) throw win::osError("the process could not be assigned to the job", err);
  return Json::makeObj();
}

Json opJobTerminate(const Json& args) {
  std::string id;
  args.find("job")->asStr(id);
  HANDLE job = win::lookupJob(id);
  if (!TerminateJobObject(job, 1)) throw win::osError("the job could not be terminated");
  return Json::makeObj();
}

Json opJobClose(const Json& args) {
  std::string id;
  args.find("job")->asStr(id);
  auto& reg = win::registry();
  HANDLE job = nullptr;
  {
    std::lock_guard<std::mutex> lock(reg.mutex);
    auto it = reg.jobs.find(id);
    if (it == reg.jobs.end()) throw OpError{"not-found", "unknown job handle"};
    job = it->second;
    reg.jobs.erase(it);
  }
  // With KILL_ON_JOB_CLOSE, closing the last handle also ends any
  // process still in the job — the containment backstop.
  CloseHandle(job);
  return Json::makeObj();
}

}  // namespace orba

#endif  // _WIN32
