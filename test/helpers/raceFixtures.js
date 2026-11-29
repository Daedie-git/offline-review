'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { after } = require('node:test');
const { installVscodeMock } = require('./vscodeMock');

const projectRoot = path.resolve(__dirname, '../..');
installVscodeMock();
const compiledRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-review-race-build-'));
after(() => fs.rmSync(compiledRoot, { recursive: true, force: true }));
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'),
    '-p', projectRoot, '--outDir', compiledRoot, '--declaration', 'false', '--sourceMap', 'false',
], { cwd: projectRoot, stdio: 'pipe' });

function built(relativePath) {
    return require(path.join(compiledRoot, relativePath));
}

function temporaryDirectory(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-review-race-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function gate() {
    const entered = deferred();
    const released = deferred();
    return {
        entered: entered.promise,
        release: released.resolve,
        async wait() {
            entered.resolve();
            await released.promise;
        },
    };
}

function repository(t) {
    const root = temporaryDirectory(t);
    const git = (...args) => execFileSync('git', args, {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
    const write = (file, text) => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    };
    const commit = (file, text = `${file}\n`) => {
        write(file, text);
        git('add', '--', file);
        git('commit', '-m', file);
        return git('rev-parse', 'HEAD');
    };
    git('init', '-b', 'main');
    git('config', 'user.name', 'Offline Review Test');
    git('config', 'user.email', 'offline-review@example.invalid');
    const main = commit('base.txt', 'base\n');
    git('switch', '-c', 'feature');
    const feature = commit('feature.txt');
    const registryPath = path.join(root, '.vscode/offline-reviews/registry.json');
    return {
        root, git, write, commit, main, feature, registryPath,
        registry: () => JSON.parse(fs.readFileSync(registryPath, 'utf8')),
        trackMain({ symbolic = true } = {}) {
            git('remote', 'add', 'origin', root);
            git('update-ref', 'refs/remotes/origin/main', main);
            git('branch', '--set-upstream-to=origin/main', 'main');
            if (symbolic) {
                git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
            }
        },
    };
}

function editor(t, repo, { late = false } = {}) {
    const vscode = installVscodeMock(repo.root);
    const disposable = () => new vscode.Disposable();
    const head = new vscode.EventEmitter();
    const discovery = new vscode.EventEmitter();
    const opens = new vscode.EventEmitter();
    const edits = new vscode.EventEmitter();
    const closes = new vscode.EventEmitter();
    const saves = new vscode.EventEmitter();
    const watchers = [];
    const commands = new Map();
    const tools = new Map();
    let decorations;
    const notices = [];
    let checkbox;
    let provider;
    let selector;
    let content;
    let receive;
    let state;
    let branches;
    let worktreeState;
    const changes = () => ({
        name: repo.git('branch', '--show-current') || undefined,
        commit: repo.git('rev-parse', 'HEAD'),
    });
    const gitRepository = {
        rootUri: vscode.Uri.file(repo.root),
        state: { HEAD: changes(), onDidChange: head.event },
        async getBranches({ remote }) {
            return repo.git('for-each-ref', '--format=%(refname:short)', remote ? 'refs/remotes' : 'refs/heads')
                .split('\n').filter(Boolean).map(name => ({ name }));
        },
    };
    const listeningForDiscovery = deferred();
    const api = {
        repositories: late ? [] : [gitRepository],
        onDidOpenRepository(listener) {
            listeningForDiscovery.resolve();
            return discovery.event(listener);
        },
    };
    vscode.extensions.getExtension = () => ({ isActive: true, exports: { getAPI: () => api } });
    vscode.RelativePattern = class {};
    vscode.commands.registerCommand = (name, run) => {
        commands.set(name, run);
        return disposable();
    };
    vscode.commands.executeCommand = async (name, ...args) => commands.get(name)?.(...args);
    for (const kind of ['Error', 'Warning', 'Information']) {
        vscode.window[`show${kind}Message`] = message => { notices.push(message); };
    }
    vscode.window.visibleTextEditors = [];
    vscode.window.registerFileDecorationProvider = provider => { decorations = provider; return disposable(); };
    vscode.lm = { registerTool: (name, tool) => { tools.set(name, tool); return disposable(); } };
    vscode.window.onDidChangeActiveTextEditor = disposable;
    let changedFilesTree;
    vscode.window.createTreeView = (name, options) => {
        const tree = {
            dispose() {},
            onDidChangeVisibility: disposable,
            onDidChangeCheckboxState: listener => { checkbox = listener; return disposable(); },
        };
        if (name === 'localPrReview.changedFiles') {
            provider = options.treeDataProvider;
            changedFilesTree = tree;
        }
        return tree;
    };
    vscode.window.registerWebviewViewProvider = (_, view) => { selector = view; return disposable(); };
    vscode.workspace.registerTextDocumentContentProvider = (_, value) => { content = value; return disposable(); };
    vscode.workspace.onDidSaveTextDocument = saves.event;
    vscode.workspace.onDidOpenTextDocument = opens.event;
    vscode.workspace.onDidChangeTextDocument = edits.event;
    vscode.workspace.onDidCloseTextDocument = closes.event;
    vscode.workspace.createFileSystemWatcher = () => {
        const event = new vscode.EventEmitter();
        watchers.push(event);
        return { dispose: () => event.dispose(), onDidChange: event.event, onDidCreate: event.event, onDidDelete: event.event };
    };
    const subscriptions = [];
    const dispose = () => {
        while (subscriptions.length) {
            subscriptions.pop().dispose();
        }
    };
    t.after(dispose);
    function connectSelector(view) {
        view.resolveWebviewView({ webview: {
            cspSource: 'mock:', asWebviewUri: uri => uri,
            onDidReceiveMessage: listener => { receive = listener; return disposable(); },
            async postMessage(message) {
                if (message.type === 'setState') state = message;
                if (message.type === 'branches') branches = message.branches;
                if (message.type === 'worktrees') worktreeState = message;
            },
        } });
    }
    return {
        vscode, notices, connectSelector, dispose,
        get decorations() { return decorations; },
        reviewTool: input => tools.get('localPrReview_getComments').invoke({ input }),
        get provider() { return provider; },
        get treeMessage() { return changedFilesTree?.message; },
        get state() { return state; },
        get branches() { return branches; },
        get worktreeState() { return worktreeState; },
        async activate() {
            if (late) t.mock.timers.enable({ apis: ['setTimeout'] });
            const opening = built('extension').activate({ subscriptions, extensionUri: vscode.Uri.file(projectRoot) });
            if (late) {
                await listeningForDiscovery.promise;
                t.mock.timers.tick(10_000);
                t.mock.timers.reset();
            }
            await opening;
            connectSelector(selector);
        },
        message: message => receive(message),
        command(name, ...args) {
            assert.ok(commands.has(`localPrReview.${name}`), `command ${name} was registered`);
            return vscode.commands.executeCommand(`localPrReview.${name}`, ...args);
        },
        notifyGit() {
            gitRepository.state.HEAD = changes();
            head.fire();
        },
        discoverGit() {
            api.repositories.push(gitRepository);
            discovery.fire(gitRepository);
        },
        async openVirtualDocument(uri) {
            const document = { uri, version: 0 };
            setDocumentText(document, await content.provideTextDocumentContent(uri));
            vscode.workspace.textDocuments.push(document);
            opens.fire(document);
            return document;
        },
        onVirtualContentChange(listener) {
            const subscription = content.onDidChange(listener);
            t.after(() => subscription.dispose());
        },
        async refreshVirtualDocument(document) {
            this.editVirtualDocument(document, await content.provideTextDocumentContent(document.uri));
        },
        editVirtualDocument(document, text) {
            setDocumentText(document, text);
            edits.fire({ document, contentChanges: [{ text }] });
        },
        reopenVirtualDocument(document) {
            vscode.workspace.textDocuments.push(document);
            opens.fire(document);
        },
        closeVirtualDocument(document) {
            vscode.workspace.textDocuments = vscode.workspace.textDocuments.filter(candidate => candidate !== document);
            closes.fire(document);
        },
        save(file) { saves.fire({ uri: vscode.Uri.file(file) }); },
        notifyComments(file) { watchers[0].fire(vscode.Uri.file(file)); },
        check(item) { checkbox({ items: [[item, vscode.TreeItemCheckboxState.Checked]] }); },
    };
}

function setDocumentText(document, text) {
    const lines = text.split('\n');
    document.version++;
    document.lineCount = lines.length;
    document.getText = () => text;
    document.lineAt = index => ({ text: lines[index] });
}

function seedRegistry(t, repo, { base = 'main', active = true, seen = false } = {}) {
    if (seen) {
        repo.write('.vscode/offline-reviews/registry.json', JSON.stringify({ version: 2, reviews: [], activeMode: 'branch' }));
    }
    const { ReviewRegistry } = built('services/reviewRegistry');
    const registry = new ReviewRegistry({ getCommitHash: async ref => repo.git('rev-parse', '--verify', ref) }, repo.root);
    t.after(() => registry.dispose());
    return { registry, review: () => registry.createBranchReview(base, 'feature', active) };
}

function observe(t, module, className, method) {
    const prototype = built(module)[className].prototype;
    const original = prototype[method];
    let next = deferred();
    t.mock.method(prototype, method, function (...args) {
        const call = next;
        next = deferred();
        const result = original.apply(this, args);
        call.resolve({ receiver: this, args, result });
        return result;
    });
    return () => next.promise;
}

module.exports = { built, compiledRoot, temporaryDirectory, gate, repository, editor, seedRegistry, observe };
