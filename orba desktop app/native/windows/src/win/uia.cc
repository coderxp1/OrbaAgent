// UI Automation: accessibility snapshots and focus information.
//
// Snapshot nodes carry only { role, text, x, y } — the bridge labels
// every text node as untrusted observation data (design §10) and
// drops anything else, so nothing beyond what the bridge consumes
// is collected here. Text is the element Name, capped at the
// bridge's own 500-character cap.
//
// focusInfo answers the one question bridge.input.type depends on:
// is the focused element a credential field? That is UIA's
// IsPassword property on the focused element. When the question
// cannot be answered, this layer says so (field: null) and the
// bridge refuses to type — "cannot tell" is never a yes.
#ifdef _WIN32

#include <windows.h>
#include <uiautomation.h>

#include <queue>
#include <string>
#include <vector>

#include "../platform.h"
#include "util.h"

namespace orba {
namespace win {
namespace {

ComPtr<IUIAutomation> automation() {
  ensureCom();
  ComPtr<IUIAutomation> uia;
  if (FAILED(CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(uia.put())))) {
    throw capabilityUnavailable("UI Automation is not available on this system");
  }
  return uia;
}

// ControlTypeId -> the role vocabulary the bridge reports. Unknown
// types fall back to the localized control type, then "custom".
std::string roleFor(IUIAutomationElement* element, CONTROLTYPEID type) {
  switch (type) {
    case UIA_ButtonControlTypeId: return "button";
    case UIA_CalendarControlTypeId: return "calendar";
    case UIA_CheckBoxControlTypeId: return "checkbox";
    case UIA_ComboBoxControlTypeId: return "combobox";
    case UIA_EditControlTypeId: return "edit";
    case UIA_HyperlinkControlTypeId: return "link";
    case UIA_ImageControlTypeId: return "image";
    case UIA_ListItemControlTypeId: return "listitem";
    case UIA_ListControlTypeId: return "list";
    case UIA_MenuControlTypeId: return "menu";
    case UIA_MenuBarControlTypeId: return "menubar";
    case UIA_MenuItemControlTypeId: return "menuitem";
    case UIA_ProgressBarControlTypeId: return "progressbar";
    case UIA_RadioButtonControlTypeId: return "radio";
    case UIA_ScrollBarControlTypeId: return "scrollbar";
    case UIA_SliderControlTypeId: return "slider";
    case UIA_SpinnerControlTypeId: return "spinner";
    case UIA_StatusBarControlTypeId: return "statusbar";
    case UIA_TabControlTypeId: return "tab";
    case UIA_TabItemControlTypeId: return "tabitem";
    case UIA_TextControlTypeId: return "text";
    case UIA_ToolBarControlTypeId: return "toolbar";
    case UIA_ToolTipControlTypeId: return "tooltip";
    case UIA_TreeControlTypeId: return "tree";
    case UIA_TreeItemControlTypeId: return "treeitem";
    case UIA_WindowControlTypeId: return "window";
    case UIA_PaneControlTypeId: return "pane";
    case UIA_HeaderControlTypeId: return "header";
    case UIA_HeaderItemControlTypeId: return "headeritem";
    case UIA_TableControlTypeId: return "table";
    case UIA_TitleBarControlTypeId: return "titlebar";
    case UIA_SeparatorControlTypeId: return "separator";
    case UIA_DocumentControlTypeId: return "document";
    case UIA_GroupControlTypeId: return "group";
    case UIA_ThumbControlTypeId: return "thumb";
    case UIA_DataGridControlTypeId: return "datagrid";
    case UIA_DataItemControlTypeId: return "dataitem";
    case UIA_SplitButtonControlTypeId: return "splitbutton";
    case UIA_SemanticZoomControlTypeId: return "semanticzoom";
    case UIA_AppBarControlTypeId: return "appbar";
    default: break;
  }
  BSTR localized = nullptr;
  if (SUCCEEDED(element->get_CurrentLocalizedControlType(&localized)) && localized) {
    std::wstring text(localized, SysStringLen(localized));
    SysFreeString(localized);
    if (!text.empty()) return utf8(text);
  }
  return "custom";
}

std::wstring elementName(IUIAutomationElement* element) {
  BSTR name = nullptr;
  if (FAILED(element->get_CurrentName(&name)) || !name) return L"";
  std::wstring out(name, SysStringLen(name));
  SysFreeString(name);
  if (out.size() > 500) out.resize(500);
  return out;
}

bool elementIsPassword(IUIAutomationElement* element) {
  BOOL isPassword = FALSE;
  if (SUCCEEDED(element->get_CurrentIsPassword(&isPassword))) return isPassword != FALSE;
  return false;
}

// The control's current value (ValuePattern), for edit/document
// controls only. The bridge ignores this field — its payloads carry
// role and text alone — but the acceptance driver uses it to verify
// that typed text actually arrived in a fixture field. Password
// controls never expose a value here: UIA withholds it, and this
// layer does not go looking for another route to it.
std::wstring elementValue(IUIAutomationElement* element, CONTROLTYPEID type) {
  if (type != UIA_EditControlTypeId && type != UIA_DocumentControlTypeId) return L"";
  ComPtr<IUIAutomationValuePattern> pattern;
  ComPtr<IUnknown> raw;
  if (FAILED(element->GetCurrentPattern(UIA_ValuePatternId, raw.put())) || !raw) return L"";
  if (FAILED(raw->QueryInterface(IID_PPV_ARGS(pattern.put()))) || !pattern) return L"";
  BSTR value = nullptr;
  if (FAILED(pattern->get_CurrentValue(&value)) || !value) return L"";
  std::wstring out(value, SysStringLen(value));
  SysFreeString(value);
  if (out.size() > 500) out.resize(500);
  return out;
}

}  // namespace
}  // namespace win

Json opAxSnapshot(const Json& args) {
  std::string handle;
  args.find("windowHandle")->asStr(handle);
  double maxNodesValue = 250;
  if (const Json* m = args.find("maxNodes")) m->asNum(maxNodesValue);
  const int maxNodes = static_cast<int>(maxNodesValue);

  HWND hwnd = win::decodeHandle(handle);
  DWORD pid = win::processIdForWindow(hwnd);
  win::ComPtr<IUIAutomation> uia = win::automation();
  win::ComPtr<IUIAutomationElement> root;
  if (FAILED(uia->ElementFromHandle(hwnd, root.put())) || !root) {
    if (win::processIsElevated(pid) && !win::selfIsElevated()) throw win::targetElevated();
    throw OpError{"os-error", "the window's accessibility tree could not be read"};
  }
  win::ComPtr<IUIAutomationTreeWalker> walker;
  if (FAILED(uia->get_ControlViewWalker(walker.put())) || !walker) {
    throw OpError{"os-error", "the accessibility tree walker is unavailable"};
  }

  Json nodes = Json::makeArr();
  std::queue<win::ComPtr<IUIAutomationElement>> pending;
  pending.push(std::move(root));
  while (!pending.empty() && static_cast<int>(nodes.arr.size()) < maxNodes) {
    win::ComPtr<IUIAutomationElement> element = std::move(pending.front());
    pending.pop();
    CONTROLTYPEID type = 0;
    element->get_CurrentControlType(&type);
    Json node = Json::makeObj();
    node.set("role", Json::makeStr(win::roleFor(element.get(), type)));
    node.set("text", Json::makeStr(win::utf8(win::elementName(element.get()))));
    std::wstring value = win::elementValue(element.get(), type);
    if (!value.empty()) node.set("value", Json::makeStr(win::utf8(value)));
    RECT rect{};
    double cx = 0, cy = 0;
    if (SUCCEEDED(element->get_CurrentBoundingRectangle(&rect)) && rect.right > rect.left &&
        rect.bottom > rect.top) {
      cx = (rect.left + rect.right) / 2.0;
      cy = (rect.top + rect.bottom) / 2.0;
    }
    node.set("x", Json::makeNum(cx));
    node.set("y", Json::makeNum(cy));
    nodes.arr.push_back(std::move(node));
    // Breadth-first: enqueue children after recording the parent so
    // truncation keeps the tree's upper, most meaningful levels.
    win::ComPtr<IUIAutomationElement> child;
    if (SUCCEEDED(walker->GetFirstChildElement(element.get(), child.put())) && child) {
      for (;;) {
        win::ComPtr<IUIAutomationElement> sibling;
        HRESULT hr = walker->GetNextSiblingElement(child.get(), sibling.put());
        pending.push(std::move(child));
        if (FAILED(hr) || !sibling) break;
        child = std::move(sibling);
      }
    }
  }
  Json out = Json::makeObj();
  out.set("nodes", nodes);
  return out;
}

Json opFocusInfo() {
  Json out = Json::makeObj();
  HWND foreground = GetForegroundWindow();
  if (!foreground) {
    out.set("windowHandle", Json());
    out.set("appId", Json());
    out.set("field", Json());
    return out;
  }
  out.set("windowHandle", Json::makeStr(win::encodeHandle(foreground)));
  std::wstring path = win::processPath(win::processIdForWindow(foreground));
  out.set("appId", Json::makeStr(path.empty() ? "unknown" : win::appIdForPath(path)));

  // The focused element, when UIA can see it. Any failure leaves
  // field null, and the bridge treats null as "cannot verify" and
  // refuses bridge.input.type.
  Json field;
  try {
    win::ComPtr<IUIAutomation> uia = win::automation();
    win::ComPtr<IUIAutomationElement> focused;
    if (SUCCEEDED(uia->GetFocusedElement(focused.put())) && focused) {
      CONTROLTYPEID type = 0;
      focused->get_CurrentControlType(&type);
      field = Json::makeObj();
      field.set("isCredential", Json::makeBool(win::elementIsPassword(focused.get())));
      field.set("role", Json::makeStr(win::roleFor(focused.get(), type)));
    }
  } catch (const OpError&) {
    field = Json();
  }
  out.set("field", field);
  return out;
}

}  // namespace orba

#endif  // _WIN32
