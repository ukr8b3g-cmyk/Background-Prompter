const { test } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./harness.cjs');

for (const profile of ['tags-first', 'natural-first']) {
    test(`${profile}: Generate preserves a whitespace-joined Insert on both targets and in the queue`, async () => {
        const page = world().page(), win = page.context.window;
        win.submit = (...args) => args;
        win.submit_img2img = async (...args) => args;
        win.forgeGenerationQueue = {
            submitSnapshot(n, ...args) { return this.submitWithSelection(n, 3, args); },
            async submitWithSelection(n, count, args) { return ['fq:a:b', ...args.slice(1, n + count)]; },
        };
        await page.load();
        page.api.state.profile = profile;
        page.api.setEnabled(true);
        const text = 'warm sky, (haze:1.2)\n朝の光';
        page.api.updateDraft(text, null);
        for (const target of ['txt2img', 'img2img']) {
            const field = page.input(target);
            for (const space of [' ', '　', '\t', '  ', '\n', ', ']) {
                for (const after of ['', ' near water']) {
                    const before = 'forest' + space;
                    field.value = before + 'old' + after;
                    field.setSelectionRange(before.length, before.length + 3);
                    page.api.requestInsert(target);
                    const expected = before + text + after;
                    assert.equal(field.value, expected);
                    const count = page.events.length;
                    if (target === 'txt2img') {
                        assert.equal(win.submit(null, field.value)[1], expected);
                        const out = await win.forgeGenerationQueue.submitSnapshot(2, null, field.value, 'model', [], 'fp8');
                        assert.deepEqual(Array.from(out), ['fq:a:b', expected, 'model', [], 'fp8']);
                    } else {
                        assert.equal((await win.submit_img2img(null, null, field.value))[2], expected);
                    }
                    assert.equal(field.value, expected);
                    assert.equal(page.events.length, count);
                }
            }
        }
    });
}

test('only a complete phrase is skipped, even if a partial match comes first', async () => {
    const page = world().page(), win = page.context.window;
    win.submit = (...args) => args;
    await page.load();
    page.api.setEnabled(true);
    page.api.updateDraft('warm sky', null);
    const field = page.input('txt2img');
    for (const similar of ['lukewarm sky', 'warm skylight', 'warm sky_blue', '(warm sky:0.7)', 'warm air']) {
        field.value = similar;
        assert.equal(win.submit(null, similar)[1], similar + ', warm sky');
    }
    field.value = 'lukewarm sky, forest warm sky';
    assert.equal(win.submit(null, field.value)[1], field.value);
    page.api.updateDraft('new background', null);
    assert.equal(win.submit(null, field.value)[1], field.value + ', new background');
});

test('two deliberate Inserts remain editable and Generate adds no third copy', async () => {
    const w = world(), host = w.page(), win = host.context.window;
    win.submit = (...args) => args;
    await host.load();
    host.api.setEnabled(true);
    const picker = await w.picker(host), field = host.input('txt2img');
    picker.api.updateDraft('warm sky', null);
    w.drain();
    field.value = 'forest　';
    field.setSelectionRange(field.value.length, field.value.length);
    for (let i = 0; i < 2; i++) {
        picker.api.requestInsert('txt2img');
        w.drain();
        assert.equal(win.submit(null, field.value)[1], field.value);
    }
    assert.equal(field.value, 'forest　warm sky, warm sky');
});
