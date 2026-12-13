// ==UserScript==
// @name         颜色模式解耦器 · Color Mode Decoupler
// @namespace    https://github.com/Yui7886/color-mode-decoupler
// @version      1.0.0
// @description  劫持站点的 prefers-color-scheme 自动判断与媒体查询，由脚本独立控制「自动 / 浅色 / 深色」，让站点配色与系统、浏览器设置解耦
// @author       Yui
// @license      MIT
// @match        *://*/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

/*
 * ── 设计说明 ─────────────────────────────────────────────────────
 * 站点判断配色通常有两条路径，本脚本分别接管：
 *
 *  A. JS 路径：window.matchMedia('(prefers-color-scheme: dark)')
 *     → 在页面上下文注入钩子，返回伪造的 MediaQueryList：
 *       matches / onchange / addEventListener / addListener 全部按脚本指定的模式响应，
 *       切换模式时主动派发 change 事件，站点无需刷新即可重新渲染。
 *
 *  B. CSS 路径：@media (prefers-color-scheme: dark) { ... }
 *     → 浏览器媒体查询无法被 JS 直接改值，因此改写样式表本身：
 *       同源样式表直接改 CSSOM 里的 MediaList（条件替换为恒真/恒假）；
 *       跨域样式表用 GM_xmlhttpRequest 取回文本、重写后以 <style> 原位顶替；
 *       同时把 :root 的 color-scheme 强制为目标值，
 *       覆盖 light-dark() 以及滚动条、表单控件等 UA 配色。
 *
 * 状态：按站点持久化，未设置时回落到全局默认；切换即时生效。
 *
 * 已知边界：
 *  - Shadow DOM 内部的样式表不处理（自定义元素内部的媒体查询需单独适配）。
 *  - 站点若通过 Canvas 取色 / getComputedStyle 读取背景色来探测配色，无法拦截。
 *  - 站点本身没有深色主题时，强制深色只会翻转 color-scheme，不会凭空生成深色皮肤。
 * ────────────────────────────────────────────────────────────────
 */

(function () {
    'use strict';

    /* ============================================================
     * 0. 常量 / 工具
     * ============================================================ */

    var MODES = ['auto', 'light', 'dark'];
    var MODE_TEXT = { auto: '自动（跟随浏览器）', light: '浅色', dark: '深色' };
    var MODE_MARK = { auto: '自', light: '浅', dark: '深' };
    var MODE_EVENT = { auto: 'CMD_MODE_AUTO', light: 'CMD_MODE_LIGHT', dark: 'CMD_MODE_DARK' };

    var GLOBAL_KEY = 'cmd:global-mode';
    var SITE_PREFIX = 'cmd:site-mode:';
    var FAB_KEY = 'cmd:fab-visible';
    var DEBUG = false;

    // 把 prefers-color-scheme 条件替换成恒真 / 恒假的等价条件
    var TRUE_Q = '(min-width: 0px)';
    var FALSE_Q = '(min-width: 1px) and (max-width: 0px)';
    var SCHEME_TEST = /prefers-color-scheme/i;
    var SCHEME_RE = /\(\s*prefers-color-scheme\s*(?::\s*([a-z-]+)\s*)?\)/gi;

    var isTop = (function () {
        try { return window.top === window.self; } catch (e) { return false; }
    })();

    var host = location.hostname || 'local';
    var pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

    function log() {
        if (!DEBUG) return;
        var args = Array.prototype.slice.call(arguments);
        args.unshift('[颜色模式解耦器]');
        console.log.apply(console, args);
    }

    var store = {
        get: function (key, fallback) {
            try {
                return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback;
            } catch (e) { return fallback; }
        },
        set: function (key, value) {
            try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (e) { /* ignore */ }
        }
    };

    function normalizeMode(value) {
        return MODES.indexOf(value) >= 0 ? value : 'auto';
    }

    function loadMode() {
        var site = store.get(SITE_PREFIX + host, '');
        if (MODES.indexOf(site) >= 0) return site;
        return normalizeMode(store.get(GLOBAL_KEY, 'auto'));
    }

    var mode = loadMode();

    /* ============================================================
     * 1. 页面上下文：接管 window.matchMedia
     *    注意：pageBootstrap 会被 toString() 序列化后注入，
     *          函数体内不可引用本文件其它变量。
     * ============================================================ */

    function pageBootstrap(win, initialMode) {
        if (!win) return;
        if (win.__CMD_HOOKED__) {
            if (typeof win.__cmdSetMode === 'function') win.__cmdSetMode(initialMode);
            return;
        }

        var origMatchMedia = win.matchMedia;
        if (typeof origMatchMedia !== 'function') return;

        var doc = win.document;
        var TRUE_Q = '(min-width: 0px)';
        var FALSE_Q = '(min-width: 1px) and (max-width: 0px)';
        var SCHEME_TEST = /prefers-color-scheme/i;
        var SCHEME_RE = /\(\s*prefers-color-scheme\s*(?::\s*([a-z-]+)\s*)?\)/gi;
        var mode = (initialMode === 'light' || initialMode === 'dark') ? initialMode : 'auto';
        var lists = [];

        // 把查询里的配色条件换成恒真/恒假条件，其余条件（宽度、方向等）原样交给浏览器
        function mapQuery(query) {
            if (mode === 'auto') return String(query);
            var wantDark = mode === 'dark';
            return String(query).replace(SCHEME_RE, function (m, value) {
                if (!value) return TRUE_Q;                       // 布尔上下文 (prefers-color-scheme)
                var v = String(value).toLowerCase();
                if (v === 'no-preference') return FALSE_Q;
                return ((v === 'dark') === wantDark) ? TRUE_Q : FALSE_Q;
            });
        }

        function emit(list) {
            var evt;
            try {
                evt = new win.MediaQueryListEvent('change', { media: list.media, matches: list.matches });
            } catch (e1) {
                try {
                    evt = doc.createEvent('Event');
                    evt.initEvent('change', false, false);
                    evt.media = list.media;
                    evt.matches = list.matches;
                } catch (e2) { return; }
            }
            var handler = list.onchange;
            if (typeof handler === 'function') {
                try { handler.call(list, evt); } catch (e3) { if (win.console) win.console.error(e3); }
            }
            var fns = list.__fns.slice();
            for (var i = 0; i < fns.length; i++) {
                try {
                    if (typeof fns[i] === 'function') fns[i].call(list, evt);
                    else if (fns[i] && typeof fns[i].handleEvent === 'function') fns[i].handleEvent(evt);
                } catch (e4) { if (win.console) win.console.error(e4); }
            }
        }

        function FakeMQL(query) {
            this.media = String(query);
            this.matches = false;
            this.onchange = null;
            this.__fns = [];
            this.__real = null;
            this.__relay = null;
            this.__bind(true);
        }

        FakeMQL.prototype.__bind = function (silent) {
            this.__unbind();
            var mapped;
            try { mapped = mapQuery(this.media); } catch (e) { mapped = this.media; }
            this.__real = origMatchMedia.call(win, mapped);
            var self = this;
            this.__relay = function () { self.__sync(false); };
            try {
                if (this.__real.addEventListener) this.__real.addEventListener('change', this.__relay);
                else if (this.__real.addListener) this.__real.addListener(this.__relay);
            } catch (e) { /* ignore */ }
            this.__sync(!!silent);
        };

        FakeMQL.prototype.__unbind = function () {
            if (!this.__real) return;
            try {
                if (this.__real.removeEventListener) this.__real.removeEventListener('change', this.__relay);
                else if (this.__real.removeListener) this.__real.removeListener(this.__relay);
            } catch (e) { /* ignore */ }
            this.__real = null;
            this.__relay = null;
        };

        FakeMQL.prototype.__sync = function (silent) {
            var next = !!(this.__real && this.__real.matches);
            if (next === this.matches) return;
            this.matches = next;
            if (!silent) emit(this);
        };

        FakeMQL.prototype.addEventListener = function (type, fn) {
            if (type === 'change' && fn && this.__fns.indexOf(fn) < 0) this.__fns.push(fn);
        };
        FakeMQL.prototype.removeEventListener = function (type, fn) {
            var i = this.__fns.indexOf(fn);
            if (type === 'change' && i >= 0) this.__fns.splice(i, 1);
        };
        FakeMQL.prototype.addListener = function (fn) { this.addEventListener('change', fn); };
        FakeMQL.prototype.removeListener = function (fn) { this.removeEventListener('change', fn); };
        FakeMQL.prototype.dispatchEvent = function () { return true; };

        function prune() {
            if (lists.length < 300) return;
            lists = lists.filter(function (m) {
                return m.__fns.length > 0 || typeof m.onchange === 'function';
            });
        }

        function setMode(next) {
            if (next !== 'auto' && next !== 'light' && next !== 'dark') return;
            if (next === mode) return;
            mode = next;
            for (var i = 0; i < lists.length; i++) {
                try { lists[i].__bind(false); } catch (e) { /* ignore */ }
            }
            prune();
        }

        function fakeMatchMedia(query) {
            query = (query == null) ? '' : String(query);
            if (SCHEME_TEST.test(query)) {
                var mql = new FakeMQL(query);
                lists.push(mql);
                return mql;
            }
            return origMatchMedia.call(win, query);
        }

        try {
            Object.defineProperty(win, 'matchMedia', {
                value: fakeMatchMedia,
                writable: true,
                configurable: true,
                enumerable: true
            });
        } catch (e) {
            try { win.matchMedia = fakeMatchMedia; } catch (e2) { return; }
        }

        win.__CMD_HOOKED__ = true;
        try { win.__cmdSetMode = setMode; } catch (e3) { /* ignore */ }

        win.addEventListener('CMD_MODE_AUTO', function () { setMode('auto'); });
        win.addEventListener('CMD_MODE_LIGHT', function () { setMode('light'); });
        win.addEventListener('CMD_MODE_DARK', function () { setMode('dark'); });
    }

    function injectPageHook(initialMode) {
        var src = '(' + pageBootstrap.toString() + ')(window, ' + JSON.stringify(initialMode) + ');';
        var parent = document.head || document.documentElement;
        if (parent) {
            try {
                var script = document.createElement('script');
                script.textContent = src;
                parent.appendChild(script);
                script.remove();
            } catch (e) {
                log('注入页面脚本失败', e);
            }
        }

        var hooked = false;
        try { hooked = !!pageWin.__CMD_HOOKED__; } catch (e) { hooked = false; }

        if (!hooked) {
            // 被 CSP 拦下时，直接在页面 window 上挂载
            try { pageBootstrap(pageWin, initialMode); } catch (e2) { log('直挂 matchMedia 钩子失败', e2); }
        }
    }

    function pushModeToPage(next) {
        try {
            if (pageWin && typeof pageWin.__cmdSetMode === 'function') pageWin.__cmdSetMode(next);
        } catch (e) { /* ignore */ }
        try {
            window.dispatchEvent(new Event(MODE_EVENT[next]));
        } catch (e2) { /* ignore */ }
    }

    /* ============================================================
     * 2. CSS 层：改写 prefers-color-scheme 媒体查询 + 强制 color-scheme
     * ============================================================ */

    function mapCondition(text, targetMode) {
        if (targetMode !== 'light' && targetMode !== 'dark') return text;
        var wantDark = targetMode === 'dark';
        return String(text).replace(SCHEME_RE, function (m, value) {
            if (!value) return TRUE_Q;
            var v = String(value).toLowerCase();
            if (v === 'no-preference') return FALSE_Q;
            return ((v === 'dark') === wantDark) ? TRUE_Q : FALSE_Q;
        });
    }

    // 原始条件登记表：样式表标识 -> (规则路径 -> { orig, last })
    // 不能把原值挂在 CSSRule / MediaList 上：Chrome 的 CSSOM 包装对象会被重建，
    // expando 在两次应用之间会丢失，导致「深色 -> 浅色 -> 深色」时无法还原。
    var mediaRegistry = new Map();

    function rewriteMediaList(mediaList, targetMode, key, path) {
        if (!mediaList) return;
        var text = mediaList.mediaText;
        if (!text) return;

        var map = mediaRegistry.get(key);
        if (!map) { map = new Map(); mediaRegistry.set(key, map); }

        var rec = map.get(path);
        if (!rec) {
            if (!SCHEME_TEST.test(text)) return; // 与配色无关，不登记
            rec = { orig: text, last: text };
            map.set(path, rec);
        } else if (text !== rec.last && text !== rec.orig) {
            rec.orig = text; // 站点改写了这条规则，重新取样
        }

        var next = mapCondition(rec.orig, targetMode);
        if (text !== next) {
            try { mediaList.mediaText = next; } catch (e) { return; }
        }
        rec.last = mediaList.mediaText;
    }

    function walkRules(rules, targetMode, key, prefix) {
        for (var i = 0; i < rules.length; i++) {
            var rule = rules[i];
            var path = prefix + i;
            try { if (rule.media) rewriteMediaList(rule.media, targetMode, key, path); } catch (e) { /* ignore */ }

            var inner = null;
            try { inner = rule.cssRules || null; } catch (e2) { inner = null; }
            if (inner && inner.length) { walkRules(inner, targetMode, key, path + '.'); continue; }

            var sub = null;
            try { sub = (rule.styleSheet && rule.styleSheet.cssRules) || null; } catch (e3) { sub = null; }
            if (sub && sub.length) {
                var subSheet = rule.styleSheet;
                var subKey = subSheet.ownerNode || subSheet.href || ('import:' + path);
                walkRules(sub, targetMode, subKey, '');
            }
        }
    }

    /* ---- 跨域样式表：取回文本后重写，原位顶替 ---- */

    var crossLinks = [];

    function findCrossEntry(link) {
        for (var i = 0; i < crossLinks.length; i++) {
            if (crossLinks[i].link === link) return crossLinks[i];
        }
        return null;
    }

    function absolutizeCss(text, baseUrl) {
        var out = text.replace(/url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi, function (m, q, raw) {
            var u = String(raw).trim();
            if (!u || /^(data:|blob:|https?:|#|about:)/i.test(u)) return m;
            try { return 'url("' + new URL(u, baseUrl).href.replace(/"/g, '%22') + '")'; } catch (e) { return m; }
        });
        out = out.replace(/@import\s+(['"])([^'"]+)\1/gi, function (m, q, raw) {
            var u = String(raw).trim();
            if (/^(data:|https?:)/i.test(u)) return m;
            try { return '@import "' + new URL(u, baseUrl).href + '"'; } catch (e) { return m; }
        });
        return out;
    }

    function syncCrossEntry(entry, targetMode) {
        if (entry.state !== 'ready') return;
        var link = entry.link;

        if (targetMode === 'auto') {
            if (entry.style) { entry.style.remove(); entry.style = null; }
            try { link.disabled = false; } catch (e) { /* ignore */ }
            return;
        }

        var next = mapCondition(entry.source, targetMode);
        if (!entry.style) {
            var style = document.createElement('style');
            style.setAttribute('data-cmd-source', link.href);
            entry.style = style;
            next = mapCondition(entry.source, targetMode);
            style.textContent = next;
            try {
                link.insertAdjacentElement('afterend', style);
                link.disabled = true;
            } catch (e2) {
                entry.style = null;
                return;
            }
            return;
        }
        if (entry.style.textContent !== next) entry.style.textContent = next;
    }

    function fetchCross(entry) {
        var href = entry.link.href;
        if (!href || !/^https?:/i.test(href)) { entry.state = 'failed'; return; }
        if (typeof GM_xmlhttpRequest !== 'function') { entry.state = 'failed'; return; }

        entry.state = 'loading';
        GM_xmlhttpRequest({
            method: 'GET',
            url: href,
            timeout: 15000,
            onload: function (res) {
                var body = res && res.responseText;
                if (!body || res.status < 200 || res.status >= 300) { entry.state = 'failed'; return; }
                if (!SCHEME_TEST.test(body)) { entry.state = 'plain'; return; } // 没有配色规则，别动它
                entry.source = absolutizeCss(body, href);
                entry.state = 'ready';
                syncCrossEntry(entry, entry.wanted);
                log('跨域样式表已接管', href);
            },
            onerror: function () { entry.state = 'failed'; },
            ontimeout: function () { entry.state = 'failed'; }
        });
    }

    function handleCrossLink(link, targetMode) {
        var entry = findCrossEntry(link);
        if (!entry) {
            if (targetMode === 'auto') return;
            entry = { link: link, style: null, source: '', state: 'idle', wanted: targetMode };
            crossLinks.push(entry);
            fetchCross(entry);
            return;
        }
        entry.wanted = targetMode;
        syncCrossEntry(entry, targetMode);
    }

    var BASE_CSS =
        ':root[data-cmd-mode="light"]{color-scheme:light !important}' +
        ':root[data-cmd-mode="dark"]{color-scheme:dark !important}';

    var baseStyle = null;

    function ensureBaseStyle() {
        if (baseStyle && baseStyle.isConnected) return;
        var parent = document.head || document.documentElement;
        if (!parent) return;
        baseStyle = document.createElement('style');
        baseStyle.id = 'cmd-base-style';
        baseStyle.textContent = BASE_CSS;
        parent.appendChild(baseStyle);
    }

    function applyColorScheme(targetMode) {
        var root = document.documentElement;
        if (!root) return;
        if (targetMode === 'auto') {
            root.removeAttribute('data-cmd-mode');
            try { root.style.removeProperty('color-scheme'); } catch (e) { /* ignore */ }
        } else {
            root.setAttribute('data-cmd-mode', targetMode);
            try { root.style.setProperty('color-scheme', targetMode, 'important'); } catch (e2) { /* ignore */ }
        }
    }

    function applyCss(targetMode) {
        var sheets = [];
        try {
            var list = document.styleSheets;
            for (var i = 0; i < list.length; i++) sheets.push(list[i]);
        } catch (e) { /* ignore */ }
        try {
            var adopted = document.adoptedStyleSheets || [];
            for (var j = 0; j < adopted.length; j++) sheets.push(adopted[j]);
        } catch (e2) { /* ignore */ }

        for (var k = 0; k < sheets.length; k++) {
            var sheet = sheets[k];
            if (!sheet) continue;

            var rules = null;
            try { rules = sheet.cssRules; } catch (e3) { rules = null; }

            if (rules) {
                var key = sheet.ownerNode || sheet.href || sheet;
                try { rewriteMediaList(sheet.media, targetMode, key, '@media'); } catch (e4) { /* ignore */ }
                try { walkRules(rules, targetMode, key, ''); } catch (e5) { /* ignore */ }
                continue;
            }

            // 跨域样式表读不到 cssRules，走原文重写
            var owner = sheet.ownerNode;
            if (owner && owner.tagName === 'LINK') handleCrossLink(owner, targetMode);
        }
    }

    function applyAll(targetMode) {
        ensureBaseStyle();
        applyColorScheme(targetMode);
        applyCss(targetMode);
    }

    /* ============================================================
     * 3. 状态切换
     * ============================================================ */

    function setMode(next, options) {
        if (MODES.indexOf(next) < 0) return;
        var opts = options || {};
        var persist = opts.persist !== false;
        var scope = opts.scope || 'site';

        mode = next;
        if (persist) {
            store.set(scope === 'global' ? GLOBAL_KEY : SITE_PREFIX + host, next);
        }

        pushModeToPage(next);
        applyAll(next);
        refreshFab();
        log('模式切换为', next, '（' + scope + '）');
    }

    function cycleMode() {
        var idx = MODES.indexOf(mode);
        setMode(MODES[(idx + 1) % MODES.length]);
    }

    /* ============================================================
     * 4. UI：悬浮按钮 / 快捷键 / 菜单
     * ============================================================ */

    var fab = null;
    var fabVisible = store.get(FAB_KEY, true);
    var toastEl = null;
    var toastTimer = 0;
    var menuRegistered = false;
    var hotkeyBound = false;

    function toast(text) {
        if (!isTop) return;
        var parent = document.body || document.documentElement;
        if (!parent) return;
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.id = 'cmd-toast';
            var s = toastEl.style;
            s.position = 'fixed';
            s.right = '66px';
            s.bottom = '24px';
            s.zIndex = '2147483647';
            s.padding = '8px 14px';
            s.borderRadius = '10px';
            s.font = '13px/1.4 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
            s.background = 'rgba(24,24,26,.92)';
            s.color = '#fff';
            s.boxShadow = '0 4px 16px rgba(0,0,0,.3)';
            s.pointerEvents = 'none';
            s.opacity = '0';
            s.transition = 'opacity .18s ease';
            s.maxWidth = '260px';
        }
        if (!toastEl.isConnected) parent.appendChild(toastEl);
        toastEl.textContent = text;
        requestAnimationFrame(function () { if (toastEl) toastEl.style.opacity = '1'; });
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { if (toastEl) toastEl.style.opacity = '0'; }, 1300);
    }

    function refreshFab() {
        if (!fab) return;
        fab.textContent = MODE_MARK[mode];
        fab.title = '颜色模式：' + MODE_TEXT[mode] + '\n点击切换，Alt+Shift+D';
    }

    function buildFab() {
        if (!isTop || !document.body) return;
        if (fab && fab.isConnected) { refreshFab(); return; }

        fab = document.createElement('button');
        fab.id = 'cmd-fab';
        fab.type = 'button';
        fab.setAttribute('aria-label', '颜色模式解耦器');

        var s = fab.style;
        s.position = 'fixed';
        s.right = '16px';
        s.bottom = '16px';
        s.zIndex = '2147483647';
        s.width = '40px';
        s.height = '40px';
        s.padding = '0';
        s.margin = '0';
        s.border = '1px solid rgba(127,127,127,.45)';
        s.borderRadius = '50%';
        s.background = 'rgba(30,30,32,.82)';
        s.color = '#fff';
        s.font = '600 14px/1 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
        s.display = 'flex';
        s.alignItems = 'center';
        s.justifyContent = 'center';
        s.cursor = 'pointer';
        s.opacity = '.55';
        s.transition = 'opacity .16s ease, transform .16s ease';
        s.boxShadow = '0 2px 10px rgba(0,0,0,.28)';
        s.userSelect = 'none';

        fab.addEventListener('mouseenter', function () {
            fab.style.opacity = '1';
            fab.style.transform = 'scale(1.06)';
        });
        fab.addEventListener('mouseleave', function () {
            fab.style.opacity = '.55';
            fab.style.transform = 'scale(1)';
        });
        fab.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            cycleMode();
            toast('颜色模式：' + MODE_TEXT[mode]);
        });

        document.body.appendChild(fab);
        refreshFab();
    }

    function setFabVisible(visible) {
        fabVisible = !!visible;
        store.set(FAB_KEY, fabVisible);
        if (fabVisible) {
            buildFab();
        } else if (fab) {
            fab.remove();
            fab = null;
        }
    }

    function registerMenu() {
        if (menuRegistered || typeof GM_registerMenuCommand !== 'function') return;
        menuRegistered = true;

        GM_registerMenuCommand('自动（跟随浏览器）', function () {
            setMode('auto');
            toast('颜色模式：自动');
        });
        GM_registerMenuCommand('强制浅色', function () {
            setMode('light');
            toast('颜色模式：浅色');
        });
        GM_registerMenuCommand('强制深色', function () {
            setMode('dark');
            toast('颜色模式：深色');
        });
        GM_registerMenuCommand('把当前模式设为全局默认', function () {
            store.set(GLOBAL_KEY, mode);
            toast('全局默认已设为：' + MODE_TEXT[mode]);
        });
        GM_registerMenuCommand('清除当前站点设置', function () {
            store.set(SITE_PREFIX + host, '');
            var fallback = normalizeMode(store.get(GLOBAL_KEY, 'auto'));
            setMode(fallback, { persist: false });
            toast('已恢复全局默认：' + MODE_TEXT[fallback]);
        });
        GM_registerMenuCommand('显示 / 隐藏悬浮按钮', function () {
            setFabVisible(!fabVisible);
            toast(fabVisible ? '已显示悬浮按钮' : '已隐藏悬浮按钮');
        });
    }

    function bindHotkey() {
        if (hotkeyBound) return;
        hotkeyBound = true;

        window.addEventListener('keydown', function (e) {
            if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
            if (e.code !== 'KeyD' && e.key !== 'D' && e.key !== 'd') return;

            var t = e.target;
            if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;

            e.preventDefault();
            e.stopPropagation();
            cycleMode();
            toast('颜色模式：' + MODE_TEXT[mode]);
        }, true);
    }

    function buildUi() {
        if (!isTop) return;
        if (fabVisible) buildFab();
        registerMenu();
        bindHotkey();
    }

    /* ============================================================
     * 5. 动态样式监听
     * ============================================================ */

    var applyTimer = 0;

    function scheduleApply() {
        if (applyTimer) return;
        applyTimer = setTimeout(function () {
            applyTimer = 0;
            applyAll(mode);
        }, 60);
    }

    function watch() {
        if (typeof MutationObserver === 'function' && document.documentElement) {
            var mo = new MutationObserver(function (records) {
                for (var i = 0; i < records.length; i++) {
                    var added = records[i].addedNodes;
                    for (var j = 0; j < added.length; j++) {
                        var node = added[j];
                        if (node.nodeType !== 1) continue;
                        var tag = node.tagName;
                        if (tag === 'STYLE' || tag === 'LINK' ||
                            (node.querySelector && node.querySelector('style,link[rel~="stylesheet"]'))) {
                            scheduleApply();
                            return;
                        }
                    }
                }
            });
            mo.observe(document.documentElement, { childList: true, subtree: true });
        }

        // 样式表异步加载完成
        document.addEventListener('load', function (e) {
            var t = e.target;
            if (t && t.tagName === 'LINK') scheduleApply();
        }, true);

        document.addEventListener('DOMContentLoaded', function () { applyAll(mode); }, { once: true });
        window.addEventListener('load', function () { applyAll(mode); }, { once: true });

        [300, 1000, 2500].forEach(function (wait) {
            setTimeout(function () { applyAll(mode); }, wait);
        });
    }

    /* ============================================================
     * 6. 启动
     * ============================================================ */

    function boot() {
        injectPageHook(mode);

        var started = false;
        function start() {
            if (started) return;
            started = true;
            applyAll(mode);
            watch();

            if (!isTop) return;
            if (document.body) {
                buildUi();
            } else if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', buildUi, { once: true });
            } else {
                buildUi();
            }
        }

        if (document.documentElement) {
            start();
        } else {
            var onState = function () {
                if (document.documentElement) {
                    document.removeEventListener('readystatechange', onState);
                    start();
                }
            };
            document.addEventListener('readystatechange', onState);
        }

        log('已启动，当前模式：' + mode);
    }

    boot();
})();