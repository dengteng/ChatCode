// 开发时 sidecar 由 `npm run dev` 起在 8975,Rust 只管开窗口。
// 打包后没有 npm,Rust 负责把 sidecar 拉起来 —— 这里的麻烦事都源于一点:
// 从 Finder 启动的 GUI 应用不继承登录 shell 的 PATH(只有 /usr/bin:/bin:/usr/sbin:/sbin),
// 所以 node 和 claude 都得自己找出绝对路径。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod preview;

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};

const SIDECAR_PORT: &str = "8976"; // 与开发用的 8975 错开,两者可并存

struct Sidecar(Mutex<Option<Child>>);

/// 退出前二次确认。前端有会话在跑时推来 [提示, 退出, 取消],空闲时推 None(store.tsx 的 busyCount)。
/// 放 Rust 弹原生框,不在页面里弹:webview 卡死时页面弹窗也没了,App 就再也退不掉。
struct QuitGuard(Mutex<Option<Vec<String>>>);
static QUIT_CONFIRMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static QUIT_ASKING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

#[tauri::command]
fn set_quit_guard(state: tauri::State<QuitGuard>, guard: Option<Vec<String>>) {
    *state.0.lock().unwrap() = guard;
}

/// 该拦就弹确认框并返回 true,调用方取消这次退出;用户点「退出」后 app.exit(0),再进来时直接放行。
fn hold_quit(app: &tauri::AppHandle) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    use tauri::Manager;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    if QUIT_CONFIRMED.load(SeqCst) {
        return false;
    }
    let guard = app.state::<QuitGuard>().0.lock().unwrap().clone();
    let Some([msg, ok, cancel]) = guard.as_deref() else { return false };
    if QUIT_ASKING.swap(true, SeqCst) {
        return true; // 框已经开着,连按 ⌘Q 别叠第二个
    }
    let h = app.clone();
    app.dialog()
        .message(msg.clone())
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(ok.clone(), cancel.clone()))
        .show(move |yes| {
            QUIT_ASKING.store(false, SeqCst);
            if yes {
                QUIT_CONFIRMED.store(true, SeqCst);
                h.exit(0);
            }
        });
    true
}

/// ⌘Q、Dock 右键「退出」走的是 NSApp terminate:,tao 的 app delegate 没实现 applicationShouldTerminate:,
/// 系统直接收进程,RunEvent::ExitRequested 根本不来。这里给 delegate 的类补上这个方法,在那一步拦。
#[cfg(target_os = "macos")]
fn hook_should_terminate() {
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{class, msg_send, sel};
    extern "C-unwind" fn should_terminate(_: &AnyObject, _: Sel, _: *mut AnyObject) -> usize {
        // NSTerminateCancel = 0, NSTerminateNow = 1
        match APP_HANDLE.get() {
            Some(app) if hold_quit(app) => 0,
            _ => 1,
        }
    }
    unsafe {
        let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let delegate: *mut AnyObject = msg_send![ns_app, delegate];
        if delegate.is_null() {
            return;
        }
        let cls = objc2::ffi::object_getClass(delegate) as *mut AnyClass;
        let imp: Imp = std::mem::transmute(should_terminate as extern "C-unwind" fn(_, _, _) -> _);
        objc2::ffi::class_addMethod(cls, sel!(applicationShouldTerminate:), imp, c"Q@:@".as_ptr());
    }
}

/// sidecar 的 ws 握手令牌。
///
/// 为什么需要:sidecar 监听的是固定的 loopback 端口,而 WebSocket **不受同源策略约束** ——
/// 用户浏览器里打开的任意网页都能 `new WebSocket("ws://127.0.0.1:8976")` 连上,然后发
/// terminal_command(落到 `bash -lc`)或 set_provider_config(改 baseUrl 把 key 和全部 prompt
/// 引到自己的服务器)。绑 127.0.0.1 只挡住局域网,挡不住本机浏览器。
///
/// 令牌每次启动新生成,只经 `#[tauri::command]` 交给自家 webview —— 网页拿不到 Tauri IPC。
/// 熵取自 /dev/urandom(macOS-only 应用,免掉一个 rand 依赖)。
static SIDECAR_TOKEN: OnceLock<String> = OnceLock::new();
fn sidecar_token_value() -> &'static str {
    SIDECAR_TOKEN.get_or_init(|| {
        use std::io::Read;
        let mut b = [0u8; 32];
        File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(&mut b))
            .expect("读 /dev/urandom 失败,无法生成 sidecar 令牌");
        b.iter().map(|x| format!("{x:02x}")).collect()
    })
}

/// 前端连 ws 前取令牌。只有 app 自己的 webview 能调 Tauri command。
#[tauri::command]
fn sidecar_token() -> String {
    sidecar_token_value().to_string()
}

/// 登录 shell 里的 PATH。GUI 进程自己的 PATH 里没有 homebrew / ~/.local/bin。
///
/// `-i` 不能省。zsh 只有**交互** shell 才读 .zshrc,而 nvm / fnm / volta / `~/.local/bin`
/// 这些 PATH 改动九成写在 .zshrc 里(装 node 的脚本默认往那写)。Terminal.app 开的是
/// login+interactive,所以用户在终端 `claude --version` 有输出,GUI 这边只跑 `-lc` 却找不到
/// —— 「装了但没识别出来」就是这一个字母的差。
///
/// 加了 `-i` 就得防两件事:
///   - .zshrc 里的 instant prompt / fastfetch / 欢迎语会往 stdout 吐东西 → 用 \x1f 夹住再抠;
///   - 有人的 .zshrc 会读 stdin(问 y/n) → stdin 接 null,让它立刻拿到 EOF 而不是挂住。
/// 结果缓存:带 `-i` 要跑完整个 .zshrc,五个调用点各跑一遍能拖出好几秒。
fn login_path() -> Option<String> {
    static CACHE: OnceLock<Option<String>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            let out = Command::new(shell)
                .arg("-lic")
                .arg("printf '\x1f%s\x1f' \"$PATH\"")
                .stdin(Stdio::null())
                .output()
                .ok()?;
            let s = String::from_utf8_lossy(&out.stdout);
            let p = s.split('\x1f').nth(1)?.trim().to_string();
            if p.is_empty() { None } else { Some(p) }
        })
        .clone()
}

fn is_exec(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false);
    }
    #[cfg(not(unix))]
    return p.is_file();
}

/// 先在登录 shell 的 PATH 里找,再退回常见安装位置。
fn which(bin: &str, fallbacks: &[&str], path: Option<&str>) -> Option<PathBuf> {
    which_all(bin, fallbacks, path).into_iter().next()
}

/// which 的全量版:PATH + fallback 里所有能跑的同名可执行文件,保持优先级顺序。
/// 按真实路径去重 —— `~/.local/bin/claude` 常常就是 PATH 里那条的软链,同一份别数两次。
fn which_all(bin: &str, fallbacks: &[&str], path: Option<&str>) -> Vec<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let in_path = path.unwrap_or("").split(':').filter(|d| !d.is_empty()).map(|d| Path::new(d).join(bin));
    let in_fallback = fallbacks.iter().map(|f| PathBuf::from(f.replace('~', &home)));
    let mut seen: Vec<(PathBuf, PathBuf)> = Vec::new(); // (真实路径, 原始路径)
    for c in in_path.chain(in_fallback) {
        if !is_exec(&c) {
            continue;
        }
        let real = fs::canonicalize(&c).unwrap_or_else(|_| c.clone());
        if seen.iter().any(|(r, _)| *r == real) {
            continue;
        }
        seen.push((real, c));
    }
    seen.into_iter().map(|(_, c)| c).collect()
}

/// `claude --version` 打印 "2.1.258 (Claude Code)"。取前三段数字用来比大小,认不出的当最旧。
fn claude_version(bin: &Path) -> Option<(u32, u32, u32)> {
    let out = Command::new(bin).arg("--version").stdin(Stdio::null()).output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    let mut it = s.split_whitespace().next()?.split('.').map(|x| x.parse::<u32>().unwrap_or(0));
    Some((it.next()?, it.next().unwrap_or(0), it.next().unwrap_or(0)))
}

/// 用户数据目录。会话、settings.json、relay.env、装出来的 claude 全在这。
///
/// 老版本叫 ~/.chat-code。这里顺手做整目录改名 —— 光换个路径等于用户的会话和密钥凭空消失。
/// 新目录已经在了就不动:两个版本都跑过的话,不去猜哪份才是用户要的那份。
/// 每次调用都探一下(而不是启动时做一次):省掉「谁先跑」的时序坑,rename 本身幂等。
/// ponytail: 没做合并、没做回滚。老目录还在就是没搬成,原样躺着,用户不会丢东西。
fn data_dir() -> PathBuf {
    data_dir_in(&PathBuf::from(std::env::var("HOME").unwrap_or_default()))
}

/// 拆出 home 参数只为可测:测试里造个临时 home,不用去动进程的 HOME 环境变量。
fn data_dir_in(home: &Path) -> PathBuf {
    let dir = home.join(".ChatCode");
    if !dir.exists() {
        let old = home.join(".chat-code");
        if old.exists() {
            let _ = fs::rename(&old, &dir);
        }
    }
    dir
}

/// 我们用 npm -g 装出来的 claude 落在这里 —— 不进 /usr/local(要 sudo),也不跟用户自己装的那份打架。
/// which() 的 fallback 里排在最前:引导页刚装完立刻能被认出来。
fn npm_prefix() -> PathBuf {
    data_dir().join("npm")
}

/// .app 里自带的 node / npm(和 sidecar.mjs 同一个 resources 目录)。
/// 开发时这个目录不存在,返回 None,调用方退回系统那份。
fn bundled(app: &tauri::AppHandle, rel: &str) -> Option<PathBuf> {
    use tauri::Manager;
    let p = app.path().resolve(format!("resources/{rel}"), tauri::path::BaseDirectory::Resource).ok()?;
    p.exists().then_some(p)
}

/// node 的解析顺序:包内 > 登录 shell PATH > 常见安装位置。
fn find_node(app: &tauri::AppHandle, path: Option<&str>) -> Option<PathBuf> {
    bundled(app, "node")
        .or_else(|| which("node", &["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"], path))
}

/// 装了不止一份 claude 时挑版本最高的那份,而不是按固定顺序取第一个。
///
/// 为什么必要:新模型会硬性要求 CLI 版本(实测 Fable 5.1 要 2.1.251+,老版本直接
/// 400 "does not support this model"),而各渠道的版本差得远 —— native installer 跟 stable
/// 通道,npm 的 latest 能比它领先二十几个补丁号。按顺序取第一个,等于让安装路径决定能用哪些模型。
///
/// 只有一份时不跑 `--version`:省掉一次 exec,也避免它万一卡住/失败连累唯一那份。
fn find_claude(path: Option<&str>) -> Option<PathBuf> {
    // PATH 兜不住的几处:装 claude 的路子太多,而 nvm 那种版本号在路径里的只能靠 PATH。
    let cands = which_all(
        "claude",
        &[
            "~/.ChatCode/npm/bin/claude",
            "~/.local/bin/claude",          // 官方 native installer
            "~/.claude/local/claude",       // 老的 migrate-installer 落点
            "/opt/homebrew/bin/claude",
            "/usr/local/bin/claude",
            "~/.bun/bin/claude",
            "~/.volta/bin/claude",
            "~/.npm-global/bin/claude",     // 自己改过 npm prefix 的常见值
            "~/.yarn/bin/claude",
        ],
        path,
    );
    newest_claude(cands)
}

/// 拆出来只为可测(同 data_dir_in):测试里给几个假 claude 脚本,不必去动真机上的安装。
fn newest_claude(cands: Vec<PathBuf>) -> Option<PathBuf> {
    if cands.len() <= 1 {
        return cands.into_iter().next();
    }
    // 同版本时保留原优先级(取先出现的那条):下标取 Reverse 一起参与比较
    cands
        .iter()
        .enumerate()
        .max_by_key(|(i, c)| (claude_version(c), std::cmp::Reverse(*i)))
        .map(|(_, c)| c.clone())
}

fn log_path() -> PathBuf {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    dir.join("sidecar.log")
}

/// 读 ~/.ChatCode/relay.env（每行 KEY=VALUE）里的 relay 配置,注入 sidecar 以启用手机远程会话。
/// 密钥只放这个文件里,不进源码/仓库;文件不存在 = 不启用远程,sidecar 照常本地运行。
/// 只认这两个键,其余忽略,防止把无关变量带进子进程。
fn relay_env() -> Vec<(String, String)> {
    let path = data_dir().join("relay.env");
    let Ok(content) = fs::read_to_string(&path) else { return Vec::new(); };
    let mut out = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') { continue; }
        if let Some((k, v)) = line.split_once('=') {
            let (k, v) = (k.trim(), v.trim());
            if matches!(k, "CHAT_CODE_RELAY_URL" | "CHAT_CODE_HOST_TOKEN") && !v.is_empty() {
                out.push((k.to_string(), v.to_string()));
            }
        }
    }
    out
}

/// 给子进程拼一份够用的 PATH。从 Finder 启动的 GUI 进程只有 /usr/bin:/bin:/usr/sbin:/sbin,
/// 直接把它传下去,子进程就会看不见 homebrew / mise / asdf 里的 gh、也看不见 node。
/// 用登录 shell 的 PATH 打底(拿不到才退回 GUI 那份),再补上我们选中的这份 node 所在目录。
///
/// node_first:装包时要让 npm 的 postinstall 用**跑 npm 的这同一个** node(见 install_claude),
/// 免得撞上用户 PATH 里某个老版本;起 sidecar 时反过来 —— 用户自己的 node 版本优先(他的
/// `!npm run dev` 该用他的那份),包内 node 只在机器上一个都没有时兜底。
fn child_path(login: Option<&str>, node: &Path, node_first: bool) -> String {
    let dir = node.parent().unwrap_or(Path::new("")).to_string_lossy().into_owned();
    let rest = login.unwrap_or("/usr/bin:/bin:/usr/sbin:/sbin").to_string();
    if dir.is_empty() || rest.split(':').any(|d| d == dir) {
        return rest;
    }
    if node_first { format!("{dir}:{rest}") } else { format!("{rest}:{dir}") }
}

/// 起 sidecar。失败原因写进 ~/.ChatCode/sidecar.log —— GUI 应用的 stderr 无处可看。
fn spawn_sidecar(script: &Path) -> Result<Child, String> {
    let path = login_path();
    let p = path.as_deref();
    // 优先用 .app 里自带的 node(和 sidecar.mjs 同一个 resources 目录):
    // 用户机器不一定装了 Node,装了的也可能是 nvm 那种只在交互 shell 里才有的。
    // 找不到才回落到系统的 —— 开发时 resources 目录是空的,走的就是这条。
    let bundled = script.parent().map(|d| d.join("node")).filter(|f| is_exec(f));
    let node = bundled
        .or_else(|| which("node", &["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"], p))
        .ok_or("找不到 node。请安装 Node.js,或确认它在登录 shell 的 PATH 里。")?;
    // SDK 默认从 node_modules 解析原生 CLI,打包后没有 node_modules,必须显式指定
    let claude = find_claude(p).ok_or("找不到 claude 可执行文件。请先安装 Claude Code。")?;

    // 上一个 sidecar 的死因就在旧日志里,直接覆盖就没了;留一份 sidecar.prev.log
    let _ = fs::rename(log_path(), log_path().with_file_name("sidecar.prev.log"));
    let log = File::create(log_path()).map_err(|e| e.to_string())?;
    let errlog = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&node);
    cmd.arg(script)
        .env("CHAT_CODE_PORT", SIDECAR_PORT)
        .env("CHAT_CODE_TOKEN", sidecar_token_value())
        .env("CHAT_CODE_CLAUDE_BIN", &claude)
        // 把登录 shell 的 PATH 传下去。sidecar 继承的是 GUI 那份(只有 /usr/bin:/bin:...),
        // 它自己只能靠一份写死的常见目录清单去猜(见 server.mjs 开头)—— homebrew 装的 gh 能猜中,
        // macports / mise / asdf 的 shim 就猜不中,于是 `gh --version` 失败、设置页显示"未安装 gh CLI",
        // 可用户在终端里明明跑得通。这份 PATH 我们为了找 node/claude 本来就算过一次(带缓存),白拿。
        // 顺序:登录 PATH 在前(用户自己的 node 版本优先),包内 node 的目录垫在最后 ——
        // 机器上一个 node 都没有时,claude 起的 npx / 脚本才不至于又撞上 `node: command not found`。
        .env("PATH", child_path(p, &node, false))
        // 数据目录以 Rust 这边为准,别让 sidecar 自己再算一遍 ——
        // 老目录改名那一下要是两边各算各的,就会出现「一个搬完、一个新建空目录」
        .env("CHAT_CODE_DATA_DIR", data_dir())
        // claude 靠 USER 定位钥匙串里的凭据,缺了它会一直报 "Not logged in"
        .env("USER", std::env::var("USER").unwrap_or_default())
        .env("HOME", std::env::var("HOME").unwrap_or_default());
    // 有 relay 配置就注入,让 sidecar 拨入 relay、手机可远程接入本机会话
    for (k, v) in relay_env() {
        cmd.env(k, v);
    }
    cmd.stdout(Stdio::from(log))
        .stderr(Stdio::from(errlog))
        .spawn()
        .map_err(|e| format!("启动 sidecar 失败: {e}"))
}

/// 在系统默认浏览器打开外链。前端拦截 <a> 点击后调用,避免链接把 webview 导航走、整个 app 界面被网页替换。
#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    run_open(vec![url]).await
}

/// 把对话里出现的路径解析成绝对路径:展开开头的 ~,相对路径拼到会话 cwd 上。
/// Command::new 不走 shell,~ 不会自动展开,必须自己处理。
fn resolve_path(path: &str, cwd: Option<&str>) -> String {
    let expanded = if path == "~" {
        std::env::var("HOME").unwrap_or_default()
    } else if let Some(rest) = path.strip_prefix("~/") {
        format!("{}/{}", std::env::var("HOME").unwrap_or_default(), rest)
    } else {
        path.to_string()
    };
    if expanded.starts_with('/') {
        return expanded;
    }
    let Some(c) = cwd else { return expanded };
    let base = std::path::Path::new(c.trim_end_matches('/'));
    let direct = base.join(&expanded);
    if !direct.exists() {
        // agent 常省略目录前缀:裸文件名(实际在 server/x.py),或从深层目录起写的相对路径
        // (dt-sites 里写 deliver/copy.md,实际在 design-demos/…/promo/deliver/copy.md)。
        // 先在 cwd 里往下 BFS,取最浅的一处 —— 本项目优先,免得撞上兄弟仓里同名的路径。
        if let Some(found) = find_file_down(base, &expanded) {
            return found;
        }
        // 再往祖先和兄弟目录找:agent 常 cd 到兄弟仓干活,回话里的相对路径相对那边的根
        // (cwd=…/workspace/repo-a,却写 repo-b/docs/x.md 或省略仓名写 docs/x.md),
        // 也可能在工作区外生成了文件(cwd 在 .chat-code/casual/…,文件在 ~/pixel2motion/ 下)。
        for anc in base.ancestors().skip(1).take(3) {
            let p = anc.join(&expanded);
            if p.exists() {
                return p.to_string_lossy().into_owned();
            }
            if let Ok(rd) = std::fs::read_dir(anc) {
                for entry in rd.flatten() {
                    let p = entry.path().join(&expanded);
                    if p.exists() {
                        return p.to_string_lossy().into_owned();
                    }
                }
            }
        }
    }
    direct.to_string_lossy().into_owned()
}

/// 在 root 下按 BFS 找第一个(=最浅)含 target(文件名或多段相对路径)的目录,返回拼好的路径。
/// 规则同 walk_project:跳隐藏/噪音目录,限量防卡。
fn find_file_down(root: &std::path::Path, target: &str) -> Option<String> {
    const SKIP: [&str; 17] = ["node_modules", "target", "dist", "build", "out", "coverage", "__pycache__", "venv", ".venv", "vendor", "Pods", ".next", ".git", ".svn", ".hg", ".DS_Store", ".fleet"];
    let mut visited = 0usize;
    let mut queue: std::collections::VecDeque<(PathBuf, usize)> = std::collections::VecDeque::from([(root.to_path_buf(), 0)]);
    while let Some((dir, depth)) = queue.pop_front() {
        let p = dir.join(target);
        if p.exists() { return Some(p.to_string_lossy().into_owned()); }
        if depth >= 10 || visited >= 20000 { continue; }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            visited += 1;
            if visited >= 20000 { break; }
            let name = e.file_name().to_string_lossy().into_owned();
            if SKIP.contains(&name.as_str()) { continue; }
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { queue.push_back((e.path(), depth + 1)); }
        }
    }
    None
}

/// 前端要的同一套解析(内置编辑器打开文件时用),别在 TS 里再实现一遍。
#[tauri::command(async)]
fn resolve_path_cmd(path: String, cwd: Option<String>) -> String {
    resolve_path(&path, cwd.as_deref())
}

/// 跑 `open …` 并等它退出,把失败原因带回去。
/// 原来是 spawn() + `let _ =` 直接丢掉结果:LaunchServices 拒绝、路径不对、open 起不来,
/// 前端一律表现成"点了没反应",连排查的线索都没有。open 只是把请求转交 LaunchServices,
/// 毫秒级返回,所以等它是安全的 —— 但仍放 async + spawn_blocking,不占主线程(同 choose_directory)。
async fn run_open(args: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let out = Command::new("open").args(&args).output().map_err(|e| format!("open 起不来:{e}"))?;
        if out.status.success() { return Ok(()); }
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() { format!("open 失败(exit {:?})", out.status.code()) } else { err })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 用默认程序打开文件/目录(.app 会被启动)。
#[tauri::command]
async fn open_path(path: String, cwd: Option<String>) -> Result<(), String> {
    run_open(vec![resolve_path(&path, cwd.as_deref())]).await
}

/// 在 Finder 里定位并选中该文件(打开其所在目录)。
/// 目标不存在时(被移动/删除),回退打开最近的存在祖先目录,避免点了没反应。
#[tauri::command]
async fn reveal_path(path: String, cwd: Option<String>) -> Result<(), String> {
    let resolved = resolve_path(&path, cwd.as_deref());
    let p = std::path::Path::new(&resolved);
    if p.exists() {
        return run_open(vec!["-R".into(), resolved]).await;
    }
    match p.ancestors().find(|a| a.exists()) {
        Some(dir) => run_open(vec![dir.to_string_lossy().into_owned()]).await,
        None => Err(format!("路径不存在:{resolved}")),
    }
}

/// 进程还在不在。用 ps 而不是 `kill -0`:后者对**别人家的进程**返回 EPERM,
/// 会被当成"已经没了",于是明明没停掉却报成功 —— 正是这次要修的那种谎。
/// 僵尸(stat 以 Z 开头)算已死:KILL 生效了,只是父进程(agent 的 shell、nodemon 等)还没 wait 回收,
/// 不占端口、不跑代码。原来只看 ps 有没有输出,僵尸照样有输出,报成「收了 KILL 仍在运行」。
fn alive(pid: &str) -> bool {
    Command::new("ps").args(["-p", pid, "-o", "stat="]).output()
        .map(|o| { let s = String::from_utf8_lossy(&o.stdout); let s = s.trim(); !s.is_empty() && !s.starts_with('Z') })
        .unwrap_or(false)
}

/// TERM → 最多等 2 秒 → 还活着就 KILL。返回"到底停没停"。
///
/// 原来只发一发 TERM 就报成功:忽略 TERM 的进程(vite/webpack 的包装脚本、卡在 IO 里的)照样活着,
/// 界面上就是"点了停止全部,一个都没停"。信号发出去 ≠ 进程结束,必须回头确认。
fn stop_pid(pid: &str) -> Result<(), String> {
    if !alive(pid) { return Ok(()); } // 已经不在了,算停成功
    let _ = Command::new("kill").arg(pid).stdout(Stdio::null()).stderr(Stdio::null()).status();
    for _ in 0..20 {
        std::thread::sleep(std::time::Duration::from_millis(100));
        if !alive(pid) { return Ok(()); }
    }
    let _ = Command::new("kill").arg("-9").arg(pid).stdout(Stdio::null()).stderr(Stdio::null()).status();
    // 大进程退出要释放内存/文件,200ms 不一定够;轮询到 1s
    for _ in 0..10 {
        std::thread::sleep(std::time::Duration::from_millis(100));
        if !alive(pid) { return Ok(()); }
    }
    Err(format!("PID {pid} 收了 KILL 仍在运行"))
}

/// 结束进程。数字 PID → TERM/KILL;非数字(docker 容器 id)→ docker stop。
/// async + spawn_blocking:同步命令跑在主线程,批量停止时几条会串起来把界面顶住(见 choose_directory 那条注释)。
#[tauri::command]
async fn kill_pid(pid: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !pid.chars().all(|c| c.is_ascii_digit()) {
            let s = Command::new("docker").arg("stop").arg(&pid).status().map_err(|e| e.to_string())?;
            return if s.success() { Ok(()) } else { Err(format!("docker stop 失败(exit {:?})", s.code())) };
        }
        stop_pid(&pid)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 按端口结束**监听**它的进程。
///
/// 关键是 `-sTCP:LISTEN`:不加的话 `lsof -ti tcp:8787` 连**客户端**一起列出来 ——
/// 浏览器开着这个页面,原来那条 `lsof -ti … | xargs kill` 就会顺手把浏览器也杀了(实测复现)。
/// `-nP` 免掉 DNS 反查和端口名解析,别让一条 lsof 挂上好几秒。
#[tauri::command]
async fn kill_port(port: String) -> Result<(), String> {
    if !port.chars().all(|c| c.is_ascii_digit()) { return Err("非法端口".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let out = Command::new("lsof").args(["-nP", "-ti", &format!("tcp:{port}"), "-sTCP:LISTEN"])
            .output().map_err(|e| format!("lsof 起不来:{e}"))?;
        let pids: Vec<String> = String::from_utf8_lossy(&out.stdout)
            .split_whitespace().map(|s| s.to_string()).collect();
        if pids.is_empty() { return Err(format!("端口 {port} 没有进程在监听")); }
        let errs: Vec<String> = pids.iter().filter_map(|p| stop_pid(p).err()).collect();
        if errs.is_empty() { Ok(()) } else { Err(errs.join(";")) }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 在项目目录后台启动一条命令(如 npm run dev)。detach:脱离父进程,关 app 也不连带被杀。
/// `sh -lc` 只读 /etc/profile + ~/.profile,拿到的是 path_helper 那份(/etc/paths.d 里登记过的能拿到);
/// nvm / mise / volta 这类写在 .zshrc 的一律拿不到 —— 用它们装的 node 就会「终端里跑得通、这儿起不来」。
/// 所以把登录 shell 那份 PATH 直接喂进去(和 run_claude 同一套)。
#[tauri::command(async)]
fn spawn_proc(cmd: String, cwd: String) -> Result<(), String> {
    let mut c = Command::new("sh");
    c.arg("-lc").arg(&cmd).current_dir(&cwd);
    if let Some(p) = login_path() {
        c.env("PATH", p);
    }
    c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 跑 `claude plugin ...` 之类的 CLI 命令,捕获退出码 + stdout/stderr 回前端。
/// GUI 进程 PATH 不全,得先拿登录 shell 的 PATH 再找 claude 绝对路径。
/// cwd:`claude mcp -s local|project` 认"当前目录属于哪个项目",跨项目操作必须切过去。
#[tauri::command(async)]
fn run_claude(args: Vec<String>, cwd: Option<String>) -> Result<(i32, String, String), String> {
    let path = login_path();
    let bin = find_claude(path.as_deref()).ok_or("找不到 claude 可执行文件")?;
    let mut cmd = Command::new(&bin);
    cmd.args(&args);
    if let Some(d) = cwd.filter(|d| !d.is_empty()) {
        cmd.current_dir(d);
    }
    if let Some(p) = &path {
        cmd.env("PATH", p);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// 只把设置页需要的字段送给前端，CLI 输出可能含有凭据。
#[tauri::command(async)]
fn list_codex_mcp() -> Result<Vec<(String, bool)>, String> {
    let mut cmd = Command::new("codex");
    cmd.args(["mcp", "list", "--json"]);
    if let Some(path) = login_path() {
        cmd.env("PATH", path);
    }
    let out = match cmd.output() {
        Ok(out) => out,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    if !out.status.success() {
        return Err(format!("codex mcp list: {}", out.status));
    }
    let rows: Vec<serde_json::Value> =
        serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    Ok(rows
        .iter()
        .filter_map(|row| Some((row["name"].as_str()?.to_owned(), row["enabled"].as_bool()?)))
        .collect())
}

/// 复制消息时给剪贴板补一份 HTML(public.html),纯文本沿用 WebKit 原生复制写进去的那份。
/// 起因:WKWebView 原生复制只写纯文本,粘到网页邮箱 / 飞书等富文本框里加粗、编号列表全丢;
/// 页面里 clipboardData.setData("text/html") 在 WKWebView 也落不到系统剪贴板(实测只剩纯文本)。
#[tauri::command]
fn copy_html(html: String, text: String) {
    #[cfg(target_os = "macos")]
    unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_foundation::NSString;
        let pb: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
        let plain_t = NSString::from_str("public.utf8-plain-text");
        let html_t = NSString::from_str("public.html");
        // 原生复制的纯文本带列表编号「1. 」,比页面 getSelection().toString() 好,优先留它
        let native: *mut NSString = msg_send![pb, stringForType: &*plain_t];
        let plain = if native.is_null() { NSString::from_str(&text) } else { NSString::from_str(&(*native).to_string()) };
        let _: isize = msg_send![pb, clearContents];
        let h = NSString::from_str(&html);
        let _: bool = msg_send![pb, setString: &*h, forType: &*html_t];
        let _: bool = msg_send![pb, setString: &*plain, forType: &*plain_t];
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (html, text);
}

/// 分享图:PNG 写进系统剪贴板(public.png)。页面里的 ClipboardItem 在 WKWebView 里不可靠,和 copy_html 一样走原生。
#[tauri::command]
fn copy_png(b64: String) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_foundation::NSString;
        let data: *mut AnyObject = msg_send![class!(NSData), dataWithBytes: bytes.as_ptr() as *const std::ffi::c_void, length: bytes.len()];
        let pb: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
        let _: isize = msg_send![pb, clearContents];
        let ok: bool = msg_send![pb, setData: data, forType: &*NSString::from_str("public.png")];
        if !ok { return Err("剪贴板写入失败".into()); }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = bytes;
    Ok(())
}

/// 分享:弹系统存储面板存文件(PNG 图 / 超长时降级的 .md),过滤器按 name 的扩展名定。
/// 返回存到的路径(取消 = None)。spawn_blocking 的原因见 choose_directory。
#[tauri::command]
async fn save_share(app: tauri::AppHandle, b64: String, name: String) -> Result<Option<String>, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
    let ext = name.rsplit('.').next().unwrap_or("").to_string();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let Some(picked) = app.dialog().file().set_file_name(&name).add_filter(ext.to_uppercase(), &[ext.as_str()]).blocking_save_file() else { return Ok(None) };
        let path = picked.into_path().map_err(|e| e.to_string())?;
        fs::write(&path, bytes).map_err(|e| e.to_string())?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 原生标题栏跟随 app 内主题。窗口级 setTheme 在 macOS 上不改 NSApp 外观(标题栏仍跟系统),必须 app 级设置。
#[tauri::command]
fn set_app_theme(app: tauri::AppHandle, theme: String) {
    let t = match theme.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    let _ = app.set_theme(t);
}

/// 列目录:返回 (名称, 是否目录)，目录在前、按名称排序。仅一层，前端按需展开。
#[tauri::command(async)]
fn list_dir(path: String) -> Result<Vec<(String, bool)>, String> {
    let mut v: Vec<(String, bool)> = fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| {
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            (e.file_name().to_string_lossy().to_string(), is_dir)
        })
        .collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.to_lowercase().cmp(&b.0.to_lowercase())));
    Ok(v)
}

/// 输入框 @ 提及用:一次性递归列出项目里的相对路径(文件 + 目录),前端自己做过滤。
/// 每敲一个字符都回 Rust 走一遍磁盘太浪费,索性走一次全量、前端缓存着过滤。
/// 跳过 .git / node_modules / target 这类噪音目录和隐藏目录,并设总量与深度上限,防止在巨型目录里卡死。
#[tauri::command(async)]
fn walk_project(root: String) -> Result<Vec<(String, bool)>, String> {
    const SKIP: [&str; 12] = ["node_modules", "target", "dist", "build", "out", "coverage", "__pycache__", "venv", ".venv", "vendor", "Pods", ".next"];
    const MAX: usize = 20000;
    let base = PathBuf::from(&root);
    if !base.is_dir() { return Err("不是目录".into()); }
    let mut out: Vec<(String, bool)> = Vec::new();
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(base, String::new(), 0)];
    while let Some((dir, rel, depth)) = stack.pop() {
        if out.len() >= MAX || depth > 12 { continue; }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for e in entries.filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || SKIP.contains(&name.as_str()) { continue; }
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if out.len() >= MAX { break; }
            out.push((child_rel.clone(), is_dir));
            if is_dir { stack.push((e.path(), child_rel, depth + 1)); }
        }
    }
    Ok(out)
}

/// 读文本文件内容(app 内编辑用)。
#[tauri::command(async)]
fn read_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

/// 读二进制文件转 base64。html 预览把 <img src="相对路径"> 内联成 data: URL 用 ——
/// iframe 是 srcDoc,没有真实 URL 基准,图片只能连内容一起塞进文档。
#[tauri::command(async)]
fn read_file_b64(path: String) -> Result<String, String> {
    use base64::Engine;
    fs::read(&path)
        .map(|b| base64::engine::general_purpose::STANDARD.encode(b))
        .map_err(|e| e.to_string())
}

/// 写文本文件内容(app 内保存用)。
#[tauri::command(async)]
fn write_file(path: String, content: String) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?; // 目录不存在(如同步落地记忆)先建
    }
    fs::write(&path, content).map_err(|e| e.to_string())
}

/// 列目录并带元信息:[(名字, 是否目录, 最后修改 ms)]。记忆中心用它显示"最后更新"。
/// 目录不存在返回空表(记忆目录可能还没建),不当错误。
#[tauri::command(async)]
fn read_dir_meta(path: String) -> Result<Vec<(String, bool, u64)>, String> {
    use std::time::UNIX_EPOCH;
    let Ok(entries) = fs::read_dir(&path) else { return Ok(vec![]) };
    let mut out = Vec::new();
    for e in entries.filter_map(|e| e.ok()) {
        let name = e.file_name().to_string_lossy().to_string();
        let meta = match e.metadata() { Ok(m) => m, Err(_) => continue };
        let mtime = meta.modified().ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64).unwrap_or(0);
        out.push((name, meta.is_dir(), mtime));
    }
    Ok(out)
}

/// 反查一批端口谁在监听:给定端口号,返回 [(端口, 持有进程 PID, 进程名)] —— 只回当前处于 LISTEN 的。
/// 用于把"脱离工作目录"的进程(如 ssh -L 隧道)按端口找回来:它不在项目目录树里,cwd 过滤抓不到,只能按端口反查。
#[tauri::command(async)]
fn probe_ports(ports: Vec<u16>) -> Vec<(u16, String, String)> {
    use std::collections::HashSet;
    if ports.is_empty() { return vec![]; }
    let want: HashSet<u16> = ports.into_iter().collect();
    let Ok(out) = Command::new("lsof").args(["-nP", "-iTCP", "-sTCP:LISTEN"]).output() else { return vec![] };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut res = Vec::new();
    let mut seen: HashSet<u16> = HashSet::new();
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 2 { continue; }
        let name = cols[0];
        let pid = cols[1];
        // 倒数第二列是 NAME(地址),形如 127.0.0.1:48888 / *:3000 / [::1]:5173
        let addr = cols[cols.len() - 2];
        if let Some(p) = addr.rsplit(':').next().and_then(|s| s.parse::<u16>().ok()) {
            if want.contains(&p) && seen.insert(p) {
                res.push((p, pid.to_string(), name.to_string()));
            }
        }
    }
    res
}

/// 启动前依赖检测。sidecar 靠 node 起、SDK 靠 claude 二进制干活,缺任一 app 全瘫。
/// 返回 [(依赖名, 是否找到, 找到的绝对路径或"")],前端据此门控引导安装。
#[tauri::command(async)]
fn check_deps(app: tauri::AppHandle) -> Vec<(String, bool, String)> {
    let path = login_path();
    let p = path.as_deref();
    // node 现在是包内自带的,打包版永远为真 —— 用户没装 Node 也不该再被挡在门外
    let node = find_node(&app, p);
    let claude = find_claude(p);
    vec![
        ("node".into(), node.is_some(), node.map(|x| x.to_string_lossy().into_owned()).unwrap_or_default()),
        ("claude".into(), claude.is_some(), claude.map(|x| x.to_string_lossy().into_owned()).unwrap_or_default()),
    ]
}

/// 依赖装齐之后把 sidecar 补起来。
/// 首次启动时 claude 还没装,setup 里那次 spawn_sidecar 是直接失败的(错误只写进 sidecar.log);
/// 而 DepGate 一旦检测通过就渲染主界面 —— 少了这一步,用户装完点「重新检测」进去的是个没有后台的
/// 空壳(界面在,发消息没反应),得自己想到去重启 app。
#[tauri::command(async)]
fn start_sidecar(app: tauri::AppHandle) -> Result<(), String> {
    // 开发时 `npm run dev` 起的那个才是正主,别插一脚
    if cfg!(debug_assertions) {
        return Ok(());
    }
    use tauri::Manager;
    let state: tauri::State<Sidecar> = app.state();
    let mut slot = state.0.lock().map_err(|e| e.to_string())?;
    // 已经有一个活着就什么都不做:两个 sidecar 抢同一个固定端口,后起的那个会立刻死掉
    if let Some(child) = slot.as_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            return Ok(());
        }
    }
    let script = app
        .path()
        .resolve("resources/sidecar.mjs", tauri::path::BaseDirectory::Resource)
        .map_err(|e| e.to_string())?;
    *slot = Some(spawn_sidecar(&script)?);
    Ok(())
}

const NPM_OFFICIAL: &str = "https://registry.npmjs.org";
const NPM_MIRROR: &str = "https://registry.npmmirror.com";

/// 选默认 registry:官方源连得上就用官方,连不上(国内常态)就用 npmmirror。
/// 直接拿 curl 探,不引 HTTP 依赖 —— macOS 自带,3 秒超时,失败即判定走镜像。
/// ponytail: 只测"通不通"不测快慢。官方源在国内时常是"能连但极慢",那种情况用户在引导页手动切。
#[tauri::command(async)]
fn probe_registry() -> String {
    let ok = Command::new("curl")
        .args(["-sfI", "--max-time", "3", "-o", "/dev/null", NPM_OFFICIAL])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok { NPM_OFFICIAL.into() } else { NPM_MIRROR.into() }
}

/// 引导页的「一键安装 Claude Code」。用包内 node + 包内 npm 装,所以用户机器可以完全没有 Node。
/// 装进 ~/.ChatCode/npm(不碰系统目录、不要 sudo),装完 find_claude 的第一条 fallback 就能命中。
#[tauri::command]
async fn install_claude(app: tauri::AppHandle, registry: Option<String>) -> Result<(String, String), String> {
    let reg = match registry.filter(|r| !r.trim().is_empty()) {
        Some(r) => r,
        None => probe_registry(),
    };
    let path = login_path();
    let node = find_node(&app, path.as_deref()).ok_or("找不到 node")?;
    // 包内没有 npm(开发模式)就退回系统 npm 的 cli.js —— 找不到就让用户走复制命令那条路
    let npm_cli = bundled(&app, "npm/bin/npm-cli.js")
        .or_else(|| which("npm", &["/opt/homebrew/bin/npm", "/usr/local/bin/npm"], path.as_deref())
            .map(|p| p.with_file_name("npm")))
        .ok_or("找不到 npm")?;
    let prefix = npm_prefix();
    let reg2 = reg.clone();
    // claude-code 的 postinstall 是 `sh -c node install.cjs`(它去下真正的原生二进制)。
    // 子进程继承的是 GUI 进程那份 PATH(只有 /usr/bin:/bin:...),用户机器又可能压根没装 node,
    // 于是脚本报 `node: command not found`、npm 以 127 退出,只留下一个指向 .exe 的断链。
    let npm_path = child_path(path.as_deref(), &node, true);
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::BufReader;
        let _ = fs::create_dir_all(&prefix);
        let mut child = Command::new(&node)
            .arg(&npm_cli)
            .args(["install", "-g", "@anthropic-ai/claude-code"])
            .arg(format!("--registry={reg2}"))
            .arg("--prefix")
            .arg(&prefix)
            .env("PATH", &npm_path)
            // 非 TTY 下 npm 默认几乎不吐东西(进度条只在 TTY 画),装 267MB 时按钮会静默转几分钟。
            // --loglevel=http 让它每次网络请求打一行,才有得流。
            .arg("--loglevel=http")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("起不了 npm:{e}"))?;

        // npm 的日志走 stderr、结果走 stdout,两条都要读:只读一条,另一条写满管道缓冲就会把 npm 卡死。
        let out_lines = child.stdout.take().map(|s| {
            let app = app.clone();
            std::thread::spawn(move || pump(BufReader::new(s), &app))
        });
        let err_lines = child.stderr.take().map(|s| pump(BufReader::new(s), &app)).unwrap_or_default();
        let out_lines = out_lines.and_then(|h| h.join().ok()).unwrap_or_default();
        let status = child.wait().map_err(|e| e.to_string())?;

        let tail = |v: &[String]| v.iter().rev().take(12).rev().cloned().collect::<Vec<_>>().join("\n");
        if status.success() {
            Ok((reg2, tail(&out_lines)))
        } else {
            Err(format!("npm 退出码 {:?}\n{}", status.code(), tail(&err_lines)))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 逐行读子进程输出,每行往前端发一次 —— 前端只显示最新一行,不做日志窗。
/// 同时把行留下来:失败时那才是原因,成功时给用户看装到哪了。
fn pump<R: std::io::BufRead>(r: R, app: &tauri::AppHandle) -> Vec<String> {
    use tauri::Emitter;
    let mut all = Vec::new();
    for line in r.lines().map_while(Result::ok) {
        let line = line.trim().to_string();
        if line.is_empty() { continue; }
        let _ = app.emit("claude-install", &line);
        all.push(line);
    }
    all
}

/// 会话需要用户处理时,让 dock 图标持续跳动直到 app 被激活。app 已在前台时无操作。
#[tauri::command]
fn bounce_dock(app: tauri::AppHandle) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
    }
}

/// 使用系统原生文件夹选择器(NSOpenPanel)。前端仍保留手动输入,便于浏览器开发模式和远程路径。
/// 原来走 osascript `choose folder`:启动 System Events 慢(几秒才出),且弹窗归 osascript 进程、
/// 不归 app —— 焦点错乱(菊花、要再点一下)。换 tauri-plugin-dialog 的原生面板:秒开、归属 app、焦点正常。
// async + spawn_blocking:同步命令跑在主线程,而 blocking_pick_folder 会把面板派发到主线程再阻塞调用线程
// 等结果 —— 调用线程正是主线程时直接自死锁,整个 app 卡死。放到 blocking 线程池里跑就不占主线程。
#[tauri::command]
async fn choose_directory(app: tauri::AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let picked = app.dialog().file().set_title("选择项目目录").blocking_pick_folder()?;
        let path = picked.into_path().ok()?;
        let s = path.to_string_lossy().trim_end_matches('/').to_string();
        (!s.is_empty()).then_some(s)
    })
    .await
    .ok()
    .flatten()
}

/// 递归复制目录(跳过 .git,免得把巨大的仓库历史也搬进去)。
fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let name = e.file_name();
        if name == ".git" { continue; }
        let (from, to) = (e.path(), dst.join(&name));
        if e.file_type()?.is_dir() { copy_dir(&from, &to)?; }
        else { fs::copy(&from, &to)?; }
    }
    Ok(())
}

/// 扩展管理只该碰 .claude 里的东西 —— 路径不含 `/.claude` 就拒,免得一个笔误把别处抹了。
fn guard_claude(path: &str) -> Result<(), String> {
    if path.contains("/.claude") { Ok(()) } else { Err("只允许操作 .claude 目录下的内容".into()) }
}

/// 删文件或整个目录(卸载 skill 用)。
#[tauri::command(async)]
fn remove_path(path: String) -> Result<(), String> {
    guard_claude(&path)?;
    let p = PathBuf::from(&path);
    if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) }.map_err(|e| e.to_string())
}

/// 改名(停用 skill = SKILL.md ↔ SKILL.md.off,claude 扫不到就不加载)。
#[tauri::command(async)]
fn rename_path(from: String, to: String) -> Result<(), String> {
    guard_claude(&from)?;
    guard_claude(&to)?;
    fs::rename(&from, &to).map_err(|e| e.to_string())
}

/// 从 github 仓库安装 skill 到 ~/.claude/skills/。
/// 只认 github 地址;clone 后扫 SKILL.md:根目录有 = 单个 skill(用仓库名);
/// 否则找 skills/*/SKILL.md = 多个 skill。都没有则不是 skill,报错。
/// 返回装好的 skill 名字列表。
#[tauri::command(async)]
fn install_skill_git(url: String) -> Result<Vec<String>, String> {
    let url = url.trim();
    // 归一化并校验必须是 github,取出 owner/repo
    let stripped = url
        .strip_prefix("git@github.com:")
        .or_else(|| url.strip_prefix("https://github.com/"))
        .or_else(|| url.strip_prefix("http://github.com/"))
        .or_else(|| url.strip_prefix("github.com/"))
        .ok_or("只支持 github 地址")?;
    let parts: Vec<&str> = stripped.trim_end_matches('/').trim_end_matches(".git").split('/').collect();
    if parts.len() < 2 || parts[0].is_empty() || parts[1].is_empty() {
        return Err("github 地址不完整,应形如 github.com/owner/repo".into());
    }
    let repo = parts[1].to_string();
    let clone_url = format!("https://github.com/{}/{}.git", parts[0], repo);

    let home = std::env::var("HOME").unwrap_or_default();
    let skills_root = PathBuf::from(&home).join(".claude").join("skills");
    fs::create_dir_all(&skills_root).map_err(|e| e.to_string())?;
    let tmp = skills_root.join(format!(".tmp-clone-{}", repo));
    let _ = fs::remove_dir_all(&tmp); // 清残留

    let path = login_path();
    let git = which("git", &["/opt/homebrew/bin/git", "/usr/bin/git", "/usr/local/bin/git"], path.as_deref())
        .ok_or("找不到 git")?;
    let mut cmd = Command::new(&git);
    cmd.args(["clone", "--depth", "1", &clone_url]).arg(&tmp);
    if let Some(p) = &path { cmd.env("PATH", p); }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("clone 失败: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }

    // 收集 (skill 名, 源目录):根目录 SKILL.md → 单个;否则 skills/*/SKILL.md → 多个
    let mut found: Vec<(String, PathBuf)> = Vec::new();
    if tmp.join("SKILL.md").is_file() {
        found.push((repo.clone(), tmp.clone()));
    } else {
        for sub_root in [tmp.join("skills"), tmp.clone()] {
            if let Ok(entries) = fs::read_dir(&sub_root) {
                for e in entries.filter_map(|e| e.ok()) {
                    if e.file_type().map(|t| t.is_dir()).unwrap_or(false) && e.path().join("SKILL.md").is_file() {
                        found.push((e.file_name().to_string_lossy().to_string(), e.path()));
                    }
                }
            }
            if !found.is_empty() { break; }
        }
    }

    if found.is_empty() {
        let _ = fs::remove_dir_all(&tmp);
        return Err("该仓库不是一个 skill(没找到 SKILL.md)".into());
    }

    // 记下来源仓库 + 装的是哪个提交,「检查更新」拿它和远端 HEAD 比
    let sha = Command::new(&git).arg("-C").arg(&tmp).args(["rev-parse", "HEAD"]).output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    let mut names = Vec::new();
    for (name, src) in &found {
        let dst = skills_root.join(name);
        let _ = fs::remove_dir_all(&dst); // 覆盖旧的
        copy_dir(src, &dst).map_err(|e| e.to_string())?;
        let _ = fs::remove_dir_all(dst.join(".git")); // 单 skill 仓库整个拷过来会带上 .git
        let _ = fs::write(dst.join(SKILL_SOURCE), format!("{clone_url}\n{sha}\n"));
        names.push(name.clone());
    }
    let _ = fs::remove_dir_all(&tmp);
    Ok(names)
}

const SKILL_SOURCE: &str = ".chatcode-source";

/// 技能「检查更新」:dirs 是各 skill 目录,读里面的 .chatcode-source(url + 安装时的提交),
/// 同一仓库只 ls-remote 一次,返回 (有来源记录的个数, 远端 HEAD 变了的 (目录, 仓库地址))。没有来源记录的(手动拷进来的、旧版装的)跳过。
#[tauri::command]
async fn check_skill_updates(dirs: Vec<String>) -> Result<(usize, Vec<(String, String)>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = login_path();
        let git = which("git", &["/opt/homebrew/bin/git", "/usr/bin/git", "/usr/local/bin/git"], path.as_deref())
            .ok_or("找不到 git")?;
        let mut heads: std::collections::HashMap<String, Option<String>> = Default::default();
        let (mut checked, mut out) = (0, Vec::new());
        for d in dirs {
            let Ok(src) = fs::read_to_string(PathBuf::from(&d).join(SKILL_SOURCE)) else { continue };
            let mut l = src.lines();
            let (Some(url), Some(sha)) = (l.next(), l.next()) else { continue };
            checked += 1;
            let head = heads.entry(url.to_string()).or_insert_with(|| {
                let mut cmd = Command::new(&git);
                cmd.args(["ls-remote", url, "HEAD"]);
                if let Some(p) = &path { cmd.env("PATH", p); }
                cmd.output().ok().filter(|o| o.status.success())
                    .and_then(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().next().map(str::to_string))
            });
            // 远端查不到(断网/仓库没了)不算有更新
            if head.as_deref().is_some_and(|h| h != sha) { out.push((d, url.to_string())); }
        }
        Ok((checked, out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 关掉 macOS 系统级"智能连字符/引号"替换。否则 WKWebView 里输入或粘贴命令
/// (如 boss login --qrcode)会被改坏:"--" 变 "—"、直引号变弯引号。
/// 必须在建 webview 之前设,写进 app 自己的 NSUserDefaults 即可作用于本进程的 WebKit。
#[cfg(target_os = "macos")]
fn disable_smart_substitution() {
    use objc2_foundation::{NSString, NSUserDefaults};
    let d = NSUserDefaults::standardUserDefaults();
    d.setBool_forKey(false, &NSString::from_str("NSAutomaticDashSubstitutionEnabled"));
    d.setBool_forKey(false, &NSString::from_str("NSAutomaticQuoteSubstitutionEnabled"));
    d.setBool_forKey(false, &NSString::from_str("NSAutomaticTextReplacementEnabled"));
}

fn main() {
    #[cfg(target_os = "macos")]
    disable_smart_substitution();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![preview::mount_preview, preview::preview_action, open_url, open_path, reveal_path, resolve_path_cmd, kill_pid, kill_port, spawn_proc, run_claude, list_codex_mcp, choose_directory, set_app_theme, list_dir, walk_project, read_file, read_file_b64, write_file, read_dir_meta, probe_ports, bounce_dock, check_deps, start_sidecar, probe_registry, install_claude, install_skill_git, remove_path, rename_path, sidecar_token, set_quit_guard, copy_html, copy_png, save_share, check_skill_updates])
        .manage(Sidecar(Mutex::new(None)))
        .manage(QuitGuard(Mutex::new(None)))
        // 浮窗(大图 / 代码编辑器)关闭:先 hide,隔一小会儿再销毁。
        // 起因是一次 SIGSEGV:关掉图片浮窗后几秒,主进程崩在 WebKit::DisplayLink::notifyObserversDisplayDidRefresh()。
        // 那个刷新观察者挂在页面上,窗口一销毁页面就没了,而 CVDisplayLink 线程还在遍历观察者链表 ——
        // 拆链表和读链表撞同一帧。先 hide 会让 WebPageProxy 把可见状态打成 0 并摘掉观察者,等它摘干净了再销毁。
        //
        // 这段**必须放在 Rust**,不能像原先那样写在浮窗页面的 onCloseRequested 里:Tauri v2 的 JS
        // onCloseRequested 一旦注册,Rust 侧就不再自己关窗,改成等页面调 destroy()(见 @tauri-apps/api
        // window.js 的实现)。于是浮窗 webview 一卡死或崩掉,红点 / Esc / ⌘W 全部失效,窗口再也关不掉 ——
        // 兜底代码正好躺在死掉的那个进程里。放这儿就与页面死活无关。
        // destroy() 不再发 CloseRequested(见 tauri Window::destroy 文档),所以不会递归回到这里。
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                preview::forget(window.label());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // 主窗关闭 = 退出 App;有会话在跑先确认
                    if hold_quit(tauri::Manager::app_handle(window)) {
                        api.prevent_close();
                    }
                    return;
                }
                api.prevent_close();
                let w = window.clone();
                std::thread::spawn(move || {
                    // 全屏中直接 hide:macOS 退不出那个全屏空间,留下一块屏幕大小的黑色残影窗,
                    // 点不中也关不掉,只能退出 App。先退出全屏,等退出动画走完(tao 在 windowDidExitFullScreen
                    // 才把 is_fullscreen 置 false),再 hide + 销毁。最多等 2 秒,防动画卡住时永远关不了。
                    if w.is_fullscreen().unwrap_or(false) {
                        let _ = w.set_fullscreen(false);
                        for _ in 0..40 {
                            std::thread::sleep(std::time::Duration::from_millis(50));
                            if !w.is_fullscreen().unwrap_or(false) {
                                break;
                            }
                        }
                    }
                    let _ = w.hide();
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    let _ = w.destroy();
                });
            }
        })
        .setup(|app| {
            let _ = APP_HANDLE.set(app.handle().clone());
            #[cfg(target_os = "macos")]
            hook_should_terminate();
            // 开发时 npm run dev 已经起了一个 sidecar,别再起第二个
            if cfg!(debug_assertions) {
                return Ok(());
            }
            // 放到后台线程起:setup 跑在主线程,而 spawn_sidecar 要先跑一遍 `zsh -lic` 取 PATH(实测 1~2 秒),
            // 这期间窗口已经显示、却收不到任何点击 —— 「刚启动输入框点不动几秒」就是它。
            // 走 start_sidecar:它在锁里查槽位,和 DepGate 那次 start_sidecar 撞上也只会起一个。
            let h = app.handle().clone();
            std::thread::spawn(move || {
                if let Err(e) = start_sidecar(h) {
                    let _ = fs::write(log_path(), format!("[ChatCode] {e}\n"));
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // 关窗口就把 sidecar 一起收掉,否则 node 进程会留下来占着端口
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                // 先把 Child 取出来再用,别让 MutexGuard 的临时值活过 state 本身
                let child = {
                    let state: tauri::State<Sidecar> = app.state();
                    let taken = state.0.lock().unwrap().take();
                    taken
                };
                if let Some(mut child) = child {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{child_path, data_dir_in, newest_claude, resolve_path, which_all};
    use std::path::Path;

    // 装了不止一份 claude 时必须挑版本最高的:老版本会被新模型直接 400 掉
    // (Fable 5.1 要 2.1.251+),而 stable 通道那份可能落后 npm latest 二十几个补丁号。
    // 顺带验 which_all:同一份的软链只能算一次,否则"多份"判断会被自己骗到。
    #[test]
    fn picks_newest_claude() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("chatcode-claude-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let fake = |sub: &str, ver: &str| {
            let d = dir.join(sub);
            std::fs::create_dir_all(&d).unwrap();
            let p = d.join("claude");
            std::fs::write(&p, format!("#!/bin/sh\necho '{ver} (Claude Code)'\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let old = fake("old", "2.1.236");
        let new = fake("new", "2.1.258");
        std::fs::create_dir_all(dir.join("link")).unwrap();
        std::os::unix::fs::symlink(&old, dir.join("link/claude")).unwrap();

        // 软链指回 old,不该被当成第三份
        let path = format!("{0}/old:{0}/link:{0}/new", dir.display());
        let cands = which_all("claude", &[], Some(&path));
        assert_eq!(cands, vec![old.clone(), new.clone()]);
        assert_eq!(newest_claude(cands), Some(new.clone()));
        // 只有一份时原样返回(这条路径上不跑 --version)
        assert_eq!(newest_claude(vec![old.clone()]), Some(old));
        assert_eq!(newest_claude(vec![]), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // 子进程的 PATH:登录 shell 那份必须原样在里面(gh 就是靠它才找得到),node 目录按 node_first
    // 决定垫前还是垫后;已经在 PATH 里的话不重复追加。
    #[test]
    fn child_path_places_node_dir() {
        let node = Path::new("/Applications/ChatCode.app/Contents/Resources/resources/node");
        let dir = "/Applications/ChatCode.app/Contents/Resources/resources";
        let login = Some("/opt/homebrew/bin:/usr/bin:/bin");

        assert_eq!(child_path(login, node, true), format!("{dir}:/opt/homebrew/bin:/usr/bin:/bin"));
        assert_eq!(child_path(login, node, false), format!("/opt/homebrew/bin:/usr/bin:/bin:{dir}"));
        // 拿不到登录 PATH 时退回 GUI 那份,但 node 目录照补
        assert_eq!(child_path(None, node, true), format!("{dir}:/usr/bin:/bin:/usr/sbin:/sbin"));
        // 用户自己就把 node 装在 PATH 里的目录下:原样返回,不留重复项
        assert_eq!(child_path(login, Path::new("/opt/homebrew/bin/node"), false), "/opt/homebrew/bin:/usr/bin:/bin");
    }

    // 老目录 ~/.chat-code 必须原样搬成 ~/.ChatCode(会话、settings.json、relay.env 都在里面);
    // 新目录已存在时不许碰老的 —— 两个版本都跑过的话,乱合并比留着更糟。
    #[test]
    fn migrates_legacy_data_dir() {
        let home = std::env::temp_dir().join(format!("chatcode-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".chat-code/sessions")).unwrap();
        std::fs::write(home.join(".chat-code/settings.json"), b"{}").unwrap();

        let dir = data_dir_in(&home);
        assert_eq!(dir, home.join(".ChatCode"));
        assert!(dir.join("settings.json").exists(), "老数据没搬过来");
        assert!(dir.join("sessions").is_dir());
        assert!(!home.join(".chat-code").exists(), "老目录该消失");

        // 新目录已在:再跑一遍不动它,老目录原样留着
        std::fs::create_dir_all(home.join(".chat-code")).unwrap();
        std::fs::write(dir.join("settings.json"), b"{\"new\":1}").unwrap();
        data_dir_in(&home);
        assert_eq!(std::fs::read(dir.join("settings.json")).unwrap(), b"{\"new\":1}");
        assert!(home.join(".chat-code").exists());

        std::fs::remove_dir_all(&home).unwrap();
    }

    // agent 从深层目录起写相对路径时(cwd=项目根,写 deliver/copy.md),往下找到 a/b/deliver/copy.md
    #[test]
    fn resolves_deep_relative_path() {
        let ws = std::env::temp_dir().join(format!("chatcode-test-deep-{}", std::process::id()));
        let target = ws.join("a/b/deliver/copy.md");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, b"x").unwrap();
        assert_eq!(resolve_path("deliver/copy.md", Some(ws.to_str().unwrap())), target.to_string_lossy());
        std::fs::remove_dir_all(&ws).unwrap();
    }

    // agent 省略仓名时(cwd=…/ws/repo-a,路径是相对兄弟仓 repo-b 的),resolve_path 应能找到 repo-b 下的文件
    #[test]
    fn resolves_sibling_repo_path() {
        let ws = std::env::temp_dir().join(format!("chatcode-test-{}", std::process::id()));
        let repo_a = ws.join("repo-a");
        let target = ws.join("repo-b/docs/atisbo/nginx/README-mcp-rollout.md");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&repo_a).unwrap();
        std::fs::write(&target, b"x").unwrap();
        let got = resolve_path("docs/atisbo/nginx/README-mcp-rollout.md", Some(repo_a.to_str().unwrap()));
        assert_eq!(got, target.to_string_lossy());
        std::fs::remove_dir_all(&ws).unwrap();
    }
}
