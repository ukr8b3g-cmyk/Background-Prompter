const { test } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./harness.cjs');

async function linked(mode) {
    const w = world(mode), host = w.page(), win = host.context.window;
    win.submit = (id, ...args) => ['task(native)', ...args];
    win.forgeGenerationQueue = {submitWithSelection: (n, k, args) => ['fq:a:b', ...args.slice(1, n + k)]};
    host.input('txt2img').value = 'subject';
    await host.load();
    host.api.setEnabled(true);
    const picker = await w.picker(host);
    const stored = () => JSON.parse(w.storage.get('k2bg_state_v2:/neo:' + host.api.hostSessionId));
    return { w, host, picker, win, stored };
}

for (const mode of ['channel', 'storage']) {
    for (const reverse of [false, true]) for (const last of ['host', 'picker']) {
        test(`${mode} last edit in ${last} wins in both tabs, Generate and storage, reverse=${reverse}`, async () => {
            const { w, host, picker, win, stored } = await linked(mode);
            const [a, b] = last === 'host' ? [picker, host] : [host, picker];
            for (const text of ['雨の街', '']) {
                a.api.updateDraft('previous', null);
                b.api.updateDraft(text, null);
                if (reverse) w.queue.reverse();
                w.drain();
                assert.equal(host.api.state.draft, text);
                assert.equal(picker.api.state.draft, text);
                assert.equal(stored().draft, text);
                const expected = text ? 'subject, ' + text : 'subject';
                assert.equal(win.submit(null, 'subject')[1], expected);
                assert.equal(win.forgeGenerationQueue.submitWithSelection(2, 0, [null, 'subject'])[1], expected);
                assert.equal(host.input('txt2img').value, 'subject');
            }
            host.close(); picker.close();
            const reopened = w.page({ session: host.session });
            await reopened.load();
            assert.equal(reopened.api.state.draft, '');
            assert.equal(reopened.api.state.dirty, true);
        });
    }

    test(`${mode}: Generate and Insert see the last stored edit before its notification`, async () => {
        const { w, host, picker, win } = await linked(mode);
        picker.api.updateDraft('latest', null);
        assert.equal(win.submit(null, 'subject')[1], 'subject, latest');
        picker.api.updateDraft('manual', null);
        host.api.requestInsert('img2img');
        assert.equal(host.input('img2img').value, 'manual');
        w.drain();
        assert.equal(host.api.state.draft, 'manual');
    });

    test(`${mode}: stale settings, full snapshots and replay cannot overwrite later text`, async () => {
        const { w, host, picker, stored } = await linked(mode);
        host.api.changeStyleBoost('anime');
        const older = w.sent.findLast(m => m.type === 'state');
        const baseline = host.api.state.generated;
        picker.api.updateDraft('newer', null);
        host.api.setEnabled(false);
        assert.equal(stored().draft, 'newer');
        w.queue.reverse(); w.drain();
        picker.api.handleBroadcast(older);
        for (const page of [host, picker]) {
            assert.equal(page.api.state.draft, 'newer');
            assert.equal(page.api.state.enabled, false);
            assert.equal(page.api.state.styleBoost, 'anime');
            assert.equal(page.api.state.generated, baseline);
            assert.equal(page.api.state.dirty, true);
        }
        assert.equal(stored().draft, 'newer');
        assert.equal(stored().styleBoost, 'anime');
        assert.equal(stored().generated, baseline);
    });

    test(`${mode}: editing back to a new baseline before delivery keeps Boost and clears dirty`, async () => {
        const { w, host, picker, stored } = await linked(mode);
        picker.api.changeStyleBoost('anime');
        const text = picker.api.state.generated;
        host.api.updateDraft(text, null);
        w.drain();
        for (const snapshot of [stored(), host.api.state, picker.api.state]) {
            assert.equal(snapshot.draft, text);
            assert.equal(snapshot.generated, text);
            assert.equal(snapshot.dirty, false);
            assert.equal(snapshot.styleBoost, 'anime');
        }
    });
}
