// Webview front end: renders the chat and talks to the extension host.
(function () {
    const vscode = acquireVsCodeApi();

    const messagesElement = document.getElementById('chat-messages');
    const inputElement = document.getElementById('message-input');
    const sendButton = document.getElementById('send-button');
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

    function addMessage(text, role) {
        const messageElement = document.createElement('div');
        messageElement.className = `message ${role}`;

        const contentElement = document.createElement('div');
        contentElement.className = 'message-content';
        setRichText(contentElement, text, role === 'assistant');

        messageElement.appendChild(contentElement);
        messagesElement.appendChild(messageElement);
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    // ----- Live progress of the reply in progress -----

    let pending = null; // { element, thinking, thinkingText, tools, answer, status, startedAt, progress, timer }

    function pendingLabel(progress) {
        if (!progress) return 'Sent, waiting for OpenCode';
        if (progress.tools.some(tool => tool.status !== 'completed' && tool.status !== 'error')) return 'Running tools';
        if (progress.answer) return 'Writing reply';
        if (progress.thinking) return 'Thinking';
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

        const thinking = document.createElement('details');
        thinking.className = 'thinking';
        thinking.open = true;
        thinking.hidden = true;
        const summary = document.createElement('summary');
        summary.textContent = 'Thinking';
        const thinkingText = document.createElement('pre');
        thinkingText.className = 'thinking-text';
        thinking.append(summary, thinkingText);

        const tools = document.createElement('div');
        tools.className = 'tools';
        const answer = document.createElement('div');
        answer.className = 'answer';
        const status = document.createElement('div');
        status.className = 'status';

        content.append(thinking, tools, answer, status);
        element.appendChild(content);
        messagesElement.appendChild(element);

        pending = {
            element, thinking, thinkingText, tools, answer, status,
            startedAt: Date.now(), progress: null, timer: null
        };
        pending.timer = setInterval(updatePendingStatus, 1000);
        updatePendingStatus();
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    function renderProgress(progress) {
        if (!pending) startPending();
        pending.progress = progress;

        pending.thinking.hidden = !progress.thinking;
        pending.thinkingText.textContent = progress.thinking; // textContent: model output is untrusted
        pending.thinkingText.scrollTop = pending.thinkingText.scrollHeight;

        pending.tools.innerHTML = '';
        progress.tools.forEach(tool => {
            const line = document.createElement('div');
            line.className = `tool-line ${tool.status}`;
            line.textContent = `\u25B8 ${tool.name} (${tool.status})`;
            pending.tools.appendChild(line);
        });

        setRichText(pending.answer, progress.answer, true);
        updatePendingStatus();
        messagesElement.scrollTop = messagesElement.scrollHeight;
    }

    /** Ends the live bubble. It keeps the thinking and tool lines, collapsed, and shows the final text if given. */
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
        finished.thinking.open = false;
        if (finalText !== undefined) {
            setRichText(finished.answer, finalText, true);
        }
        if (!finished.answer.textContent && finished.thinking.hidden && finished.tools.childNodes.length === 0) {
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

    function sendMessage() {
        const text = inputElement.value.trim();
        if (!text || busy || sendButton.disabled) {
            return;
        }

        addMessage(text, 'user');
        startPending();
        inputElement.value = '';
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
                setModels(message.models);
                break;
            case 'progress':
                renderProgress(message);
                break;
            case 'receiveMessage':
                finishPending(message.text);
                break;
            case 'error':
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
                message.messages.forEach(entry => addMessage(entry.text, entry.role));
                updateControls();
                break;
            case 'permissions':
                renderPermissions(message.requests);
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

    inputElement.addEventListener('keydown', event => {
        // Enter sends; Shift+Enter is left alone. Ignore Enter while an IME is composing text.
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
