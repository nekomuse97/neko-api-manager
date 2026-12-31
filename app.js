// neko API 管理器 v2：从 0 重写，夺舍原生一级「API 连接配置」选择框。
// 旧插件（api-config-manager）数据只读迁移，绝不删改；新数据存 neko-api-manager。
// 方案核心 = 渠道名 + url + key + 模型切换；旧预设绑定数据保留不丢，不强制迁移不连切。
import { extension_settings } from '../../../../../scripts/extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../../script.js';
import { SECRET_KEYS, writeSecret, findSecret, readSecretState, secret_state } from '../../../../../scripts/secrets.js';
import { oai_settings } from '../../../../../scripts/openai.js';

let rotateSecret = null;
try {
    const m = await import('../../../../../scripts/secrets.js');
    rotateSecret = m.rotateSecret || null;
} catch (e) { /* 老版本无 rotateSecret，靠 writeSecret 激活 */ }

export const ACM_VERSION = '2.0.0-neko.35';
// Duck Top5 toast 统一：成功✓/信息i/警告!/错误✕ 前缀不只靠颜色，默认可关自动消失；不改宿主 toastr 全局样式。
const acmToast = (() => {
    const mark = { success: '✓ ', info: 'i ', warning: '! ', error: '✕ ' };
    const mk = type => (msg, title, opts) => {
        const s = String(msg ?? '');
        const pre = /^[✓✔✅i!！✕❌]/.test(s.trim()) ? '' : (mark[type] || '');
        const o = Object.assign({ closeButton: true, timeOut: type === 'error' ? 10000 : 5000, extendedTimeOut: 3000 }, opts || {});
        try { return globalThis.toastr[type](pre + s, title, o); } catch (e) { try { return toastr[type](pre + s, title, o); } catch (_) {} }
    };
    return { success: mk('success'), info: mk('info'), warning: mk('warning'), error: mk('error') };
})();
// 切片4（.31）：统一 scope 登记——凡活得比一次 render 久的观察器/全局监听/定时器
// 全经它登记，unmount 一次 dispose 对称摘除，匿名监听改具名可摘。render 内子节点
// 监听随 innerHTML 重建自然销毁，不进 scope（登记只会攒死引用、计数虚涨）。
// 参考脚本仓 createScriptScope v2，API 仓自带极简版（无流式暂停需求，不抄那一半）。
function createApiScope() {
    const observers = new Set(), listeners = [], intervals = new Set(), timeouts = new Set(), cleanups = [];
    let disposed = false, errorCount = 0;
    const guard = fn => function (...args) {
        if (disposed) return;
        try { return fn.apply(this, args); } catch (err) {
            errorCount += 1;
            if (errorCount >= 10) { try { console.error('[neko-api] scope 错误达上限自动熔断卸载', err); } catch (e) {} scope.dispose(); }
        }
    };
    const scope = {
        isDisposed: () => disposed,
        watch(target, options, cb) {
            const ob = new MutationObserver(guard(cb));
            ob.observe(target, options);
            observers.add(ob);
            return ob;
        },
        unwatch(ob) { if (ob) { try { ob.disconnect(); } catch (e) {} observers.delete(ob); } },
        on(target, type, fn, opts) {
            const wrapped = guard(fn);
            target.addEventListener(type, wrapped, opts);
            const rec = [target, type, wrapped, opts];
            listeners.push(rec);
            return () => { try { target.removeEventListener(type, wrapped, opts); } catch (e) {} const i = listeners.indexOf(rec); if (i >= 0) listeners.splice(i, 1); };
        },
        interval(fn, ms) { const id = setInterval(guard(fn), ms); intervals.add(id); return id; },
        timeout(fn, ms) { const id = setTimeout(() => { timeouts.delete(id); guard(fn)(); }, ms); timeouts.add(id); return id; },
        clearInterval(id) { intervals.delete(id); clearInterval(id); },
        clearTimeout(id) { timeouts.delete(id); clearTimeout(id); },
        add(fn) { cleanups.push(fn); return fn; },
        counts() { return { observers: observers.size, listeners: listeners.length, intervals: intervals.size, timeouts: timeouts.size, errors: errorCount, disposed }; },
        dispose() {
            if (disposed) return; disposed = true;
            observers.forEach(ob => { try { ob.disconnect(); } catch (e) {} }); observers.clear();
            listeners.splice(0).forEach(([t, type, fn, opts]) => { try { t.removeEventListener(type, fn, opts); } catch (e) {} });
            intervals.forEach(id => clearInterval(id)); intervals.clear();
            timeouts.forEach(id => clearTimeout(id)); timeouts.clear();
            cleanups.splice(0).reverse().forEach(fn => { try { fn(); } catch (e) {} });
        },
    };
    return scope;
}
let scope = null; // mount 建、unmount dispose；render 期子节点监听不进 scope（见上）
export function __acmScopeCounts() {
    return scope ? scope.counts() : { observers: 0, listeners: 0, intervals: 0, timeouts: 0, errors: 0, disposed: true };
}
function onRootStopPropagation(e) { e.stopPropagation(); }
// Ver1229_6 手机兜底：弹窗拉伸到点不到 × 时，点面板外直接关抽屉（隐性功能，不刷新网页）。
// 只在 API 面板挂载后一次性注册；内部点击不拦，避免影响按钮/输入框/颜色选择器。
let outsideCloseOff = null;
function onOutsidePointerDown(ev) {
    const root = document.querySelector('#neko-api-root');
    if (!root || !root.isConnected) return;
    if (root.contains(ev.target)) return;
    if (ev.target.closest && ev.target.closest('.neko-module-title,.neko-head,#neko-model-panel,.neko-palette')) return;
    // .26 原生视图下原生字段/连接按钮在 root 外但同抽屉内，点连接被误判点外关抽屉，看不到 Valid。原生模式同抽屉内点击不关。
    if (nativeMode) {
        const d = root.closest('.drawer-content, .inline-drawer-content, #rm_api_block');
        if (d && d.contains(ev.target)) return;
    }
    try {
        const drawer = root.closest('.drawer-content, .inline-drawer-content, #rm_api_block');
        if (drawer && drawer.getClientRects().length && getComputedStyle(drawer).display !== 'none') { // 抽屉关着时不点 toggle，防反手打开
            const tog = drawer.parentElement?.querySelector('.inline-drawer-toggle, .drawer-toggle');
            if (tog) tog.click();
            else drawer.classList.remove('openDrawer');
        }
    } catch (e) {}
}
function bindOutsideClose() {
    if (outsideCloseOff || !scope) return;
    outsideCloseOff = scope.on(document, 'pointerdown', onOutsidePointerDown, true);
}

const MODULE = 'neko-api-manager';
const OLD_MODULE = 'api-config-manager';
const SECRET_KEY = SECRET_KEYS.CUSTOM;

const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const normUrl = u => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
// 密钥框防浏览器密码自动填充弹窗：new-password + 随机 name + 关大小写/拼写
const keyInputAttrs = () => `type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" name="neko-k-${Math.random().toString(36).slice(2, 10)}"`;
const candyClass = idx => 'candy-' + ((idx % 7) + 1);
// .22 糖果文件夹原型（基准加载器 v1.8.4）：彩虹只转色相，HSL S100 L88 同纯度明度
const CANDY = [
    { name: 'red', color: '#ffc2c2' }, { name: 'orange', color: '#ffe0c2' },
    { name: 'yellow', color: '#fffac2' }, { name: 'green', color: '#c2ffcc' },
    { name: 'cyan', color: '#c2ffff' }, { name: 'blue', color: '#c2c2ff' },
    { name: 'purple', color: '#e0c2ff' },
];
const candyOf = idx => CANDY[((idx % 7) + 7) % 7];
// 选中标签与面板同色连体：变量挂模块根，CSS 水滴凹角/交界同吃 --tab-color
const candyVars = idx => { const n = (((idx % 7) + 7) % 7) + 1; return `--panel-bg:var(--candy-${n});--tab-color:var(--candy-${n});--card-sub:color-mix(in srgb,var(--candy-${n}) 42%,#fffdf8);--accent:var(--candy-${n})`; };
// .17 调色盘：标签7色 + 大模块底 + 内卡底，存服务器 settings，改 CSS 变量实时生效
const THEME_DEFAULT = {
    c: CANDY.map(x => x.color),
    bigFollow: true, bigBg: '#ffc2c2', bigAlpha: 100,
    innerFollow: true, innerBg: '#ffc2c2', innerAlpha: 100,
};
function theme() {
    const s = S();
    if (!s.theme || typeof s.theme !== 'object') s.theme = JSON.parse(JSON.stringify(THEME_DEFAULT));
    const t = s.theme;
    if (!Array.isArray(t.c) || t.c.length !== 7) t.c = [...THEME_DEFAULT.c];
    // .22 存量旧默认 7 色（没自改过）自动换糖果彩虹；自改过的色不动
    if (t.c.join(',') === '#f38ba8,#fab387,#f9e2af,#a6e3a1,#89dceb,#89b4fa,#cba6f7') t.c = [...THEME_DEFAULT.c];
    for (const k of ['bigFollow', 'innerFollow']) if (typeof t[k] !== 'boolean') t[k] = true;
    for (const k of ['bigBg', 'innerBg']) if (!/^#[0-9a-f]{6}$/i.test(t[k] || '')) t[k] = '#ffc2c2';
    for (const k of ['bigAlpha', 'innerAlpha']) if (!Number.isFinite(+t[k])) t[k] = THEME_DEFAULT[k];
    return t;
}
function applyTheme(root) {
    if (!root) return;
    const t = theme();
    // .22 纯色连体：调色盘 7 色驱动标签/面板实色，不做透明浓度（透底会破交界同色）
    t.c.forEach((hex, i) => root.style.setProperty('--candy-' + (i + 1), /^#[0-9a-f]{6}$/i.test(hex || '') ? hex : THEME_DEFAULT.c[i]));
    if (t.bigFollow) root.style.removeProperty('--neko-big-bg');
    else root.style.setProperty('--neko-big-bg', t.bigBg);
    if (t.innerFollow) root.style.removeProperty('--neko-inner-bg');
    else root.style.setProperty('--neko-inner-bg', t.innerBg);
}
function paletteHtml() {
    if (!S().moduleOpen.palette) return '';
    const t = theme();
    const swatch = (label, attrs, val) => `<label class="neko-swatch"><span>${label}</span><input type="color" ${attrs} value="${esc(val)}"></label>`;
    return `<section class="card neko-palette" data-palette>
        <button class="card-header" type="button" data-fold><span class="card-title">◐ 调色盘</span><span class="arrow">▼</span></button>
        <div class="card-content">
        <div class="neko-palette-head"><span class="hint">改色实时生效，存服务器；默认彩虹同纯度明度只转色相</span><button class="btn" data-act="palette-reset">恢复默认</button></div>
        <div class="neko-palette-row">${t.c.map((hex, i) => swatch('标签' + (i + 1), `data-theme-c="${i}"`, hex)).join('')}</div>
        <div class="neko-palette-row">
            <label><input type="checkbox" data-theme="bigFollow" ${t.bigFollow ? 'checked' : ''}> 大模块底跟随选中标签</label>
            ${swatch('大模块底', 'data-theme="bigBg"', t.bigBg)}
        </div>
        <div class="neko-palette-row">
            <label><input type="checkbox" data-theme="innerFollow" ${t.innerFollow ? 'checked' : ''}> 内层文件夹底跟随选中标签</label>
            ${swatch('内层底', 'data-theme="innerBg"', t.innerBg)}
        </div>
        </div>
    </section>`;
}

async function hashValue(value) {
    const text = String(value || '');
    if (!text) return '';
    try {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (e) {
        let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 'fnv' + (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
    }
}

function S() {
    if (!extension_settings[MODULE]) {
        extension_settings[MODULE] = {
            schemes: [], favModels: [], moduleOpen: {}, activeSchemeId: '',
            migratedAt: 0, migrationReport: null, backup: null, snapshots: [],
        };
    }
    const s = extension_settings[MODULE];
    if (!Array.isArray(s.schemes)) s.schemes = [];
    if (!Array.isArray(s.favModels)) s.favModels = [];
    if (!s.moduleOpen || typeof s.moduleOpen !== 'object') s.moduleOpen = {};
    return s;
}
let __saveTimer = null;
const save = () => { // 连点合并：停手1.2秒只调一次宿主全量保存，数据已即时写 extension_settings
    if (__saveTimer) return;
    __saveTimer = setTimeout(() => { __saveTimer = null; saveSettingsDebounced(); }, 1200);
};
const flushSave = () => { // unmount 前清定时器立即落盘，防节流窗口内丢写入
    if (!__saveTimer) return;
    clearTimeout(__saveTimer); __saveTimer = null; saveSettingsDebounced();
};

// 迁移：旧插件 configs + 原生 connectionManager.profiles，只读不删。
// 同名+同 url 合并，profile 的 preset 绑定优先（sir 在一级页面绑的）。
async function migrate() {
    const s = S();
    if (s.migratedAt) return s.migrationReport;
    const old = extension_settings[OLD_MODULE] || {};
    const profiles = extension_settings.connectionManager?.profiles || [];
    s.backup = {
        at: Date.now(),
        oldConfigs: JSON.parse(JSON.stringify(old.configs || [])),
        oldFavModels: [...(old.favModels || [])],
        nativeProfiles: JSON.parse(JSON.stringify(profiles)),
    };
    const schemes = [];
    const byKey = new Map();
    const add = (scheme) => {
        const k = scheme.name.trim().toLowerCase() + '|' + normUrl(scheme.url);
        const exist = byKey.get(k);
        if (exist) {
            for (const f of ['url', 'key', 'model', 'preset', 'group', 'note']) {
                if (scheme[f] && (!exist[f] || f === 'preset')) exist[f] = scheme[f];
            }
            exist.fav = exist.fav || scheme.fav;
            if (scheme.secretId && !exist.secretId) exist.secretId = scheme.secretId;
            if (scheme.nativeProfile) exist.nativeProfile = scheme.nativeProfile;
            exist.sources = [...new Set([...(exist.sources || []), ...(scheme.sources || [])])];
            return exist;
        }
        scheme.id = uid();
        schemes.push(scheme); byKey.set(k, scheme);
        return scheme;
    };
    for (const c of (old.configs || [])) {
        const keys = Array.isArray(c.keys) && c.keys.length ? c.keys : (c.key ? [{ value: c.key }] : []);
        add({
            name: String(c.name || '未命名'), url: c.customUrl || c.url || '',
            key: keys[0]?.value || c.key || '',
            extraKeys: keys.slice(1).map(k => k.value).filter(Boolean),
            model: c.model || '', preset: c.preset || '', group: c.group || '',
            fav: !!c.favorite, note: c.note || '',
            secretId: c.secretIds?.[SECRET_KEY] || c.secretId || keys[0]?.secretId || '',
            lastUsedAt: c.lastUsedAt || 0, sources: ['旧插件'],
        });
    }
    for (const p of profiles) {
        add({
            name: String(p.name || '未命名方案'), url: p['api-url'] || '',
            key: '', extraKeys: [], model: p.model || '', preset: p.preset || '',
            group: '', fav: false, note: '', secretId: '', lastUsedAt: 0,
            nativeProfile: JSON.parse(JSON.stringify(p)), sources: ['原生方案'],
        });
    }
    for (const sc of schemes) sc.keyHash = sc.key ? await hashValue(sc.key) : '';
    s.schemes = schemes;
    s.favModels = [...new Set([...(s.favModels || []), ...(old.favModels || [])])];
    s.migratedAt = Date.now();
    s.migrationReport = {
        at: s.migratedAt, oldConfigs: (old.configs || []).length,
        nativeProfiles: profiles.length, schemes: schemes.length,
        withKey: schemes.filter(x => x.key).length,
        withPreset: schemes.filter(x => x.preset).length,
        favModels: s.favModels.length,
        list: schemes.map(x => ({ name: x.name, url: x.url, hasKey: !!x.key, keyHash: (x.keyHash || '').slice(0, 8), model: x.model, preset: x.preset, sources: x.sources })),
    };
    save();
    return s.migrationReport;
}

async function activateKey(scheme) {
    if (!scheme.key) {
        if (scheme.secretId && rotateSecret) {
            await readSecretState();
            const hit = (secret_state?.[SECRET_KEY] || []).find(x => x.id === scheme.secretId);
            if (hit) { await rotateSecret(SECRET_KEY, scheme.secretId); return true; }
        }
        return false;
    }
    await readSecretState();
    const targetHash = scheme.keyHash || await hashValue(scheme.key);
    const list = secret_state?.[SECRET_KEY] || [];
    const tail = scheme.key.slice(-4);
    let id = null;
    for (const sec of list.filter(x => String(x.value || '').slice(-4) === tail)) {
        const v = await findSecret(SECRET_KEY, sec.id).catch(() => null);
        if (v && await hashValue(v) === targetHash) { id = sec.id; break; }
    }
    if (id && rotateSecret) await rotateSecret(SECRET_KEY, id);
    else id = await writeSecret(SECRET_KEY, scheme.key, `neko: ${scheme.name}`);
    if (!id) return false;
    scheme.secretId = id; scheme.keyHash = targetHash;
    await readSecretState();
    const active = (secret_state?.[SECRET_KEY] || []).find(x => x.active);
    if (active?.id !== id) return false;
    const activeValue = await findSecret(SECRET_KEY, id).catch(() => null);
    if (activeValue && await hashValue(activeValue) !== targetHash) return false;
    return true;
}

function setField(sel, val) {
    const el = document.querySelector(sel);
    if (el) { el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
}

let applying = false;
async function applyScheme(scheme) {
    if (applying) return;
    applying = true;
    const prev = { url: oai_settings.custom_url, model: oai_settings.custom_model, source: oai_settings.chat_completion_source };
    try {
        if (!scheme.key && !scheme.secretId) throw new Error('方案没存密钥，已拦截：先填密钥再应用');
        $('#chat_completion_source').val('custom').trigger('change');
        oai_settings.chat_completion_source = 'custom';
        if (scheme.url) { setField('#custom_api_url_text', scheme.url); oai_settings.custom_url = scheme.url; }
        const keyOk = await Promise.race([
            activateKey(scheme),
            new Promise(r => setTimeout(() => r(false), 15000)),
        ]);
        if (!keyOk && (scheme.key || scheme.secretId)) throw new Error('key 没切过去，已回滚');
        if (scheme.model) { setField('#custom_model_id', scheme.model); oai_settings.custom_model = scheme.model; }
        // 预设绑定不做（sir 定版）：旧绑定数据保留在 scheme.preset 不丢，切换不连预设
        if (scheme.url && normUrl(oai_settings.custom_url) !== normUrl(scheme.url)) throw new Error('URL 没切过去，已回滚');
        if (scheme.model && oai_settings.custom_model !== scheme.model) throw new Error('模型没切过去，已回滚');
        S().activeSchemeId = scheme.id; scheme.lastUsedAt = Date.now(); save();
        // .19 原生「可用模型」同步：应用只写 custom_model 不拉列表，原生下拉停在 None。
        // 用已检测的 scheme.models 灌回原生下拉；没缓存就后台检测完再灌，不阻塞应用。
        syncNativeModelList(scheme);
        if (!scheme.models?.length) {
            detectScheme(scheme).then(h => {
                if (h.models?.length && S().activeSchemeId === scheme.id) {
                    scheme.health = h; save(); syncNativeModelList(scheme); render(); flashModelFeedback(scheme, h);
                }
            }).catch(() => { /* 检测失败保持存量名标注，不判死 */ });
        }
        acmToast.success(`已切换到「${scheme.name}」`, 'neko API');
        render();
    } catch (e) {
        if (prev.source) { $('#chat_completion_source').val(prev.source).trigger('change'); oai_settings.chat_completion_source = prev.source; }
        setField('#custom_api_url_text', prev.url || ''); oai_settings.custom_url = prev.url;
        setField('#custom_model_id', prev.model || ''); oai_settings.custom_model = prev.model;
        acmToast.error(e.message || String(e), 'neko API', { timeOut: 10000 });
    } finally { applying = false; }
}

// 死链看报错码：200 活 / 401,403 key失效 / 429 限流 / 超时5xx 未知
async function detectScheme(scheme) {
    const base = normUrl(scheme.url);
    if (!base) return { status: 'unknown', label: '没填 URL' };
    try {
        const resp = await fetch(base + '/models', {
            headers: scheme.key ? { Authorization: `Bearer ${scheme.key}` } : {},
            signal: AbortSignal.timeout(12000),
        });
        if (resp.ok) {
            const data = await resp.json().catch(() => ({}));
            const models = (data.data || []).map(m => m.id).filter(Boolean);
            scheme.models = models;
            return { status: 'alive', label: `活 · ${models.length} 个模型`, models };
        }
        const body = (await resp.text().catch(() => '')).slice(0, 300);
        if (resp.status === 401 || resp.status === 403) return { status: 'dead', label: `key 失效 HTTP ${resp.status}`, error: body };
        if (resp.status === 429) return { status: 'limited', label: '限流 HTTP 429', error: body };
        return { status: 'unknown', label: `未知 HTTP ${resp.status}`, error: body };
    } catch (e) {
        return { status: 'unknown', label: '超时/网络未知（不判死）', error: e.message || String(e) };
    }
}

// 把方案模型列表同步进原生「可用模型」下拉（.model_custom_select）。
// 方案模型名不在列表里时单独加一项并标注存量名，不冒充列表里有。
let suppressNativeModelWatch = false;
function syncNativeModelList(scheme) {
    suppressNativeModelWatch = true; setTimeout(() => { suppressNativeModelWatch = false; }, 0);
    const models = Array.isArray(scheme.models) ? scheme.models.filter(Boolean) : [];
    const current = scheme.model || '';
    document.querySelectorAll('.model_custom_select, #model_custom_select').forEach(sel => {
        sel.innerHTML = '';
        const none = document.createElement('option');
        none.value = ''; none.textContent = 'None';
        sel.appendChild(none);
        for (const m of models) {
            const opt = document.createElement('option');
            opt.value = m; opt.textContent = m;
            sel.appendChild(opt);
        }
        if (current && !models.includes(current)) {
            const opt = document.createElement('option');
            opt.value = current;
            opt.textContent = `${current}（存量方案名，列表里没有）`;
            sel.appendChild(opt);
        }
        sel.value = current;
    });
}
// .27 拉模型反馈：下拉框闪一下 + 旁小字报拉到几个/失败原文，sir 不用猜成功没
function flashModelFeedback(scheme, health) {
    const ok = health?.status === 'alive';
    const n = health?.models?.length ?? scheme.models?.length ?? 0;
    const msg = ok ? `拉到 ${n} 个模型` : `拉模型失败：${health?.label || '未知'}${health?.error ? ' · ' + health.error : ''}`;
    if (ok) acmToast.success(`「${scheme.name}」${msg}`, 'neko API');
    else acmToast.error(`「${scheme.name}」${msg}`, 'neko API', { timeOut: 10000 });
    requestAnimationFrame(() => {
        const sel = document.querySelector(`#neko-api-root select[data-model-pick="${scheme.id}"]`);
        const targets = [sel, ...(S().activeSchemeId === scheme.id ? document.querySelectorAll('.model_custom_select, #model_custom_select') : [])].filter(Boolean);
        for (const el of targets) {
            el.classList.remove('neko-model-flash-ok', 'neko-model-flash-err');
            void el.offsetWidth;
            el.classList.add(ok ? 'neko-model-flash-ok' : 'neko-model-flash-err');
            setTimeout(() => el.classList.remove('neko-model-flash-ok', 'neko-model-flash-err'), 2400);
        }
        const pick = sel?.closest('.neko-model-pick');
        if (pick) {
            pick.querySelector('.neko-model-feedback')?.remove();
            const hint = document.createElement('div');
            hint.className = 'neko-model-feedback ' + (ok ? 'ok' : 'err');
            hint.textContent = (ok ? '✓ ' : '✗ ') + msg;
            pick.appendChild(hint);
        }
    });
}
function syncNativeModelValue(model) {
    if (!model) return;
    document.querySelectorAll('.model_custom_select, #model_custom_select').forEach(sel => {
        if (![...sel.options].some(o => o.value === model)) {
            const opt = document.createElement('option');
            opt.value = model; opt.textContent = model;
            sel.appendChild(opt);
        }
        sel.value = model;
    });
}

const URL_TEMPLATES = [
    ['DeepSeek官方', 'https://api.deepseek.com/v1'], ['硅基流动国内', 'https://api.siliconflow.cn/v1'],
    ['硅基流动国际', 'https://api.siliconflow.com/v1'], ['NVIDIA NIM', 'https://integrate.api.nvidia.com/v1'],
    ['OpenCode Go', 'https://opencode.ai/zen/go/v1'], ['OpenCode Zen', 'https://opencode.ai/zen/v1'],
    ['火山方舟Coding', 'https://ark.cn-beijing.volces.com/api/coding/v3'],
];


// .27 原生「连接」拉到模型时原生下拉也闪 + 报个数；咱自己灌列表时抑制不重复报
let nativeModelObserver = null;
function watchNativeModelList() {
    const sel = document.querySelector('#model_custom_select');
    if (!sel || nativeModelObserver) return;
    let lastCount = [...sel.options].filter(o => o.value).length;
    if (!scope) return;
    nativeModelObserver = scope.watch(sel, { childList: true }, () => {
        const n = [...sel.options].filter(o => o.value).length;
        if (suppressNativeModelWatch || n === lastCount) { lastCount = n; return; }
        lastCount = n;
        if (!n) return;
        sel.classList.remove('neko-model-flash-ok'); void sel.offsetWidth;
        sel.classList.add('neko-model-flash-ok');
        setTimeout(() => sel.classList.remove('neko-model-flash-ok'), 2400);
        acmToast.success(`连接成功，拉到 ${n} 个模型`, 'neko API');
    });
}

// ---------- 模型分类面板 ----------
function parseModel(m) {
    const s = String(m);
    const fam = /hydrogen/.test(s) ? 'hydrogen' : /helium/.test(s) ? 'helium'
        : /3\.6-flash/.test(s) ? '3.6-flash' : /3\.8-flash/.test(s) ? '3.8-flash' : '其他';
    const channel = /单u/i.test(s) ? '单u' : /原生/.test(s) ? '原生' : '';
    const think = (s.match(/-(minimal|low|medium|high|xhigh)-/) || [])[1] || '默认';
    return {
        fam, channel, think,
        ctx: /1M/.test(s) ? '1M' : /100k/i.test(s) ? '100k' : '',
        tool: /支持工具/.test(s), guard: /防外审/.test(s),
    };
}
let modelCat = 'all', modelFam = '';
function modelInCat(m, cat) {
    const f = parseModel(m);
    if (cat === 'fav') return S().favModels.includes(m);
    if (cat === 'native') return f.channel === '原生' && f.ctx === '1M' && f.tool;
    if (cat === 'singleu') return f.channel === '单u';
    if (cat === 'singleu-tool') return f.channel === '单u' && f.tool;
    if (cat === 'guard') return f.guard;
    return true;
}
function openModelPanel(selectEl) {
    const existing = document.querySelector('#neko-model-panel');
    if (existing && existing.dataset.forSelect === (selectEl.dataset.modelPick || selectEl.id)) { existing.remove(); return true; }
    existing?.remove();
    const models = [...selectEl.options].map(o => o.value).filter(Boolean);
    if (models.length <= 1) return false;
    const panel = document.createElement('div');
    panel.id = 'neko-model-panel';
    panel.className = 'neko-model-inline'; panel.dataset.forSelect = selectEl.dataset.modelPick || selectEl.id; // .18 标签页内下拉：卡片内展开，继承当前卡片颜色，不弹抽屉单独页
    panel.addEventListener('click', e => e.stopPropagation());
    const cats = [['all', '全部'], ['fav', '常用'], ['native', '原生1M支持工具'], ['singleu', '单U'], ['singleu-tool', '单U支持工具'], ['guard', '防外审']];
    const fams = ['hydrogen', 'helium', '3.6-flash', '3.8-flash'];
    const draw = () => {
        const list = models.filter(m => modelInCat(m, modelCat) && (!modelFam || parseModel(m).fam === modelFam));
        // 同前缀合并一行 + 思考下拉（原生类）；其余逐行
        const merged = new Map(); const rows = [];
        for (const m of list) {
            const f = parseModel(m);
            if (f.channel === '原生' && f.ctx === '1M' && f.tool) {
                const k = f.fam;
                if (!merged.has(k)) { merged.set(k, []); rows.push({ merged: k, items: merged.get(k) }); }
                merged.get(k).push(m);
            } else rows.push({ model: m });
        }
        panel.innerHTML = `
        <div class="neko-panel-head"><b>选择模型</b><button class="neko-x" data-act="close">×</button></div>
        <input class="neko-search" placeholder="搜索过滤模型（例如: helium）">
        <div class="neko-chips">${cats.map(([k, label]) => `<button class="neko-chip${modelCat === k ? ' on' : ''}" data-cat="${k}">${label} ${models.filter(m => modelInCat(m, k)).length}</button>`).join('')}</div>
        <div class="neko-chips">家族 ${fams.map(f => `<button class="neko-chip${modelFam === f ? ' on' : ''}" data-fam="${f}">${f} ${models.filter(m => parseModel(m).fam === f).length}</button>`).join('')}</div>
        <div class="neko-model-list">${rows.map(r => {
            if (r.merged) {
                const opts = r.items.map(m => `<option value="${esc(m)}">${parseModel(m).think}</option>`).join('');
                return `<div class="neko-model-row"><span>${r.merged} · 原生1M支持工具</span>
                    <select class="neko-think">${opts}</select>
                    <button class="neko-star" data-star="${esc(r.items[0])}">☆</button></div>`;
            }
            const star = S().favModels.includes(r.model) ? '★' : '☆';
            return `<div class="neko-model-row" data-model="${esc(r.model)}"><span>${esc(r.model)}</span><button class="neko-star" data-star="${esc(r.model)}">${star}</button></div>`;
        }).join('') || '<div class="neko-empty">这类没有模型</div>'}</div>
        <div class="neko-panel-foot"><span>显示 ${list.length} / ${models.length} 个</span><button data-act="native">用原生下拉</button></div>`;
        panel.querySelector('.neko-search').addEventListener('input', e => {
            const q = e.target.value.toLowerCase();
            panel.querySelectorAll('.neko-model-row').forEach(row => {
                row.style.display = row.textContent.toLowerCase().includes(q) ? '' : 'none';
            });
        });
        panel.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => { modelCat = b.dataset.cat; draw(); });
        panel.querySelectorAll('[data-fam]').forEach(b => b.onclick = () => { modelFam = modelFam === b.dataset.fam ? '' : b.dataset.fam; draw(); });
        panel.querySelectorAll('[data-star]').forEach(b => b.onclick = e => {
            e.stopPropagation();
            const m = b.dataset.star, s = S();
            s.favModels = s.favModels.includes(m) ? s.favModels.filter(x => x !== m) : [...s.favModels, m];
            save(); draw();
        });
        const pick = (m) => {
            selectEl.value = m;
            selectEl.dispatchEvent(new Event('input', { bubbles: true }));
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            setField('#custom_model_id', m); oai_settings.custom_model = m; selectEl.value = m; selectEl.dispatchEvent(new Event('change'));
            syncNativeModelValue(m);
            panel.remove();
        };
        panel.querySelectorAll('.neko-model-row[data-model]').forEach(row => row.onclick = () => pick(row.dataset.model));
        panel.querySelectorAll('.neko-think').forEach(sel => sel.onchange = () => pick(sel.value));
        panel.querySelector('[data-act="close"]').onclick = () => panel.remove();
        panel.querySelector('[data-act="native"]').onclick = () => { panel.remove(); selectEl.focus(); selectEl.click(); };
    };
    draw();
    const anchor = selectEl.closest('.neko-card')?.querySelector('.neko-model-pick') || selectEl.parentElement;
    if (anchor && anchor.parentElement) anchor.after(panel); else document.body.appendChild(panel);
    return true;
}

// ---------- 文件夹标签模块 UI ----------
let selectedSchemeId = '';
function moduleHtml(id, title, inner) {
    const open = !!S().moduleOpen[id];
    // .22 分组 = 原型卡片折叠：card-header 点开合（data-toggle 旧绑定不变），真折叠不长页
    return `<div class="card hy4-fold${open ? '' : ' collapsed'}" data-module="${id}">
        <button class="card-header" type="button" data-toggle="${id}"><span class="card-title">${esc(title)}</span><span class="arrow">▼</span></button>
        <div class="card-content hy4-body">${inner}</div>
    </div>`;
}
function cardHtml(title, inner, badge = '') {
    return `<div class="card"><button class="card-header" type="button" data-fold><span class="card-title">${esc(title)}${badge ? ` <span class="badge">${esc(badge)}</span>` : ''}</span><span class="arrow">▼</span></button><div class="card-content">${inner}</div></div>`;
}
function schemeCard(sc) {
    const active = S().activeSchemeId === sc.id;
    const collapsed = !!S().moduleOpen['card:' + sc.id];
    const h = sc.health ? `<div class="neko-health ${sc.health.status}"><span class="neko-dot">●</span> ${esc(sc.health.label)}</div>` : '';
    // .22 渠道卡 = 原型 card 折叠；data-act/data-model-pick/data-id 全保留，旧 key/url 不动
    return `<div class="card neko-card${active ? ' active' : ''}${collapsed ? ' collapsed' : ''}" data-id="${sc.id}">
      <button class="card-header" type="button" data-fold="card:${sc.id}"><span class="card-title">${esc(sc.name)}${active ? ' <span class="badge neko-now">● 当前在用</span>' : ' <span class="badge">○ 未启用</span>'}${sc.fav ? ' <span class="badge">★</span>' : ''}</span><span class="arrow">▼</span></button>
      <div class="card-content">
        <div class="kv-row"><span class="kv-label">地址</span><span class="kv-val">${esc(sc.url || '没填')}</span></div>
        <div class="kv-row"><span class="kv-label">密钥</span><span class="kv-val">${sc.key ? '•••' + esc(sc.key.slice(-4)) : '无'}</span></div>
        ${h}
        <div class="neko-model-pick"><select class="input" data-model-pick="${sc.id}"><option>${esc(sc.model || '选模型')}</option></select></div>
        <div class="btn-row"><button class="btn primary" data-act="apply">应用</button><button class="btn" data-act="detect">检测</button><button class="btn" data-act="edit">编辑</button><button class="btn" data-act="fav" title="收藏" aria-pressed="${!!sc.fav}" aria-label="${sc.fav ? '已收藏，点取消' : '未收藏，点收藏'}">${sc.fav ? '★ 已收藏' : '☆ 收藏'}</button><button class="btn" data-act="fillkey">填新密钥</button><button class="btn danger" data-act="del">删除</button></div>
      </div>
    </div>`;
}
function folderTabs(schemes) {
    if (!schemes.length) return '<div class="neko-empty hint">还没有方案，去「新建」加一个，或等迁移完成</div>';
    const sel = schemes.find(x => x.id === selectedSchemeId) || schemes[0];
    const selIdx = Math.max(0, schemes.indexOf(sel));
    // .22 内层文件夹：标签连体水滴凹角，选中与面板同色，首标签左缘齐平
    return `<div class="shell neko-folder ${candyClass(selIdx)}" style="${candyVars(selIdx)}">
      <div class="tabs hy4-tabs">${schemes.map((sc, i) =>
        `<button class="tab hy4-tab${sc.id === sel.id ? ' on active' : ''}" data-theme="${candyOf(i).name}" data-tab="${sc.id}" aria-pressed="${sc.id === sel.id}">${sc.id === sel.id ? '✓ ' : ''}${esc(sc.name)}</button>`).join('')}</div>
      <div class="folder-body hy4-panel"><section class="page active">${schemeCard(sel)}</section></div>
    </div>`;
}
function bigModule(id, title, tabs) {
    const selId = S().moduleOpen['tab:' + id] || tabs[0].id;
    const sel = tabs.find(t => t.id === selId) || tabs[0];
    const selIdx = Math.max(0, tabs.indexOf(sel));
    // .22 顶层大模块 = 原型 shell：tabs + folder-body + page 真分页，只渲染选中页
    return `<section class="shell neko-big" data-big="${id}" style="${candyVars(selIdx)}">
      <div class="tabs hy4-tabs">${tabs.map((t, i) =>
        `<button class="tab hy4-tab${t.id === sel.id ? ' on active' : ''}" data-theme="${candyOf(i).name}" data-bigtabs="${id}:${t.id}" aria-pressed="${t.id === sel.id}">${t.id === sel.id ? '✓ ' : ''}${esc(t.label)}</button>`).join('')}</div>
      <div class="folder-body hy4-panel">
        <div class="topbar"><div class="brand"><span>${esc(title)}</span><span class="badge">${esc(sel.label)}</span></div></div>
        <section class="page active">${sel.inner}</section>
      </div>
    </section>`;
}

// 原生字段真搬进模块：render 重写 innerHTML 前先寄存到 root 外，render 后再领回，防节点被销毁
const NATIVE_ADOPT = { post: ['#prompt_post_processing_form'], chat: ['#chat_completion_source', '#custom_api_url_text', '#api_key_custom', '#custom_model_id', '#model_custom_select'], };
function parkNative() {
    let holder = document.querySelector('#neko-native-holder');
    if (!holder) { holder = document.createElement('div'); holder.id = 'neko-native-holder'; holder.style.display = 'none'; document.body.appendChild(holder); }
    document.querySelectorAll('#neko-api-root [data-native-adopted]').forEach(el => holder.appendChild(el));
}
const nativeOrigPlace = new Map(); // .25 原生字段原位：切原生视图时送回去，不然字段被搬进隐藏模块，原生页只剩标签空框
function adoptNative(root) {
    for (const [slot, sels] of Object.entries(NATIVE_ADOPT)) {
        const box = root.querySelector(`[data-native-slot="${slot}"]`);
        if (!box) continue;
        const labels = { '#chat_completion_source': '聊天补全来源', '#custom_api_url_text': '地址', '#api_key_custom': '密钥', '#custom_model_id': '模型 ID', '#model_custom_select': '可用模型' };
        for (const sel of sels) {
            const el = document.querySelector(sel);
            if (el && !box.contains(el)) {
                if (!nativeOrigPlace.has(el) && el.parentElement && !el.closest('#neko-api-root, #neko-native-holder')) nativeOrigPlace.set(el, { parent: el.parentElement, next: el.nextSibling });
                el.dataset.nativeAdopted = '1'; el.style.display = '';
                if (sel === '#api_key_custom') { el.setAttribute('autocomplete', 'new-password'); el.setAttribute('autocapitalize', 'off'); el.setAttribute('spellcheck', 'false'); if (!el.name || /key|password/i.test(el.name)) el.name = 'neko-k-' + Math.random().toString(36).slice(2, 10); }
                if (labels[sel]) { const lab = document.createElement('div'); lab.className = 'neko-native-label'; lab.textContent = labels[sel]; box.appendChild(lab); }
                box.appendChild(el);
            }
        }
        if (!box.children.length) box.innerHTML = '<div class="neko-empty">原生字段未加载，稍后重开此标签</div>';
    }
}
let nativeMode = false;
let nativeObserver = null;
function hideNative(root) {
    if (nativeMode || !root) return;
    // 本尊连接状态只留咱连接标签一份：原生 .online_status 在抽屉外也会顶出来，藏掉（文本仍可读供同步）
    document.querySelectorAll('.online_status').forEach(el => {
        if (root.contains(el)) return;
        if (el.dataset.nekoHidden === undefined) el.dataset.nekoPrevDisplay = el.style.display || '';
        el.dataset.nekoHidden = '1'; if (el.style.display !== 'none') el.style.display = 'none';
    });
    const drawer = root.closest('#rm_api_block');
    let node = root;
    while (node && node !== drawer && node.parentElement) {
        for (const sib of node.parentElement.children) {
            if (sib !== node && !sib.contains(root)) {
                if (sib.dataset.nekoHidden === undefined) sib.dataset.nekoPrevDisplay = sib.style.display || '';
                sib.dataset.nekoHidden = '1'; sib.style.display = 'none';
            }
        }
        node = node.parentElement;
    }
}
function restoreNativeFields() {
    document.querySelectorAll('[data-native-adopted]').forEach(el => {
        const orig = nativeOrigPlace.get(el);
        if (orig?.parent?.isConnected) orig.parent.insertBefore(el, orig.next?.isConnected ? orig.next : null);
        delete el.dataset.nativeAdopted; el.style.display = '';
    });
}
// .25 切原生前回填当前方案：地址/模型/可用模型真值，密钥只掩码占位不回填明文（密钥在 secret 库，填进输入框会触发重复保存）
function refillNativeFields() {
    const sc = S().schemes.find(x => x.id === S().activeSchemeId);
    const url = sc?.url || oai_settings.custom_url || '';
    const model = sc?.model || oai_settings.custom_model || '';
    const urlEl = document.querySelector('#custom_api_url_text');
    if (urlEl && url && urlEl.value !== url) urlEl.value = url;
    const modelEl = document.querySelector('#custom_model_id');
    if (modelEl && model && modelEl.value !== model) modelEl.value = model;
    const keyEl = document.querySelector('#api_key_custom');
    if (keyEl && !keyEl.value) keyEl.placeholder = (sc?.key || sc?.secretId) ? '••••••（已存密钥，连接状态看 Valid）' : '未填密钥';
    if (sc) syncNativeModelList(sc); else if (model) syncNativeModelValue(model);
}
function showNative(root) {
    document.querySelectorAll('[data-neko-hidden]').forEach(el => { el.style.display = el.dataset.nekoPrevDisplay || ''; });
}
function render() {
    const root = document.querySelector('#neko-api-root');
    if (!root) return;
    // .24 防抽筋：重建 innerHTML 前锁住容器高度，建完下一帧释放，页面不上下跳
    const lockH = root.offsetHeight;
    if (lockH > 0) root.style.minHeight = lockH + 'px';
    parkNative();
    const s = S();
    const favs = s.schemes.filter(x => x.fav).sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    const groups = [...new Set(s.schemes.map(x => x.group || '未分组'))];
    const report = s.migrationReport;
    const newForm = cardHtml('新建方案', `<div class="neko-form">
            <input class="input" id="neko-f-name" placeholder="渠道名（方案名）">
            <input class="input" id="neko-f-url" placeholder="地址 https://…/v1">
            <input class="input" id="neko-f-key" placeholder="密钥" ${keyInputAttrs()}>
            <input class="input" id="neko-f-model" placeholder="模型（可空）">
            <input class="input" id="neko-f-group" placeholder="分组（可空）">
            <label><input type="checkbox" id="neko-f-fav"> 收藏</label>
            <label><input type="checkbox" id="neko-f-disposable"> 一次性密钥（次日12:00到期提醒）</label>
            <div class="btn-row"><button class="btn primary" data-act="create">保存为方案</button></div></div>`);
    root.innerHTML = `
    <div class="neko-head topbar"><div class="brand"><span>neko API</span><span class="badge">v${ACM_VERSION}</span><span class="badge">${s.schemes.length} 个方案</span></div><div class="btn-row"><button class="btn" data-act="native-toggle">${nativeMode ? '咱的' : '原生'}</button><button class="btn" data-act="palette-toggle" title="调色盘：改标签/面板颜色" aria-label="调色盘">◐</button><button class="btn neko-new" data-act="newver" style="display:${globalThis.__ACM_NEWVER__ ? '' : 'none'}">NEW!${globalThis.__ACM_NEWVER__ ? ' ' + esc(globalThis.__ACM_NEWVER__) : ''}</button><button class="btn" data-act="hotupdate" title="只拉仓库，不刷新网页">更新</button></div></div>
    ${paletteHtml()}
    ${bigModule('api', 'API', [
        { id: 'fav', label: `收藏 (${favs.length})`, inner: folderTabs(favs.length ? favs : s.schemes) },
        { id: 'new', label: '新建', inner: newForm },
        { id: 'groups', label: '分组', inner: groups.length ? groups.map(g => moduleHtml('group:' + g, g, folderTabs(s.schemes.filter(x => (x.group || '未分组') === g)))).join('') : '<div class="neko-empty hint">还没有分组</div>' },
        { id: 'templates', label: '模板', inner: cardHtml('地址模板', '<div class="list">' + URL_TEMPLATES.map(([n, u]) => `<div class="list-item neko-model-row" data-template="${esc(u)}" data-tname="${esc(n)}"><span class="list-name">${esc(n)}</span><small class="hint">${esc(u)}</small></div>`).join('') + '</div>') },
        { id: 'pending', label: '？待定', inner: cardHtml('分组快照', `<div class="btn-row"><button class="btn" data-act="snap-save">存分组快照</button></div><div class="list">` + (s.snapshots || []).map((sn, i) => `<div class="list-item neko-model-row"><span class="list-name">${new Date(sn.at).toLocaleString()} · ${sn.assignments.length} 条</span><button class="btn" data-snap="${i}">恢复</button></div>`).join('') + '</div>') },
    ])}
    ${bigModule('other', '其他', [
        { id: 'conn', label: '连接', inner: cardHtml('连接', '<div class="neko-conn"><div class="btn-row"><button class="btn primary" data-act="connect">连接</button><button class="btn" data-act="extra">附加参数</button></div><span class="neko-valid" data-conn-status>○ 未连接</span><label><input type="checkbox" data-act="autoconn" checked> 自动连接到上次的服务器</label></div>') },
        { id: 'post', label: '提示词后处理', inner: cardHtml('提示词后处理', '<div data-native-slot="post"></div>') },
        { id: 'chat', label: '底部 API 聊天补全', inner: cardHtml('底部 API 聊天补全', '<div data-native-slot="chat"></div>') },
    ])}
    `;
    applyTheme(root);
    if (!nativeMode) adoptNative(root); // .25 原生视图下 render 不许把字段又领养走
    hideNative(root);
    if (nativeMode) root.querySelectorAll('.neko-big').forEach(el => el.style.display = 'none');
    requestAnimationFrame(() => { root.style.minHeight = ''; });
    root.querySelector('[data-act="palette-toggle"]').onclick = () => {
        s.moduleOpen.palette = !s.moduleOpen.palette; save(); render();
    };
    root.querySelector('[data-act="palette-reset"]')?.addEventListener('click', () => {
        s.theme = JSON.parse(JSON.stringify(THEME_DEFAULT)); save(); render();
    });
    // 调色实时生效不 render（免关颜色选择器）：改变量 + 存 settings
    root.querySelectorAll('[data-theme-c]').forEach(inp => inp.addEventListener('input', () => {
        theme().c[+inp.dataset.themeC] = inp.value; applyTheme(root); save();
    }));
    root.querySelectorAll('[data-theme]').forEach(inp => inp.addEventListener('input', () => {
        const k = inp.dataset.theme, t = theme();
        t[k] = inp.type === 'checkbox' ? inp.checked : inp.type === 'range' ? +inp.value : inp.value;
        const val = root.querySelector(`[data-alpha-val="${k}"]`);
        if (val) val.textContent = inp.value + '%';
        applyTheme(root); save();
    }));
    // 面板点击不关抽屉：render 换掉节点后冒泡到 document 会被酒馆判成点外头关抽屉，根节点截住
    if (!root.dataset.nekoGuard && scope) {
        root.dataset.nekoGuard = '1';
        scope.on(root, 'click', onRootStopPropagation);
        scope.on(root, 'mousedown', onRootStopPropagation);
    }
    root.querySelectorAll('[data-bigtabs]').forEach(b => b.onclick = () => {
        const [big, tab] = b.dataset.bigtabs.split(':'); s.moduleOpen['tab:' + big] = tab; save(); render();
    });
    root.querySelectorAll('[data-toggle]').forEach(b => b.onclick = () => {
        const id = b.dataset.toggle; s.moduleOpen[id] = !s.moduleOpen[id]; save(); render();
    });
    root.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { selectedSchemeId = b.dataset.tab; render(); });
    // .22 卡片真折叠：原地 toggle 不 render，带 id 的存 moduleOpen 跨刷新保留
    root.querySelectorAll('[data-fold]').forEach(b => b.onclick = () => {
        const card = b.closest('.card'); if (!card) return;
        card.classList.toggle('collapsed');
        if (b.dataset.fold) { s.moduleOpen[b.dataset.fold] = card.classList.contains('collapsed'); save(); }
    });
    root.querySelector('[data-act="native-toggle"]').onclick = e => {
        nativeMode = !nativeMode;
        if (nativeMode) { restoreNativeFields(); refillNativeFields(); showNative(root); }
        else { render(); return; } // 回咱的：render 重新领养原生字段进模块
        root.querySelectorAll('.neko-big').forEach(el => el.style.display = nativeMode ? 'none' : '');
        e.target.textContent = nativeMode ? '咱的' : '原生';
    };
    const syncConn = () => {
        const st = root.querySelector('[data-conn-status]'); if (!st) return;
        const txt = document.querySelector('.online_status_text')?.textContent || '';
        const ok = /valid|connected/i.test(txt);
        st.textContent = ok ? '● 已连接 Valid' : ('○ 未连接' + (txt ? ' · ' + txt : ''));
        st.classList.toggle('ok', ok);
    };
    syncConn();
    root.querySelector('[data-act="connect"]')?.addEventListener('click', e => {
        const btn = e.currentTarget; if (btn.disabled) return; btn.disabled = true; btn.classList.add('neko-pressing'); btn.textContent = '连接中…'; // 狂按只连一轮、不叠轮询
        (document.querySelector('#api_button_openai') || document.querySelector('#api_button'))?.click();
        let n = 0; const iv = scope ? scope.interval(() => { syncConn(); if (++n > 20) { scope.clearInterval(iv); btn.disabled = false; btn.classList.remove('neko-pressing'); btn.textContent = '连接'; } }, 500) : null;
    });
    root.querySelector('[data-act="extra"]')?.addEventListener('click', () => document.querySelector('#customize_additional_parameters')?.click());
    root.querySelector('[data-act="autoconn"]')?.addEventListener('change', e => {
        const native = document.querySelector('#auto_connect') || document.querySelector('[id*="auto_connect"]');
        if (native && native.checked !== e.target.checked) native.click();
    });
    const doHot = async e => {
        if (globalThis.__ACM_HOT_BUSY__) return; // 连点 NEW+更新只跑一轮，只弹一份提示
        const btn = e.currentTarget; btn.disabled = true; const oldText = btn.textContent; btn.textContent = '拉新中…';
        const want = globalThis.__ACM_NEWVER__ || '';
        const num = v => Number((String(v || '').match(/neko\.(\d+)/) || [])[1] || 0);
        let shellErr = null;
        try {
            if (typeof globalThis.__ACM_HOT_UPDATE__ === 'function') {
                const r = await globalThis.__ACM_HOT_UPDATE__(); // 壳拉仓库原地重渲染，不刷新；提示由壳单发
                const now = (r && r.version) || globalThis.__ACM_LOADED_VERSION__ || '';
                if (!want || num(now) >= num(want)) return; // 已变身，新主体接管
                shellErr = new Error('壳只拉到 v' + (now || '?') + '，低于新版 v' + want);
            } else {
                shellErr = new Error('热更壳未加载');
            }
        } catch (err) { shellErr = err; }
        // 自救拉取：壳缺失/旧壳竞速拉到旧版时，主体自己拉仓库（只用 api/raw，不碰 jsdelivr 旧缓存）原地换版
        globalThis.__ACM_HOT_BUSY__ = true;
        try {
            const sources = [
                { name: 'api.github', base: 'https://api.github.com/repos/nekomuse97/neko-api-manager/contents/', headers: { Accept: 'application/vnd.github.raw+json' } },
                { name: 'raw', base: 'https://raw.githubusercontent.com/nekomuse97/neko-api-manager/main/', headers: {} },
            ];
            const got = await Promise.allSettled(sources.map(async src => {
                const bust = '?t=' + Date.now();
                const [a, c, m] = await Promise.all(['app.js', 'style.css', 'manifest.json'].map(f =>
                    fetch(src.base + f + bust, { cache: 'no-store', headers: src.headers })));
                if (!a.ok || !c.ok) throw new Error(src.name + ' HTTP ' + a.status + '/' + c.status);
                const app = await a.text(), css = await c.text();
                const version = m.ok ? ((await m.json()).version || '') : '';
                const appVer = (app.match(/ACM_VERSION\s*=\s*'([^']+)'/) || [])[1] || '';
                if (!appVer || (version && version !== appVer)) throw new Error(src.name + ' 版本不一致');
                return { app, css, version: appVer };
            }));
            const ok = got.filter(r => r.status === 'fulfilled').map(r => r.value)
                .sort((x, y) => num(y.version) - num(x.version));
            if (!ok.length) throw new Error(got.map(r => r.reason.message).join('；'));
            const best = ok[0];
            if (num(best.version) <= num(ACM_VERSION) && want && num(best.version) < num(want))
                throw new Error('仓库只拉到 v' + best.version + '，新版 v' + want + ' 还没同步到拉取源');
            const scriptSrc = [...document.scripts].map(s => s.src).find(u => /\/script\.js(\?|$)/.test(u));
            const stRoot = scriptSrc ? scriptSrc.replace(/script\.js(\?.*)?$/, '') : location.origin + '/';
            const code = best.app.replace(/(['"])(\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/)([^'"]+)\1/g,
                (mm, q, _d, rest) => q + new URL(rest, stRoot).href + q);
            const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
            let mod;
            try { mod = await import(blobUrl); } finally { URL.revokeObjectURL(blobUrl); }
            document.getElementById('acm-hot-style')?.remove();
            const st = document.createElement('style'); st.id = 'acm-hot-style'; st.textContent = best.css;
            document.head.appendChild(st);
            try { unmount(); } catch (err) { /* 旧主体拆卸异常不阻塞新版挂载 */ }
            await mod.mount();
            globalThis.__ACM_LOADED_VERSION__ = mod.ACM_VERSION || best.version;
            globalThis.__ACM_NEWVER__ = ''; globalThis.__ACM_NEWCHECKED__ = false;
            try { localStorage.setItem('acm-hot-cache-v1', JSON.stringify({ version: best.version, app: best.app, css: best.css, time: Date.now() })); } catch (err) {}
            acmToast.success('热更新完成 v' + ACM_VERSION + ' → v' + best.version + '，免刷新已生效', 'neko API');
        } catch (err) {
            acmToast.error('更新失败（' + (shellErr ? shellErr.message + '；自救：' : '') + err.message + '），旧版 v' + ACM_VERSION + ' 继续用，不刷新', 'neko API', { timeOut: 10000 });
            btn.disabled = false; btn.textContent = oldText;
        } finally { globalThis.__ACM_HOT_BUSY__ = false; }
    };
    root.querySelector('[data-act="hotupdate"]')?.addEventListener('click', doHot);
    root.querySelector('[data-act="newver"]')?.addEventListener('click', doHot);
    // NEW 只查一次并缓存：有新版常显、没有不显，收起展开不重查不闪；换版后按新版本号重查
    if (globalThis.__ACM_NEWCHECKED_FOR__ !== ACM_VERSION) {
        globalThis.__ACM_NEWCHECKED_FOR__ = ACM_VERSION;
        globalThis.__ACM_NEWCHECKED__ = true;
        fetch('https://raw.githubusercontent.com/nekomuse97/neko-api-manager/main/manifest.json?t=' + Date.now(), { cache: 'no-store' })
            .then(r => r.json()).then(m => {
                const num = v => Number((String(v || '').match(/neko\.(\d+)/) || [])[1] || 0);
                globalThis.__ACM_NEWVER__ = (m.version && num(m.version) > num(ACM_VERSION)) ? m.version : '';
                const nb = document.querySelector('#neko-api-root [data-act="newver"]');
                if (nb) { nb.style.display = globalThis.__ACM_NEWVER__ ? '' : 'none'; nb.textContent = 'NEW!' + (globalThis.__ACM_NEWVER__ ? ' ' + globalThis.__ACM_NEWVER__ : ''); }
            }).catch(() => { globalThis.__ACM_NEWVER__ = ''; });
    }
    root.querySelectorAll('[data-template]').forEach(el => el.onclick = () => { s.moduleOpen['tab:api']='new'; save(); render(); const n=document.querySelector('#neko-f-name'),u=document.querySelector('#neko-f-url'); if(n)n.value=el.dataset.tname; if(u)u.value=el.dataset.template; });
    root.querySelector('[data-act="create"]')?.addEventListener('click', async (e) => { const cBtn = e.currentTarget; if (cBtn.disabled) return; cBtn.disabled = true; try { await createOnce(); } finally { cBtn.disabled = false; } });
    async function createOnce() {
        const name = root.querySelector('#neko-f-name').value.trim();
        const url = root.querySelector('#neko-f-url').value.trim();
        if (!name || !url) { acmToast.warning('渠道名和 URL 都要填', 'neko API'); return; }
        const key = root.querySelector('#neko-f-key').value.trim();
        if (key && s.schemes.some(x => x.key === key || (x.extraKeys || []).includes(key))) {
            if (!confirm('这个 key 已存在于其他方案（重复key），仍要保存？')) return;
        }
        const disposable = root.querySelector('#neko-f-disposable')?.checked;
        const exp = new Date(); exp.setDate(exp.getDate() + 1); exp.setHours(12, 0, 0, 0);
        const sc = {
            id: uid(), name, url, key, extraKeys: [], expiresAt: disposable ? exp.getTime() : 0,
            model: root.querySelector('#neko-f-model').value.trim(),
            group: root.querySelector('#neko-f-group').value.trim(),
            fav: root.querySelector('#neko-f-fav').checked,
            preset: '', note: '', secretId: '', keyHash: key ? await hashValue(key) : '',
            lastUsedAt: 0, sources: ['新建'],
        };
        s.schemes.push(sc); selectedSchemeId = sc.id; save(); render();
        acmToast.success(`方案「${name}」已保存`, 'neko API');
    }
    // .22 删重复模板绑定：后一份覆盖先一份且不切「新建」页，点模板必报错不填表
    root.querySelector('[data-act="snap-save"]')?.addEventListener('click', () => {
        if (!Array.isArray(s.snapshots)) s.snapshots = [];
        const __assign = s.schemes.map(x => ({ id: x.id, name: x.name, group: x.group || '', fav: !!x.fav })); if (s.snapshots[0] && JSON.stringify(s.snapshots[0].assignments) === JSON.stringify(__assign)) { acmToast.info('分组没变，不重复存快照', 'neko API'); return; } s.snapshots.unshift({ at: Date.now(), assignments: s.schemes.map(x => ({ id: x.id, name: x.name, group: x.group || '', fav: !!x.fav })) });
        s.snapshots = s.snapshots.slice(0, 50); save(); render();
        acmToast.success('分组快照已存', 'neko API');
    });
    root.querySelectorAll('[data-snap]').forEach(b => b.onclick = () => {
        const sn = (s.snapshots || [])[+b.dataset.snap]; if (!sn) return;
        for (const a of sn.assignments) {
            const sc = s.schemes.find(x => x.id === a.id);
            if (sc) { sc.group = a.group; sc.fav = a.fav; }
        }
        save(); render(); acmToast.success('快照已恢复', 'neko API');
    });
    root.querySelectorAll('[data-model-pick]').forEach(sel => {
        const sc = s.schemes.find(x => x.id === sel.dataset.modelPick); if (!sc) return;
        const models = (sc.models && sc.models.length) ? sc.models : [...(document.querySelector('#model_custom_select')?.options || [])].map(o => o.value).filter(Boolean);
        if (models.length) sel.innerHTML = models.map(m => `<option${m === sc.model ? ' selected' : ''}>${esc(m)}</option>`).join('');
        sel.onmousedown = e => { if (models.length > 1 && openModelPanel(sel)) e.preventDefault(); };
        sel.onchange = () => { sc.model = sel.value; save(); };
    });
    root.querySelectorAll('.neko-card').forEach(card => {
        const sc = s.schemes.find(x => x.id === card.dataset.id);
        if (!sc) return;
        card.querySelectorAll('[data-act]').forEach(b => b.onclick = async () => {
            const act = b.dataset.act;
            if (act === 'apply') applyScheme(sc);
            else if (act === 'detect') {
                if (b.disabled) return; b.disabled = true;
                b.textContent = '检测中…';
                sc.health = await detectScheme(sc); save();
                if (S().activeSchemeId === sc.id) syncNativeModelList(sc);
                b.disabled = false; render(); flashModelFeedback(sc, sc.health);
            } else if (act === 'fav') { sc.fav = !sc.fav; save(); b.textContent = sc.fav ? '★ 已收藏' : '☆ 收藏'; b.setAttribute('aria-pressed', String(!!sc.fav)); } // 只星标原地变，不 render 不跳编辑/不关抽屉
            else if (act === 'fillkey') {
                if (card.querySelector('[data-fk]')) return; // 连点不叠表单
                card.insertAdjacentHTML('beforeend',`<div class="neko-form"><input class="input" data-fk ${keyInputAttrs()} placeholder="填新密钥"><button class="btn primary" data-fks>保存</button></div>`); const key = await new Promise(r=>card.querySelector('[data-fks]').onclick=()=>r(card.querySelector('[data-fk]').value));
                if (!key) return;
                if (s.schemes.some(x => x.id !== sc.id && (x.key === key || (x.extraKeys || []).includes(key)))
                    && !confirm('这个 key 已在其他方案里（重复key），仍要用？')) return;
                if (sc.key && sc.key !== key) sc.extraKeys = [...new Set([...(sc.extraKeys || []), sc.key])];
                sc.key = key.trim(); sc.keyHash = await hashValue(sc.key); sc.secretId = '';
                save(); render(); acmToast.success('新 key 已填，点应用生效', 'neko API');
            }
            else if (act === 'del') {
                if (confirm(`删除方案「${sc.name}」？旧数据备份还在，不删原生方案`)) {
                    s.schemes = s.schemes.filter(x => x.id !== sc.id); save(); render();
                }
            } else if (act === 'edit') {
                if (card.querySelector('.neko-edit-form')) return; // 连点不叠表单
                card.insertAdjacentHTML('beforeend', `<div class="neko-form neko-edit-form">
                    <input class="input" data-e="url" value="${esc(sc.url)}" placeholder="地址">
                    <input class="input" data-e="key" ${keyInputAttrs()} placeholder="密钥（留空不改）">
                    <input class="input" data-e="model" value="${esc(sc.model || '')}" placeholder="模型">
                    <div class="btn-row"><button class="btn primary" data-e="save">保存</button><button class="btn" data-e="cancel">取消</button></div></div>`);
                const form = card.querySelector('.neko-edit-form');
                form.querySelector('[data-e="cancel"]').onclick = () => form.remove();
                form.querySelector('[data-e="save"]').onclick = async (ev) => { if (ev.currentTarget.disabled) return; ev.currentTarget.disabled = true;
                    sc.url = form.querySelector('[data-e="url"]').value.trim();
                    const key = form.querySelector('[data-e="key"]').value.trim();
                    if (key) { sc.key = key; sc.keyHash = await hashValue(key); sc.secretId = ''; }
                    sc.model = form.querySelector('[data-e="model"]').value.trim(); save(); render();
                };
            }
        });
    });
}

// ---------- 夺舍一级页面 ----------
let mounted = false;
export async function mount() {
    if (mounted) return;
    mounted = true;
    if (scope) scope.dispose(); // 连更不叠代：旧 scope 先全摘再建新
    scope = createApiScope();
    // settings 没加载完就迁移会迁到空数据并毒化标记：等 APP_READY 再迁
    await new Promise(r => {
        if (extension_settings.connectionManager || extension_settings[OLD_MODULE]) return r();
        const t = setTimeout(r, 20000);
        eventSource.once(event_types.APP_READY, () => { clearTimeout(t); r(); });
    });
    await migrate();
    const tryMount = () => {
        const select = document.querySelector('#connection_profiles');
        if (!select) return false;
        if (document.querySelector('#neko-api-root')) return true;
        const row = select.closest('.flex-container') || select.parentElement;
        const root = document.createElement('div');
        root.id = 'neko-api-root';
        row.after(root);
        row.dataset.nekoHidden = '1'; row.dataset.nekoPrevDisplay = row.style.display || ''; row.style.display = 'none';
        render(); watchNativeModelList(); // render 内 hideNative 沿祖先链藏全部原生兄弟区
        bindOutsideClose(); // 面板挂载后兜底：点面板外直接关抽屉，弹窗拉伸点不到 × 也能关
        const drawer = root.closest('#rm_api_block');
        if (drawer && !nativeObserver && scope) {
            nativeObserver = scope.watch(drawer, { attributes: true, attributeFilter: ['style'], subtree: true },
                () => { if (!nativeMode) hideNative(document.querySelector('#neko-api-root')); });
        }
        return true;
    };
    if (!tryMount() && scope) {
        // 等挂载点出现：观察器+30 秒超时都进 scope，unmount/挂上即摘，不常驻
        const obs = scope.watch(document.body, { childList: true, subtree: true }, () => { if (tryMount()) scope.unwatch(obs); });
        scope.timeout(() => scope.unwatch(obs), 30000);
    }
    // 模型下拉夺舍：点开换分类面板，点面板不回主页（stopPropagation 在面板内）
    if (scope) scope.on(document, 'mousedown', modelMouseDown, true);
}
function modelMouseDown(e) {
    const sel = e.target.closest?.('#model_custom_select, select[id^="model_"]');
    if (sel && openModelPanel(sel)) e.preventDefault();
}
export function unmount() {
    flushSave();
    mounted = false;
    parkNative(); // 原生字段寄存，防随 root 删除，新版 mount 再领回
    // scope 一次全摘：3 观察器、pointerdown/mousedown/root 守卫监听、连接 interval、等挂载超时
    if (scope) { scope.dispose(); scope = null; }
    nativeObserver = null;
    nativeModelObserver = null;
    outsideCloseOff = null;
    document.querySelector('#neko-api-root')?.remove();
    document.querySelector('#neko-model-panel')?.remove();
    showNative(null);
}
