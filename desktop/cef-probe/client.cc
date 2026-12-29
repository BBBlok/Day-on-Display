#include <windows.h>

#include <charconv>
#include <algorithm>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iterator>
#include <map>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>

#include "include/cef_app.h"
#include "include/base/cef_bind.h"
#include "include/base/cef_callback.h"
#include "include/cef_client.h"
#include "include/cef_devtools_message_observer.h"
#include "include/cef_image.h"
#include "include/cef_keyboard_handler.h"
#include "include/cef_parser.h"
#include "include/cef_request_context.h"
#include "include/cef_resource_handler.h"
#include "include/cef_sandbox_win.h"
#include "include/cef_scheme.h"
#include "include/cef_task.h"
#include "include/cef_version_info.h"
#include "include/wrapper/cef_closure_task.h"
#include "include/wrapper/cef_message_router.h"

namespace {
#ifdef DOD_CEF_CANDIDATE
constexpr bool kProbeBuild = false;
#else
constexpr bool kProbeBuild = true;
#endif
constexpr char kHost[] = "day-on-display.invalid";
constexpr char kOrigin[] = "https://day-on-display.invalid/";
constexpr char kPage[] = "https://day-on-display.invalid/index.html";
constexpr char kFullPage[] = "https://day-on-display.invalid/index.html?dod-host=1";
constexpr char kControlPage[] = "https://day-on-display.invalid/controls/index.html";
constexpr char kEditorPage[] = "https://day-on-display.invalid/editor/tasks-editor.html";
enum class Role { Prototype, Scene, Panel, Editor, Windows };

constexpr cef_color_t EditorBackground(bool light) {
  return light ? CefColorSetARGB(255, 232, 238, 236) : CefColorSetARGB(255, 16, 22, 27);
}

// Стенд проверяет, что захвачена оформленная страница, а не однотонная заглушка.
std::string_view EditorFrameTheme(const CefString& frame) {
  const auto png = CefBase64Decode(frame);
  auto image = CefImage::CreateImage();
  if (!png || !image->AddPNG(1.0f, png->GetRawData(), png->GetSize())) return {};
  int width, height;
  const auto bitmap = image->GetAsBitmap(1.0f, CEF_COLOR_TYPE_RGBA_8888, CEF_ALPHA_TYPE_OPAQUE, width, height);
  if (!bitmap || width < 32 || height < 32) return {};
  const auto* pixels = static_cast<const uint8_t*>(bitmap->GetRawData());
  if (!pixels) return {};
  const auto* top = pixels + (8 * width + 8) * 4;
  const auto* bottom = pixels + ((height - 8) * width + width - 8) * 4;
  if (std::memcmp(top, bottom, 3) == 0 || top[1] <= top[0] || top[0] >= 250) return {};
  return top[0] >= 128 ? "editor-frame-light" : "editor-frame-dark";
}

const char* Page(Role role) {
  switch (role) {
    case Role::Scene: return kFullPage;
    case Role::Panel: return kControlPage;
    case Role::Editor: return kEditorPage;
    default: return kPage;
  }
}
constexpr size_t kMaxFrame = 3 * 1024 * 1024;
constexpr char kSceneCSP[] =
    "default-src 'none'; script-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src https://fonts.gstatic.com; connect-src 'self' https://api.open-meteo.com https://geocoding-api.open-meteo.com https://lrclib.net; "
    "img-src 'self' data: blob:; media-src 'self' data: blob:; worker-src 'self' blob:; "
    "base-uri 'none'; frame-src 'none'; form-action 'none'; frame-ancestors 'none'";
constexpr char kControlCSP[] =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
constexpr char kEditorCSP[] =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

bool Number(const std::string& text, uintptr_t& value) {
  const auto parsed = std::from_chars(text.data(), text.data() + text.size(), value);
  return parsed.ec == std::errc{} && parsed.ptr == text.data() + text.size();
}

using StartupClock = std::chrono::steady_clock;

uint64_t FileTimeTicks(FILETIME time) {
  return (static_cast<uint64_t>(time.dwHighDateTime) << 32) | time.dwLowDateTime;
}

struct Transfer {
  HANDLE output{};
  uintptr_t generation{};
  StartupClock::time_point entry{};

  void StartupValue(std::string_view phase, uint64_t milliseconds) const {
    if (entry != StartupClock::time_point{}) {
      Report("startup-time " + std::string(phase) + " " + std::to_string(milliseconds));
    }
  }

  void StartupMark(std::string_view phase, StartupClock::time_point at) const {
    if (entry != StartupClock::time_point{}) {
      StartupValue(phase, std::chrono::duration_cast<std::chrono::milliseconds>(at - entry).count());
    }
  }

  void Report(std::string_view name) const {
    const std::string frame = "1 " + std::to_string(generation) + " " + std::string(name) + "\n";
    for (size_t offset = 0; offset < frame.size();) {
      DWORD written = 0;
      if (!WriteFile(output, frame.data() + offset, static_cast<DWORD>(frame.size() - offset), &written, nullptr) || !written) return;
      offset += written;
    }
  }
};

class Reply : public CefResourceHandler {
 public:
  Reply(int status, std::string mime, std::string bytes, const char* policy = nullptr)
      : status_(status), mime_(std::move(mime)), bytes_(std::move(bytes)), policy_(policy) {}

  bool Open(CefRefPtr<CefRequest>, bool& handle, CefRefPtr<CefCallback>) override {
    handle = true;
    return true;
  }

  void GetResponseHeaders(CefRefPtr<CefResponse> response, int64_t& length, CefString&) override {
    response->SetStatus(status_);
    response->SetStatusText(status_ == 200 ? "OK" : status_ == 404 ? "Not Found" : "Method Not Allowed");
    response->SetMimeType(mime_);
    response->SetCharset("utf-8");
    response->SetHeaderByName("X-Content-Type-Options", "nosniff", true);
    response->SetHeaderByName("Cache-Control", "no-store", true);
    if (policy_) response->SetHeaderByName("Content-Security-Policy", policy_, true);
    length = static_cast<int64_t>(bytes_.size());
  }

  bool Read(void* destination, int requested, int& copied, CefRefPtr<CefResourceReadCallback>) override {
    copied = static_cast<int>((std::min)(bytes_.size() - offset_, static_cast<size_t>(requested)));
    if (!copied) return false;
    std::memcpy(destination, bytes_.data() + offset_, copied);
    offset_ += copied;
    return true;
  }

  void Cancel() override {}

 private:
  const int status_;
  const std::string mime_, bytes_;
  const char* const policy_;
  size_t offset_{};
  IMPLEMENT_REFCOUNTING(Reply);
};

class Assets : public CefSchemeHandlerFactory {
 public:
  Assets(std::filesystem::path root, Role role)
      : root_(std::move(root)), full_(role == Role::Scene), control_(role == Role::Panel), editor_(role == Role::Editor) {}

  CefRefPtr<CefResourceHandler> Create(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, const CefString&,
                                       CefRefPtr<CefRequest> request) override {
    if (request->GetMethod() != "GET") return new Reply(405, "text/plain", "method\n");
    const auto url = request->GetURL().ToString();
    if (editor_) {
      for (const auto& item : {Asset{"tasks-editor.html", "text/html", kEditorPage},
                              Asset{"tasks.css", "text/css", "https://day-on-display.invalid/editor/tasks.css"},
                              Asset{"tasks-icon-192.png", "image/png", "https://day-on-display.invalid/editor/tasks-icon-192.png"},
                              Asset{"editor.bundle.js", "application/javascript", "https://day-on-display.invalid/editor/editor.bundle.js"}}) {
        if (url != item.url) continue;
        std::ifstream file(root_ / item.file, std::ios::binary);
        if (file) return new Reply(200, item.mime, {std::istreambuf_iterator<char>(file), {}}, url == kEditorPage ? kEditorCSP : nullptr);
      }
      return new Reply(404, "text/plain", "missing\n");
    }
    if (control_) {
      for (const auto& item : {Asset{"index.html", "text/html", kControlPage},
                              Asset{"panel.css", "text/css", "https://day-on-display.invalid/controls/panel.css"},
                              Asset{"panel.js", "application/javascript", "https://day-on-display.invalid/controls/panel.js"}}) {
        if (url != item.url) continue;
        std::ifstream file(root_ / item.file, std::ios::binary);
        if (file) return new Reply(200, item.mime, {std::istreambuf_iterator<char>(file), {}}, url == kControlPage ? kControlCSP : nullptr);
      }
      return new Reply(404, "text/plain", "missing\n");
    }
    for (const auto& item : {Asset{"index.html", "text/html", full_ ? kFullPage : kPage},
                            Asset{"scene.css", "text/css", full_ ? "" : "https://day-on-display.invalid/scene.css"},
                            Asset{"scene.js", "application/javascript", full_ ? "" : "https://day-on-display.invalid/scene.js"},
                            Asset{"style.css", "text/css", full_ ? "https://day-on-display.invalid/style.css" : ""},
                            Asset{"tasks.css", "text/css", full_ ? "https://day-on-display.invalid/tasks.css" : ""},
                            Asset{"wallpaper.bundle.js", "application/javascript", full_ ? "https://day-on-display.invalid/wallpaper.bundle.js" : ""},
                            Asset{"locale-ru.bundle.js", "application/javascript", full_ ? "https://day-on-display.invalid/locale-ru.bundle.js" : ""},
                            Asset{"locale-es.bundle.js", "application/javascript", full_ ? "https://day-on-display.invalid/locale-es.bundle.js" : ""},
                            Asset{"support-donationalerts.png", "image/png", full_ ? "https://day-on-display.invalid/support-donationalerts.png" : ""}}) {
      if (url != item.url) continue;
      std::ifstream file(root_ / item.file, std::ios::binary);
      if (!file) break;
      return new Reply(200, item.mime, {std::istreambuf_iterator<char>(file), {}}, url == kFullPage ? kSceneCSP : nullptr);
    }
    return new Reply(404, "text/plain", "missing\n");
  }

 private:
  struct Asset { const char* file; const char* mime; const char* url; };
  const std::filesystem::path root_;
  const bool full_, control_, editor_;
  IMPLEMENT_REFCOUNTING(Assets);
};

class CloseChildTask : public CefTask {
 public:
  explicit CloseChildTask(HWND window) : window_(window) {}
  void Execute() override { if (IsWindow(window_)) DestroyWindow(window_); }

 private:
  const HWND window_;
  IMPLEMENT_REFCOUNTING(CloseChildTask);
};

class ProbeClient : public CefClient, public CefLifeSpanHandler, public CefLoadHandler, public CefKeyboardHandler,
                    public CefRequestHandler, public CefDownloadHandler, public CefDevToolsMessageObserver,
                    public CefMessageRouterBrowserSide::Handler {
 public:
  ProbeClient(Transfer channel, std::string fault, Role role, std::function<void()> closed)
      : channel_(channel), fault_(std::move(fault)), page_(Page(role)),
        full_(role == Role::Scene), control_(role == Role::Panel), editor_(role == Role::Editor),
        closed_(std::move(closed)) {}
  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
  CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }
  CefRefPtr<CefDownloadHandler> GetDownloadHandler() override { return this; }
  CefRefPtr<CefKeyboardHandler> GetKeyboardHandler() override { return editor_ ? this : nullptr; }

  bool OnPreKeyEvent(CefRefPtr<CefBrowser> browser, const CefKeyEvent& event, CefEventHandle,
                     bool*) override {
    if (!editor_ || event.type != KEYEVENT_RAWKEYDOWN || !(event.modifiers & EVENTFLAG_ALT_DOWN) ||
        event.modifiers & (EVENTFLAG_CONTROL_DOWN | EVENTFLAG_SHIFT_DOWN)) return false;
    const HWND slot = GetParent(browser->GetHost()->GetWindowHandle());
    const HWND window = slot ? GetParent(slot) : nullptr;
    if (!window) return false;
    if (event.windows_key_code == VK_SPACE) {
      return PostMessage(window, WM_SYSCOMMAND, SC_KEYMENU, ' ') != FALSE;
    }
    if (event.windows_key_code == VK_F4) {
      return PostMessage(window, WM_CLOSE, 0, 0) != FALSE;
    }
    return false;
  }

  bool OnBeforePopup(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame, int, const CefString& target, const CefString&,
                     CefLifeSpanHandler::WindowOpenDisposition, bool user_gesture, const CefPopupFeatures&, CefWindowInfo&, CefRefPtr<CefClient>&,
                     CefBrowserSettings&, CefRefPtr<CefDictionaryValue>&, bool*) override {
    if (full_ && user_gesture && frame->IsMain() && frame->GetURL() == page_ &&
        target == "https://day-on-display.invalid/README.md") channel_.Report("guide");
    return true;
  }

  bool OnBeforeDownload(CefRefPtr<CefBrowser> browser, CefRefPtr<CefDownloadItem> item,
                        const CefString& suggested, CefRefPtr<CefBeforeDownloadCallback> callback) override {
    if (full_ && browser->GetMainFrame()->GetURL() == page_ && suggested == "day-on-display-profile.json" &&
        item->GetURL().ToString().starts_with(std::string("blob:") + kOrigin) && item->GetMimeType() == "application/json") {
      callback->Continue(suggested, true);
    }
    return true;
  }

  void OnAfterCreated(CefRefPtr<CefBrowser> browser) override {
    browser_ = browser;
    router_ = CefMessageRouterBrowserSide::Create(CefMessageRouterConfig{});
    router_->AddHandler(this, false);
    channel_.Report("created " + std::to_string(reinterpret_cast<uintptr_t>(browser->GetHost()->GetWindowHandle())));
    if (closing_) browser->GetHost()->CloseBrowser(true);
  }

  void OnBeforeClose(CefRefPtr<CefBrowser> browser) override {
    editor_frame_observer_ = nullptr;
    router_->OnBeforeClose(browser);
    router_->RemoveHandler(this);
    router_ = nullptr;
    browser_ = nullptr;
    channel_.Report("closed");
    closed_();
  }

  void CaptureEditorFrame(CefRefPtr<CefBrowserHost> host) {
    if (editor_frame_requested_) return;
    editor_frame_requested_ = true;
    editor_frame_observer_ = host->AddDevToolsMessageObserver(this);
    // Захват поверхности запрашивает кадр Chromium даже для скрытого HWND.
    // Не задаём clip: Chromium временно меняет размер области при захвате фрагмента.
    auto params = CefDictionaryValue::Create();
    params->SetBool("fromSurface", true);
    params->SetBool("optimizeForSpeed", true);
    if (!editor_frame_observer_ || !host->ExecuteDevToolsMethod(1, "Page.captureScreenshot", params)) {
      editor_frame_observer_ = nullptr;
      channel_.Report("editor-frame-failed");
    }
  }

  void OnDevToolsMethodResult(CefRefPtr<CefBrowser>, int message_id, bool success, const void* result,
                              size_t result_size) override {
    if (message_id != 1) return;
    const auto payload = success && result ? CefParseJSON(
        CefString(static_cast<const char*>(result), result_size), JSON_PARSER_RFC) : nullptr;
    const auto frame = payload && payload->GetType() == VTYPE_DICTIONARY
        ? payload->GetDictionary()->GetString("data") : CefString();
    CefPostTask(TID_UI, base::BindOnce([](CefRefPtr<ProbeClient> client) {
      client->editor_frame_observer_ = nullptr;
    }, CefRefPtr<ProbeClient>(this)));
    if (frame.empty()) {
      channel_.Report("editor-frame-failed");
      return;
    }
    if (kProbeBuild && fault_ == "editor-fixture") {
      const auto theme = EditorFrameTheme(frame);
      if (theme.empty()) {
        channel_.Report("editor-frame-failed");
        return;
      }
      channel_.Report(theme);
    }
    channel_.Report("editor-ready");
  }

  bool DoClose(CefRefPtr<CefBrowser> browser) override {
    // CEF освобождает свой дочерний HWND на своём потоке. Родитель Go
    // дожидается выхода семейства, поэтому уведомление ему здесь не нужно.
    const auto window = browser->GetHost()->GetWindowHandle();
    CefPostTask(TID_UI, new CloseChildTask(window));
    return true;
  }

  bool OnBeforeBrowse(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                      CefRefPtr<CefRequest> request, bool, bool) override {
    if (!frame->IsMain() || request->GetURL() != page_) return true;
    if (router_) router_->OnBeforeBrowse(browser, frame);
    return false;
  }

  CefRefPtr<CefResourceRequestHandler> GetResourceRequestHandler(
      CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, CefRefPtr<CefRequest> request, bool navigation, bool,
      const CefString&, bool& disable_default_handling) override {
    const auto url = request->GetURL().ToString();
    if (url.starts_with(kOrigin)) return nullptr;
    if (full_ && !navigation) {
      if (url.starts_with(std::string("blob:") + kOrigin) || url.starts_with("data:")) return nullptr;
      CefURLParts parts;
      if (CefParseURL(url, parts) && CefString(&parts.scheme) == "https" &&
          CefString(&parts.username).empty() && CefString(&parts.password).empty() &&
          (CefString(&parts.port).empty() || CefString(&parts.port) == "443")) {
        const auto host = CefString(&parts.host).ToString();
        if (host == "fonts.googleapis.com" || host == "fonts.gstatic.com" || host == "api.open-meteo.com" ||
            host == "geocoding-api.open-meteo.com" || host == "lrclib.net") return nullptr;
      }
    }
    disable_default_handling = true;
    return nullptr;
  }

  void OnRenderViewReady(CefRefPtr<CefBrowser>) override { channel_.Report("render-view-ready"); }

  void OnLoadStart(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame, TransitionType) override {
    if (frame->IsMain() && frame->GetURL() == page_) channel_.Report("navigation-started");
  }

  void OnLoadError(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame, ErrorCode code, const CefString&,
                   const CefString& failed_url) override {
    if (frame->IsMain() && failed_url == page_ && code != ERR_ABORTED) {
      channel_.Report("load-error " + std::to_string(static_cast<int>(code)));
    }
  }

  void OnLoadEnd(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame> frame, int status) override {
    if (!frame->IsMain() || frame->GetURL() != page_) return;
    if (status != 200) {
      if (status > 0) channel_.Report("startup-failed");
      return;
    }
    channel_.Report("loaded");
    if (kProbeBuild && full_ && fault_ == "profile-fixture") frame->ExecuteJavaScript(R"JS(
(async () => {
  const raw = sessionStorage.getItem('dod.fixture.profile07');
  if (!raw) return;
  const expected = JSON.parse(raw);
  const ordered = value => Array.isArray(value) ? value.map(ordered) :
    value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key,ordered(value[key])])) : value;
  const same = (a,b) => JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
  const wait = () => new Promise(resolve => setTimeout(resolve,50));
  let pass = false;
  let detail = 1;
  try {
    for (let i = 0; i < 80; i++) {
      if (!window.dod?.profileTransfer || !localStorage.getItem('dod.profile-import.v1')?.startsWith('done:')) { await wait(); continue; }
      const actual = JSON.parse(await dod.profileTransfer.export());
      const values = expected.values, got = actual.values;
      const web = ['dod.locale.v1','dod.sounds.v1'].map(key => same(values[key],got[key]));
      web.push(...['uiScale','theme','soundVol'].map(key => got['dod.settings.v2'][key] === values['dod.settings.v2'][key]),
        same(expected.host, actual.host), document.documentElement.lang === values['dod.locale.v1']);
      detail = web.reduce((bits, matches, index) => matches ? bits : bits | (2 << index), 0);
      if (!detail) { pass = true; break; }
      await wait();
    }
  } catch (_) { detail = 1024; }
  sessionStorage.removeItem('dod.fixture.profile07');
  cefQuery({request: JSON.stringify({op:pass?'fixture-profile-pass':'fixture-profile-fail',detail})});
})()
)JS", page_, 0);
  }

  void OnRenderProcessTerminated(CefRefPtr<CefBrowser> browser, TerminationStatus, int,
                                 const CefString&) override {
    if (router_) router_->OnRenderProcessTerminated(browser);
    channel_.Report("renderer-exit");
  }

  bool OnProcessMessageReceived(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                                CefProcessId source, CefRefPtr<CefProcessMessage> message) override {
    if (source != PID_RENDERER || !frame->IsMain() || frame->GetURL() != page_ || !router_) return false;
    if (message->GetName() == "dod-probe-renderer") {
      const int pid = message->GetArgumentList()->GetInt(0);
      if (pid > 0) channel_.Report("renderer " + std::to_string(pid));
      return true;
    }
    return router_->OnProcessMessageReceived(browser, frame, source, message);
  }

  bool OnQuery(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, int64_t id, const CefString& request,
               bool persistent, CefRefPtr<CefMessageRouterBrowserSide::Callback> callback) override {
    if (!persistent && frame->IsMain() && frame->GetURL() == page_) {
      if (control_) {
        auto root = request.length() <= 256 ? CefParseJSON(request, JSON_PARSER_RFC) : nullptr;
        if (root && root->GetType() == VTYPE_DICTIONARY) {
          const auto type = root->GetDictionary()->GetString("type");
          if (kProbeBuild && fault_ == "panel-fixture" && (type == "fixture-offline" || type == "fixture-resized")) {
            channel_.Report(type == "fixture-offline" ? "control-fixture-offline" : "control-fixture-resized");
            callback->Success("null");
            return true;
          }
          if (type == "ready" || type == "pause" || type == "auto-pause" || type == "monitor" ||
              type == "autostart" || type == "copy" || type == "clear" || type == "processes" ||
              type == "update-automatic" || type == "update-switch" || type == "update-cancel" ||
              type == "update-reset" || type == "update-apply" || type == "update-read") {
            channel_.Report("control " + CefWriteJSON(root, JSON_WRITER_DEFAULT).ToString());
            callback->Success("null");
          } else {
            callback->Failure(400, "invalid_request");
          }
        } else {
          callback->Failure(400, "invalid_request");
        }
        return true;
      }
      if (full_ || editor_) {
        const auto raw = request.ToString();
        constexpr std::string_view save_prefix = "tasks.save ";
        if (raw.starts_with(save_prefix)) {
          const auto body = raw.substr(save_prefix.size());
          // До 15 дополнительных цифр ревизии. Точный размер проверяет Go.
          if (body.size() > 2 * 1024 * 1024 + 15) {
            callback->Failure(413, "body_too_large");
          } else if (pending_.size() < 4 && body.starts_with('{') && body.ends_with('}') &&
                     body.find_first_of("\r\n") == std::string::npos) {
            // JSON Chromium не должен преобразовать UTF-16 до проверки и записи в Go.
            pending_.emplace(id, callback);
            channel_.Report("task " + std::to_string(id) + " {\"op\":\"tasks.save\",\"value\":" + body + "}");
          } else {
            callback->Failure(400, "invalid_request");
          }
          return true;
        }
        if (raw.size() <= kMaxFrame - 128) {
          auto root = CefParseJSON(request, JSON_PARSER_RFC);
          if (root && root->GetType() == VTYPE_DICTIONARY) {
            auto fields = root->GetDictionary();
            const auto op = fields->GetString("op");
            if (kProbeBuild && full_ && fault_ == "profile-fixture" && fields->GetSize() <= 2 &&
                (op == "fixture-profile-pass" || op == "fixture-profile-fail")) {
              channel_.Report(op == "fixture-profile-pass" ? op.ToString() :
                  "fixture-profile-fail " + std::to_string((std::max)(1, fields->GetInt("detail"))));
              callback->Success("null");
              return true;
            }
            if (editor_ && op == "editor-dom-ready" && fields->GetSize() == 1) {
              CaptureEditorFrame(browser->GetHost());
              callback->Success("null");
              return true;
            }
            if (editor_ && (op == "editor-close" || op == "editor-stay" || op == "editor-close-confirm" ||
                (kProbeBuild && fault_ == "editor-fixture" && (op == "editor-proof" || op == "editor-restored" || op == "editor-saved" ||
                 op == "editor-edited" || op == "editor-conflict" || op == "editor-light" || op == "editor-dark" ||
                 op == "editor-locale" || op == "editor-synced" || op == "editor-flush" ||
                 op == "editor-write-failed" || op == "editor-trash"))) &&
                fields->GetSize() == 1) {
              channel_.Report(op.ToString());
              callback->Success("null");
              return true;
            }
            if (full_ && op == "signal" && fields->GetType("value") == VTYPE_STRING && fields->GetString("value").length() <= 4096) {
              channel_.Report("signal " + CefWriteJSON(fields->GetValue("value"), JSON_WRITER_DEFAULT).ToString());
              callback->Success("null");
              return true;
            }
            if (kProbeBuild && full_ && fault_ == "tasks-recovery" && op == "tasks.watch" && fields->GetSize() == 1) {
              callback->Success("false");
              return true;
            }
            if ((op == "tasks.read" || op == "tasks.watch" || (editor_ && (op == "editor.scope" || op == "editor.appearance")) ||
                 (full_ && (op == "tasks.editor" || (op == "scene.appearance" && raw.size() <= 256)))) &&
                pending_.size() < 4) {
              pending_.emplace(id, callback);
              channel_.Report("task " + std::to_string(id) + " " + CefWriteJSON(root, JSON_WRITER_DEFAULT).ToString());
              return true;
            }
          }
        }
        callback->Failure(400, "invalid_request");
        return true;
      }
      if (kProbeBuild && request.length() <= 20 && request.ToString().starts_with("button ")) {
        const auto message = request.ToString();
        std::istringstream values(message.substr(7));
        int x, y;
        if ((values >> x >> y) && (values >> std::ws).eof() && x > 0 && y > 0 && x < 32768 && y < 32768) {
          channel_.Report("button " + std::to_string(x) + " " + std::to_string(y));
          callback->Success("");
          return true;
        }
      }
      if (kProbeBuild) {
        for (const char* name : {"dom", "frame", "click", "wheel", "origin", "origin-failed", "profile-new",
                                 "profile-retained", "profile-failed"}) {
          if (request == name) {
            channel_.Report(name);
            callback->Success("");
            return true;
          }
        }
      }
    }
    callback->Failure(1, "Недопустимое сообщение пробы");
    return true;
  }

  void OnQueryCanceled(CefRefPtr<CefBrowser>, CefRefPtr<CefFrame>, int64_t id) override {
    pending_.erase(id);
  }

  void Close() {
    if (closing_) return;
    channel_.Report("close-accepted");
    closing_ = true;
    if (browser_) browser_->GetHost()->CloseBrowser(true);
  }

  void Command(const std::string& type, std::istringstream& fields) {
    if (type == "close" && (fields >> std::ws).eof()) {
      Close();
      return;
    }
    if (!browser_ || closing_) return;
    if ((full_ || editor_) && type == "tasks-changed" && (fields >> std::ws).eof()) {
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_) {
        frame->ExecuteJavaScript("window.dispatchEvent(new Event('dod-cef-tasks-changed'))", page_, 0);
      }
      return;
    }
    if (kProbeBuild && full_ && fault_ == "editor-scene-fixture" && type == "fixture-editor-open" && (fields >> std::ws).eof()) {
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_) {
        frame->ExecuteJavaScript(R"JS(
(async () => {
  await window.dodI18n.setLanguage('ru');
  if (window.dodI18n.language !== 'ru') throw Error('Не загружен русский словарь сцены');
  cefQuery({request:JSON.stringify({op:'tasks.editor',value:'ru'}),
            onFailure:(status,message)=>console.error(status,message)});
})()
)JS", page_, 0);
      }
      return;
    }
    if (kProbeBuild && full_ && fault_ == "editor-scene-fixture" && type == "fixture-card-done" && (fields >> std::ws).eof()) {
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_) {
        frame->ExecuteJavaScript(R"JS(
(() => {
  const widget = window.dod.widgets.notes;
  widget.announce(5000);
  widget.prepareCard?.();
  const button = [...widget.card.querySelectorAll('.tasks-row-title')].find(item => item.textContent === 'CEF draft');
  const circle = button?.closest('.tasks-widget-row')?.querySelector('.tasks-row-circle');
  if (circle) { circle.click(); circle.click(); }
})()
)JS", page_, 0);
      }
      return;
    }
    if (kProbeBuild && full_ && fault_ == "profile-fixture" && type == "fixture-profile") {
      std::string payload;
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_ && std::getline(fields >> std::ws, payload)) {
        const auto backup = CefParseJSON(payload, JSON_PARSER_RFC);
        if (!backup || backup->GetType() != VTYPE_DICTIONARY) {
          channel_.Report("fixture-profile-fail");
          return;
        }
        frame->ExecuteJavaScript(R"JS(
(async backup => {
  try {
    const before = await dod.profileTransfer.export();
    let rejected = false;
    try { await dod.profileTransfer.stage(JSON.stringify({...backup, version:99})); }
    catch (_) { rejected = true; }
    if (!rejected || before !== await dod.profileTransfer.export()) throw Error('invalid import');
    const raw = JSON.stringify(backup);
    sessionStorage.setItem('dod.fixture.profile07',raw);
    await dod.profileTransfer.stage(raw);
  } catch (_) { cefQuery({request:JSON.stringify({op:'fixture-profile-fail'})}); }
})(
)JS" + CefWriteJSON(backup, JSON_WRITER_DEFAULT).ToString() + ")", page_, 0);
      }
      return;
    }
    if (kProbeBuild && full_ && !control_ && fault_ == "go-write" && type == "fixture-task-save" && (fields >> std::ws).eof()) {
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_) {
        frame->ExecuteJavaScript(
            "cefQuery({request:JSON.stringify({op:'tasks.read'}), onSuccess(raw) {"
            "const doc=JSON.parse(raw); if(doc.revision!==1 || doc.notes[0]?.id!=='cef-go-fixture') return;"
            "doc.notes[0].body='\\ud800';"
            "cefQuery({request:'tasks.save '+JSON.stringify(doc)});"
            "}});", page_, 0);
      }
      return;
    }
    if ((control_ || editor_) && type == "focus" && (fields >> std::ws).eof()) {
      ShowWindow(browser_->GetHost()->GetWindowHandle(), SW_SHOWNA);
      browser_->GetHost()->SetFocus(true);
      return;
    }
    if (kProbeBuild && control_ && fault_ == "panel-fixture" && (type == "fixture-offline" || type == "fixture-pause")) {
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_) {
        const char* script = type == "fixture-offline"
            ? "if(!window.fixtureOffline && document.getElementById('api').dataset.tone==='error' && "
              "document.getElementById('pause').disabled && document.getElementById('engine').textContent==='CEF') {"
              "window.fixtureOffline=true; cefQuery({request:JSON.stringify({op:'tasks.read'}), onFailure:()=>"
              "cefQuery({request:JSON.stringify({type:'fixture-offline'})})});}"
            : "if(!window.fixturePaused && !document.getElementById('pause').disabled) {"
              "window.fixturePaused=true; document.getElementById('pause').click();"
              "document.getElementById('auto-pause').click();}";
        frame->ExecuteJavaScript(script, page_, 0);
      }
      return;
    }
    if (editor_ && (type == "editor-close" || type == "editor-appearance")) {
      auto frame = browser_->GetMainFrame();
      if (!frame || frame->GetURL() != page_) return;
      if (type == "editor-close" && (fields >> std::ws).eof()) {
        frame->ExecuteJavaScript("window.dodEditorRequestClose?.()", page_, 0);
      } else if (type == "editor-appearance") {
        std::string payload;
        if (std::getline(fields >> std::ws, payload) && payload.size() <= 128) {
          auto root = CefParseJSON(payload, JSON_PARSER_RFC);
          if (root && root->GetType() == VTYPE_DICTIONARY) {
            frame->ExecuteJavaScript("window.dodEditorReceiveAppearance?.(" +
                CefWriteJSON(root, JSON_WRITER_DEFAULT).ToString() + ")", page_, 0);
          }
        }
      }
      return;
    }
    if (kProbeBuild && editor_ && fault_ == "editor-fixture" && type == "fixture-editor") {
      std::string phase;
      if (!(fields >> phase) || !(fields >> std::ws).eof()) return;
      auto frame = browser_->GetMainFrame();
      if (!frame || frame->GetURL() != page_) return;
      if (phase == "abort") {
        TerminateProcess(GetCurrentProcess(), 97);
        return;
      }
      if (phase == "light" || phase == "dark") {
        const auto code = "(()=>{const timer=setInterval(()=>{if(document.body.dataset.editorTheme==='" + phase +
            "' && getComputedStyle(document.body).colorScheme==='" + phase +
            "' && getComputedStyle(document.querySelector('.ntc-dialog')).colorScheme==='" + phase +
            "') {clearInterval(timer); cefQuery({request:JSON.stringify({op:'editor-" + phase + "'})});}},100);"
            "setTimeout(()=>clearInterval(timer),3000);})()";
        frame->ExecuteJavaScript(code, page_, 0);
        return;
      }
      const char* script = nullptr;
      if (phase == "draft") script = R"JS(
(async () => {
  const $ = id => document.getElementById(id);
  const wait = async fn => {
    for (let i = 0; i < 70; i++) {
      if (fn()) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  const fail = step => console.error('Стенд редактора: ' + step);
  if (!await wait(() => dodTasksClient.state.status === 'ready' && document.documentElement.lang === 'ru')) return fail('исходная ревизия и язык');
  for (const op of ['tasks.editor', 'pause']) {
    if (!await new Promise(resolve => cefQuery({request: JSON.stringify({op, value: 'en'}),
      onSuccess: () => resolve(false), onFailure: status => resolve(status === 400)}))) return fail('команда чужой роли');
  }
  // Возврат исходного текста до таймера не оставляет ложный черновик.
  const original = $('neBody').value;
  for (const text of [original + '!', original]) {
    $('neBody').value = text;
    $('neBody').dispatchEvent(new InputEvent('input', {bubbles:true}));
  }
  if (!await wait(() => $('neStatus').dataset.draft === 'clean') ||
      dodTasksClient.state.document.revision !== 1) return fail('отмена ввода');
  $('neAdd').click();
  $('neBody').dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
  $('neTitle').value = 'CEF draft';
  $('neTitle').dispatchEvent(new InputEvent('input', {bubbles: true}));
  $('neBody').value = 'unsaved CEF \ud800';
  $('neBody').dispatchEvent(new InputEvent('input', {bubbles: true}));
  document.querySelector('.ntc-trigger').click();
  const before = document.activeElement;
  before.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}));
  if (document.activeElement === before || !document.activeElement.matches('.ntc-day')) return fail('фокус календаря');
  document.activeElement.click();
  document.querySelector('dialog[open] .ntc-apply').click();
  if (!await wait(() => document.activeElement.matches('.ntc-trigger'))) return fail('возврат фокуса календаря');
  $('neBody').focus();
  $('neBody').setSelectionRange(3, 3);
  if (!await wait(() => $('neStatus').dataset.draft === 'saved')) return fail('подтверждение IndexedDB: ' + $('neStatus').dataset.draft);
  if ($('nePlanned').value === '' || document.documentElement.lang !== 'ru' ||
      document.activeElement !== $('neBody') || dodTasksClient.state.document.revision !== 1) {
    return fail('срок, язык, фокус и ревизия: ' + Boolean($('nePlanned').value) + ' ' +
      document.documentElement.lang + ' ' + document.activeElement.id + ' ' + dodTasksClient.state.document.revision);
  }
  cefQuery({request: JSON.stringify({op: 'editor-proof'})});
})()
)JS";
      if (phase == "locale") script = R"JS(
(() => {
  const body = document.querySelector('#neBody');
  const timer = setInterval(() => {
    if (document.documentElement.lang !== 'es' || document.activeElement !== body || body.selectionStart !== 3 ||
        body.value !== 'unsaved CEF \ud800') return;
    clearInterval(timer);
    cefQuery({request: JSON.stringify({op: 'editor-locale'})});
  }, 100);
  setTimeout(() => clearInterval(timer), 4000);
})()
)JS";
      if (phase == "edit-again") script = R"JS(
(async () => {
  const notes = document.querySelectorAll('[data-task-id]');
  const note = [...notes].find(button => button.textContent === 'CEF draft');
  if (!note) return;
  note.click();
  const body = document.querySelector('#neBody');
  body.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
  body.value = 'conflict draft';
  body.dispatchEvent(new InputEvent('input', {bubbles:true}));
  body.focus();
  body.setSelectionRange(4,4);
  const timer = setInterval(() => {
    if (document.querySelector('#neStatus').dataset.draft !== 'saved') return;
    clearInterval(timer);
    cefQuery({request: JSON.stringify({op: 'editor-edited'})});
  }, 100);
  setTimeout(() => clearInterval(timer), 4000);
})()
)JS";
      if (phase == "synced") script = R"JS(
(async () => {
  const $ = id => document.getElementById(id);
  const wait = async fn => {
    for (let i = 0; i < 40; i++) {
      if (fn()) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  };
  const selectedIn = (id) => $(id).querySelector('[aria-current=true]')?.textContent === 'CEF draft';
  if (!await wait(() => dodTasksClient.state.document.revision === 3 && $('neDone').checked && selectedIn('neCompleted')) ||
      !$('neSave').hidden || !$('neReload').hidden || $('neBody').value !== 'unsaved CEF \ud800') return;
  $('neReopen').click();
  if (await wait(() => dodTasksClient.state.document.revision === 4 && !$('neDone').checked && selectedIn('neList')) &&
      $('neBody').value === 'unsaved CEF \ud800') {
    cefQuery({request: JSON.stringify({op: 'editor-synced'})});
  }
})()
)JS";
      if (phase == "conflict") script = R"JS(
(async () => {
  const $ = id => document.getElementById(id);
  const wait = async fn => {
    for (let i = 0; i < 70; i++) {
      if (fn()) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  if (!await wait(() => dodTasksClient.state.document.revision === 5)) return;
  $('neBody').dispatchEvent(new CompositionEvent('compositionend', {bubbles: true}));
  if (!await wait(() => dodTasksClient.state.document.revision === 5 && !$('neReload').hidden) ||
      !$('neSave').hidden || $('neBody').value !== 'conflict draft') return;
  $('neReload').click();
  document.querySelector('.ne-confirm button[value=cancel]')?.click();
  if (!await wait(() => !document.querySelector('.ne-confirm')) || $('neBody').value !== 'conflict draft') return;
  $('neReload').click();
  document.querySelector('.ne-confirm button[value=accept]')?.click();
  if (await wait(() => $('neBody').value.startsWith('external change ') && $('neStatus').dataset.draft === 'clean')) {
    cefQuery({request: JSON.stringify({op: 'editor-conflict'})});
  }
})()
)JS";
      if (phase == "edit-close") script = R"JS(
(() => {
  const body = document.querySelector('#neBody');
  const change = text => {
    body.value = text;
    body.dispatchEvent(new InputEvent('input', {bubbles:true}));
  };
  const save = dodTasksClient.save;
  dodTasksClient.save = async (...args) => {
    const recorded = await save(...args);
    if (recorded.revision === 6) {
      change('latest text while awaiting ACK');
      cefQuery({request: JSON.stringify({op: 'editor-flush'})});
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return recorded;
  };
  body.focus();
  change('text sent before closing');
})()
)JS";
      if (phase == "reject-save") script = R"JS(
(() => {
  const body = document.querySelector('#neBody');
  body.value = 'draft retained after write failure';
  body.dispatchEvent(new InputEvent('input', {bubbles:true}));
  const timer = setInterval(() => {
    if (document.querySelector('#neRetrySave').hidden || document.querySelector('#neStatus').dataset.draft !== 'saved') return;
    clearInterval(timer);
    cefQuery({request: JSON.stringify({op: 'editor-write-failed'})});
  }, 50);
  setTimeout(() => clearInterval(timer), 5000);
})()
)JS";
      if (phase == "close-with-draft") script = R"JS(
(() => {
  const timer = setInterval(() => {
    const accept = document.querySelector('.ne-confirm[open] button[value=accept]');
    if (!accept || accept.textContent !== dodI18n.t('tasks.closeWithDraft')) return;
    clearInterval(timer);
    accept.click();
  }, 50);
  setTimeout(() => clearInterval(timer), 8000);
})()
)JS";
      if (phase == "stay") script = R"JS(
document.querySelector('.ne-confirm[open] button[value=cancel]')?.click();
)JS";
      if (phase == "tray-draft") script = R"JS(
(() => {
  const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
  Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
    ...complete,
    set(callback) {
      if (this.mode !== 'readwrite' || !this.objectStoreNames.contains('draft')) return complete.set.call(this, callback);
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', complete);
      complete.set.call(this, event => {
        window.dodReleaseDraftFixture = () => callback.call(this, event);
        cefQuery({request: JSON.stringify({op: 'editor-proof'})});
      });
    },
  });
  document.querySelector('#neAdd').click();
  const body = document.querySelector('#neBody');
  body.value = 'unfinished draft on tray exit';
  body.dispatchEvent(new InputEvent('input', {bubbles:true}));
})()
)JS";
      if (phase == "draft-ack") script = "window.dodReleaseDraftFixture?.()";
      if (phase == "tray-restored") script = R"JS(
(async () => {
  const $ = id => document.getElementById(id);
  if ($('neBody').value !== 'unfinished draft on tray exit' || $('neTitle').value ||
      dodTasksClient.state.document.revision !== 15) return;
  // Go уже сохранил задачу, но первая очистка её копии в IndexedDB сорвалась.
  const remove = IDBObjectStore.prototype.delete;
  IDBObjectStore.prototype.delete = function(key) {
    if (this.name !== 'draft') return remove.call(this, key);
    IDBObjectStore.prototype.delete = remove;
    const request = remove.call(this, key);
    this.transaction.abort();
    return request;
  };
  $('neTitle').value = 'Recovered on tray exit';
  $('neTitle').dispatchEvent(new InputEvent('input', {bubbles:true}));
  const wait = async status => {
    for (let i = 0; i < 100; i++) {
      if ($('neStatus').dataset.draft === status && dodTasksClient.state.document.revision === 16) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  };
  if (!await wait('error') || $('neRetrySave').hidden) return;
  $('neRetrySave').click();
  if (!await wait('clean') || !$('neRetrySave').hidden) return;
  cefQuery({request: JSON.stringify({op: 'editor-restored'})});
})()
)JS";
      if (phase == "trash") script = R"JS(
(async () => {
  const $ = id => document.getElementById(id);
  const wait = async (revision, section) => {
    for (let i = 0; i < 100; i++) {
      if (dodTasksClient.state.document.revision === revision && $('neStatus').dataset.draft === 'clean' &&
          (!section || $(section).querySelector('[aria-current=true]')?.textContent === 'CEF draft')) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  };
  const actions = [
    ['neDelete', 'neTrash'], ['neRestore', 'neList'], ['neDone', 'neCompleted'],
    ['neDelete', 'neTrash'], ['neRestore', 'neCompleted'], ['neDelete', 'neTrash'],
  ];
  if (!await wait(8, 'neList') || !$('neSave').hidden) return;
  let revision = 8;
  for (const [button, section] of actions) {
    $(button).click();
    if (!await wait(++revision, section)) return;
  }
  $('nePurge').click();
  document.querySelector('.ne-confirm[open] button[value=cancel]').click();
  if (!await wait(14, 'neTrash')) return;
  $('nePurge').click();
  document.querySelector('.ne-confirm[open] button[value=accept]').click();
  if (await wait(15) && !dodTasksClient.state.document.notes.some(note => note.title === 'CEF draft')) {
    cefQuery({request: JSON.stringify({op: 'editor-trash'})});
  }
})()
)JS";
      if (phase == "restore" || phase == "save") {
        const auto check = std::string(R"JS(
(async () => {
  const $ = id => document.getElementById(id);
  const wait = async fn => {
    for (let i = 0; i < 70; i++) {
      if (fn()) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  if (!await wait(() => $('neSave').hidden && $('neBody').value === 'unsaved CEF \ud800') ||
      $('neTitle').value !== 'CEF draft' || $('nePlanned').value === '' || document.documentElement.lang !== 'es') return;
)JS");
        const auto action = phase == "restore"
            ? "cefQuery({request: JSON.stringify({op: 'editor-restored'})});"
            : "if (await wait(() => $('neStatus').dataset.draft === 'clean' && "
              "dodTasksClient.state.document.revision === 2)) cefQuery({request: JSON.stringify({op: 'editor-saved'})});";
        frame->ExecuteJavaScript(check + action + "})()", page_, 0);
      } else if (script) {
        frame->ExecuteJavaScript(script, page_, 0);
      }
      return;
    }
    if ((full_ || editor_) && type == "reply") {
      int64_t id;
      int status;
      std::string body;
      if (!(fields >> id >> status) || !std::getline(fields >> std::ws, body)) return;
      auto item = pending_.extract(id);
      if (item.empty()) return;
      if (status == 200) item.mapped()->Success(body);
      else item.mapped()->Failure(status, body);
      return;
    }
    if ((full_ || control_) && type == "deliver") {
      std::string payload;
      if (!std::getline(fields >> std::ws, payload)) return;
      auto frame = browser_->GetMainFrame();
      auto root = CefParseJSON(payload, JSON_PARSER_RFC);
      if (frame && frame->GetURL() == page_ && root && root->GetType() == VTYPE_DICTIONARY) {
        const char* receiver = control_ ? "window.dodCefControlReceive?.(" : "window.dodCefReceive?.(";
        frame->ExecuteJavaScript(receiver + CefWriteJSON(root, JSON_WRITER_DEFAULT).ToString() + ")", page_, 0);
      }
      return;
    }
    if (kProbeBuild && type == "fault" && (fields >> std::ws).eof()) {
      if (fault_ == "hang") {
        channel_.Report("browser-ui-hung");
        Sleep(INFINITE);
      } else if (fault_ == "renderer" || fault_ == "panel-fixture") {
        browser_->GetMainFrame()->SendProcessMessage(PID_RENDERER, CefProcessMessage::Create("dod-probe-renderer-exit"));
      }
      return;
    }
    int x, y, value;
    if (!(fields >> x >> y >> value) || !(fields >> std::ws).eof() ||
        x < -1 || y < -1 || x > 32767 || y > 32767) return;
    auto host = browser_->GetHost();
    if (kProbeBuild && control_ && fault_ == "panel-fixture" && type == "fixture-size" && x > 0 && y > 0) {
      auto frame = browser_->GetMainFrame();
      if (frame && frame->GetURL() == page_) {
        auto script = "if(!window.fixtureResized && Math.abs(innerWidth*devicePixelRatio-" + std::to_string(x) +
            ")<2 && Math.abs(innerHeight*devicePixelRatio-" + std::to_string(y) +
            ")<2) {window.fixtureResized=true; cefQuery({request:JSON.stringify({type:'fixture-resized'})});}";
        frame->ExecuteJavaScript(script, page_, 0);
      }
      return;
    }
    CefMouseEvent mouse;
    mouse.x = x;
    mouse.y = y;
    if (type == "down" || type == "up") {
      if (type == "down") mouse.modifiers = EVENTFLAG_LEFT_MOUSE_BUTTON;
      host->SendMouseClickEvent(mouse, MBT_LEFT, type == "up", 1);
    } else if (type == "move") {
      if (value) mouse.modifiers = EVENTFLAG_LEFT_MOUSE_BUTTON;
      host->SendMouseMoveEvent(mouse, x < 0 || y < 0);
    } else if (type == "wheel" && value >= -480 && value <= 480) {
      host->SendMouseWheelEvent(mouse, 0, value);
    } else if (type == "size" && x > 0 && y > 0) {
      host->NotifyMoveOrResizeStarted();
      SetWindowPos(host->GetWindowHandle(), nullptr, 0, 0, x, y, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOZORDER);
    }
  }

 private:
  Transfer channel_;
  const std::string fault_;
  const std::string page_;
  const bool full_, control_, editor_;
  const std::function<void()> closed_;
  std::map<int64_t, CefRefPtr<CefMessageRouterBrowserSide::Callback>> pending_;
  CefRefPtr<CefBrowser> browser_;
  CefRefPtr<CefMessageRouterBrowserSide> router_;
  CefRefPtr<CefRegistration> editor_frame_observer_;
  bool editor_frame_requested_{};
  bool closing_{};
  IMPLEMENT_REFCOUNTING(ProbeClient);
};

class ProbeApp : public CefApp, public CefBrowserProcessHandler, public CefRenderProcessHandler {
 public:
  CefRefPtr<CefBrowserProcessHandler> GetBrowserProcessHandler() override { return this; }
  CefRefPtr<CefRenderProcessHandler> GetRenderProcessHandler() override { return this; }

  void Configure(HWND parent, HANDLE input, Transfer channel, std::filesystem::path assets,
                 Role role, std::string fault, bool no_log) {
    parent_ = parent;
    input_ = input;
    channel_ = channel;
    assets_ = std::move(assets);
    role_ = role;
    fault_ = std::move(fault);
    no_log_ = no_log;
  }

  void StopReader() {
    reader_.request_stop();
    if (reader_.joinable()) reader_.join();
  }

  void OnBeforeCommandLineProcessing(const CefString&, CefRefPtr<CefCommandLine> command) override {
    if (no_log_) {
      command->RemoveSwitch("enable-logging");
      command->AppendSwitch("disable-logging");
    }
  }

  void OnContextInitialized() override {
    channel_.StartupMark("context", StartupClock::now());
    channel_.Report("context");
    if (role_ != Role::Windows && !Open(channel_, role_, parent_, assets_, false, fault_)) {
      channel_.Report("startup-failed");
      CefQuitMessageLoop();
      return;
    }
    // До готовности CEF команды остаются в pipe. Порядок open, size и close
    // определяет один читатель, все обращения к браузерам идут на UI-потоке.
    reader_ = std::jthread([this](std::stop_token stop) { ReadCommands(stop); });
  }

  void OnBeforeChildProcessLaunch(CefRefPtr<CefCommandLine> command_line) override {
    if (!kProbeBuild && role_ == Role::Scene) {
      // При входе в Windows соединение может занять дольше штатных 15 секунд Chromium.
      // Go по-прежнему ограничивает время всей попытки и закрывает её Job.
      command_line->AppendSwitchWithValue("ipc-connection-timeout", "30");
    }
  }

  void OnWebKitInitialized() override { render_ = CefMessageRouterRendererSide::Create(CefMessageRouterConfig{}); }
  void OnContextCreated(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                        CefRefPtr<CefV8Context> context) override {
    if (frame->IsMain() && (frame->GetURL() == kPage || frame->GetURL() == kFullPage ||
                           frame->GetURL() == kControlPage || frame->GetURL() == kEditorPage)) {
      render_->OnContextCreated(browser, frame, context);
      auto message = CefProcessMessage::Create("dod-probe-renderer");
      message->GetArgumentList()->SetInt(0, static_cast<int>(GetCurrentProcessId()));
      frame->SendProcessMessage(PID_BROWSER, message);
    }
  }
  void OnContextReleased(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                         CefRefPtr<CefV8Context> context) override {
    render_->OnContextReleased(browser, frame, context);
  }
  bool OnProcessMessageReceived(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                                CefProcessId source, CefRefPtr<CefProcessMessage> message) override {
    if (kProbeBuild && source == PID_BROWSER && frame->IsMain() &&
        (frame->GetURL() == kPage || frame->GetURL() == kFullPage || frame->GetURL() == kControlPage ||
         frame->GetURL() == kEditorPage) &&
        message->GetName() == "dod-probe-renderer-exit") {
      TerminateProcess(GetCurrentProcess(), 97);
      return true;
    }
    return render_->OnProcessMessageReceived(browser, frame, source, message);
  }

 private:
  struct Window {
    Role role;
    CefRefPtr<ProbeClient> client;
  };

  bool Open(Transfer channel, Role role, HWND parent, const std::filesystem::path& assets,
            bool light, const std::string& fault) {
    RECT bounds{};
    if (!GetClientRect(parent, &bounds)) return false;
    // Редактор сохраняет прежний профиль с IndexedDB. Панель получает свой
    // непостоянный контекст и отдельную опись ресурсов даже при общем origin.
    auto context = role == Role::Panel
        ? CefRequestContext::CreateContext(CefRequestContextSettings{}, nullptr)
        : CefRequestContext::GetGlobalContext();
    if (!context) return false;
    // Глобальный контекст переживает закрытие редактора, пока открыта панель.
    // Его фабрика не хранит ссылок на конкретное окно или поколение.
    if (role != Role::Editor || !editor_assets_registered_) {
      if (!context->RegisterSchemeHandlerFactory("https", kHost, new Assets(assets, role))) return false;
      if (role == Role::Editor) editor_assets_registered_ = true;
    }
    CefWindowInfo info;
    info.runtime_style = CEF_RUNTIME_STYLE_ALLOY;
    info.SetAsChild(parent, CefRect(0, 0, bounds.right, bounds.bottom));
    if (role == Role::Panel) info.style &= ~WS_VISIBLE;
    CefBrowserSettings settings;
    settings.background_color = role == Role::Editor ? EditorBackground(light) : CefColorSetARGB(255, 23, 42, 69);
    if (fault == "2d") settings.webgl = STATE_DISABLED;
    CefRefPtr<ProbeClient> client = new ProbeClient(channel, fault, role, [this, generation = channel.generation] {
      windows_.erase(generation);
      if (windows_.empty() && (role_ != Role::Windows || quitting_)) CefQuitMessageLoop();
    });
    if (!CefBrowserHost::CreateBrowser(info, client, Page(role), settings, nullptr, context)) return false;
    windows_.emplace(channel.generation, Window{role, client});
    channel.Report("browser-requested");
    return true;
  }

  bool OpenWindow(Transfer channel, std::istringstream& fields) {
    std::string name, handle, light, fault;
    uintptr_t parent;
    if (!(fields >> name >> handle >> light) || !Number(handle, parent) || !parent ||
        (light != "0" && light != "1")) return false;
    if (!(fields >> std::ws).eof() &&
        (!kProbeBuild || !(fields >> fault) || !(fields >> std::ws).eof())) return false;
    Role role;
    if (name == "editor") role = Role::Editor;
    else if (name == "controls") role = Role::Panel;
    else return false;
    for (const auto& entry : windows_) {
      if (entry.second.role == role) return false;
    }
    return Open(channel, role, reinterpret_cast<HWND>(parent), assets_ / name, light == "1", fault);
  }

  void Command(std::string frame) {
    std::istringstream fields(std::move(frame));
    int version;
    uintptr_t generation;
    std::string type;
    if (!(fields >> version >> generation >> type) || version != 1 || !generation) return;
    if (role_ == Role::Windows && generation == channel_.generation) {
      if (type != "close" || !(fields >> std::ws).eof() || quitting_) return;
      quitting_ = true;
      channel_.Report("close-accepted");
      if (windows_.empty()) {
        CefQuitMessageLoop();
      } else {
        // При обрыве pipe могут остаться открытые окна. Обработчик закрытия
        // удаляет их из исходной таблицы независимо от порядка выхода.
        const auto windows = windows_;
        for (const auto& entry : windows) entry.second.client->Close();
      }
      return;
    }
    if (quitting_) return;
    const auto it = windows_.find(generation);
    if (it != windows_.end()) {
      it->second.client->Command(type, fields);
    } else if (role_ == Role::Windows && type == "open") {
      const Transfer channel{channel_.output, generation};
      if (!OpenWindow(channel, fields)) {
        channel.Report("startup-failed");
        channel.Report("closed");
      }
    }
  }

  void ReadCommands(std::stop_token stop) {
    auto post = [this](std::string frame) {
      CefPostTask(TID_UI, base::BindOnce(&ProbeApp::Command, CefRefPtr<ProbeApp>(this), std::move(frame)));
    };
    std::string frame;
    bool discard = false;
    while (!stop.stop_requested()) {
      DWORD available;
      if (!PeekNamedPipe(input_, nullptr, 0, nullptr, &available, nullptr)) break;
      if (!available) {
        Sleep(15);
        continue;
      }
      char buffer[256];
      DWORD read;
      if (!ReadFile(input_, buffer, (std::min)(available, static_cast<DWORD>(sizeof(buffer))), &read, nullptr)) break;
      for (DWORD i = 0; i < read; ++i) {
        const char byte = buffer[i];
        if (byte == '\n') {
          if (!discard) post(std::move(frame));
          frame.clear();
          discard = false;
        } else if (frame.size() >= kMaxFrame || static_cast<unsigned char>(byte) < 32) {
          // Повреждённая команда не должна остановить чтение для обоих окон.
          discard = true;
        } else if (!discard) {
          frame.push_back(byte);
        }
      }
    }
    if (!stop.stop_requested()) post("1 " + std::to_string(channel_.generation) + " close");
  }

  HWND parent_{};
  HANDLE input_{};
  Transfer channel_{};
  std::filesystem::path assets_;
  Role role_{Role::Prototype};
  std::string fault_;
  bool no_log_{};
  bool quitting_{};
  bool editor_assets_registered_{};
  std::map<uintptr_t, Window> windows_;
  std::jthread reader_;
  CefRefPtr<CefMessageRouterRendererSide> render_;
  IMPLEMENT_REFCOUNTING(ProbeApp);
};
}  // namespace

CEF_BOOTSTRAP_EXPORT int RunWinMain(HINSTANCE instance, LPTSTR, int, void* sandbox_info,
                                    cef_version_info_t*) {
  const auto entry = StartupClock::now();
  FILETIME entry_wall;
  GetSystemTimePreciseAsFileTime(&entry_wall);
  if (!sandbox_info) return 2;
  CefMainArgs args(instance);
  CefRefPtr<ProbeApp> app = new ProbeApp;
  const auto execute_begin = StartupClock::now();
  const int subprocess = CefExecuteProcess(args, app, sandbox_info);
  if (subprocess >= 0) return subprocess;
  const auto execute_end = StartupClock::now();

  auto command = CefCommandLine::CreateCommandLine();
  command->InitFromString(GetCommandLineW());
  uintptr_t parent, input, output, generation;
  if (!Number(command->GetSwitchValue("dod-parent"), parent) ||
      !Number(command->GetSwitchValue("dod-input"), input) ||
      !Number(command->GetSwitchValue("dod-output"), output) ||
      !Number(command->GetSwitchValue("dod-generation"), generation) || !generation) return 3;
  const HANDLE read_pipe = reinterpret_cast<HANDLE>(input);
  const HANDLE write_pipe = reinterpret_cast<HANDLE>(output);
  if (GetFileType(read_pipe) != FILE_TYPE_PIPE || GetFileType(write_pipe) != FILE_TYPE_PIPE ||
      !SetHandleInformation(read_pipe, HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation(write_pipe, HANDLE_FLAG_INHERIT, 0)) return 4;

  const std::filesystem::path profile(command->GetSwitchValue("dod-profile").ToWString());
  const std::filesystem::path assets(command->GetSwitchValue("dod-assets").ToWString());
  if (!profile.is_absolute() || !assets.is_absolute()) return 5;
  const bool trace_startup = !kProbeBuild && command->GetSwitchValue("dod-role") == "wallpaper";
  const Transfer channel{write_pipe, generation, trace_startup ? entry : StartupClock::time_point{}};
  if (trace_startup) {
    FILETIME created, exited, kernel, user;
    if (GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user) &&
        FileTimeTicks(entry_wall) >= FileTimeTicks(created)) {
      channel.StartupValue("before-entry", (FileTimeTicks(entry_wall) - FileTimeTicks(created)) / 10000);
    }
    channel.StartupMark("execute-begin", execute_begin);
    channel.StartupMark("execute-end", execute_end);
    channel.StartupMark("pipe-ready", StartupClock::now());
  }
  channel.Report("sandbox-bootstrap");
  const std::string fault = kProbeBuild ? command->GetSwitchValue("dod-test-fault").ToString() : std::string{};
  const auto role_name = command->GetSwitchValue("dod-role");
  Role role = Role::Prototype;
  if (role_name == "wallpaper") role = Role::Scene;
  else if (role_name == "windows" && generation == 1) role = Role::Windows;
  else if (!kProbeBuild || role_name != "scene") return 6;
  if (kProbeBuild && fault == "cancel") Sleep(1300); // Только стенд закрытия во время запуска.
  const bool no_log = command->HasSwitch("dod-no-log");
  app->Configure(reinterpret_cast<HWND>(parent), read_pipe, channel, assets, role, fault, no_log);

  CefSettings settings;
  settings.command_line_args_disabled = true;
  CefString(&settings.root_cache_path) = profile.wstring();
  CefString(&settings.cache_path) = (profile / L"cache").wstring();
  if (no_log) {
    settings.log_severity = LOGSEVERITY_DISABLE;
  } else {
    CefString(&settings.log_file) = (profile / L"cef.log").wstring();
  }
  channel.StartupMark("initialize-begin", StartupClock::now());
  if (!CefInitialize(args, settings, app, sandbox_info)) {
    channel.Report("initialization-failed");
    return CefGetExitCode();
  }
  channel.StartupMark("initialize-end", StartupClock::now());
  channel.Report("init-returned");
  CefRunMessageLoop();
  app->StopReader();
  CefShutdown();
  channel.Report("shutdown");
  CloseHandle(read_pipe);
  CloseHandle(write_pipe);
  return 0;
}
