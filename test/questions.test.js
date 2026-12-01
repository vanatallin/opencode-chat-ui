const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { createProvider, attach, loadPage, closeAllPages } = require('./helpers/webview');

beforeEach(() => stub.reset());
afterEach(() => closeAllPages());

/** A page with a model loaded and no connection to a server; tests send it messages directly. */
function page() {
    const view = attach(createProvider());
    const loaded = loadPage(view, { connect: false });
    loaded.deliver({ command: 'modelList', models: [{ id: 'opencode/m1', name: 'Model One (opencode)' }] });
    return loaded;
}

function questionForm() {
    return {
        id: 'frm_1',
        sessionID: 'ses_1',
        title: 'Quick questions',
        fields: [
            { key: 'name', type: 'string', title: 'Your name', required: true },
            { key: 'count', type: 'integer', title: 'How many', minimum: 1, maximum: 5 },
            { key: 'agree', type: 'boolean', title: 'Agree?', default: false },
            { key: 'reason', type: 'string', title: 'Why not?', when: [{ key: 'agree', op: 'eq', value: false }] },
            { key: 'colors', type: 'multiselect', title: 'Colours', options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }] },
            { key: 'docs', type: 'external', title: 'Documentation', url: 'https://example.com/docs' }
        ]
    };
}

/** Ticks or unticks a checkbox the way a user does, then tells the page it changed. */
function tick(p, selector, checked) {
    const box = p.$(selector);
    box.checked = checked;
    box.dispatchEvent(new p.window.Event('change'));
}

const formRow = (p, key) => p.$(`.form-field[data-key="${key}"]`);
const submitButton = p => p.$('.form-actions .form-button:not(.cancel)');

test('a question shows its fields with the right input for each type', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });

    assert.equal(p.$('#form-panel').hidden, false);
    assert.equal(p.$('.form-title').textContent, 'Quick questions');
    assert.equal(formRow(p, 'name').querySelector('input').type, 'text');
    const count = formRow(p, 'count').querySelector('input');
    assert.equal(count.type, 'number');
    assert.equal(count.min, '1');
    assert.equal(count.max, '5');
    assert.equal(formRow(p, 'agree').querySelector('input').type, 'checkbox');
    assert.equal(formRow(p, 'colors').querySelectorAll('input[type="checkbox"]').length, 2);
    assert.equal(formRow(p, 'docs').querySelector('button').textContent, 'Open');
    assert.match(formRow(p, 'name').querySelector('.form-label').textContent, /\*$/, 'required fields are marked');
});

test('a conditional field is hidden until its condition is met', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });
    assert.equal(formRow(p, 'reason').hidden, false, 'shown while agree is false');

    tick(p, '.form-field[data-key="agree"] input', true);
    assert.equal(formRow(p, 'reason').hidden, true, 'hidden once agree is true');
});

test('a required field is checked before the answers are sent', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });
    p.click('.form-actions .form-button:not(.cancel)');

    assert.equal(p.fromPage.some(m => m.command === 'replyForm'), false, 'nothing was sent');
    assert.equal(p.$('.form-error').hidden, false);
    assert.match(p.$('.form-error').textContent, /Your name is required\./);
});

test('the answers sent contain only the visible fields that were filled in', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });

    p.type('.form-field[data-key="name"] input', 'Ada');
    p.type('.form-field[data-key="count"] input', '3');
    tick(p, '.form-field[data-key="agree"] input', true);
    p.type('.form-field[data-key="reason"] input', 'typed before agreeing');
    tick(p, '.form-field[data-key="colors"] input[value="red"]', true);
    submitButton(p).click();

    const sent = p.fromPage.find(m => m.command === 'replyForm');
    assert.equal(sent.formId, 'frm_1');
    // Messages from the page come from its own JavaScript realm, so compare the JSON form.
    assert.equal(JSON.stringify(sent.answer), JSON.stringify({ name: 'Ada', count: 3, agree: true, colors: ['red'] }));
    assert.ok([...p.$$('.form-actions button')].every(button => button.disabled), 'buttons are disabled while the answer is recorded');
});

test('a whole-number field rejects values outside its range', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });
    p.type('.form-field[data-key="name"] input', 'Ada');
    p.type('.form-field[data-key="count"] input', '9');
    submitButton(p).click();

    assert.equal(p.fromPage.some(m => m.command === 'replyForm'), false);
    assert.match(p.$('.form-error').textContent, /at most 5/);
});

test('cancelling a question tells the extension, and the documentation link asks the extension to open it', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });

    p.click('.form-field[data-key="docs"] button');
    assert.equal(p.fromPage.find(m => m.command === 'openLink').href, 'https://example.com/docs');

    p.click('.form-button.cancel');
    assert.deepEqual(p.fromPage.filter(m => m.command === 'cancelForm').map(m => m.formId), ['frm_1']);
});

test('a question with one text box offers quick answers, and Allow now sends its text', () => {
    const p = page();
    p.deliver({
        command: 'forms',
        forms: [{
            id: 'frm_9',
            sessionID: 'ses_1',
            title: 'Web search',
            fields: [{ key: 'answer', type: 'string', title: 'Would you like me to search the web?' }]
        }]
    });

    const labels = [...p.$$('.form-quick button')].map(button => button.textContent);
    assert.deepEqual(labels, ['Allow now', 'Allow always in this session', 'Type your answer']);

    p.click('.form-quick button');
    const sent = p.fromPage.find(m => m.command === 'replyForm');
    assert.equal(sent.formId, 'frm_9');
    assert.equal(JSON.stringify(sent.answer), JSON.stringify({ answer: 'Allow now' }));
});

test('Type your answer only moves to the text box and sends nothing', () => {
    const p = page();
    p.deliver({
        command: 'forms',
        forms: [{ id: 'frm_10', sessionID: 'ses_1', title: 'Web search', fields: [{ key: 'answer', type: 'string', title: 'What?' }] }]
    });
    p.click('.form-quick button:last-child');
    assert.equal(p.fromPage.some(m => m.command === 'replyForm'), false);
});

test('the question panel hides when there are no questions left', () => {
    const p = page();
    p.deliver({ command: 'forms', forms: [questionForm()] });
    p.deliver({ command: 'forms', forms: [] });
    assert.equal(p.$('#form-panel').hidden, true);
    assert.equal(p.$$('.form-card').length, 0);
});
