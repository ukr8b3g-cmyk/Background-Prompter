const { test } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./harness.cjs');

function failTabWrites(page) {
    const storage = page.context.localStorage;
    const set = storage.setItem;
    storage.setItem = (key, text) => {
        if (key.startsWith('k2bg_state_v2:')) throw new DOMException('full', 'QuotaExceededError');
        return set(key, text);
    };
    return () => { storage.setItem = set; };
}

function warnsOnReload(page) {
    let warned = false;
    page.emit('beforeunload', { preventDefault() { warned = true; } });
    return warned;
}

for (const mode of ['channel', 'storage']) {
    for (const draft of ['雨の庭と水たまり', '']) {
        test(`${mode}: quota failure keeps ${draft ? 'edited' : 'empty'} text local until retry succeeds`, async () => {
            const w = world(mode), host = w.page();
            await host.load();
            host.api.updateDraft('previous', null);
            const picker = await w.picker(host);
            const raw = () => w.storage.get('k2bg_state_v2:/neo:' + host.api.hostSessionId);
            const original = raw(), recover = failTabWrites(picker);
            picker.api.updateDraft(draft, null);
            w.drain();
            picker.runTimer(2600);
            assert.equal(picker.api.state.saveFailed, true);
            assert.equal(warnsOnReload(picker), true);
            assert.equal(picker.api.state.draft, draft);
            assert.equal(host.api.state.draft, 'previous');
            assert.equal(raw(), original);
            assert.equal(picker.api.persistState({retry:true}), false);
            assert.equal(picker.api.state.saveFailed, true);
            recover();
            assert.equal(picker.api.persistState({retry:true}), true);
            w.drain();
            assert.equal(warnsOnReload(picker), false);
            assert.equal(picker.api.state.saveFailed, false);
            assert.equal(host.api.state.draft, draft);
            assert.equal(JSON.parse(raw()).draft, draft);
            picker.close(); host.close();
            const next = w.page({session:host.session});
            await next.load();
            assert.equal(next.api.state.draft, draft);
        });
    }

    test(`${mode}: retrying only text keeps the other tab's new Boost and baseline`, async () => {
        const w = world(mode), host = w.page();
        await host.load();
        const picker = await w.picker(host), recover = failTabWrites(picker);
        picker.api.updateDraft('手元で編集中', null);
        host.api.changeStyleBoost('anime');
        const generated = host.api.state.generated;
        w.drain();
        recover();
        picker.context.window.confirm = () => true;
        assert.equal(picker.api.persistState({retry:true}), true);
        w.drain();
        for (const snapshot of [host.api.state, picker.api.state,
            JSON.parse(w.storage.get('k2bg_state_v2:/neo:' + host.api.hostSessionId))]) {
            assert.equal(snapshot.draft, '手元で編集中');
            assert.equal(snapshot.generated, generated);
            assert.equal(snapshot.styleBoost, 'anime');
            assert.equal(snapshot.dirty, true);
        }
    });

    test(`${mode}: a failed explicit Boost change and subsequent text edit retry together`, async () => {
        const w = world(mode), host = w.page();
        await host.load();
        const picker = await w.picker(host), recover = failTabWrites(picker);
        picker.api.changeStyleBoost('photo');
        picker.api.updateDraft('override', null);
        host.api.changeStyleBoost('anime');
        w.drain();
        recover();
        picker.context.window.confirm = () => true;
        assert.equal(picker.api.persistState({retry:true}), true);
        w.drain();
        assert.equal(host.api.state.draft, 'override');
        assert.equal(host.api.state.styleBoost, 'photo');
        assert.equal(host.api.state.generated, picker.api.state.generated);
    });

    test(`${mode}: a failed writer never silently replaces a later peer edit or loses its own text`, async () => {
        const w = world(mode), host = w.page();
        await host.load();
        const picker = await w.picker(host), recover = failTabWrites(picker);
        picker.api.updateDraft('unsaved', null);
        w.drain();
        host.api.updateDraft('peer edit', null);
        host.api.broadcastState(); w.drain();
        recover();
        let confirms = 0;
        picker.context.window.confirm = () => { confirms++; return false; };
        picker.api.setEnabled(true);
        picker.api.updateDraft('still unsaved', null);
        w.drain();
        assert.equal(confirms, 0);
        assert.equal(picker.api.persistState({retry:true}), false);
        assert.equal(confirms, 1);
        assert.equal(picker.api.state.saveFailed, true);
        assert.equal(picker.api.state.draft, 'still unsaved');
        assert.equal(host.api.state.draft, 'peer edit');
        assert.equal(JSON.parse(w.storage.get('k2bg_state_v2:/neo:' + host.api.hostSessionId)).draft, 'peer edit');
        picker.context.window.confirm = () => true;
        assert.equal(picker.api.persistState({retry:true}), true);
        w.drain();
        assert.equal(host.api.state.draft, 'still unsaved');
        assert.equal(picker.api.state.saveFailed, false);
    });
}

test('after a transient write failure the next successful input clears the warning', async () => {
    const w = world(), page = w.page();
    await page.load();
    page.storageWriteError = true;
    page.api.updateDraft('first', null);
    assert.equal(page.api.state.saveFailed, true);
    page.storageWriteError = false;
    page.api.updateDraft('second', null);
    assert.equal(page.api.state.saveFailed, false);
    assert.equal(warnsOnReload(page), false);
    const next = w.page({session:page.session});
    await next.load();
    assert.equal(next.api.state.draft, 'second');
});

test('a newer remote edit during the overwrite confirmation requires a new decision', async () => {
    const w = world(), host = w.page();
    await host.load();
    const picker = await w.picker(host), recover = failTabWrites(picker);
    picker.api.updateDraft('local edit', null);
    host.api.updateDraft('other edit', null);
    recover();
    picker.context.window.confirm = () => {
        host.api.updateDraft('changed while confirming', null);
        return true;
    };
    assert.equal(picker.api.persistState({retry:true}), false);
    w.drain();
    assert.equal(picker.api.state.draft, 'local edit');
    assert.equal(picker.api.state.saveFailed, true);
    assert.equal(JSON.parse(w.storage.get('k2bg_state_v2:/neo:' + host.api.hostSessionId)).draft, 'changed while confirming');
});

test('an unreadable record protects local edits on navigation, but not before the first edit', async () => {
    const w = world(), page = w.page();
    await page.load();
    const key = 'k2bg_state_v2:/neo:' + page.api.hostSessionId;
    w.storage.set(key, '{');
    assert.equal(warnsOnReload(page), false);
    page.api.updateDraft('控え', null);
    assert.equal(warnsOnReload(page), true);
    assert.equal(page.api.state.draft, '控え');
    assert.equal(w.storage.get(key), '{');
});

test('a later unreadable record disables retry without replacing either draft', async () => {
    const w = world(), page = w.page();
    await page.load();
    const recover = failTabWrites(page);
    page.api.updateDraft('copy me', null);
    recover();
    const key = 'k2bg_state_v2:/neo:' + page.api.hostSessionId;
    w.storage.set(key, '{');
    assert.equal(page.api.persistState({ retry:true }), false);
    assert.equal(page.api.state.draft, 'copy me');
    assert.equal(w.storage.get(key), '{');
});
