const { test } = require('node:test');
const assert = require('node:assert/strict');
const { world } = require('./harness.cjs');

async function setup(queue, prompt = 'subject') {
    const page = world().page();
    const win = page.context.window;
    win.submit = (id, ...args) => ['task(native)', ...args];
    win.forgeGenerationQueue = queue;
    page.input('txt2img').value = prompt;
    await page.load();
    page.api.setEnabled(true);
    page.api.updateDraft('lake, trees', null);
    return page;
}

test('current snapshot and selection routes capture only the outgoing positive at click time', async () => {
    const queue = {
        submitSnapshot(n, ...args) { return this.submitWithSelection(n, 3, args); },
        async submitWithSelection(n, count, args) {
            return Object.freeze(['fq:owner:id', ...args.slice(1, n + count)]);
        },
    };
    const page = await setup(queue);
    const inputs = [null, 'subject', 'negative', [0.12, 0.75], false, null];
    const models = ['model', ['vae'], 'fp8'];
    const args = Object.freeze([...inputs, ...models, null, [], '', '', '']);
    const result = queue.submitSnapshot(inputs.length, ...args);
    page.api.updateDraft('street', null);
    page.input('txt2img').value = 'next';
    assert.deepEqual(Array.from(await result), ['fq:owner:id', 'subject, lake, trees', ...inputs.slice(2), ...models]);
    assert.equal(page.input('txt2img').value, 'next');
    page.input('txt2img').value = 'subject';
    for (const count of [0, 1, 2, 3]) {
        const outgoing = await queue.submitWithSelection(inputs.length, count, args);
        assert.deepEqual(Array.from(outgoing), ['fq:owner:id', 'subject, street', ...inputs.slice(2), ...models.slice(0, count)]);
    }
    assert.equal((await queue.submitWithSelection(1, 1, args))[1], 'subject', 'model is not Positive');
    page.api.setEnabled(false);
    assert.equal((await queue.submitSnapshot(inputs.length, ...args))[1], 'subject');
    assert.deepEqual(page.events, []);
});

test('standalone snapshot API leaves the model, gallery and mismatched prompts alone', async () => {
    const queue = { submitSnapshot(n, ...args) { return ['fq:a:b', ...args.slice(1)]; } };
    const page = await setup(queue);
    assert.equal(queue.submitSnapshot(2, null, 'subject')[1], 'subject, lake, trees');
    assert.equal(queue.submitSnapshot(1, null, 'subject')[1], 'subject');
    assert.equal(queue.submitSnapshot(2, null, 'other')[1], 'other');
    assert.equal(page.context.window.submit(null, 'gallery')[1], 'gallery');
});

test('legacy synchronous delegation and repeated UI initialization apply the background once', async () => {
    const queue = {
        submit(...args) { return ['fq:owner:id', ...args.slice(1)]; },
        async submitWithSelection(n, count, args) {
            return [...await this.submit(...args.slice(0, n)), ...args.slice(n, n + count)];
        },
    };
    const page = await setup(queue, 'subject ');
    await page.load();
    const values = await queue.submitWithSelection(2, 1, [null, 'subject ', 'model']);
    assert.deepEqual(Array.from(values), ['fq:owner:id', 'subject lake, trees', 'model']);
    assert.equal(page.context.window.submit(null, 'subject ')[1], 'subject lake, trees');
});

test('deferred Queue OFF keeps the native edit, or the original selection if the field changed', async () => {
    const queue = {
        async submitWithSelection(n, count, args) {
            await Promise.resolve();
            return [...page.context.window.submit(...args.slice(0, n)), ...args.slice(n, n + count)];
        },
    };
    const page = await setup(queue);
    const first = queue.submitWithSelection(2, 1, [null, 'subject', 'model']);
    page.api.updateDraft('new', null);
    assert.deepEqual(Array.from(await first), ['task(native)', 'subject, new', 'model']);
    const second = queue.submitWithSelection(2, 1, [null, 'subject', 'model']);
    page.input('txt2img').value = 'later';
    assert.deepEqual(Array.from(await second), ['task(native)', 'subject, new', 'model']);
});

test('overlapping and failed queue submissions do not suppress later clicks', async () => {
    let finish;
    const queue = {
        submit(id, prompt) {
            if (id === 'bad') throw Error('bad inputs');
            if (id === 'slow') return new Promise(resolve => { finish = () => resolve(['fq:a:b', prompt]); });
            return ['fq:c:d', prompt];
        },
    };
    const page = await setup(queue);
    assert.throws(() => queue.submit('bad', 'subject'), /bad inputs/);
    const pending = queue.submit('slow', 'subject');
    page.api.updateDraft('street', null);
    assert.equal(queue.submit('next', 'subject')[1], 'subject, street');
    finish();
    assert.equal((await pending)[1], 'subject, lake, trees');
});

test('another extension editing a deferred Queue OFF result does not hide the background', async () => {
    const queue = { async submitWithSelection(n, count, args) {
        await Promise.resolve();
        const values = page.context.window.submit(...args.slice(0, n));
        values[1] += '\nwarm sky';
        return [...values, ...args.slice(n, n + count)];
    } };
    const page = await setup(queue);
    const result = queue.submitWithSelection(2, 1, [null, 'subject', 'model']);
    page.input('txt2img').value = 'later';
    assert.deepEqual(Array.from(await result), ['task(native)', 'subject\nwarm sky, lake, trees', 'model']);
});

test('Queue OFF follows the actual native call even if Positive changes again before completion', async () => {
    let dispatch;
    const queue = { submitWithSelection(n, count, args) {
        return new Promise(resolve => {
            dispatch = () => {
                const values = page.context.window.submit(...args.slice(0, n));
                resolve([values[0], values[1] + '\nwarm sky', ...args.slice(n, n + count)]);
            };
        });
    } };
    const page = await setup(queue);
    for (const match of [true, false]) {
        const field = page.input('txt2img');
        field.value = 'subject';
        page.api.updateDraft('old lake', null);
        const pending = queue.submitWithSelection(2, 1, [null, 'subject', 'model']);
        page.api.updateDraft('new lake', null);
        field.value = match ? 'subject' : 'later';
        dispatch();
        field.value = match ? 'later' : 'subject';
        const expected = match ? 'subject, new lake\nwarm sky' : 'subject\nwarm sky, old lake';
        assert.deepEqual(Array.from(await pending), ['task(native)', expected, 'model']);
    }
});
