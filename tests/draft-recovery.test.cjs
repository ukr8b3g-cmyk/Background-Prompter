const { test } = require('node:test');
const assert = require('node:assert/strict');
const { world, presets } = require('./harness.cjs');

const tabKey = page => `k2bg_state_v2:/neo:${page.api.hostSessionId}`;
const forest = { ...presets[0], id: 'forest' };
const room = { ...presets[1], id: 'room' };

function catalog(page, items) {
    const fetch = page.context.fetch;
    page.context.fetch = async url => url.endsWith('/data/background_presets.json')
        ? { ok: true, json: async () => ({ presets: items }) }
        : fetch(url);
}

for (const [change, items, expected] of [
    ['rename', [room, { ...forest, name: 'Forest East' }], 'Forest East'],
    ['reuse old name', [{ ...room, name: 'Forest' }, { ...forest, name: 'Forest East' }], 'Forest East'],
    ['remove', [room], 'Room'],
]) {
    test(`catalog ${change} keeps edited and empty drafts across two reloads`, async () => {
        for (const draft of ['雨の森、白い花\n赤い傘', '']) {
            const w = world(), page = w.page();
            catalog(page, [forest, room]);
            await page.load();
            page.api.updateDraft(draft, null);
            page.close();
            for (let i = 0; i < 2; i++) {
                const next = w.page({ session: page.session });
                catalog(next, items);
                await next.load();
                const saved = JSON.parse(w.storage.get(tabKey(next)));
                assert.equal(next.api.state.selectedName, expected);
                assert.equal(next.api.state.draft, draft);
                assert.equal(next.api.state.dirty, true);
                assert.equal(saved.draft, draft);
                assert.equal(saved.selectedId, items.find(p => p.name === expected).id);
                assert.equal(saved.generated, next.api.buildPrompt(items.find(p => p.name === expected)));
                next.close();
            }
        }
    });
}

test('a name-only selection can disappear without losing edits or keeping stale generated text', async () => {
    for (const dirty of [true, false]) {
        const w = world(), page = w.page();
        w.storage.set(tabKey(page), JSON.stringify({
            selectedName: 'Old name', generated: 'old', draft: dirty ? '編集中' : 'old', dirty,
        }));
        catalog(page, [room]);
        await page.load();
        const saved = JSON.parse(w.storage.get(tabKey(page)));
        assert.equal(saved.generated, page.api.buildPrompt(room));
        assert.equal(saved.draft, dirty ? '編集中' : saved.generated);
        assert.equal(saved.dirty, dirty);
    }
});

test('a clean selection follows its ID and regenerates after a catalog update', async () => {
    const w = world(), page = w.page();
    catalog(page, [forest, room]);
    await page.load();
    page.close();
    const next = w.page({ session: page.session });
    const updated = { ...forest, name: 'Forest East', tags: 'rain, forest' };
    catalog(next, [room, updated]);
    await next.load();
    assert.equal(next.api.state.selectedName, updated.name);
    assert.equal(next.api.state.draft, next.api.buildPrompt(updated));
    assert.equal(next.api.state.dirty, false);
});

test('a transient tab read failure restores the actual draft before the first write', async () => {
    for (const draft of ['編集した下書き', '']) {
        const w = world(), page = w.page(), key = tabKey(page);
        w.storage.set(key, JSON.stringify({ selectedName: 'Room', draft, dirty: true, enabled: true }));
        w.storage.set('k2bg_state_v1', JSON.stringify({ selectedName: 'Forest', draft: 'older', dirty: true }));
        w.storage.set('k2bg_shared_v2:/neo', JSON.stringify({ favorites: ['Room'], recent: [] }));
        const get = w.storage.get.bind(w.storage);
        let failed = false;
        w.storage.get = k => {
            if (k === key && !failed) { failed = true; throw Error('temporary failure'); }
            return get(k);
        };
        await page.load();
        assert.equal(page.api.state.draft, draft);
        assert.equal(page.api.state.enabled, true);
        assert.equal(JSON.parse(get(key)).draft, draft);
        page.api.updateDraft('次の編集', null);
        const next = w.page({ session: page.session });
        await next.load();
        assert.equal(next.api.state.draft, '次の編集');
    }
});

test('unreadable tab stays untouched across settings, shared edits and retries until a safe reload', async () => {
    const w = world(), page = w.page(), key = tabKey(page);
    const original = JSON.stringify({ selectedName: 'Room', draft: '保存済み', dirty: true, favorites: ['Room'] });
    w.storage.set(key, original);
    const get = w.storage.get.bind(w.storage);
    w.storage.get = k => { if (k === key) throw Error('read blocked'); return get(k); };
    await page.load();
    assert.equal(page.api.state.ready, true);
    assert.equal(page.api.state.recent.includes('Forest'), false, 'do not record the fallback as a visit');
    page.api.setEnabled(true);
    page.api.toggleFavorite('Forest');
    page.api.updateDraft('一時編集', null);
    assert.equal(get(key), original);
    w.storage.get = get;
    await page.api.reloadPresets();
    assert.equal(page.api.state.draft, '一時編集');
    assert.equal(get(key), original);
    const next = w.page({ session: page.session });
    await next.load();
    assert.equal(next.api.state.draft, '保存済み');
    assert.deepEqual([...next.api.state.favorites].sort(), ['Forest', 'Room']);
});

test('damaged tab records are not missing records and cannot be replaced by legacy data', async () => {
    for (const raw of ['', '{', 'null', '[]', 'false']) {
        const w = world(), page = w.page(), key = tabKey(page);
        w.storage.set(key, raw);
        w.storage.set('k2bg_state_v1', JSON.stringify({ selectedName: 'Room', draft: '旧形式', dirty: true }));
        await page.load();
        assert.notEqual(page.api.state.draft, '旧形式');
        page.api.updateDraft('一時編集', null);
        assert.equal(w.storage.get(key), raw);
    }
});

test('a failed initialization can read a repaired tab on retry', async () => {
    const w = world(), page = w.page({ fail: 1 }), key = tabKey(page);
    w.storage.set(key, '{');
    await page.load();
    assert.equal(page.api.state.ready, false);
    w.storage.set(key, JSON.stringify({ selectedName: 'Room', draft: '復旧', dirty: true }));
    await page.api.initialize();
    assert.equal(page.api.state.draft, '復旧');
    assert.equal(JSON.parse(w.storage.get(key)).draft, '復旧');
});

test('an early Enable notification and a failed read during a later save never overwrite the record', async () => {
    const w = world(), page = w.page(), key = tabKey(page);
    const original = JSON.stringify({ selectedName: 'Room', draft: '編集中', dirty: true });
    w.storage.set(key, original);
    page.api.handleBroadcast({ type: 'enabled', source: 'other', scope: page.api.scope,
        session: page.api.hostSessionId, enabled: true, enabledRevision: {counter: 2, actor: 'other'} });
    assert.equal(w.storage.get(key), original);
    await page.load();
    w.storage.set(key, '{');
    page.api.updateDraft('新しい編集', null);
    assert.equal(w.storage.get(key), '{');
});

for (const mode of ['channel', 'storage']) {
    test(`${mode}: a slower catalog reload cannot undo an edit made after rename or removal`, async () => {
        for (const updated of [[room, { ...forest, name: 'Forest East' }], [room]]) {
            for (const draft of ['更新直後の編集', '']) {
                const w = world(mode), host = w.page();
                catalog(host, [forest, room]);
                await host.load();
                host.api.openStandalone();
                const picker = w.page({ url: host.opened });
                catalog(picker, [forest, room]);
                await picker.load();
                w.drain();
                host.api.updateDraft('元の編集', null);
                w.drain();
                catalog(host, updated);
                catalog(picker, updated);
                // The host has already saved under the new name while its picker
                // is still waiting for the updated list. Deliver both messages.
                await host.api.reloadPresets();
                host.api.updateDraft(draft, null);
                w.drain();
                await new Promise(resolve => setImmediate(resolve));
                w.drain();
                assert.equal(picker.api.state.selectedName, host.api.state.selectedName);
                assert.equal(picker.api.state.draft, draft);
                assert.equal(JSON.parse(w.storage.get(tabKey(host))).draft, draft);
            }
        }
    });

    test(`${mode}: repeated read errors after startup keep later edits local and protect both peers`, async () => {
        const w = world(mode), host = w.page();
        await host.load();
        host.api.updateDraft('保存済み', null);
        const picker = await w.picker(host);
        const get = picker.context.localStorage.getItem;
        picker.context.localStorage.getItem = key => {
            if (key === tabKey(host)) throw Error('failed after startup');
            return get(key);
        };
        picker.api.updateDraft('コピー前の文章', null);
        w.drain();
        assert.equal(JSON.parse(w.storage.get(tabKey(host))).draft, '保存済み');
        assert.equal(host.api.state.draft, '保存済み');
        picker.context.localStorage.getItem = get;
        host.api.updateDraft('親で再編集', null);
        w.drain();
        picker.api.persistState();
        assert.equal(picker.api.state.draft, 'コピー前の文章');
        assert.equal(JSON.parse(w.storage.get(tabKey(host))).draft, '親で再編集');
    });

    test(`${mode}: a picker with unreadable state cannot replace the host's saved draft`, async () => {
        const w = world(mode), host = w.page();
        await host.load();
        host.api.updateDraft('親の下書き', null);
        w.drain();
        host.api.openStandalone();
        const picker = w.page({ url: host.opened });
        const get = picker.context.localStorage.getItem;
        picker.context.localStorage.getItem = k => {
            if (k === tabKey(host)) throw Error('blocked in picker');
            return get(k);
        };
        await picker.load();
        w.drain();
        picker.api.updateDraft('別タブの一時編集', null);
        picker.api.broadcastState();
        w.drain();
        assert.equal(host.api.state.draft, '親の下書き');
        assert.equal(JSON.parse(w.storage.get(tabKey(host))).draft, '親の下書き');
        host.api.updateDraft('親の新しい編集', null);
        host.api.broadcastState();
        w.drain();
        assert.equal(picker.api.state.draft, '別タブの一時編集');
        assert.equal(JSON.parse(w.storage.get(tabKey(host))).draft, '親の新しい編集');
    });
}
