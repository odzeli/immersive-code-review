import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse as parseJsonc } from 'jsonc-parser';
import { formatAgentMessage } from '../core/agentMessage';
import { dotnetRuntimeMajor, nodeMajor } from '../core/environment';
import { ExistingReview, describeExistingReview } from '../core/existingReview';
import { mapLine, parseNameStatus, parsePorcelainPaths, parseZeroContextHunks } from '../core/gitParsing';
import { adoCreateThreadBody, adoThreadsToRemote, githubCreateCommentBody, githubThreadsToRemote } from '../core/prMapping';
import { parsePullRequestUrl } from '../core/prUrl';
import { Report, buildPresentedSteps, stepOfFile } from '../core/report';
import { addAzureDevOpsMcp, azureDevOpsOrganization, hasAzureDevOpsMcp, installerFor, isGitHubRemote, parseRemoteUrls } from '../core/requirements';
import { ReviewFileError, parseClusterChangesFile, parseCommentsFile, parseReviewFile, serializeFile } from '../core/reviewFiles';
import { RemoteThread, ThreadStore } from '../core/threads';

const fixedNow = () => new Date('2026-12-08T10:00:00Z');

function remote(id: string, overrides: Partial<RemoteThread> = {}): RemoteThread {
    return {
        id,
        url: `https://host/pr?discussionId=${id}`,
        path: 'src/Order.cs',
        side: 'head',
        startLine: 10,
        endLine: 12,
        resolved: false,
        comments: [{ id: `${id}-1`, authorName: 'Author', body: 'remote text', createdAt: '2026-12-01T00:00:00Z' }],
        ...overrides,
    };
}

test('a new comment with the PR prefix is a draft for the PR, any other is a discussion', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const pr = store.addUserThread('a.cs', 'head', 1, 1, '  pr: please rename this', 'PR:').thread;
    const discussion = store.addUserThread('a.cs', 'head', 2, 2, 'why is this a singleton?', 'PR:').thread;

    assert.equal(pr.kind, 'prDraft');
    assert.equal(pr.messages[0].body, 'please rename this');
    assert.equal(pr.messages[0].toPr, true);
    assert.equal(discussion.kind, 'discussion');
    assert.equal(discussion.messages[0].pending, true);
    assert.equal(store.pendingEvents().length, 2);
});

test('publishing a discussion creates a linked pr thread and keeps the discussion local', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const discussion = store.addUserThread('src/Order.cs', 'head', 10, 12, 'this leaks', 'PR:').thread;
    store.requestPublish(discussion.id);
    store.markThreadsDelivered([discussion.id]);

    const pr = store.applyDiscussionPublished(discussion.id, remote('77'));

    assert.equal(pr.kind, 'pr');
    assert.equal(pr.linkedThreadId, discussion.id);
    assert.equal(store.get(discussion.id)!.kind, 'discussion');
    assert.equal(store.get(discussion.id)!.linkedThreadId, pr.id);
    assert.equal(store.get(discussion.id)!.publishRequested, false);
    assert.deepEqual(store.pendingEvents(), []);
});

test('a published draft becomes the mirror of its pr thread', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const draft = store.addUserThread('src/Order.cs', 'head', 10, 12, 'PR: rename', 'PR:').thread;
    store.markThreadsDelivered([draft.id]);

    store.applyDraftPublished(draft.id, remote('5'));

    const thread = store.get(draft.id)!;
    assert.equal(thread.kind, 'pr');
    assert.equal(thread.remote?.id, '5');
    assert.deepEqual(thread.messages.map(m => [m.author, m.body]), [['prReviewer', 'remote text']]);
});

test('without a pull request the agent text is kept as a draft and the message is handled', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const draft = store.addUserThread('a.cs', 'head', 1, 1, 'PR: rename', 'PR:').thread;
    store.markThreadsDelivered([draft.id]);
    store.requestPublication(draft.id, 'Please rename `Foo`.');
    assert.deepEqual(store.pendingPublications().map(t => t.id), [draft.id]);

    store.applyKeptAsDraft(draft.id, 'Please rename `Foo`.');

    assert.equal(store.get(draft.id)!.draft, 'Please rename `Foo`.');
    assert.equal(store.get(draft.id)!.publish?.status, 'draft');
    assert.deepEqual(store.pendingEvents(), []);
    assert.deepEqual(store.pendingPublications(), []);
});

test('a chat comment for the PR becomes a prDraft with a pending publication; a failure is recorded', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const thread = store.addAgentPrDraft('a.cs', 'head', 3, 4, 'Please add a null check.');
    assert.equal(thread.kind, 'prDraft');
    assert.equal(thread.publish?.status, 'pending');

    store.failPublication(thread.id, 'head moved');

    assert.deepEqual(store.get(thread.id)!.publish, { status: 'failed', text: 'Please add a null check.', error: 'head moved', at: '2026-12-08T10:00:00.000Z' });
});

test('ids continue after the largest id an agent wrote by hand', () => {
    const store = new ThreadStore([{
        id: 't41', kind: 'explanation', path: 'a.cs', side: 'head', startLine: 1, endLine: 1, resolved: false,
        messages: [{ id: 'm57', author: 'agent', body: 'x', createdAt: '2026-12-08T10:00:00Z' }, { id: 'agent-note', author: 'agent', body: 'y', createdAt: '2026-12-08T10:00:00Z' }],
    }], fixedNow);

    const thread = store.addExplanation('a.cs', 'head', 2, 2, 'z', 1);

    assert.equal(thread.id, 't58');
    assert.equal(thread.messages[0].id, 'm59');
});

test('sync mirrors remote threads, keeps pending local replies and drops vanished threads', () => {
    const store = new ThreadStore(undefined, fixedNow);
    store.syncRemote([remote('1'), remote('2')]);
    const first = store.all().find(t => t.remote?.id === '1')!;
    store.addUserMessage(first.id, 'reply for the author', 'PR:');

    const changed = store.syncRemote([remote('1', { resolved: true })]);

    const mirrored = store.get(first.id)!;
    assert.equal(mirrored.resolved, true);
    assert.deepEqual(mirrored.messages.map(m => m.author), ['prReviewer', 'user']);
    assert.equal(store.all().some(t => t.remote?.id === '2'), false);
    assert.equal(changed.length, 2);
});

test('Azure DevOps comment ids repeat per thread, mirrored message ids do not', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const sameCommentId = [{ id: '1', authorName: 'A', body: 'x', createdAt: 'c' }];
    store.syncRemote([remote('10', { comments: sameCommentId }), remote('11', { comments: sameCommentId })]);

    assert.doesNotThrow(() => parseCommentsFile(serializeFile({ version: 1, threads: store.toJSON() })));
});

test('a reply published in a pr thread replaces the answered message and keeps one written meanwhile', () => {
    const store = new ThreadStore(undefined, fixedNow);
    store.syncRemote([remote('1')]);
    const thread = store.all()[0];
    const answered = store.addUserMessage(thread.id, 'ответ автору', 'PR:');
    store.markDelivered([answered]);
    store.addUserMessage(thread.id, 'и ещё одно', 'PR:');

    store.applyReplyPublished(thread.id, { id: '9', authorName: 'me', body: 'Reply to the author', createdAt: '2026-12-08T10:00:00Z' });

    assert.deepEqual(store.get(thread.id)!.messages.map(m => m.body), ['remote text', 'Reply to the author', 'и ещё одно']);
    assert.equal(store.pendingEvents().length, 1);
});

test('an agent reply handles only the messages the agent has seen', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const { thread, event } = store.addUserThread('a.cs', 'head', 1, 1, 'first question', 'PR:');
    store.markDelivered([event]);
    store.addUserMessage(thread.id, 'second question', 'PR:');

    store.addAgentReply(thread.id, 'answer to the first');

    assert.deepEqual(store.get(thread.id)!.messages.filter(m => m.pending).map(m => m.body), ['second question']);
});

test('the review agent message names thread kinds and quotes the text', () => {
    const store = new ThreadStore(undefined, fixedNow);
    const { thread, event } = store.addUserThread('src/Order.cs', 'head', 40, 42, 'PR: rename', 'PR:');
    const discussion = store.addUserThread('src/Order.cs', 'base', 7, 7, 'why removed?', 'PR:');
    const publish = store.requestPublish(discussion.thread.id);

    const message = formatAgentMessage([event, discussion.event, publish], store, 'C:/repo/.git/immersive-review/x/comments.json');

    assert.match(message, new RegExp(`\`${thread.id}\` · for the PR · src/Order.cs:40-42: «rename»`));
    assert.match(message, /discussion · src\/Order\.cs:7 \(base side\): «why removed\?»/);
    assert.match(message, /publish this discussion to the PR/);
    assert.match(message, /Without the review_\* tools, read and edit C:\/repo\/\.git\/immersive-review\/x\/comments\.json/);
});

test('line mapping follows insertions and flags rewritten lines', () => {
    const hunks = parseZeroContextHunks([
        '@@ -3,0 +4,2 @@',
        '+a',
        '+b',
        '@@ -10,2 +12 @@',
        '-x',
        '-y',
        '+z',
    ].join('\n'));

    assert.deepEqual(mapLine(2, hunks), { line: 2, moved: false });
    assert.deepEqual(mapLine(5, hunks), { line: 7, moved: false });
    assert.deepEqual(mapLine(11, hunks), { line: 12, moved: true });
    assert.deepEqual(mapLine(20, hunks), { line: 21, moved: false });

    const store = new ThreadStore(undefined, fixedNow);
    const t = store.addExplanation('a.cs', 'head', 10, 11, 'x', 1);
    store.remapHeadLines(new Map([['a.cs', hunks]]));
    assert.equal(store.get(t.id)!.outdated, true);
    assert.equal(store.get(t.id)!.startLine, 12);
});

test('name-status output with renames and spaces', () => {
    const files = parseNameStatus('M\0src/a b.cs\0R087\0old/x.ts\0new/x.ts\0A\0docs/n.md\0D\0gone.txt\0');
    assert.deepEqual(files, [
        { status: 'modified', path: 'src/a b.cs' },
        { status: 'renamed', oldPath: 'old/x.ts', path: 'new/x.ts' },
        { status: 'added', path: 'docs/n.md' },
        { status: 'deleted', path: 'gone.txt' },
    ]);
});

test('pull request URLs of Azure DevOps and GitHub', () => {
    const ado = parsePullRequestUrl('https://dev.azure.com/org/My%20Project/_git/shop/pullrequest/123?_a=files');
    assert.equal(ado.host, 'azureDevOps');
    if (ado.host === 'azureDevOps') {
        assert.equal(ado.collectionUrl, 'https://dev.azure.com/org');
        assert.equal(ado.project, 'My Project');
        assert.equal(ado.repository, 'shop');
        assert.equal(ado.id, 123);
    }

    const legacy = parsePullRequestUrl('https://org.visualstudio.com/DefaultCollection/Proj/_git/repo/pullrequest/7');
    assert.equal(legacy.host === 'azureDevOps' && legacy.collectionUrl, 'https://org.visualstudio.com/DefaultCollection');

    const gh = parsePullRequestUrl('https://github.com/odzeli/immersive-code-review/pull/42/files');
    assert.equal(gh.host === 'github' && `${gh.apiBase} ${gh.owner}/${gh.repo}#${gh.number}`, 'https://api.github.com odzeli/immersive-code-review#42');

    const ghes = parsePullRequestUrl('https://git.corp.local/team/app/pull/5');
    assert.equal(ghes.host === 'github' && ghes.apiBase, 'https://git.corp.local/api/v3');

    assert.throws(() => parsePullRequestUrl('https://example.com/whatever'));
});

test('Azure DevOps threads: skip system and file-less threads, read side and status', () => {
    const threads = adoThreadsToRemote([
        { id: 1, status: 'active', threadContext: { filePath: '/src/a.cs', rightFileStart: { line: 4, offset: 1 }, rightFileEnd: { line: 6, offset: 3 } }, comments: [{ id: 1, content: 'hi', author: { displayName: 'Ann' }, commentType: 'text' }] },
        { id: 2, status: 'fixed', threadContext: { filePath: '/src/b.cs', leftFileStart: { line: 9, offset: 1 }, leftFileEnd: { line: 9, offset: 5 } }, comments: [{ id: 1, content: 'old', commentType: 'text' }] },
        { id: 3, status: 'active', threadContext: null, comments: [{ id: 1, content: 'general', commentType: 'text' }] },
        { id: 4, status: 'active', threadContext: { filePath: '/src/c.cs', rightFileStart: { line: 1, offset: 1 } }, comments: [{ id: 1, content: 'vote', commentType: 'system' }] },
        { id: 5, status: 'active', threadContext: { filePath: '/src/d.cs' }, comments: [{ id: 1, content: 'whole file', commentType: 'text' }] },
    ], 'https://dev.azure.com/o/p/_git/r/pullrequest/1');

    assert.deepEqual(threads.map(t => [t.id, t.path, t.side, t.startLine, t.endLine, t.resolved]), [
        ['1', 'src/a.cs', 'head', 4, 6, false],
        ['2', 'src/b.cs', 'base', 9, 9, true],
        ['5', 'src/d.cs', 'head', 1, 1, false],
    ]);
    assert.equal(threads[0].url, 'https://dev.azure.com/o/p/_git/r/pullrequest/1?discussionId=1');

    const body = adoCreateThreadBody({ path: 'src/b.cs', side: 'base', startLine: 3, endLine: 5, endOffset: 12, body: 'x', changeTrackingId: 4, iterationId: 2 }) as Record<string, any>;
    assert.deepEqual(body.threadContext, { filePath: '/src/b.cs', leftFileStart: { line: 3, offset: 1 }, leftFileEnd: { line: 5, offset: 12 } });
    assert.deepEqual(body.pullRequestThreadContext.iterationContext, { firstComparingIteration: 1, secondComparingIteration: 2 });
});

test('GitHub threads: outdated lines fall back to the original line; ranges in create requests', () => {
    const [thread] = githubThreadsToRemote([{
        id: 'PRRT_1', isResolved: false, path: 'a.ts', line: null, startLine: null, originalLine: 30, originalStartLine: 28, diffSide: 'RIGHT',
        comments: { nodes: [{ databaseId: 11, body: 'b', createdAt: 'c', url: 'https://github.com/o/r/pull/1#discussion_r11', author: { login: 'ann' } }] },
    }]);
    assert.deepEqual([thread.startLine, thread.endLine, thread.side, thread.replyToId], [28, 30, 'head', '11']);

    assert.deepEqual(githubCreateCommentBody('a.ts', 'base', 4, 6, 'x', 'sha'), {
        body: 'x', commit_id: 'sha', path: 'a.ts', line: 6, side: 'LEFT', start_line: 4, start_side: 'LEFT',
    });
    assert.equal('start_line' in githubCreateCommentBody('a.ts', 'head', 6, 6, 'x', 'sha'), false);
});

test('presented steps follow the plan, order files by layers and keep unplanned steps', () => {
    const hunk = (id: string, file: string, start: number) => ({
        id, file, language: 'csharp', oldRange: { start, count: 1 }, newRange: { start, count: 1 }, containerKind: 'method',
    });
    const report: Report = {
        repo: '.', base: 'main', head: 'feature', baseCommit: 'b', headCommit: 'h', excluded: [], unclustered: [],
        steps: [
            { id: 1, trivial: false, kind: 'non-trivial', hunks: [hunk('r1', 'Api/Controller.cs', 5), hunk('r2', 'Core/Service.cs', 9)],
                layers: [{ layer: 0, units: [{ files: ['Core/Service.cs'], hunks: ['r2'] }] }, { layer: 1, units: [{ files: ['Api/Controller.cs'], hunks: ['r1'] }] }] },
            { id: 2, trivial: true, kind: 'trivial-in-method', hunks: [hunk('r3', 'docs/a.md', 1)] },
            { id: 3, trivial: true, kind: 'non-code', hunks: [hunk('r4', 'app.json', 2)] },
        ],
    };

    const steps = buildPresentedSteps(report, [{ title: 'Small things', utilitySteps: [3, 2, 99] }, { title: 'Main fix', utilitySteps: [1] }]);

    assert.deepEqual(steps.map(s => [s.number, s.title, s.utilitySteps]), [[1, 'Small things', [3, 2]], [2, 'Main fix', [1]]]);
    assert.deepEqual(steps[1].files.map(f => f.path), ['Core/Service.cs', 'Api/Controller.cs']);

    const unplanned = buildPresentedSteps(report, [{ title: 'Main fix', utilitySteps: [1] }]);
    assert.deepEqual(unplanned.map(s => s.utilitySteps), [[1], [2], [3]]);
});

test('an active diff is shown under the current step when it has the file, else under the first step with it', () => {
    const step = (n: number, ...files: string[]) => ({ number: n, title: `s${n}`, utilitySteps: [n], files: files.map(p => ({ path: p, hunks: [] })) });
    const steps = [step(1, 'a.cs'), step(2, 'b.cs', 'a.cs'), step(3, 'a.cs')];

    assert.equal(stepOfFile(steps, 2, 'a.cs')?.number, 2);
    assert.equal(stepOfFile(steps, 2, 'x.cs'), undefined);
    assert.equal(stepOfFile(steps, 2, 'b.cs')?.number, 2);
    assert.equal(stepOfFile(steps, 1, 'b.cs')?.number, 2);
    assert.equal(stepOfFile(steps, undefined, 'a.cs')?.number, 1);
});

test('review.json: a valid file loads; an unknown version and unknown fields are rejected with a clear message', () => {
    const valid = { version: 1, repo: 'C:/src/shop', prUrl: 'https://github.com/o/r/pull/1', plan: [{ title: 'Main fix', utilitySteps: [1, 2] }], currentStep: 1 };
    assert.deepEqual(parseReviewFile(JSON.stringify(valid)), valid);

    assert.throws(() => parseReviewFile(JSON.stringify({ ...valid, version: 2 })), (e: Error) =>
        e instanceof ReviewFileError && /version 2, but this extension reads version 1 only/.test(e.message));
    assert.throws(() => parseReviewFile(JSON.stringify({ ...valid, steps: [] })), /does not match its schema: \/ must NOT have additional properties \(steps\)/);
    assert.throws(() => parseReviewFile(JSON.stringify({ ...valid, plan: [{ title: 'x', utilitySteps: [] }] })), /\/plan\/0\/utilitySteps must NOT have fewer than 1 items/);
    assert.throws(() => parseReviewFile('{ not json'), /review\.json is not valid JSON/);
    assert.throws(() => parseReviewFile(JSON.stringify({ ...valid, prUrl: 'https://github.com/o/r/pulls/5' })), /prUrl is not an Azure DevOps or GitHub pull request URL/);
});

test('comments.json: schema plus rules a schema cannot express', () => {
    const thread = (id: string, messageId: string, extra: object = {}) => ({
        id, kind: 'discussion', path: 'a.cs', side: 'head', startLine: 2, endLine: 3, resolved: false,
        messages: [{ id: messageId, author: 'user', body: 'x', createdAt: '2026-12-08T10:00:00Z', pending: true }],
        ...extra,
    });
    assert.equal(parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2')] })).threads.length, 1);

    assert.throws(() => parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2'), thread('t1', 'm3')] })), /thread id t1 is used twice/);
    assert.throws(() => parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2'), thread('t3', 'm2')] })), /message id m2 is used twice/);
    assert.throws(() => parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2', { startLine: 5 })] })), /ends \(line 3\) before it starts \(line 5\)/);
    assert.throws(() => parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2', { kind: 'pr' })] })), /pr thread without "remote"/);
    assert.throws(() => parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2', { kind: 'question' })] })), /\/threads\/0\/kind must be equal to one of the allowed values \(explanation, discussion, prDraft, pr\)/);
    assert.throws(() => parseCommentsFile(JSON.stringify({ version: 1, threads: [thread('t1', 'm2', { publish: { status: 'pending' } })] })), /publish must have required property 'text'/);
});

test('cluster-changes.json: the fields the extension reads are required, the rest is free', () => {
    const report = { tool: 'cluster-changes', version: '0.1.0', baseCommit: 'a1b2c3d', headCommit: 'e4f5a6b', steps: [], extra: { anything: true } };
    assert.equal(parseClusterChangesFile(JSON.stringify(report)).headCommit, 'e4f5a6b');
    assert.throws(() => parseClusterChangesFile(JSON.stringify({ ...report, headCommit: undefined })), /must have required property 'headCommit'/);
});

test('installed runtime and node versions', () => {
    const runtimes = 'Microsoft.AspNetCore.App 10.0.1 [C:\\dotnet]\nMicrosoft.NETCore.App 8.0.12 [C:\\dotnet]\nMicrosoft.NETCore.App 10.0.1 [C:\\dotnet]\n';
    assert.equal(dotnetRuntimeMajor(runtimes), 10);
    assert.equal(dotnetRuntimeMajor('Microsoft.AspNetCore.App 9.0.0 [x]'), undefined);
    assert.equal(nodeMajor('v22.23.5\n'), 22);
    assert.equal(nodeMajor('not a version'), undefined);
});

test('pull request hosts from git remotes', () => {
    const remotes = parseRemoteUrls('origin\thttps://contoso@dev.azure.com/contoso/Shop/_git/api (fetch)\norigin\thttps://contoso@dev.azure.com/contoso/Shop/_git/api (push)\n');
    assert.deepEqual(remotes, ['https://contoso@dev.azure.com/contoso/Shop/_git/api']);
    assert.equal(azureDevOpsOrganization(remotes[0]), 'contoso');
    assert.equal(azureDevOpsOrganization('git@ssh.dev.azure.com:v3/fabrikam/Shop/api'), 'fabrikam');
    assert.equal(azureDevOpsOrganization('https://legacy.visualstudio.com/DefaultCollection/Shop/_git/api'), 'legacy');
    assert.equal(azureDevOpsOrganization('https://tfs.contoso.local/tfs/Main/Shop/_git/api'), undefined);
    assert.equal(isGitHubRemote('git@github.com:owner/repo.git'), true);
    assert.equal(isGitHubRemote('https://github.com/owner/repo'), true);
    assert.equal(isGitHubRemote('https://notgithub.com/owner/repo'), false);
});

test('an existing Azure DevOps MCP server is recognized, remote or local, in VS Code and Copilot CLI files', () => {
    assert.equal(hasAzureDevOpsMcp('{ // mine\n "servers": { "x": { "type": "http", "url": "https://mcp.dev.azure.com/contoso" } } }'), true);
    assert.equal(hasAzureDevOpsMcp('{ "mcpServers": { "ado": { "command": "npx", "args": ["-y", "@azure-devops/mcp@latest", "contoso"] } } }'), true);
    assert.equal(hasAzureDevOpsMcp('{ "servers": { "docs": { "url": "https://learn.microsoft.com/api/mcp" } } }'), false);
    assert.equal(hasAzureDevOpsMcp(''), false);
});

test('adding the Azure DevOps MCP server keeps comments and other servers', () => {
    const vscodeFile = '{\n\t// my servers\n\t"servers": {\n\t\t"ado-remote-mcp": { "url": "https://example.com" }\n\t}\n}\n';
    const updated = addAzureDevOpsMcp(vscodeFile, 'servers', 'contoso');
    assert.match(updated, /\/\/ my servers/);
    const servers = (parseJsonc(updated) as { servers: Record<string, { url: string; tools?: string[]; headers?: Record<string, string> }> }).servers;
    assert.equal(servers['ado-remote-mcp'].url, 'https://example.com');
    assert.equal(servers['ado-remote-mcp-2'].url, 'https://mcp.dev.azure.com/contoso');
    assert.equal(servers['ado-remote-mcp-2'].headers?.['X-MCP-Readonly'], 'true');
    assert.equal(servers['ado-remote-mcp-2'].tools, undefined);

    const copilot = JSON.parse(addAzureDevOpsMcp('', 'mcpServers', 'contoso'));
    assert.deepEqual(copilot.mcpServers['ado-remote-mcp'].tools, ['*']);
    assert.throws(() => addAzureDevOpsMcp('[1, 2]', 'servers', 'contoso'), /not a valid JSON object/);
});

test('installers: winget on Windows, Homebrew on macOS, none otherwise', () => {
    assert.deepEqual(installerFor('dotnet', 'win32', { winget: true, brew: false })?.args.slice(0, 3), ['install', '--id', 'Microsoft.DotNet.Runtime.10']);
    assert.deepEqual(installerFor('gh', 'darwin', { winget: false, brew: true }), { command: 'brew', args: ['install', 'gh'] });
    assert.equal(installerFor('node', 'win32', { winget: false, brew: false }), undefined);
    assert.equal(installerFor('git', 'linux', { winget: false, brew: true }), undefined);
});

test('uncommitted paths from git status, renames report the new path', () => {
    assert.deepEqual(parsePorcelainPaths(' M src/a b.cs\0R  new/x.ts\0old/x.ts\0?? docs/n.md\0'), ['src/a b.cs', 'new/x.ts', 'docs/n.md']);
});

function existingReview(overrides: Partial<ExistingReview> = {}): ExistingReview {
    return {
        id: 'ado-Shop-shop-123',
        folder: 'C:/src/shop/.git/immersive-review/ado-Shop-shop-123',
        createdAt: '2026-12-08T07:00:00Z',
        folderCreatedAt: '2026-12-08T07:00:00Z',
        lastChangedAt: '2026-12-08T09:30:00Z',
        reviewedHead: 'aaaaaaaa1111',
        currentHead: 'aaaaaaaa1111',
        stepTitles: ['Refunds', 'Small fixes'],
        currentStep: 2,
        threads: [],
        shownInView: false,
        ...overrides,
    };
}

test('an existing review reports its age, progress and that it reviewed the current head', () => {
    const text = describeExistingReview(existingReview(), fixedNow());
    assert.match(text, /Created: 2026-12-08 07:00 UTC \(3 h ago\)/);
    assert.match(text, /Last change: 2026-12-08 09:30 UTC \(30 min ago\)/);
    assert.match(text, /Freshness: up to date/);
    assert.match(text, /Progress: step 2 of 2 \(Small fixes\)/);
    assert.match(text, /existing "continue" or "new"/);
});

test('an existing review behind the head says how far, or that its head left the history', () => {
    const behind = describeExistingReview(existingReview({ currentHead: 'bbbbbbbb2222', commitsSince: 3 }), fixedNow());
    assert.match(behind, /Freshness: outdated, the head moved 3 commit\(s\) past the reviewed aaaaaaaa to bbbbbbbb/);
    const rewritten = describeExistingReview(existingReview({ currentHead: 'bbbbbbbb2222' }), fixedNow());
    assert.match(rewritten, /not in the history of the current head bbbbbbbb/);
});

test('a review without a recorded creation time reports the folder time as approximate', () => {
    const text = describeExistingReview(existingReview({ createdAt: undefined, folderCreatedAt: '2026-12-05T10:00:00Z' }), fixedNow());
    assert.match(text, /Created: about 2026-12-05 10:00 UTC \(3 days ago\) \(folder creation time/);
});