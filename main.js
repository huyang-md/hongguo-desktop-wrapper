const { app, BrowserWindow, Tray, Menu, shell, nativeImage, globalShortcut, dialog, nativeTheme, session, screen, clipboard } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');

// 内容全部来自红果官方网页版,本程序只做桌面壳,不抓取、不修改任何数据
const HOME_URL = 'https://hongguoduanju.com/';
const HOST_RE = /(^|\.)hongguoduanju\.com$/i;
const DETAIL_RE = /hongguoduanju\.com\/detail/i;
const PLAYER_RE = /hongguoduanju\.com\/player/i;
const REPO = 'huyang-md/hongguo-desktop-wrapper';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;
const APP_USER_MODEL_ID = 'com.github.huyang-md.hongguoduanju';
const SPEED_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const APP_NAME = '剧壳';
const LEGACY_USER_DATA = 'HongguoDuanju'; // v1.6.0 及之前的应用名,老用户的数据目录是 %APPDATA%\HongguoDuanju

let win = null;
let tray = null;
let quitting = false;
let miniMode = false;
let miniState = null; // 进入小窗前的 { bounds, maximized, fullscreen }
let latestTag = null; // 静默更新检查发现的最新版本(只在托盘提示,不弹窗)
let currentSpeed = 1;
let pendingSeek = null; // 「继续上次观看」:等待播放页就绪后跳转的位置 { t, until }
let resumeKey = '';    // 上次写入续播记录的播放页地址,用来避免频繁重建托盘菜单
// 开机静默启动(--hidden):进程启动后创建的第一个窗口不弹出,只在托盘待命;之后重建的窗口正常显示
const startedHidden = process.argv.includes('--hidden');
let launchHidden = startedHidden;

const statePath = () => path.join(app.getPath('userData'), 'window-state.json');
const historyPath = () => path.join(app.getPath('userData'), 'watch-history.json');
const updateCheckPath = () => path.join(app.getPath('userData'), 'update-check.json');
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
const resumePath = () => path.join(app.getPath('userData'), 'resume.json');

function loadJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

// 原子写:先写临时文件再改名,断电/崩溃不会留下半截 JSON
function saveJSON(p, data) {
  try {
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, p);
  } catch {}
}

// ---------- 改名迁移:应用由「红果短剧」更名为「剧壳」 ----------
// 数据目录跟着应用名走(%APPDATA%\<应用名>)。老用户升级后如果直接用新目录,登录状态、观看记录、设置
// 就全都"不见了",所以必须在任何代码碰到数据目录之前先搬迁:新目录还没用过、旧目录还在,就把整个目录
// 改名搬过来(同一个盘上改名是瞬间完成的,登录状态也原样保留)。
let migratedFromLegacy = false;
(function migrateUserData() {
  const current = app.getPath('userData');
  const legacy = path.join(path.dirname(current), LEGACY_USER_DATA);
  if (current === legacy || !fs.existsSync(legacy)) return;
  // 启动时 Chromium 已经先建好了一个空的新目录,这里只认「空的或还不存在」为没用过
  let empty = true;
  try { empty = fs.readdirSync(current).length === 0; } catch (e) { if (e.code !== 'ENOENT') return; }
  if (!empty) return; // 新目录已经有数据(搬过一次,或本来就是新用户):不动旧目录,免得覆盖
  try {
    if (fs.existsSync(current)) fs.rmdirSync(current);
    fs.renameSync(legacy, current);
    migratedFromLegacy = true;
  } catch {
    // 旧目录被占用搬不动(比如杀毒软件正在扫描):这次先继续用旧目录,下次启动再试
    app.setPath('userData', legacy);
  }
})();

// ---------- 用户设置(存本地 JSON) ----------
function loadSettings() {
  const s = loadJSON(settingsPath(), {});
  return {
    themeFollowSystem: s.themeFollowSystem === true,
    mediaKeys: s.mediaKeys === true,
    playbackRate: SPEED_STEPS.includes(s.playbackRate) ? s.playbackRate : 1,
    disableGpu: s.disableGpu === true,
    startHidden: s.startHidden === true
  };
}

// 兼容模式(关闭硬件加速)必须在 app ready 之前设置才生效:
// 部分显卡/驱动下硬件解码会黑屏、只有声音没画面或花屏,关掉后改用软件渲染
if (loadSettings().disableGpu) {
  try { app.disableHardwareAcceleration(); } catch {}
}

// ---------- 本地观看历史(只记你在官网看过哪些详情页,存本地 JSON) ----------
function loadHistory() {
  const list = loadJSON(historyPath(), []);
  // 结构校验:必须是数组,且 URL 必须是站内地址,防文件被篡改后加载任意地址
  return Array.isArray(list) ? list.filter((it) => it && isInternal(it.url)) : [];
}

function saveHistory(list) { saveJSON(historyPath(), list.slice(0, 50)); }

function cleanTitle(t) {
  // 详情页标题形如「剧名_高清完整版全集免费观看_红果短剧」,剥掉 SEO 尾巴只留剧名
  const parts = String(t || '').split(/[|｜]/)[0]
    .split('_')
    .map((s) => s.trim())
    .filter(Boolean);
  const seo = /(红果短剧|免费|全集|高清完整版|在线观看|短剧官网|完整版)/;
  while (parts.length > 1 && seo.test(parts[parts.length - 1])) parts.pop();
  return (parts.join(' ') || '短剧').slice(0, 40);
}

function recordVisit(url, title) {
  if (!DETAIL_RE.test(url)) return;
  const list = loadHistory().filter((it) => it.url !== url);
  list.unshift({ url, title: cleanTitle(title), time: Date.now() });
  saveHistory(list);
  if (tray) setTrayMenu();
}

// ---------- 断点续播:记住看到哪一集的第几秒,一键接着看 ----------
function loadResume() {
  const r = loadJSON(resumePath(), null);
  if (!r || !isInternal(r.playerUrl) || !PLAYER_RE.test(r.playerUrl) || !Number.isFinite(r.t)) return null;
  // 标题只用于托盘文案,缺失或不是字符串时给个兜底,免得构造菜单时出错
  return { playerUrl: r.playerUrl, t: Math.max(0, Math.floor(r.t)), title: typeof r.title === 'string' ? r.title : '上次观看' };
}

function fmtTime(sec) {
  const s = Math.floor(sec % 60);
  const m = Math.floor(sec / 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function clearResume() {
  saveJSON(resumePath(), null);
  resumeKey = '';
  if (tray) setTrayMenu();
}

// 每 5 秒读一次播放页里媒体元素的播放位置(只读),存到本地
function trackProgress() {
  if (!win || win.isDestroyed()) return;
  const url = win.webContents.getURL();
  if (!PLAYER_RE.test(url)) return;
  // 只读查询,不带用户手势标记(userGesture),不给页面凭空制造一次「用户操作」
  win.webContents.executeJavaScript(`(() => {
    const v = document.querySelector('video') || document.querySelector('audio');
    return v ? { t: v.currentTime, d: v.duration, done: v.ended } : null;
  })()`, false).then((p) => {
    if (!p || !win || win.isDestroyed()) return;
    const cur = win.webContents.getURL();
    if (!PLAYER_RE.test(cur)) return;
    const key = cur.split('#')[0];
    // 这一集已经看到片尾:没什么可「继续」的,撤掉它的续播记录,免得「继续上次观看」跳到最后几秒
    if (p.done === true || (Number.isFinite(p.d) && p.d - p.t < 5)) {
      const r = loadResume();
      if (r && r.playerUrl === key) clearResume();
      return;
    }
    if (!(p.t > 3)) return;
    saveJSON(resumePath(), { playerUrl: key, title: cleanTitle(win.webContents.getTitle()), t: Math.floor(p.t), time: Date.now() });
    if (key !== resumeKey) { // 只在换了剧集时刷新托盘文案
      resumeKey = key;
      if (tray) setTrayMenu();
    }
  }).catch(() => {});
}

function continueLast() {
  const r = loadResume();
  if (!r) return;
  showWin();
  pendingSeek = { t: r.t, until: Date.now() + 30000 };
  win.loadURL(r.playerUrl);
}

// 请求「继续观看」后:等播放页的媒体就绪,跳到上次位置并播放(30 秒内有效)
function seekTick() {
  if (!pendingSeek || !win || win.isDestroyed()) return;
  if (Date.now() > pendingSeek.until) { pendingSeek = null; return; }
  win.webContents.executeJavaScript(`(() => {
    if (!${PLAYER_RE}.test(location.href)) return 'nav';
    const v = document.querySelector('video') || document.querySelector('audio');
    if (!v || (!v.src && !v.currentSrc)) return 'nomedia';
    if (v.readyState < 1) return 'loading';
    v.currentTime = ${pendingSeek.t};
    v.play().catch(() => {});
    return 'ok';
  })()`, true).then((res) => { if (res === 'ok') pendingSeek = null; }).catch(() => {});
}

// ---------- 窗口状态记忆 ----------
function loadState() {
  const st = loadJSON(statePath(), null);
  if (!st || typeof st !== 'object') return null;
  return {
    ...st,
    width: Number.isFinite(st.width) && st.width >= 400 ? st.width : 1200,
    height: Number.isFinite(st.height) && st.height >= 640 ? st.height : 800
  };
}

// 恢复的位置必须至少有 80×40 像素落在某个显示器的可见区域内(防拔掉副屏后窗口失踪)
function isBoundsVisible(b) {
  return screen.getAllDisplays().some(({ workArea: a }) => (
    b.x < a.x + a.width - 80 &&
    b.x + b.width > a.x + 80 &&
    b.y < a.y + a.height - 80 &&
    b.y + b.height > a.y + 40
  ));
}

function saveState() {
  if (!win || win.isDestroyed()) return;
  if (miniMode) return; // 小窗模式下不覆盖记忆的常规尺寸
  try {
    const b = win.getBounds();
    saveJSON(statePath(), {
      x: b.x, y: b.y, width: b.width, height: b.height,
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
      zoomFactor: win.webContents.getZoomFactor() // 记住 Ctrl+ +/- 调整过的页面缩放
    });
  } catch {}
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, 500);
}

function isInternal(url) {
  try { return HOST_RE.test(new URL(url).hostname); } catch { return false; }
}

// 只把 http/https 交给系统浏览器,拦截 file:/javascript: 等危险协议
function isWebUrl(url) {
  try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; }
}

// 导航守卫:主框架 + 非站内 → 拦截,http(s) 交给系统浏览器
// will-navigate 管「页面主动跳转」,will-redirect 管「服务端 302」,两个都要挂
function guardNavigation(e, url, _isInPlace, isMainFrame = true) {
  if (!isMainFrame || isInternal(url)) return;
  e.preventDefault();
  if (isWebUrl(url)) shell.openExternal(url);
}

function showWin() {
  if (!win || win.isDestroyed()) { win = null; createWindow(); return; }
  // 从老板键唤回时恢复声音
  win.webContents.setAudioMuted(false);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  // 更名说明在静默启动时一直等着,现在窗口打开了,弹出来
  if (pendingRenameNotice) setTimeout(notifyRenamed, 500);
}

// ---------- 老板键:直接暂停页面里所有正在播放的媒体,再隐藏窗口 ----------
// 不用模拟空格键:空格是「切换」,视频已暂停时反而会把视频重新播放(评审实测确认)
function pausePlayback() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`(() => {
    const media = [...document.querySelectorAll('video,audio')]
      .filter((v) => !v.paused && !v.ended);
    media.forEach((v) => v.pause());
    return media.length;
  })()`, true).then((count) => {
    // 兜底:万一站点把播放器放进 iframe/自定义容器,至少把声音静音
    if (count === 0 && win && !win.isDestroyed()) win.webContents.setAudioMuted(true);
  }).catch(() => {
    if (win && !win.isDestroyed()) win.webContents.setAudioMuted(true);
  });
}

function bossKey() {
  if (!win || win.isDestroyed()) { win = null; showWin(); return; }
  if (win.isVisible()) {
    pausePlayback();
    win.hide();
  } else {
    showWin();
  }
}

// ---------- 小窗置顶:竖屏比例置顶小窗,适合边干活边刷剧 ----------
function toggleMini() {
  if (!win || win.isDestroyed()) return;
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  if (!miniMode) {
    miniState = {
      bounds: win.getBounds(),
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen()
    };
    if (win.isFullScreen()) win.setFullScreen(false);
    win.unmaximize();
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMinimumSize(280, 420);
    win.setBounds({
      x: Math.round(wa.x + (wa.width - 430) / 2),
      y: Math.round(wa.y + (wa.height - 760) / 2),
      width: 430,
      height: 760
    });
    miniMode = true;
  } else {
    win.setAlwaysOnTop(false);
    win.setMinimumSize(400, 640);
    if (miniState) {
      win.setBounds(miniState.bounds);
      if (miniState.maximized) win.maximize();
      if (miniState.fullscreen) win.setFullScreen(true);
    } else {
      win.setSize(1200, 800);
    }
    miniMode = false;
    miniState = null;
  }
  setTrayMenu(); // 托盘文案随状态同步
}

// ---------- 开机自启(仅打包版有意义) ----------
function isAutoLaunch() {
  // executableWillLaunchAtLogin 只看「这个 exe 会不会在登录时被启动」,不管带不带 --hidden;
  // openAtLogin 会连启动参数一起比对,开了静默启动反而读成 false(实测确认)
  return app.isPackaged && app.getLoginItemSettings().executableWillLaunchAtLogin;
}

// 开机自启时如果勾了「静默启动」,就带 --hidden 参数启动:只在托盘待命,不弹窗口
function applyAutoLaunch(enabled, hidden) {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: enabled, args: hidden ? ['--hidden'] : [] });
}

// 改名接力:v1.6.0 及之前版本的开机自启项指向同目录下那个已经卸掉的旧 exe,升级后就不工作了。
// Electron 的查询是按「哪个 exe 会被启动」匹配的,所以要拿旧 exe 的路径去问;
// 安装目录没变(按包名),所以旧 exe 就在当前 exe 的旁边。正常只在升级后的第一次启动命中
function carryOverAutoLaunch() {
  try {
    const legacyExe = path.join(path.dirname(process.execPath), `${LEGACY_USER_DATA}.exe`);
    if (!app.getLoginItemSettings({ path: legacyExe }).executableWillLaunchAtLogin) return;
    applyAutoLaunch(true, loadSettings().startHidden);
    // 更早的版本按应用名写自启项,那条同样指向旧 exe,一并清掉(没有也不碍事)
    app.setLoginItemSettings({ openAtLogin: false, name: LEGACY_USER_DATA });
  } catch {}
}

// 数据目录搬迁只发生在老用户升级后的第一次启动:说明一下应用改名了。
// 不用系统通知(见 flashInPage 的说明),改用普通对话框;开机静默启动时窗口藏着,等用户打开窗口再弹
let pendingRenameNotice = false;

function notifyRenamed() {
  pendingRenameNotice = false;
  msgBox({
    type: 'info',
    title: APP_NAME,
    message: '应用已由「红果短剧」更名为「剧壳」',
    detail: '功能和数据都不变:登录状态、观看记录、设置都已自动带过来。如果任务栏上固定过旧图标,请取消固定后重新固定一次。',
    buttons: ['确定'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }).catch(() => {});
}

function toggleAutoLaunch(item) {
  applyAutoLaunch(item.checked, loadSettings().startHidden); // 开发模式无意义,直接忽略
}

function toggleStartHidden(item) {
  const s = loadSettings();
  s.startHidden = item.checked;
  saveJSON(settingsPath(), s);
  if (isAutoLaunch()) applyAutoLaunch(true, s.startHidden);
  refreshMenus();
}

// ---------- 兼容模式(关闭硬件加速):黑屏/只有声音/花屏时的兜底,重启生效 ----------
function toggleDisableGpu(item) {
  const s = loadSettings();
  s.disableGpu = item.checked;
  saveJSON(settingsPath(), s);
  refreshMenus();
  msgBox({
    type: 'info',
    title: '兼容模式',
    message: s.disableGpu ? '已开启兼容模式(关闭硬件加速)' : '已关闭兼容模式',
    detail: '重启应用后生效。出现黑屏、只有声音没画面、画面花屏时,可以开启这个选项。',
    buttons: ['立即重启', '稍后重启'],
    defaultId: 1,
    cancelId: 1
  }).then(({ response }) => {
    if (response === 0) { quitting = true; app.relaunch(); app.quit(); }
  });
}

// ---------- 用户反馈入口:预填版本信息,直达 GitHub 新建 Issue ----------
function feedbackUrl() {
  const body = [
    `应用版本: v${app.getVersion()}`,
    `系统: Windows ${os.release()}`,
    `Electron: ${process.versions.electron}`,
    '',
    '问题描述:'
  ].join('\n');
  return `https://github.com/${REPO}/issues/new?title=${encodeURIComponent('【反馈】')}&body=${encodeURIComponent(body)}`;
}

function applyTheme() {
  // 默认强制深色标题栏(与站点暗色主题一致),可选跟随系统
  nativeTheme.themeSource = loadSettings().themeFollowSystem ? 'system' : 'dark';
}

function toggleThemeFollowSystem(item) {
  const s = loadSettings();
  s.themeFollowSystem = item.checked;
  saveJSON(settingsPath(), s);
  applyTheme();
  refreshMenus();
}

// 全局媒体键(可选):用系统媒体键控制站内播放/暂停。
// 全局注册会抢占其他播放器的媒体键,所以默认关闭,由用户在菜单里主动开启
function registerMediaKeys() {
  return globalShortcut.register('MediaPlayPause', mediaPlayPause);
}

function toggleMediaKeys(item) {
  const s = loadSettings();
  if (item.checked) {
    if (registerMediaKeys()) {
      s.mediaKeys = true;
    } else {
      s.mediaKeys = false;
      msgBox({ type: 'warning', title: '媒体键', message: '媒体播放键注册失败,可能被其他程序占用' });
    }
  } else {
    globalShortcut.unregister('MediaPlayPause');
    s.mediaKeys = false;
  }
  saveJSON(settingsPath(), s);
  refreshMenus();
}

// 媒体键:有正在播放的就暂停,否则恢复播放第一个视频
function mediaPlayPause() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`(() => {
    const all = [...document.querySelectorAll('video,audio')];
    const active = all.filter((v) => !v.paused && !v.ended);
    if (active.length) { active.forEach((v) => v.pause()); return; }
    const v = document.querySelector('video') || document.querySelector('audio');
    if (v) v.play().catch(() => {});
  })()`, true).catch(() => {});
}

function refreshMenus() {
  if (tray) setTrayMenu();
  Menu.setApplicationMenu(buildMenu()); // 让菜单的勾选状态同步
}

// ---------- 播放倍速:把速度写进页面里的 video/audio 元素(只操作播放器,不碰站点接口) ----------
function speedItems(onPicked) {
  return SPEED_STEPS.map((r) => ({
    label: r === 1 ? '1×(默认)' : `${r}×`,
    type: 'radio',
    checked: currentSpeed === r,
    click: () => onPicked(r)
  }));
}

// 只对「刚开始播放」的媒体应用倍速:新一集片头(currentTime < 1)套用我们保存的速度,
// 这样换集后倍速不会丢;播放到一半时如果用户用站内播放器自己改了速度,这里不去抢,避免两边来回覆盖。
// 默认 1× 时完全不干预页面。
function speedTick() {
  if (!win || win.isDestroyed() || currentSpeed === 1) return;
  win.webContents.executeJavaScript(`(() => {
    for (const v of document.querySelectorAll('video,audio')) {
      if (!v.paused && !v.ended && v.currentTime < 1 && v.playbackRate !== ${currentSpeed}) v.playbackRate = ${currentSpeed};
    }
  })()`, true).catch(() => {});
}

// 用户主动选择倍速:立即作用于页面里所有媒体
function setPlaybackRate(rate, notify) {
  currentSpeed = rate;
  const s = loadSettings();
  s.playbackRate = rate;
  saveJSON(settingsPath(), s);
  if (win && !win.isDestroyed()) {
    win.webContents.executeJavaScript(`(() => {
      for (const v of document.querySelectorAll('video,audio')) v.playbackRate = ${rate};
    })()`, true).catch(() => {});
  }
  refreshMenus();
  if (notify) flashInPage(`播放倍速 ${rate}×`);
}

// 页面顶部浮一条提示,1.2 秒后淡出。
// 不用系统通知:Windows 的通知机制要求开始菜单里有一个与「应用名」同名的快捷方式,没有就自建一个
// (实测会留下一个卸载时删不掉的 Juke.lnk 快捷方式),所以一律在页面内提示
function flashInPage(text) {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`(() => {
    let el = document.getElementById('juke-flash');
    if (!el) {
      el = document.createElement('div');
      el.id = 'juke-flash';
      Object.assign(el.style, {
        position: 'fixed', left: '50%', top: '14px', transform: 'translateX(-50%)',
        zIndex: '2147483647', padding: '8px 16px', borderRadius: '18px',
        background: 'rgba(0, 0, 0, 0.72)', color: '#fff',
        font: '600 15px/1.2 "Microsoft YaHei", system-ui, sans-serif',
        pointerEvents: 'none', opacity: '0', transition: 'opacity .3s'
      });
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = ${JSON.stringify(text)};
    el.style.opacity = '1';
    clearTimeout(window.__jukeFlashTimer);
    window.__jukeFlashTimer = setTimeout(() => { el.style.opacity = '0'; }, 1200);
  })()`, false).catch(() => {});
}

function stepPlaybackRate(dir) {
  const idx = SPEED_STEPS.indexOf(currentSpeed);
  const next = SPEED_STEPS[Math.min(SPEED_STEPS.length - 1, Math.max(0, idx + dir))];
  if (next !== currentSpeed) setPlaybackRate(next, true);
}

// ---------- 画中画:把当前视频弹成系统级的置顶小窗 ----------
// 站点播放器给 <video> 加了 disablepictureinpicture 属性(它只提供自家的小窗),不摘掉的话浏览器会直接拒绝进入。
// 只在进入前摘掉;退出时——不管是走我们的菜单,还是点小窗自己的关闭按钮——原样加回去,不改变站点播放器的默认状态。
function togglePictureInPicture() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`(async () => {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return 'exit'; }
    const v = document.querySelector('video');
    if (!v) return 'none';
    const restore = () => { v.setAttribute('disablepictureinpicture', ''); };
    if (v.disablePictureInPicture) {
      v.removeAttribute('disablepictureinpicture');
      v.addEventListener('leavepictureinpicture', restore, { once: true });
    }
    try { await v.requestPictureInPicture(); return 'on'; } catch (e) { restore(); return 'fail:' + (e && e.name); }
  })()`, true).then((res) => {
    if (res === 'none') {
      msgBox({ type: 'info', title: '画中画', message: '当前页面没有可播放的视频' });
    } else if (String(res).startsWith('fail')) {
      msgBox({ type: 'warning', title: '画中画', message: '无法进入画中画,请先开始播放视频后再试' });
    }
  }).catch(() => {});
}

// ---------- 清理缓存:只清网页缓存文件,不动 Cookie/登录状态/观看记录 ----------
async function clearCacheFlow() {
  try {
    const before = await session.defaultSession.getCacheSize();
    await session.defaultSession.clearCache();
    msgBox({
      type: 'info',
      title: '清理缓存',
      message: `缓存已清理,释放 ${(before / 1048576).toFixed(1)} MB`,
      detail: '只清理了网页缓存文件,登录状态和观看记录不受影响。'
    });
  } catch {
    msgBox({ type: 'warning', title: '清理缓存', message: '清理缓存失败,请稍后重试' });
  }
}

// ---------- 应用内检查更新 ----------
const SAFE_RELEASE_URL = new RegExp(`^https://github\\.com/${REPO}/releases/[^\\s]+$`);

// API 返回的 html_url 只在匹配本仓库 Releases 路径时采信,防止异常响应被 openExternal 拉起任意协议
function safeReleaseUrl(u) {
  return SAFE_RELEASE_URL.test(String(u || '')) ? u : RELEASES_PAGE;
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

async function fetchLatestRelease() {
  const res = await fetch(RELEASES_API, {
    headers: { 'User-Agent': 'hongguo-desktop-wrapper' },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  const tag = String(j.tag_name || '').replace(/^v/, '');
  if (!tag) throw new Error('no tag_name');
  return { tag, url: safeReleaseUrl(j.html_url) };
}

function msgBox(opts) {
  // 窗口隐藏(缩在托盘)时不挂父窗口,避免弹窗被藏到后面
  const parent = win && !win.isDestroyed() && win.isVisible() ? win : undefined;
  return parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts);
}

function showUpdateDialog(tag, url) {
  msgBox({
    type: 'info',
    title: '发现新版本',
    message: `${APP_NAME} ${tag} 已发布`,
    detail: '前往 Releases 页下载新安装包,覆盖安装即可,观看记录不受影响。',
    buttons: ['前往下载', '以后再说'],
    defaultId: 0,
    cancelId: 1
  }).then(({ response }) => {
    if (response === 0) shell.openExternal(url);
  });
}

async function checkUpdate(interactive) {
  try {
    const { tag, url } = await fetchLatestRelease();
    saveJSON(updateCheckPath(), { lastCheck: Date.now() });
    if (compareVersions(tag, app.getVersion()) > 0) {
      if (interactive) {
        showUpdateDialog(tag, url);
      } else {
        // 自动检查保持静默:只更新托盘菜单和 tooltip,不抢焦点
        latestTag = tag;
        if (tray) setTrayMenu();
        if (tray) tray.setToolTip(`${APP_NAME} —— 发现新版本 v${tag},托盘菜单可前往下载`);
      }
    } else if (interactive) {
      latestTag = null;
      if (tray) setTrayMenu();
      msgBox({ type: 'info', title: '检查更新', message: `已是最新版本(v${app.getVersion()})` });
    }
  } catch {
    if (interactive) {
      msgBox({ type: 'warning', title: '检查更新', message: '检查更新失败,请检查网络后重试' });
    }
  }
}

function maybeAutoCheckUpdate() {
  const st = loadJSON(updateCheckPath(), {});
  if (st.lastCheck && Date.now() - st.lastCheck < 24 * 3600 * 1000) return;
  checkUpdate(false);
}

function createWindow() {
  const st = loadState() || {};
  const width = st.width || 1200;
  const height = st.height || 800;
  // 恢复位置前校验:保存的位置必须仍在可见屏幕范围内(多屏拔屏场景)
  const useSavedPos = Number.isFinite(st.x) && Number.isFinite(st.y)
    && isBoundsVisible({ x: st.x, y: st.y, width, height });
  // 开机静默启动(--hidden):窗口保持在托盘,不弹出(只对启动后的第一个窗口生效)
  const startHidden = launchHidden;
  launchHidden = false;
  win = new BrowserWindow({
    ...(useSavedPos ? { x: st.x, y: st.y } : {}),
    width,
    height,
    minWidth: 400,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: '#101014',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false,
    // 开机静默启动:窗口一直藏在托盘,让页面也处于后台状态(定时器节流),否则渲染器会把它当成可见页面一直保持活跃
    ...(startHidden ? { paintWhenInitiallyHidden: false } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  if (st.maximized) win.maximize();
  if (st.fullscreen) win.setFullScreen(true);

  win.once('ready-to-show', () => {
    if (!startHidden) win.show();
    // 静默启动时不弹,等用户打开窗口(showWin)再说
    if (pendingRenameNotice && !startHidden) setTimeout(notifyRenamed, 500);
  });
  win.loadURL(HOME_URL);

  // 防抖保存窗口状态:崩溃/强杀也不丢
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);

  // 点关闭 = 缩到托盘;没有托盘入口时必须真退出,绝不留隐形进程
  win.on('close', (e) => {
    saveState();
    if (quitting) return;
    if (!tray) { quitting = true; return; }
    e.preventDefault();
    win.hide();
  });
  win.on('closed', () => { win = null; });

  win.webContents.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) win.loadFile('error.html');
  });

  // 渲染进程崩溃 → 给出恢复路径,而不是留白屏
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit' || !win || win.isDestroyed()) return;
    msgBox({
      type: 'warning',
      title: '页面异常退出',
      message: '播放页面崩溃了,是否重新加载?',
      buttons: ['重新加载', '退出'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response === 0 && win && !win.isDestroyed()) win.reload();
      else { quitting = true; app.quit(); }
    });
  });

  win.webContents.on('unresponsive', () => {
    if (win && !win.isDestroyed()) win.webContents.forcefullyCrashRenderer();
  });

  // 站内新窗口在主窗口打开,站外 http(s) 交给系统浏览器,其他协议一律丢弃
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternal(url)) win.loadURL(url);
    else if (isWebUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', guardNavigation);
  win.webContents.on('will-redirect', guardNavigation);

  // 记录当前页面 URL 与标题,供观看历史使用(SPA pushState 会触发标题更新)
  win.webContents.on('page-title-updated', (_e, title) => {
    recordVisit(win.webContents.getURL() || '', title);
  });

  // 恢复上次的页面缩放(Ctrl+ +/- 调整过的比例)
  win.webContents.on('dom-ready', () => {
    const zf = Number(st.zoomFactor);
    if (Number.isFinite(zf) && zf > 0.3 && zf < 5 && Math.abs(win.webContents.getZoomFactor() - zf) > 0.01) {
      win.webContents.setZoomFactor(zf);
    }
  });

  // 基础右键菜单:远程站点默认没有右键菜单,补上复制/粘贴等常用操作
  win.webContents.on('context-menu', (_e, params) => {
    const template = [];
    if (params.isEditable) {
      template.push({ role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' });
    } else if (params.selectionText) {
      template.push({ role: 'copy', label: '复制' });
    }
    if (params.linkURL) {
      if (template.length) template.push({ type: 'separator' });
      template.push(
        { label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) },
        { label: '在浏览器中打开链接', click: () => { if (isWebUrl(params.linkURL)) shell.openExternal(params.linkURL); } }
      );
    }
    if (template.length) template.push({ type: 'separator' });
    template.push({ role: 'selectAll', label: '全选' }, { role: 'reload', label: '刷新' });
    Menu.buildFromTemplate(template).popup({ window: win });
  });
}

// ---------- 托盘 ----------
function setTrayMenu() {
  if (!tray) return;
  const hist = loadHistory().slice(0, 8);
  const histItems = hist.length
    ? hist.map((it) => ({
        label: it.title.slice(0, 26),
        click: () => { showWin(); if (win) win.loadURL(it.url); }
      }))
    : [{ label: '暂无观看记录', enabled: false }];
  const resume = loadResume();
  const s = loadSettings();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `显示${APP_NAME}`, click: showWin },
    ...(resume ? [{ label: `继续上次观看  ${resume.title.slice(0, 16)} · ${fmtTime(resume.t)}`, click: continueLast }] : []),
    { label: '最近看过', submenu: histItems },
    { type: 'separator' },
    { label: miniMode ? '退出小窗置顶' : '小窗置顶 (430×760)', click: () => { showWin(); toggleMini(); } },
    { label: '画中画', click: () => { showWin(); togglePictureInPicture(); } },
    { label: '老板键 Ctrl+Shift+B', click: bossKey },
    { type: 'separator' },
    ...(latestTag ? [{ label: `发现新版本 v${latestTag} —— 点击前往下载`, click: () => shell.openExternal(RELEASES_PAGE) }] : []),
    { label: '检查更新', click: () => { showWin(); checkUpdate(true); } },
    { label: '反馈问题', click: () => shell.openExternal(feedbackUrl()) },
    { label: '播放倍速', submenu: speedItems((r) => { showWin(); setPlaybackRate(r, false); }) },
    { label: '清理缓存', click: clearCacheFlow },
    { label: '打开数据文件夹', click: () => shell.openPath(app.getPath('userData')) },
    { type: 'separator' },
    { label: '标题栏跟随系统主题', type: 'checkbox', checked: s.themeFollowSystem, click: toggleThemeFollowSystem },
    { label: '全局媒体键(播放/暂停)', type: 'checkbox', checked: s.mediaKeys, click: toggleMediaKeys },
    { label: '开机自启', type: 'checkbox', checked: isAutoLaunch(), click: toggleAutoLaunch },
    { label: '开机静默启动(只在托盘待命)', type: 'checkbox', checked: s.startHidden, click: toggleStartHidden },
    { label: '兼容模式(关闭硬件加速,重启生效)', type: 'checkbox', checked: s.disableGpu, click: toggleDisableGpu },
    { label: '清空观看记录', click: () => { saveHistory([]); clearResume(); } },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } }
  ]));
}

function createTray() {
  try {
    // 多尺度托盘图标:系统按 DPI 自动取 16/32/48px 中最清晰的一档,避免 256px 直接缩糊
    const icon = nativeImage.createEmpty();
    let any = false;
    for (const [size, scale] of [[16, 1], [32, 2], [48, 3]]) {
      const p = path.join(__dirname, 'assets', `icon-${size}.png`);
      if (fs.existsSync(p)) {
        icon.addRepresentation({ scaleFactor: scale, buffer: fs.readFileSync(p) });
        any = true;
      }
    }
    tray = any
      ? new Tray(icon)
      : new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png')));
  } catch {
    tray = null;
    return false;
  }
  tray.setToolTip(APP_NAME);
  setTrayMenu();
  tray.on('click', showWin);
  return true;
}

// ---------- 应用菜单(按 Alt 显示) ----------
function buildMenu() {
  const s = loadSettings();
  return Menu.buildFromTemplate([
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新' },
        { role: 'forceReload', label: '强制刷新' },
        { type: 'separator' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { role: 'resetZoom', label: '实际大小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '沉浸全屏 (F11)' },
        { role: 'toggleDevTools', label: '开发者工具' }
      ]
    },
    {
      label: '功能',
      submenu: [
        { label: '继续上次观看', enabled: !!loadResume(), click: continueLast },
        { label: '小窗置顶', click: toggleMini },
        { label: '画中画', click: togglePictureInPicture },
        { label: '老板键(隐藏/唤出,全局生效)', click: bossKey },
        { label: '检查更新', click: () => checkUpdate(true) },
        { label: '反馈问题', click: () => shell.openExternal(feedbackUrl()) },
        { label: '播放倍速', submenu: speedItems((r) => setPlaybackRate(r, false)) },
        { label: '倍速 +1 档', accelerator: 'Control+Shift+Up', click: () => stepPlaybackRate(1) },
        { label: '倍速 -1 档', accelerator: 'Control+Shift+Down', click: () => stepPlaybackRate(-1) },
        { label: '清理缓存', click: clearCacheFlow },
        { label: '打开数据文件夹', click: () => shell.openPath(app.getPath('userData')) },
        { type: 'separator' },
        { label: '标题栏跟随系统主题', type: 'checkbox', checked: s.themeFollowSystem, click: toggleThemeFollowSystem },
        { label: '全局媒体键(播放/暂停)', type: 'checkbox', checked: s.mediaKeys, click: toggleMediaKeys },
        { label: '开机自启', type: 'checkbox', checked: isAutoLaunch(), click: toggleAutoLaunch },
        { label: '开机静默启动(只在托盘待命)', type: 'checkbox', checked: s.startHidden, click: toggleStartHidden },
        { label: '兼容模式(关闭硬件加速,重启生效)', type: 'checkbox', checked: s.disableGpu, click: toggleDisableGpu },
        { label: '清空观看记录', click: () => { saveHistory([]); clearResume(); } }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' }
      ]
    }
  ]);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 再次启动时:带 --continue 参数(可用于做「继续观看」桌面快捷方式)则接着上次看,否则只是唤出窗口
  app.on('second-instance', (_e, argv) => {
    if (argv.includes('--continue')) continueLast();
    else showWin();
  });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => globalShortcut.unregisterAll());

  app.whenReady().then(() => {
    app.setAppUserModelId(APP_USER_MODEL_ID);
    // 标题栏主题:默认深色,可在菜单里改成跟随系统
    applyTheme();

    // 权限守卫:Electron 默认放行所有权限请求(摄像头/麦克风/通知等),这里只放行全屏
    const ALLOWED_PERMISSIONS = new Set(['fullscreen']);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission));
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
      return ALLOWED_PERMISSIONS.has(permission);
    });

    // 壳层不提供下载功能:页面触发的下载一律拦截,避免莫名落盘
    session.defaultSession.on('will-download', (e, item) => {
      e.preventDefault();
      msgBox({ type: 'info', title: '已阻止下载', message: `已阻止下载:${item.getFilename()}` });
    });

    // 去掉 UA 里的 Electron 标识,避免站点按爬虫/特殊客户端处理
    app.userAgentFallback = app.userAgentFallback.replace(/\s*Electron\/[\d.]+/, '');
    Menu.setApplicationMenu(buildMenu());
    globalShortcut.register('Control+Shift+B', bossKey) ||
      console.warn('[hongguo] Ctrl+Shift+B 快捷键注册失败,可能被其他程序占用');
    if (loadSettings().mediaKeys) {
      registerMediaKeys() || console.warn('[hongguo] 媒体键注册失败,可能被其他程序占用');
    }
    currentSpeed = loadSettings().playbackRate;
    createWindow();
    // 每秒:新一集开始时套用保存的倍速;处理「继续观看」的跳转
    setInterval(() => { speedTick(); seekTick(); }, 1000);
    // 每 5 秒:记录播放位置,用于「继续上次观看」
    setInterval(trackProgress, 5000);
    if (!createTray()) console.warn('[hongguo] 托盘创建失败,关闭窗口将直接退出');
    carryOverAutoLaunch();
    if (migratedFromLegacy) pendingRenameNotice = true; // 窗口显示出来后弹更名说明(showWin / ready-to-show 里处理)
    maybeAutoCheckUpdate();
  });
}

// 有托盘时窗口只是被隐藏,不退出;没有托盘入口则退出,不留隐形进程
app.on('window-all-closed', () => {
  if (!tray) app.quit();
});
