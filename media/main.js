// Webview front end: renders the chat and talks to the extension host.
(function () {
    const vscode = acquireVsCodeApi();

    const messagesElement = document.getElementById('chat-messages');
    const inputElement = document.getElementById('message-input');
    const sendButton = document.getElementById('send-button');
    const stopButton = document.getElementById('stop-button');
    const refreshButton = document.getElementById('refresh-button');
    const modelSearch = document.getElementById('model-search');
    const modelListElement = document.getElementById('model-list');
    const historyButton = document.getElementById('history-button');
    const historyDrawer = document.getElementById('history-drawer');
    const historyBackdrop = document.getElementById('history-backdrop');
    const historyClose = document.getElementById('history-close');
    const historySearch = document.getElementById('history-search');
    const historyList = document.getElementById('history-list');
    const statsElement = document.getElementById('session-stats');
    const connectionStatus = document.getElementById('connection-status');
    const permissionBanner = document.getElementById('permission-banner');

    let busy = false;
    let loading = true;       // true until the first model list arrives
    let models = [];          // { id, name, search } from the extension
    let selectedId = '';      // "providerID/modelID"
    let filtered = [];        // models matching the current search
    let highlighted = -1;     // index into filtered, -1 for none
    let searching = false;    // true while the user is typing a search

    // ----- Chat -----

    function updateControls() {
        const hasModels = models.length > 0 && !loading;
        modelSearch.disabled = loading || models.length === 0;
        sendButton.disabled = busy || !hasModels || !selectedId;
        inputElement.disabled = !hasModels;
        stopButton.hidden = !busy;
        stopButton.disabled = false;
    }

    /**
     * Shows text in an element. Assistant replies are Markdown and are rendered and sanitised;
     * everything else (and anything if the renderer is missing) is shown as plain text.
     */
    function setRichText(element, text, asMarkdown) {
        if (asMarkdown && window.marked && window.DOMPurify) {
            const html = window.marked.parse(text, { gfm: true, breaks: true });
            element.innerHTML = window.DOMPurify.sanitize(html);
        } else {
            element.textContent = text;
        }
    }

    // ----- Steps: thinking, tool calls and notes, folded into one line -----

    function firstLine(text) {
        const line = text.split('\n').find(part => part.trim()) || '';
        return line.replace(/^[\s#>*-]+/, '').replace(/[*_`]/g, '').trim();
    }

    function createSteps() {
        const element = document.createElement('details'); // closed until the user opens it
        element.className = 'steps';
        element.hidden = true;
        const summary = document.createElement('summary');
        const label = document.createElement('span');
        label.className = 'steps-label';
        const preview = document.createElement('span');
        preview.className = 'steps-preview';
        summary.append(label, preview);
        const body = document.createElement('div');
        body.className = 'steps-body';
        element.append(summary, body);
        return { element, label, preview, body };
    }

    /** Fills the folded block. Whether it is open is left as the user set it. */
    function renderSteps(view, steps) {
        view.element.hidden = steps.length === 0;
        if (steps.length === 0) return;

        const current = steps[steps.length - 1];
        const toolCount = steps.filter(step => step.type === 'tool').length;
        view.label.textContent = toolCount ? `Thinking \u00B7 ${toolCount} tool ${toolCount === 1 ? 'call' : 'calls'}` : 'Thinking';
        view.preview.textContent = current.type === 'tool' ? `${current.name} (${current.status})` : firstLine(current.text);

        view.body.innerHTML = '';
        steps.forEach(step => {
            const line = document.createElement('div');
            if (step.type === 'tool') {
                line.className = `tool-line ${step.status}`;
                line.textContent = `\u25B8 ${step.name} (${step.status})`;
            } else {
                line.className = `${step.type}-text`;
                line.textContent = step.text; // textContent: model output is untrusted
            }
            view.body.appendChild(line);
        });
    }

    function addMessage(text, role, steps) {
        const messageElement = document.createElement('div');
        messageElement.className = `message ${role}`;

        const contentElement = document.createElement('div');
        contentElement.className = 'message-content';
        if (steps && steps.length) {
            const view = createSteps();
            renderSteps(view, steps);
            const answer = document.createElement('div');
            answer.className = 'answer';
            setRichText(answer, text, true);
            contentElement.append(view.element, answer);
        } else {
            setRichText(contentElement, text, role === 'assistant');
        }

        messageElement.appendChild(contentElement);
        messagesElement.appendChild(messageElement);
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    // ----- Live progress of the reply in progress -----

    let pending = null; // { element, steps, answer, status, startedAt, progress, timer }

    function pendingLabel(progress) {
        if (!progress) return 'Sent, waiting for OpenCode';
        if (progress.steps.some(step => step.type === 'tool' && step.status !== 'completed' && step.status !== 'error')) return 'Running tools';
        if (progress.answer) return 'Writing reply';
        if (progress.steps.length) return 'Thinking';
        if (progress.started) return 'Model is working, no output yet (large prompts can take a while)';
        return 'Sent, waiting for the model to start';
    }

    function updatePendingStatus() {
        if (!pending) return;
        const seconds = Math.floor((Date.now() - pending.startedAt) / 1000);
        pending.status.textContent = `${pendingLabel(pending.progress)} · ${seconds}s`;
    }

    function startPending() {
        discardPending();

        const element = document.createElement('div');
        element.className = 'message assistant pending';

        const content = document.createElement('div');
        content.className = 'message-content';

        const steps = createSteps();
        const answer = document.createElement('div');
        answer.className = 'answer';
        const status = document.createElement('div');
        status.className = 'status';

        content.append(steps.element, answer, status);
        element.appendChild(content);
        messagesElement.appendChild(element);

        pending = {
            element, steps, answer, status,
            startedAt: Date.now(), progress: null, timer: null
        };
        pending.timer = setInterval(updatePendingStatus, 1000);
        updatePendingStatus();
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    function renderProgress(progress) {
        if (!pending) startPending();
        pending.progress = progress;

        renderSteps(pending.steps, progress.steps);
        setRichText(pending.answer, progress.answer, true);
        updatePendingStatus();
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    /** Ends the live bubble. It keeps the folded steps and shows the final text if given. */
    function finishPending(finalText) {
        if (!pending) {
            if (finalText !== undefined) addMessage(finalText, 'assistant');
            return;
        }
        const finished = pending;
        pending = null;
        clearInterval(finished.timer);

        finished.status.remove();
        finished.element.classList.remove('pending');
        if (finalText !== undefined) {
            setRichText(finished.answer, finalText, true);
        }
        if (!finished.answer.textContent && finished.steps.element.hidden) {
            finished.element.remove();
        }
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    /** Removes the live bubble without keeping it (used when the chat is reset or restored). */
    function discardPending() {
        if (!pending) return;
        clearInterval(pending.timer);
        pending.element.remove();
        pending = null;
    }

    function showWelcome() {
        addMessage('Welcome to OpenCode Chat! Pick a model and start chatting.', 'assistant');
    }

    /** Grows the box with its text, up to three lines (the CSS max-height); beyond that it scrolls. */
    function resizeInput() {
        inputElement.style.height = 'auto';
        inputElement.style.height = inputElement.scrollHeight + 2 + 'px';
    }

    function sendMessage() {
        const text = inputElement.value.trim();
        // A command for the extension, not a message for the model, so it also works while a reply is running.
        if (text === '/mcp') {
            inputElement.value = '';
            resizeInput();
            vscode.postMessage({ command: 'manageMcp' });
            return;
        }
        if (!text || busy || sendButton.disabled) {
            return;
        }

        addMessage(text, 'user');
        startPending();
        inputElement.value = '';
        resizeInput();
        busy = true;
        updateControls();

        vscode.postMessage({
            command: 'sendMessage',
            text: text,
            modelId: selectedId
        });
    }

    // ----- Model search -----

    function selectedModel() {
        return models.find(model => model.id === selectedId);
    }

    function showSelectedName() {
        const model = selectedModel();
        modelSearch.value = model ? model.name : '';
        modelSearch.placeholder = models.length ? 'Search models…' : 'No models available';
    }

    function setModels(list) {
        models = list.map(model => ({
            id: model.id,
            name: model.name || model.id,
            search: `${model.name || ''} ${model.id}`.toLowerCase()
        }));

        // Keep the current choice if it is still available after a reload; otherwise pick the first model.
        if (!models.some(model => model.id === selectedId)) {
            selectedId = models.length ? models[0].id : '';
        }

        loading = false;
        searching = false;
        showSelectedName();
        closeList();
        updateControls();
    }

    function matchingModels(query) {
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        if (terms.length === 0) {
            return models;
        }
        return models.filter(model => terms.every(term => model.search.includes(term)));
    }

    function renderList() {
        modelListElement.innerHTML = '';
        highlighted = filtered.findIndex(model => model.id === selectedId);

        if (filtered.length === 0) {
            const empty = document.createElement('li');
            empty.className = 'model-empty';
            empty.textContent = models.length ? 'No models match' : 'No models available';
            modelListElement.appendChild(empty);
        }

        filtered.forEach((model, index) => {
            const item = document.createElement('li');
            item.className = 'model-item';
            item.setAttribute('role', 'option');
            item.dataset.index = String(index);
            item.textContent = model.name;
            if (index === highlighted) {
                item.classList.add('selected');
            }
            // mousedown (not click) so the search box doesn't lose focus first
            item.addEventListener('mousedown', event => {
                event.preventDefault();
                chooseModel(index);
            });
            modelListElement.appendChild(item);
        });

        modelListElement.hidden = false;
        modelSearch.setAttribute('aria-expanded', 'true');
    }

    function revealItem(element) {
        if (element && element.scrollIntoView) {
            element.scrollIntoView({ block: 'nearest' });
        }
    }

    function openList() {
        if (loading || models.length === 0) {
            return;
        }
        filtered = matchingModels(searching ? modelSearch.value : '');
        renderList();
        if (highlighted >= 0) {
            revealItem(modelListElement.children[highlighted]);
        }
    }

    function closeList() {
        modelListElement.hidden = true;
        modelSearch.setAttribute('aria-expanded', 'false');
        highlighted = -1;
    }

    function moveHighlight(step) {
        if (modelListElement.hidden) {
            openList();
            return;
        }
        if (filtered.length === 0) {
            return;
        }
        highlighted = (highlighted + step + filtered.length) % filtered.length;
        [...modelListElement.children].forEach((child, index) => {
            child.classList.toggle('selected', index === highlighted);
        });
        revealItem(modelListElement.children[highlighted]);
    }

    function chooseModel(index) {
        const model = filtered[index];
        if (!model) {
            return;
        }
        const changed = model.id !== selectedId;
        selectedId = model.id;
        searching = false;
        showSelectedName();
        closeList();
        updateControls();
        if (changed) {
            vscode.postMessage({ command: 'selectModel', modelId: selectedId });
        }
    }

    modelSearch.addEventListener('focus', () => {
        searching = false;
        modelSearch.select();
        openList();
    });

    modelSearch.addEventListener('input', () => {
        searching = true;
        filtered = matchingModels(modelSearch.value);
        renderList();
    });

    modelSearch.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            moveHighlight(1);
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            moveHighlight(-1);
        } else if (event.key === 'Enter') {
            if (!modelListElement.hidden) {
                event.preventDefault();
                chooseModel(highlighted >= 0 ? highlighted : 0);
                modelSearch.blur();
            }
        } else if (event.key === 'Escape') {
            event.preventDefault();
            searching = false;
            showSelectedName();
            closeList();
            modelSearch.blur();
        }
    });

    modelSearch.addEventListener('blur', () => {
        searching = false;
        showSelectedName();
        closeList();
    });

    // ----- Permission requests -----

    /**
     * Shows each request the model is waiting on, with the action and the resources it wants to use.
     * Resource text is model output, so it is shown as plain text only.
     */
    function renderPermissions(requests) {
        permissionBanner.innerHTML = '';
        permissionBanner.hidden = requests.length === 0;

        requests.forEach(request => {
            const item = document.createElement('div');
            item.className = 'permission-item';
            item.dataset.requestId = request.id;

            const question = document.createElement('div');
            question.className = 'permission-question';
            question.textContent = `The model wants to use ${request.action}:`;

            const resources = document.createElement('code');
            resources.className = 'permission-resources';
            resources.textContent = request.resources.join('\n');

            const actions = document.createElement('div');
            actions.className = 'permission-actions';
            [['once', 'Allow once'], ['always', 'Always allow'], ['reject', 'Deny']].forEach(([decision, label]) => {
                const button = document.createElement('button');
                button.className = decision === 'reject' ? 'permission-button deny' : 'permission-button';
                button.dataset.decision = decision;
                button.textContent = label;
                actions.appendChild(button);
            });

            item.append(question, resources, actions);
            permissionBanner.appendChild(item);
        });
    }

    permissionBanner.addEventListener('click', event => {
        const button = event.target.closest ? event.target.closest('button[data-decision]') : null;
        if (!button) {
            return;
        }
        const item = button.closest('.permission-item');
        // Stop the buttons being pressed twice while OpenCode records the answer.
        item.querySelectorAll('button').forEach(other => (other.disabled = true));
        vscode.postMessage({
            command: 'replyPermission',
            requestId: item.dataset.requestId,
            decision: button.dataset.decision
        });
    });

    // ----- Questions from the model -----

    const formPanel = document.getElementById('form-panel');
    const formValues = {};      // formId -> { fieldKey: value }
    const formRefreshers = {};  // formId -> function that updates which fields are visible

    function defaultValue(field) {
        if (field.type === 'boolean') return field.default === true;
        if (field.type === 'multiselect') return [];
        return '';
    }

    /** Whether a field is shown, given its "when" conditions and the answers so far. */
    function isVisible(field, values) {
        return (field.when || []).every(condition => {
            const current = values[condition.key];
            return condition.op === 'neq' ? current !== condition.value : current === condition.value;
        });
    }

    function labelFor(field) {
        return field.title || field.key;
    }

    function buildField(field, values, refresh) {
        const row = document.createElement('div');
        row.className = 'form-field';
        row.dataset.key = field.key;

        const label = document.createElement('div');
        label.className = 'form-label';
        label.textContent = labelFor(field) + (field.required ? ' *' : '');
        row.appendChild(label);

        if (field.description) {
            const hint = document.createElement('div');
            hint.className = 'form-hint';
            hint.textContent = field.description;
            row.appendChild(hint);
        }

        if (field.type === 'external') {
            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'form-button';
            open.textContent = 'Open';
            open.addEventListener('click', () => vscode.postMessage({ command: 'openLink', href: field.url }));
            row.appendChild(open);
            return row;
        }

        if (field.type === 'boolean') {
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = values[field.key] === true;
            box.addEventListener('change', () => { values[field.key] = box.checked; refresh(); });
            row.appendChild(box);
            return row;
        }

        if (field.type === 'multiselect') {
            (field.options || []).forEach(option => {
                const choice = document.createElement('label');
                choice.className = 'form-choice';
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.value = option.value;
                box.checked = values[field.key].includes(option.value);
                box.addEventListener('change', () => {
                    values[field.key] = [...row.querySelectorAll('input[type="checkbox"]')]
                        .filter(item => item.checked)
                        .map(item => item.value);
                    refresh();
                });
                const text = document.createElement('span');
                text.textContent = option.label;
                choice.append(box, text);
                row.appendChild(choice);
            });
            return row;
        }

        const input = document.createElement('input');
        input.className = 'form-input';
        if (field.type === 'string') {
            const formats = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };
            input.type = formats[field.format] || 'text';
            if (field.minLength !== undefined) input.minLength = field.minLength;
            if (field.maxLength !== undefined) input.maxLength = field.maxLength;
        } else {
            input.type = 'number';
            input.step = field.type === 'integer' ? '1' : 'any';
            if (typeof field.minimum === 'number') input.min = String(field.minimum);
            if (typeof field.maximum === 'number') input.max = String(field.maximum);
        }
        input.value = values[field.key];
        input.addEventListener('input', () => {
            if (field.type === 'number' || field.type === 'integer') {
                values[field.key] = input.value === '' ? '' : Number(input.value);
            } else {
                values[field.key] = input.value;
            }
            refresh();
        });
        row.appendChild(input);
        return row;
    }

    /** Checks the answers, returning a list of problems (empty when all is well). */
    function checkAnswers(form, values) {
        const problems = [];
        form.fields.forEach(field => {
            if (field.type === 'external' || field.hidden || !isVisible(field, values)) return;
            const value = values[field.key];
            const empty = value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
            if (field.required && empty) {
                problems.push(`${labelFor(field)} is required.`);
            }
            if (empty) return;
            if (field.type === 'multiselect') {
                if (field.minItems && value.length < field.minItems) problems.push(`Choose at least ${field.minItems} for ${labelFor(field)}.`);
                if (field.maxItems && value.length > field.maxItems) problems.push(`Choose at most ${field.maxItems} for ${labelFor(field)}.`);
            }
            if (field.type === 'number' || field.type === 'integer') {
                if (!Number.isFinite(value)) problems.push(`${labelFor(field)} must be a number.`);
                else if (field.type === 'integer' && !Number.isInteger(value)) problems.push(`${labelFor(field)} must be a whole number.`);
                else if (typeof field.minimum === 'number' && value < field.minimum) problems.push(`${labelFor(field)} must be at least ${field.minimum}.`);
                else if (typeof field.maximum === 'number' && value > field.maximum) problems.push(`${labelFor(field)} must be at most ${field.maximum}.`);
            }
        });
        return problems;
    }

    function buildForm(form) {
        const values = (formValues[form.id] = formValues[form.id] || {});
        form.fields.forEach(field => {
            if (!(field.key in values)) values[field.key] = defaultValue(field);
        });

        const card = document.createElement('div');
        card.className = 'form-card';
        card.dataset.formId = form.id;

        const title = document.createElement('div');
        title.className = 'form-title';
        title.textContent = form.title;
        card.appendChild(title);

        const rows = form.fields.map(field => {
            const row = buildField(field, values, () => refresh());
            row.dataset.visible = '1';
            card.appendChild(row);
            return { field, row };
        });

        const error = document.createElement('div');
        error.className = 'form-error';
        error.hidden = true;
        card.appendChild(error);

        const actions = document.createElement('div');
        actions.className = 'form-actions';
        const submit = document.createElement('button');
        submit.type = 'button';
        submit.className = 'form-button';
        submit.textContent = 'Send answers';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'form-button cancel';
        cancel.textContent = 'Cancel';
        actions.append(submit, cancel);
        card.appendChild(actions);

        // A question with a single text box gets quick answers. The chosen text is sent as the answer.
        if (form.fields.length === 1 && form.fields[0].type === 'string') {
            const field = form.fields[0];
            const quick = document.createElement('div');
            quick.className = 'form-quick';
            ['Allow now', 'Allow always in this session'].forEach(label => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'form-button quick';
                button.textContent = label;
                button.addEventListener('click', () => {
                    values[field.key] = label;
                    submitAnswers();
                });
                quick.appendChild(button);
            });
            const typeButton = document.createElement('button');
            typeButton.type = 'button';
            typeButton.className = 'form-button quick';
            typeButton.textContent = 'Type your answer';
            typeButton.addEventListener('click', () => {
                const input = card.querySelector(`.form-field[data-key="${field.key}"] input`);
                if (input) input.focus();
            });
            quick.appendChild(typeButton);
            card.insertBefore(quick, actions);
        }

        function refresh() {
            rows.forEach(({ field, row }) => {
                row.hidden = field.hidden === true || !isVisible(field, values);
            });
        }
        formRefreshers[form.id] = refresh;
        refresh();

        function submitAnswers() {
            const problems = checkAnswers(form, values);
            if (problems.length > 0) {
                error.textContent = problems.join(' ');
                error.hidden = false;
                return;
            }
            const answer = {};
            form.fields.forEach(field => {
                if (field.type === 'external' || field.hidden || !isVisible(field, values)) return;
                const value = values[field.key];
                const empty = value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
                if (!empty) answer[field.key] = value;
            });
            card.querySelectorAll('button').forEach(button => (button.disabled = true));
            vscode.postMessage({ command: 'replyForm', formId: form.id, answer });
        }

        submit.addEventListener('click', submitAnswers);

        cancel.addEventListener('click', () => {
            card.querySelectorAll('button').forEach(button => (button.disabled = true));
            vscode.postMessage({ command: 'cancelForm', formId: form.id });
        });

        return card;
    }

    function renderForms(forms) {
        // Forget answers for questions that are no longer waiting.
        Object.keys(formValues).forEach(id => {
            if (!forms.some(form => form.id === id)) {
                delete formValues[id];
                delete formRefreshers[id];
            }
        });
        formPanel.innerHTML = '';
        formPanel.hidden = forms.length === 0;
        forms.forEach(form => formPanel.appendChild(buildForm(form)));
    }

    // ----- Chat history -----

    let historyItems = [];

    function openHistory() {
        historyDrawer.classList.add('open');
        historyBackdrop.classList.add('open');
        historySearch.value = '';
        historyItems = [];
        renderHistory(null);
        vscode.postMessage({ command: 'openHistory' });
        historySearch.focus();
    }

    function closeHistory() {
        historyDrawer.classList.remove('open');
        historyBackdrop.classList.remove('open');
    }

    function formatTime(ms) {
        if (!ms) return '';
        return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    }

    function lastFolder(path) {
        return path ? path.split(/[\\/]/).filter(Boolean).pop() || path : '';
    }

    /** items === null means loading. */
    function renderHistory(items) {
        historyList.innerHTML = '';

        if (items === null) {
            historyList.appendChild(emptyItem('Loading chats…'));
            return;
        }

        const query = historySearch.value.trim().toLowerCase();
        const matches = items.filter(item => !query || item.title.toLowerCase().includes(query));

        if (matches.length === 0) {
            historyList.appendChild(emptyItem(items.length === 0 ? 'No chats yet.' : 'No chats match.'));
            return;
        }

        matches.forEach(item => {
            const li = document.createElement('li');
            li.className = 'history-item';
            li.setAttribute('role', 'button');
            li.tabIndex = 0;

            const title = document.createElement('div');
            title.className = 'history-title';
            title.textContent = item.title;
            if (item.running) {
                const dot = document.createElement('span');
                dot.className = 'running-dot';
                dot.title = 'Running';
                title.prepend(dot);
            }

            const meta = document.createElement('div');
            meta.className = 'history-meta';
            meta.textContent = [formatTime(item.updated), lastFolder(item.directory)].filter(Boolean).join(' · ');

            li.append(title, meta);
            li.addEventListener('click', () => openSession(item.id));
            li.addEventListener('keydown', event => {
                if (event.key === 'Enter') openSession(item.id);
            });
            historyList.appendChild(li);
        });
    }

    function emptyItem(text) {
        const li = document.createElement('li');
        li.className = 'history-empty';
        li.textContent = text;
        return li;
    }

    function openSession(sessionId) {
        closeHistory();
        vscode.postMessage({ command: 'openSession', sessionId: sessionId });
    }

    // ----- Messages from the extension -----

    window.addEventListener('message', event => {
        const message = event.data;
        switch (message.command) {
            case 'modelList':
                connectionStatus.hidden = true;
                setModels(message.models);
                break;
            case 'progress':
                renderProgress(message);
                break;
            case 'receiveMessage':
                finishPending(message.text);
                break;
            case 'error':
                if (message.transient) {
                    // Connection problems are shown in the status line and cleared when the models load.
                    connectionStatus.textContent = message.text;
                    connectionStatus.hidden = false;
                    break;
                }
                finishPending();
                addMessage(message.text, 'error');
                break;
            case 'busy':
                busy = message.busy;
                if (!busy) {
                    finishPending();
                }
                updateControls();
                break;
            case 'reset':
                discardPending();
                busy = false;
                messagesElement.innerHTML = '';
                addMessage('New chat started.', 'assistant');
                updateControls();
                break;
            case 'restore':
                discardPending();
                busy = false;
                messagesElement.innerHTML = '';
                message.messages.forEach(entry => addMessage(entry.text, entry.role, entry.steps));
                updateControls();
                break;
            case 'permissions':
                renderPermissions(message.requests);
                break;
            case 'forms':
                renderForms(message.forms);
                break;
            case 'stats':
                statsElement.textContent = message.summary;
                statsElement.title = message.detail;
                statsElement.hidden = !message.summary;
                break;
            case 'history':
                historyItems = message.items;
                renderHistory(historyItems);
                break;
        }
    });

    // ----- Controls -----

    sendButton.addEventListener('click', sendMessage);

    stopButton.addEventListener('click', () => {
        // Disabled until the reply has stopped, so the request is not sent twice.
        stopButton.disabled = true;
        vscode.postMessage({ command: 'stop' });
    });

    // Links in replies open in the browser, through the extension (which only allows web and mail links).
    messagesElement.addEventListener('click', event => {
        const link = event.target.closest ? event.target.closest('a[href]') : null;
        if (link) {
            event.preventDefault();
            vscode.postMessage({ command: 'openLink', href: link.getAttribute('href') });
        }
    });

    historyButton.addEventListener('click', openHistory);
    historyClose.addEventListener('click', closeHistory);
    historyBackdrop.addEventListener('click', closeHistory);
    historySearch.addEventListener('input', () => renderHistory(historyItems));
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && historyDrawer.classList.contains('open')) {
            closeHistory();
        }
    });

    inputElement.addEventListener('input', resizeInput);
    inputElement.addEventListener('keydown', event => {
        // Enter sends; Shift+Enter adds a new line. Ignore Enter while an IME is composing text.
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            sendMessage();
        }
    });

    refreshButton.addEventListener('click', () => {
        refreshButton.disabled = true;
        loading = true;
        closeList();
        updateControls();
        showSelectedName();
        modelSearch.placeholder = 'Loading models…';
        vscode.postMessage({ command: 'refresh' });
        setTimeout(() => { refreshButton.disabled = false; }, 1500);
    });

    showWelcome();
    updateControls();
    vscode.postMessage({ command: 'ready' });
})();
