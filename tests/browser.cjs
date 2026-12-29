// Optional real Chromium fixture, driven through native CDP; no npm packages.
// Run: CHROME_BIN=/path/to/chrome node tests/browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { instrumented, source, presets } = require('./harness.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(callback, description, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await callback()) return;
        await delay(50);
    }
    throw new Error(`Timed out: ${description}`);
}
async function connect(url) {
    const socket = new WebSocket(url);
    await once(socket, 'open');
    let id = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
        const result = JSON.parse(event.data);
        if (!pending.has(result.id)) return;
        const { resolve, reject, timer } = pending.get(result.id);
        pending.delete(result.id); clearTimeout(timer);
        if (result.error) reject(new Error(JSON.stringify(result.error)));
        else resolve(result.result);
    });
    return {
        send(method, params = {}, sessionId) {
            return new Promise((resolve, reject) => {
                const requestId = ++id;
                const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
                pending.set(requestId, { resolve, reject, timer });
                socket.send(JSON.stringify({ id: requestId, method, params, ...(sessionId ? { sessionId } : {}) }));
            });
        },
        close() { socket.close(); },
    };
}

let failureFetches = 0;
const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.endsWith('/data/subcategories.json')) {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(require('../data/subcategories.json'))); return;
    }
    if (url.pathname.startsWith('/catalog/') && url.pathname.endsWith('/data/background_presets.json')) {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(require('../data/background_presets.json'))); return;
    }
    if (url.pathname.startsWith('/catalog/') && url.pathname.includes('/assets/thumbnails/')) {
        response.setHeader('Content-Type', 'image/webp');
        response.end(fs.readFileSync(path.join(__dirname, '../assets/thumbnails', path.basename(url.pathname)))); return;
    }
    if (url.pathname.endsWith('/javascript/krea2_backgrounds.js')) {
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8'); response.end(instrumented); return;
    }
    if (url.pathname.endsWith('/data/background_presets.json')) {
        if (url.pathname.startsWith('/failure/') && ++failureFetches <= 2) {
            response.statusCode = 503; response.end('fixture failure'); return;
        }
        response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ presets })); return;
    }
    if (url.pathname.endsWith('/style.css')) {
        response.setHeader('Content-Type', 'text/css'); response.end(fs.readFileSync(path.join(__dirname, '../style.css'))); return;
    }
    if (url.pathname.includes('/assets/')) {
        response.setHeader('Content-Type', 'image/png');
        response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/RcAAAAASUVORK5CYII=', 'base64')); return;
    }
    const preset = url.searchParams.get('preset') || 'xl';
    const base = url.pathname.replace(/\/$/, '');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><html><head><link rel="stylesheet" href="${base}/extension/style.css"></head><body>
    <div id="tabs"><div class="tab-nav"><button id="bg-tab" role="tab" class="selected" aria-selected="true" aria-controls="tab_background_prompter">Background Prompter</button></div>
    <div id="tab_background_prompter" aria-labelledby="bg-tab"><div id="k2bg-app"></div></div></div>
    <div id="forge_ui_preset"><input value="${preset}"></div>
    <div id="setting_sd_model_checkpoint"><input value="${preset === 'xl' ? 'sdxl' : 'flux'}"></div>
    <div id="txt2img_prompt_container"><div id="txt2img_prompt"><textarea></textarea></div></div>
    <div id="img2img_prompt_container"><div id="img2img_prompt"><textarea></textarea></div></div>
    <script>
    ${url.searchParams.get('mode') === 'storage' ? 'delete window.BroadcastChannel;' : ''}
    window.opts = { localization: '${url.searchParams.get('lang') === 'ja' ? 'ja' : 'None'}' };
    window.fixtureRoot = document;
    ${url.searchParams.get('root') === 'shadow' ? `const host = document.createElement('div'); document.body.prepend(host); fixtureRoot = host.attachShadow({mode:'open'}); [...document.body.children].filter(node => node !== host && node.tagName !== 'SCRIPT').forEach(node => fixtureRoot.appendChild(node));` : ''}
    window.gradioApp = () => fixtureRoot;
    window.submit = (...args) => args;
    window.fixtureErrors = []; window.fixtureUpdates = 0;
    window.fixtureMessages = 0; window.fixtureRegistrations = {};
    // Delay native cross-tab notifications while leaving localStorage writes real.
    window.fixtureHold = false; window.fixturePending = [];
    window.fixtureFlush = () => {
        fixtureHold = false;
        const pending = fixturePending.splice(0).reverse();
        pending.forEach(deliver => { deliver(); deliver(); });
    };
    addEventListener('storage', event => {
        if (!fixtureHold) return;
        event.stopImmediatePropagation();
        const copy = { key:event.key, oldValue:event.oldValue, newValue:event.newValue, url:event.url, storageArea:localStorage };
        fixturePending.push(() => dispatchEvent(new StorageEvent('storage', copy)));
    }, true);
    addEventListener('error', event => fixtureErrors.push(event.message));
    addEventListener('unhandledrejection', event => fixtureErrors.push(String(event.reason)));
    const originalAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (this.id === 'k2bg-app') fixtureRegistrations[type] = (fixtureRegistrations[type] || 0) + 1;
        return originalAdd.call(this, type, listener, options);
    };
    if (window.BroadcastChannel) {
        const originalListen = BroadcastChannel.prototype.addEventListener;
        BroadcastChannel.prototype.addEventListener = function(type, listener, options) {
            return originalListen.call(this, type, type === 'message' ? event => {
                if (fixtureHold) fixturePending.push(() => listener.call(this, event));
                else listener.call(this, event);
            } : listener, options);
        };
        const originalPost = BroadcastChannel.prototype.postMessage;
        BroadcastChannel.prototype.postMessage = function(message) { fixtureMessages++; originalPost.call(this, message); };
    } else {
        const originalSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) { if (key.startsWith('k2bg_event_v2:')) fixtureMessages++; originalSet.call(this, key, value); };
    }
    const updates = [];
    window.onUiLoaded = callback => addEventListener('DOMContentLoaded', callback, { once: true });
    window.onAfterUiUpdate = callback => updates.push(callback);
    window.fixtureUpdate = () => { fixtureUpdates++; updates.forEach(callback => callback()); };
    new MutationObserver(fixtureUpdate).observe(fixtureRoot === document ? document.body : fixtureRoot, { childList: true, subtree: true });
    </script><script src="${base}/extension/javascript/krea2_backgrounds.js"></script></body></html>`);
});

async function main() {
    const executable = process.env.CHROME_BIN;
    if (!executable || !fs.existsSync(executable)) throw new Error('Set CHROME_BIN to an installed Chrome/Chromium executable.');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'background-prompter-browser-'));
    let browser; let cdp;
    try {
        server.listen(0, '127.0.0.1'); await once(server, 'listening');
        const origin = `http://127.0.0.1:${server.address().port}`;
        browser = spawn(executable, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        console.log(`Fixture server ${origin}; isolated Chromium PID ${browser.pid}`);
        let stderr = ''; browser.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
        const portFile = path.join(profile, 'DevToolsActivePort');
        await until(() => {
            if (browser.exitCode !== null) throw new Error(`Chromium exited: ${stderr}`);
            return fs.existsSync(portFile);
        }, 'Chromium debugging port');
        const [port, endpoint] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        cdp = await connect(`ws://127.0.0.1:${port}${endpoint}`);
        async function attach(targetId) {
            const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
            const tab = {
                targetId,
                viewport(width, height) {
                    return cdp.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:1, mobile:false}, sessionId);
                },
                async eval(expression) {
                    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
                    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
                    return result.result.value;
                },
                async expect(expression, description = expression) { await until(() => tab.eval(`Boolean(${expression})`), description); },
                async ready() { await tab.expect('globalThis.__test?.state.ready', 'extension initialized'); },
                async click(selector) { await tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`); },
                async reload() { await cdp.send('Page.reload', {}, sessionId); await delay(100); await tab.ready(); },
                async close() { await cdp.send('Target.closeTarget', { targetId }); },
            };
            return tab;
        }
        async function create(url, browserContextId) {
            const { targetId } = await cdp.send('Target.createTarget', { url, browserContextId });
            return attach(targetId);
        }
        for (const mode of ['channel', 'storage']) {
            const { browserContextId } = await cdp.send('Target.createBrowserContext');
            const a = await create(`${origin}/neo/?mode=${mode}&preset=xl`, browserContextId);
            const b = await create(`${origin}/neo/?mode=${mode}&preset=flux`, browserContextId);
            const otherBase = await create(`${origin}/reforge/?mode=${mode}&preset=flux`, browserContextId);
            await Promise.all([a.ready(), b.ready(), otherBase.ready()]);
            assert.equal(await a.eval('__test.state.enabled'), false);
            await a.click('[data-k2bg-action="standalone"]');
            let pickerTarget;
            await until(async () => {
                const { targetInfos } = await cdp.send('Target.getTargets');
                pickerTarget = targetInfos.find(info => info.browserContextId === browserContextId && info.url.includes('#background-prompter?'));
                return Boolean(pickerTarget);
            }, 'native new picker tab');
            const p = await attach(pickerTarget.targetId); await p.ready();
            await p.expect('__test.connectionStatus === "connected"');
            // Real tab storage, but delay and duplicate notifications in both directions.
            const edit = (tab, value) => tab.eval(`{ const editor = document.querySelector('[data-k2bg-editor]');
                editor.value = ${JSON.stringify(value)}; editor.dispatchEvent(new Event('input', { bubbles:true })); }`);
            await a.click('#k2bg-txt2img-bar [data-k2bg-action="enabled"]');
            await p.expect('__test.state.enabled');
            await a.eval('fixtureHold = true'); await p.eval('fixtureHold = true');
            await a.click('[data-k2bg-action="style-boost"][data-value="anime"]');
            const baseline = await a.eval('__test.state.generated');
            await p.eval('document.querySelector("[data-k2bg-editor]").focus()');
            await edit(p, 'picker earlier');
            assert.equal(await p.eval('document.activeElement.value'), 'picker earlier');
            assert.equal(await p.eval('__test.state.styleBoost'), 'anime');
            await edit(a, '本体で最後に編集');
            for (const tab of [a, p]) {
                await tab.expect('fixturePending.length > 0');
                await tab.eval('fixtureFlush()');
                assert.equal(await tab.eval('document.querySelector("[data-k2bg-editor]").value'), '本体で最後に編集');
                assert.equal(await tab.eval('__test.state.generated'), baseline);
                assert.equal(await tab.eval('__test.state.styleBoost'), 'anime');
            }
            assert.equal(await a.eval("submit(null, '')[1]"), '本体で最後に編集');
            await a.eval('fixtureHold = true');
            await edit(p, '次の編集');
            assert.equal(await a.eval("submit(null, '')[1]"), '次の編集');
            await a.eval('fixtureFlush()');
            await a.click('#k2bg-txt2img-bar [data-k2bg-action="enabled"]');
            await p.expect('!__test.state.enabled');
            await b.eval('__test.updateDraft("B independent draft", null)');
            await p.eval('{ const e = document.querySelector("[data-k2bg-editor]"); e.value="forest"; e.dispatchEvent(new Event("input", { bubbles:true })); }');
            await a.expect('__test.state.draft === "forest"');
            await cdp.send('Target.activateTarget', { targetId: b.targetId });
            for (const target of ['txt2img', 'img2img']) {
                await a.eval(`{ const e = document.querySelector('#${target}_prompt textarea'); e.value = 'red hair'; e.setSelectionRange(0, 0); }`);
                await p.click(`[data-k2bg-action="insert"][data-target="${target}"]`);
                await a.expect(`document.querySelector('#${target}_prompt textarea').value === 'forest, red hair'`);
                assert.equal(await b.eval(`document.querySelector('#${target}_prompt textarea').value`), '');
                await p.expect('__test.pendingInsertRequestId === ""');
            }
            await p.eval('document.querySelector("[data-k2bg-editor]").focus(); document.querySelector("[data-k2bg-editor]").setSelectionRange(1, 4)');
            await b.click('[data-k2bg-action="favorite"][data-name="Forest"]');
            await p.expect('__test.state.favorites.has("Forest")');
            assert.deepEqual(await p.eval('({ focus: document.activeElement.matches("[data-k2bg-editor]"), start:document.activeElement.selectionStart, end:document.activeElement.selectionEnd, draft:__test.state.draft })'), { focus: true, start: 1, end: 4, draft: 'forest' });
            assert.equal(await b.eval('__test.state.draft'), 'B independent draft');
            assert.equal(await otherBase.eval('__test.state.favorites.size'), 0);
            const before = await a.eval('fixtureMessages');
            for (const preset of ['xl', 'flux', 'xl', 'flux', 'xl', 'flux']) await b.eval(`document.querySelector('#forge_ui_preset input').value = ${JSON.stringify(preset)}; fixtureUpdate()`);
            await delay(200);
            assert.equal(await a.eval('fixtureMessages'), before, 'incoming metadata must not cause rebroadcast');
            assert.equal(await a.eval('__test.state.uiPreset'), 'xl');
            assert.equal(await p.eval('__test.state.draft'), 'forest');
            await a.eval('document.querySelector("#forge_ui_preset input").value="flux"; fixtureUpdate()');
            await p.expect('__test.state.uiPreset === "flux"');
            assert.equal(await p.eval('__test.state.draft'), 'forest');
            await p.eval('__test.updateDraft("", null)'); await a.expect('__test.state.draft === ""');
            await p.reload(); await p.expect('__test.connectionStatus === "connected"');
            assert.equal(await p.eval('document.querySelector("[data-k2bg-editor]").value'), '');
            assert.equal(await p.eval('__test.state.dirty'), true);
            const oldHostId = await a.eval('__test.instanceId');
            await a.reload();
            assert.notEqual(await a.eval('__test.instanceId'), oldHostId);
            await p.expect('__test.connectionStatus === "disconnected"');
            await p.eval('__test.updateDraft("after reload", null)');
            await p.click('[data-k2bg-action="insert"][data-target="txt2img"]');
            assert.equal(await a.eval('document.querySelector("#txt2img_prompt textarea").value'), '');
            await p.click('[data-k2bg-action="reconnect"]'); await p.expect('__test.connectionStatus === "connected"');
            await p.click('[data-k2bg-action="insert"][data-target="img2img"]');
            await a.expect('document.querySelector("#img2img_prompt textarea").value === "after reload"');
            await p.expect('__test.pendingInsertRequestId === ""');
            await a.close(); await delay(100);
            await p.click('[data-k2bg-action="insert"][data-target="txt2img"]');
            await p.expect('__test.connectionStatus === "disconnected"');
            await p.click('[data-k2bg-action="reconnect"]'); await p.expect('__test.connectionStatus === "disconnected"');
            assert.equal(await b.eval('document.querySelector("#txt2img_prompt textarea").value'), '');
            for (const tab of [p, b, otherBase]) assert.deepEqual(await tab.eval('fixtureErrors'), []);
            console.log(`PASS Chromium ${mode}: real tabs, focus/range, both targets, model settle, base paths, empty reload, host reload/reconnect/close`);
            await cdp.send('Target.disposeBrowserContext', { browserContextId });
        }
        for (const mode of ['channel', 'storage']) {
            const { browserContextId } = await cdp.send('Target.createBrowserContext');
            const a = await create(`${origin}/neo/?mode=${mode}`, browserContextId);
            const b = await create(`${origin}/neo/?mode=${mode}`, browserContextId);
            await Promise.all([a.ready(), b.ready()]); await delay(150);
            const favorite = name => `[data-k2bg-action="favorite"][data-name="${name}"]`;
            const names = 'JSON.stringify([...__test.state.favorites].sort())';
            await a.eval('fixtureHold = true'); await b.eval('fixtureHold = true');
            await Promise.all([a.click(favorite('Forest')), b.click(favorite('Room'))]);
            await delay(100);
            assert.ok(await a.eval('fixturePending.length > 0'));
            assert.ok(await b.eval('fixturePending.length > 0'));
            await a.eval('fixtureFlush()'); await b.eval('fixtureFlush()');
            for (const tab of [a,b]) await tab.expect(`${names} === '["Forest","Room"]'`);
            // Removing one item must not lose an unrelated addition from a stale tab.
            await a.click(favorite('Room')); await b.expect('!__test.state.favorites.has("Room")');
            await a.eval('fixtureHold = true'); await b.eval('fixtureHold = true');
            await Promise.all([a.click(favorite('Forest')), b.click(favorite('Room'))]);
            await delay(100); await b.eval('fixtureFlush()'); await a.eval('fixtureFlush()');
            for (const tab of [a,b]) await tab.expect(`${names} === '["Room"]'`);
            await a.reload(); await a.expect(`${names} === '["Room"]'`);
            // A stale draft/settings save cannot overwrite favorites.
            await a.eval('fixtureHold = true'); await b.click(favorite('Forest'));
            await a.eval('__test.updateDraft("KEEP local draft", null)');
            await a.close(); await b.close();
            const restored = await create(`${origin}/neo/?mode=${mode}`, browserContextId); await restored.ready();
            await restored.expect(`${names} === '["Forest","Room"]'`);
            const otherBase = await create(`${origin}/reforge/?mode=${mode}`, browserContextId); await otherBase.ready();
            assert.equal(await otherBase.eval('__test.state.favorites.size'), 0);
            for (const tab of [restored,otherBase]) assert.deepEqual(await tab.eval('fixtureErrors'), []);
            await cdp.send('Target.disposeBrowserContext', { browserContextId });
            console.log(`PASS Chromium ${mode} conflict: delayed/reversed/duplicate notifications, add/add, remove/add, stale draft save, closed writers/reload, base-path isolation`);
        }
        {
            const { browserContextId } = await cdp.send('Target.createBrowserContext');
            const tab = await create(`${origin}/neo/`, browserContextId); await tab.ready();
            const legacy = JSON.stringify({ selectedName:'Forest', favorites:['Forest','Missing preset'], recent:['Room','Forest'], profile:'natural-first', draft:'KEEP', dirty:true, settingsVersion:2, drawerCardSize:200, drawerWidth:700 });
            await tab.eval(`localStorage.clear(); localStorage.setItem('k2bg_state_v1', ${JSON.stringify(legacy)});`);
            await tab.reload();
            assert.equal(await tab.eval('__test.state.profile'), 'natural-first');
            assert.equal(await tab.eval('__test.state.draft'), 'KEEP');
            assert.equal(await tab.eval('__test.state.drawerWidth'), 700);
            assert.deepEqual(await tab.eval('[...__test.state.favorites].sort()'), ['Forest','Missing preset']);
            await tab.eval(`{ const slider = document.querySelector('[data-k2bg-action="card-size"]'); slider.value='228'; slider.dispatchEvent(new Event('input',{bubbles:true})); }`);
            await tab.click('[data-k2bg-action="drawer"]');
            await tab.eval(`{ const slider = document.querySelector('#k2bg-drawer-host [data-k2bg-action="drawer-card-size"]'); slider.value='200'; slider.dispatchEvent(new Event('input',{bubbles:true})); }`);
            await tab.reload();
            assert.equal(await tab.eval('document.querySelector(\'[data-k2bg-action="card-size"]\').value'), '228');
            assert.equal(await tab.eval('__test.state.drawerCardSize'), 200);
            assert.equal(await tab.eval('__test.state.draft'), 'KEEP');
            assert.equal(await tab.eval('__test.state.dirty'), true);
            assert.equal(await tab.eval("localStorage.getItem('k2bg_state_v1')"), legacy);
            await tab.eval(`{ const editor = document.querySelector('[data-k2bg-editor]');
                editor.value = '雨の路地、赤い傘'; editor.dispatchEvent(new Event('input',{bubbles:true}));
                localStorage.setItem('k2bg_shared_v2:/neo', '{'); }`);
            await tab.reload();
            assert.equal(await tab.eval("document.querySelector('[data-k2bg-editor]').value"), '雨の路地、赤い傘');
            assert.equal(await tab.eval("localStorage.getItem('k2bg_shared_v2:/neo')"), '{');
            const peer = await create(`${origin}/neo/`, browserContextId); await peer.ready();
            await peer.eval(`localStorage.setItem('k2bg_shared_v2:/neo', JSON.stringify({ favorites:['Room'], recent:[] }))`);
            await tab.expect('__test.state.favorites.has("Room")');
            await tab.reload();
            assert.equal(await tab.eval('__test.state.draft'), '雨の路地、赤い傘');
            assert.deepEqual(await tab.eval('[...__test.state.favorites].sort()'), ['Forest','Missing preset','Room']);
            assert.deepEqual(await tab.eval('fixtureErrors'), []);
            await cdp.send('Target.disposeBrowserContext', { browserContextId });
            console.log('PASS Chromium settings: normal 228/drawer 200 survive reload independently; legacy favorites, missing presets, profile, draft, width and original legacy record preserved');
        }
        for (const [lang, width, container] of [['ja', 1200, '#k2bg-app'], ['en', 420, '#k2bg-drawer-host']]) {
            const { browserContextId } = await cdp.send('Target.createBrowserContext');
            const tab = await create(`${origin}/quota/?lang=${lang}`, browserContextId);
            await tab.ready(); await tab.viewport(width, 860);
            if (container === '#k2bg-drawer-host') await tab.click('#k2bg-txt2img-bar [data-k2bg-action="drawer"]');
            const editor = container + ' [data-k2bg-editor]';
            const warning = container + ' [data-k2bg-save-warning]';
            const retry = warning + ' [data-k2bg-action="retry-save"]';
            await tab.eval(`{
                const original = Storage.prototype.setItem;
                window.failWrites = true;
                Storage.prototype.setItem = function(key, value) {
                    if (failWrites && key.startsWith('k2bg_state_v2:')) throw new DOMException('full', 'QuotaExceededError');
                    return original.call(this, key, value);
                };
                Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copied = text; } } });
                const editor = document.querySelector('${editor}');
                editor.focus(); editor.value = '雨の窓辺'; editor.dispatchEvent(new Event('input', {bubbles:true}));
            }`);
            const visible = `document.querySelector('${warning}').getClientRects().length > 0`;
            assert.ok(await tab.eval(visible));
            assert.ok(await tab.eval(`document.activeElement.matches('${editor}')`));
            assert.ok(await tab.eval(`!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))`));
            const label = await tab.eval(`document.querySelector('${warning}').textContent`);
            assert.match(label, lang === 'ja' ? /保存/ : /save/i);
            assert.ok(await tab.eval(`((box) => box.scrollWidth <= box.clientWidth + 1)(document.querySelector('${warning}'))`));
            await tab.click(container + ' [data-k2bg-action="copy"]');
            assert.equal(await tab.eval('window.copied'), '雨の窓辺');
            await tab.click(retry);
            assert.ok(await tab.eval(visible));
            await tab.eval('failWrites = false');
            await tab.click(retry);
            assert.ok(!await tab.eval(visible));
            assert.ok(await tab.eval(`document.activeElement.matches('${editor}')`));
            assert.ok(await tab.eval(`window.dispatchEvent(new Event('beforeunload', { cancelable: true }))`));
            await tab.reload();
            assert.equal(await tab.eval('__test.state.draft'), '雨の窓辺');
            assert.deepEqual(await tab.eval('fixtureErrors'), []);
            await cdp.send('Target.disposeBrowserContext', { browserContextId });
            console.log(`PASS Chromium ${lang} ${width}px: unsaved warning, copy, retry, focus and reload`);
        }
        const { browserContextId } = await cdp.send('Target.createBrowserContext');
        const failure = await create(`${origin}/failure/?mode=channel`, browserContextId);
        await failure.expect('document.documentElement?.dataset.k2bgInitialized === "false"');
        await failure.eval('document.getElementById("k2bg-app").outerHTML = \'<div id="k2bg-app"></div>\'; fixtureUpdate()');
        await failure.expect('document.querySelector("[data-k2bg-retry]")', 'retry survives failed-UI remount');
        await failure.click('[data-k2bg-retry]');
        await until(() => failureFetches === 2, 'second failed fetch');
        await failure.expect('document.documentElement?.dataset.k2bgInitialized === "false"');
        await failure.click('[data-k2bg-retry]'); await failure.ready();
        assert.equal(failureFetches, 3);
        assert.deepEqual(await failure.eval('fixtureRegistrations'), { click: 1, input: 1, change: 1, keydown: 1 });
        await failure.eval(source);
        assert.deepEqual(await failure.eval('fixtureRegistrations'), { click: 1, input: 1, change: 1, keydown: 1 });
        await failure.eval('document.getElementById("k2bg-app").outerHTML = \'<div id="k2bg-app"></div>\'; fixtureUpdate()');
        await failure.expect('document.querySelector("[data-k2bg-editor]")');
        assert.deepEqual(await failure.eval('fixtureRegistrations'), { click: 2, input: 2, change: 2, keydown: 2 });
        await failure.click('[data-k2bg-action="favorite"][data-name="Forest"]');
        assert.equal(await failure.eval('__test.state.favorites.has("Forest")'), true, 'remounted action runs once');
        assert.deepEqual(await failure.eval('fixtureErrors'), []);
        await cdp.send('Target.disposeBrowserContext', { browserContextId });
        console.log('PASS Chromium initialization: two failed fetches, visible retry, successful mount, duplicate script guard, DOM remount, single action');
        const catalog = await create(`${origin}/catalog/?lang=ja`, undefined);
        await catalog.viewport(1680,1100);
        await catalog.ready();
        const gridNames = '[...document.querySelectorAll("#k2bg-app .k2bg-card-select")].map(button => button.dataset.name)';
        await catalog.eval(`{ const input = document.querySelector('#k2bg-app [data-k2bg-action="search"]');
            input.value = 'scenery'; input.dispatchEvent(new Event('input', {bubbles:true})); }`);
        await catalog.click('#k2bg-app [data-k2bg-action="shuffle"]');
        await catalog.eval(`{ const input = document.querySelector('#k2bg-app [data-k2bg-action="page-number"]');
            input.value = 13; input.dispatchEvent(new Event('change', {bubbles:true})); }`);
        const rememberedCards = await catalog.eval(gridNames);
        await catalog.reload();
        assert.equal(await catalog.eval(`document.querySelector('#k2bg-app [data-k2bg-action="search"]').value`), 'scenery');
        assert.equal(await catalog.eval(`document.querySelector('#k2bg-app [data-k2bg-action="page-number"]').value`), '13');
        assert.deepEqual(await catalog.eval(gridNames), rememberedCards);
        await catalog.eval(`{ const input = document.querySelector('#k2bg-app [data-k2bg-action="search"]');
            input.value = ''; input.dispatchEvent(new Event('input', {bubbles:true})); }`);
        await catalog.eval(`{ const sort = document.querySelector('#k2bg-app [data-k2bg-action="sort-mode"]');
            sort.value = 'sortDefault'; sort.dispatchEvent(new Event('change', {bubbles:true})); }`);
        const originalPage = await catalog.eval(gridNames);
        await catalog.eval('__test.updateDraft("keep this draft", null)');
        const selection = await catalog.eval('__test.state.selectedName');
        await catalog.click('#k2bg-app [data-k2bg-action="shuffle"]');
        const shuffledPage = await catalog.eval(gridNames);
        assert.notEqual(shuffledPage[0], originalPage[0]);
        await catalog.click('[data-k2bg-action="page"][data-page="next"]');
        const nextPage = await catalog.eval(gridNames);
        assert.ok(nextPage.every(name => !shuffledPage.includes(name)));
        await catalog.click('[data-k2bg-action="page"][data-page="prev"]');
        assert.deepEqual(await catalog.eval(gridNames), shuffledPage);
        await catalog.click('#k2bg-app [data-k2bg-action="shuffle"]');
        assert.notEqual((await catalog.eval(gridNames))[0], shuffledPage[0]);
        assert.deepEqual(await catalog.eval('[__test.state.selectedName, __test.state.draft]'), [selection, 'keep this draft']);
        await catalog.eval(`const sort = document.querySelector('[data-k2bg-action="sort-mode"]');
            sort.value = 'sortDefault'; sort.dispatchEvent(new Event('change', {bubbles:true}));`);
        assert.deepEqual(await catalog.eval(gridNames), originalPage);
        await catalog.eval(`const group = document.querySelector('[data-k2bg-action="group"]');
            group.value = 'Japanese / Edo period'; group.dispatchEvent(new Event('change', {bubbles:true}));`);
        assert.equal(await catalog.eval('group.selectedOptions[0].textContent'), '日本 › 江戸時代');
        const categoryLabel = 'document.querySelector(\'[data-k2bg-action="group"]\').selectedOptions[0].textContent';
        const allLabel = 'document.querySelector(\'[data-k2bg-action="group"]\').options[0].textContent';
        await catalog.click('#k2bg-app [data-k2bg-action="language"]');
        assert.equal(await catalog.eval(categoryLabel), 'Japanese › Edo period');
        assert.equal(await catalog.eval(allLabel), 'All categories');
        assert.deepEqual(await catalog.eval('[__test.state.selectedName, __test.state.draft]'), [selection, 'keep this draft']);
        await catalog.expect(`document.querySelector('.k2bg-card-select[data-name="Edo Nagaya"]') && !document.querySelector('.k2bg-card-select[data-name="Showa Kitchen"]')`);
        await catalog.eval(`const card = document.querySelector('.k2bg-card-select[data-name="Edo Nagaya"]');
            card.dispatchEvent(new PointerEvent('pointerover', {bubbles:true, pointerType:'mouse'}));`);
        await catalog.expect(`document.querySelector('.k2bg-original-preview:popover-open')?.naturalWidth > 0`);
        assert.equal(await catalog.eval(`(() => {
            const img = card.querySelector('.k2bg-original-preview'), box = img.getBoundingClientRect();
            const scale = Math.min(1,(innerWidth-16)/img.naturalWidth,(innerHeight-16)/img.naturalHeight);
            return Math.abs(box.width-img.naturalWidth*scale)<1 && Math.abs(box.height-img.naturalHeight*scale)<1;
        })()`), true, 'preview shows intrinsic size, limited by viewport');
        await catalog.eval(`card.dispatchEvent(new PointerEvent('pointerout',{bubbles:true}))`);
        await catalog.expect(`!document.querySelector('.k2bg-original-preview')`);
        await catalog.viewport(390,650);
        await catalog.click('[data-k2bg-action="drawer"][data-target="txt2img"]');
        await catalog.eval(`const drawerGroup = document.querySelector('[data-k2bg-action="drawer-group"]');
            drawerGroup.value = 'Outdoor / Nature'; drawerGroup.dispatchEvent(new Event('change',{bubbles:true}));`);
        await catalog.expect(`document.querySelector('[data-k2bg-drawer-grid] [data-name="Forest Path"]')`);
        const drawerFirst = 'document.querySelector("[data-k2bg-drawer-grid] .k2bg-card-select").dataset.name';
        const previousFirst = await catalog.eval(drawerFirst);
        await catalog.click('.k2bg-drawer-host [data-k2bg-action="shuffle"]');
        const shuffledFirst = await catalog.eval(drawerFirst);
        assert.notEqual(shuffledFirst, previousFirst);
        assert.equal(await catalog.eval('drawerGroup.value'), 'Outdoor / Nature');
        await catalog.click('.k2bg-drawer-host [data-k2bg-action="language"]');
        assert.equal(await catalog.eval(categoryLabel), '日本 › 江戸時代');
        assert.equal(await catalog.eval(allLabel), 'すべてのカテゴリ');
        assert.equal(await catalog.eval(`document.querySelector('[data-k2bg-action="drawer-group"]').selectedOptions[0].textContent`), '屋外 › 自然・風景');
        assert.equal(await catalog.eval(drawerFirst), shuffledFirst);
        await catalog.eval(`const drawerCard = document.querySelector('[data-k2bg-drawer-grid] .k2bg-card-select');
            drawerCard.focus(); drawerCard.dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}));`);
        await catalog.expect(`drawerCard.querySelector('.k2bg-original-preview:popover-open')?.naturalWidth > 0`);
        assert.equal(await catalog.eval(`(() => {
            const r = drawerCard.querySelector('.k2bg-original-preview').getBoundingClientRect();
            return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
        })()`), true, 'drawer preview fits narrow viewport');
        await catalog.eval(`drawerCard.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
        await catalog.expect(`!document.querySelector('.k2bg-original-preview') && __test.state.drawerOpen`);
        await catalog.click('.k2bg-drawer-host [data-k2bg-action="language"]');
        await catalog.reload();
        assert.equal(await catalog.eval(allLabel), 'All categories');
        assert.equal(await catalog.eval('__test.state.draft'), 'keep this draft');
        await catalog.close();
        console.log('PASS Chromium subcategory filter and intrinsic-size WebP preview');
        const shadow = await create(`${origin}/shadow/?root=shadow`, undefined);
        await shadow.ready();
        await shadow.eval('__test.updateDraft("shadow draft", null); fixtureRoot.querySelector("[data-k2bg-editor]").focus(); fixtureRoot.querySelector("[data-k2bg-editor]").setSelectionRange(2, 5); fixtureRoot.querySelector(\'[data-k2bg-action="favorite"]\').click()');
        assert.deepEqual(await shadow.eval('({ focus:fixtureRoot.activeElement.matches("[data-k2bg-editor]"), start:fixtureRoot.activeElement.selectionStart, end:fixtureRoot.activeElement.selectionEnd, draft:__test.state.draft })'), { focus:true, start:2, end:5, draft:'shadow draft' });
        assert.deepEqual(await shadow.eval('fixtureErrors'), []);
        await shadow.close();
        console.log('PASS Chromium shadow root: editor focus, selection range and draft preserved across refresh');
    } finally {
        if (cdp) { try { await cdp.send('Browser.close'); } catch {} cdp.close(); }
        if (browser && browser.exitCode === null && browser.signalCode === null) {
            await Promise.race([once(browser, 'exit'), delay(2000)]);
            if (browser.exitCode === null && browser.signalCode === null) { browser.kill(); await once(browser, 'exit'); }
        }
        if (server.listening) await new Promise(resolve => server.close(resolve));
        console.log(`Fixture stopped; Chromium PID ${browser?.pid || 'not started'} exited=${browser?.exitCode}; server listening=${server.listening}`);
        // Only remove the exact temporary profile created by mkdtemp above.
        assert.ok(path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep));
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
