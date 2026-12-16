/*
 * Decision rationale: Checking and installing what the review needs
 *
 * What: On startup, and on "Immersive Review: Check Requirements", finds what a review in this workspace needs
 * and is missing: git, the .NET 10 runtime, Node.js 18+ when the workspace has TypeScript, the Azure DevOps MCP
 * server when a workspace remote is on Azure DevOps, the signed-in GitHub CLI when a remote is on GitHub. After
 * the user agrees, it installs them.
 *
 * Why: A missing runtime or MCP server otherwise surfaces in the middle of a review as an obscure failure of the
 * agent's command or tool call.
 *
 * Decision:
 *   - Only what this workspace needs is asked for, decided from its git remotes and tsconfig files. GitHub Copilot
 *     Chat is not checked: the user already talks to an agent.
 *   - Consent is a modal that lists every action (the installer command line, the files the MCP entry goes to).
 *     The startup notification only names what is missing and offers "Don't Ask Again"; the command always asks.
 *   - Tools install with winget/brew in the background, logged to an output channel; `gh auth login` is interactive
 *     and runs in a terminal. The MCP entry goes to the current profile's mcp.json (VS Code chat) and, when
 *     ~/.copilot exists, to ~/.copilot/mcp-config.json (Copilot CLI and the Agents window).
 *   - On Windows an installer changes PATH only in the registry; new entries are merged into this extension host's
 *     PATH and into new terminals (environmentVariableCollection), so the re-check and the agent's next terminal
 *     find the tool without restarting VS Code.
 *
 * Consequences:
 *   - The mcp.json path is derived from globalStorageUri (<profile>/globalStorage/<id>); in another layout (remote,
 *     web) only the Copilot CLI file is written.
 *   - An agent host that started before the install may still need a restart to see a new tool or MCP server.
 */

import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { checkTools, requiredDotnetMajor, requiredNodeMajor, runQuiet } from './core/environment';
import {
    InstallableTool,
    Installer,
    addAzureDevOpsMcp,
    azureDevOpsOrganization,
    downloadPages,
    hasAzureDevOpsMcp,
    installerFor,
    isGitHubRemote,
    parseRemoteUrls,
} from './core/requirements';
import { errorMessage } from './review';

const dontAskKey = 'immersiveReview.requirements.dontAsk';
const signInTimeoutMs = 15 * 60_000;

type Missing =
    | { kind: 'tool'; tool: InstallableTool; label: string }
    | { kind: 'githubSignIn'; label: string }
    | { kind: 'azureDevOpsMcp'; organization: string; label: string };

interface McpTarget {
    file: string;
    container: 'servers' | 'mcpServers';
}

const toolLabels: Record<InstallableTool, string> = {
    dotnet: `the .NET ${requiredDotnetMajor} runtime`,
    git: 'git',
    node: `Node.js ${requiredNodeMajor}+`,
    gh: 'the GitHub CLI',
};

export class Requirements implements vscode.Disposable {
    private readonly output = vscode.window.createOutputChannel('Immersive Review: Requirements');
    private readonly addedToPath: string[] = [];
    private installing = false;

    constructor(private readonly context: vscode.ExtensionContext) {
        context.environmentVariableCollection.persistent = false;
    }

    dispose(): void {
        this.output.dispose();
    }

    async checkOnStartup(): Promise<void> {
        if (this.context.globalState.get<boolean>(dontAskKey)) {
            return;
        }
        const missing = await this.findMissing();
        if (missing.length === 0) {
            return;
        }
        const install = 'Install…';
        const never = 'Don\'t Ask Again';
        const choice = await vscode.window.showWarningMessage(`Immersive Code Review needs ${joinLabels(missing)}.`, install, 'Not Now', never);
        if (choice === install) {
            await this.offer(missing);
        } else if (choice === never) {
            await this.context.globalState.update(dontAskKey, true);
        }
    }

    async check(): Promise<void> {
        const missing = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Checking what Immersive Code Review needs…' },
            () => this.findMissing());
        if (missing.length === 0) {
            void vscode.window.showInformationMessage('Immersive Code Review has everything it needs.');
            return;
        }
        await this.offer(missing);
    }

    private async offer(missing: Missing[]): Promise<void> {
        if (this.installing) {
            return;
        }
        const actions = await Promise.all(missing.map(item => this.describeAction(item)));
        const choice = await vscode.window.showWarningMessage(
            `Install what Immersive Code Review needs?`,
            { modal: true, detail: actions.map(action => `• ${action}`).join('\n') },
            'Install');
        if (choice !== 'Install') {
            return;
        }
        this.installing = true;
        try {
            await this.install(missing);
        } finally {
            this.installing = false;
        }
    }

    private async describeAction(item: Missing): Promise<string> {
        switch (item.kind) {
            case 'tool': {
                const installer = await this.installerFor(item.tool);
                return installer
                    ? `${capitalize(item.label)}: ${[installer.command, ...installer.args].join(' ')}`
                    : `${capitalize(item.label)}: open ${downloadPages[item.tool]} to install it yourself`;
            }
            case 'githubSignIn':
                return 'GitHub CLI sign-in: gh auth login in a terminal';
            case 'azureDevOpsMcp': {
                const files = this.mcpTargets().map(t => t.file);
                return `Azure DevOps MCP server: add https://mcp.dev.azure.com/${item.organization} (read-only pull request tools) to ${files.length > 0 ? files.join(' and ') : 'no file: no MCP configuration location is known in this window'}`;
            }
        }
    }

    private async install(missing: Missing[]): Promise<void> {
        const failures: string[] = [];
        const opened: string[] = [];
        for (const item of missing) {
            try {
                switch (item.kind) {
                    case 'tool':
                        if (!await this.installTool(item.tool)) {
                            opened.push(item.label);
                        } else if (item.tool === 'gh' && !await this.signedInToGitHub()) {
                            await this.signInToGitHub();
                        }
                        break;
                    case 'githubSignIn':
                        await this.signInToGitHub();
                        break;
                    case 'azureDevOpsMcp':
                        this.addAzureDevOpsMcp(item.organization);
                        break;
                }
            } catch (error) {
                failures.push(`${item.label}: ${errorMessage(error)}`);
                this.output.appendLine(`Failed: ${item.label}: ${errorMessage(error)}`);
            }
        }

        const still = await this.findMissing();
        if (still.length === 0) {
            void vscode.window.showInformationMessage('Immersive Code Review has everything it needs. If the agent was already running, restart it so it sees the new tools.');
            return;
        }
        const parts = [`Immersive Code Review still needs ${joinLabels(still)}.`];
        if (opened.length > 0) {
            parts.push(`Install ${opened.join(', ')} from the opened download page.`);
        }
        if (failures.length > 0) {
            parts.push(failures.join(' '));
        }
        parts.push('If an installer finished, restart VS Code so it picks up the new PATH.');
        const log = 'Show Log';
        if (await vscode.window.showWarningMessage(parts.join(' '), log) === log) {
            this.output.show();
        }
    }

    /** Runs the installer, or opens the download page when there is none; false when only the page was opened. */
    private async installTool(tool: InstallableTool): Promise<boolean> {
        const installer = await this.installerFor(tool);
        if (!installer) {
            await vscode.env.openExternal(vscode.Uri.parse(downloadPages[tool]));
            return false;
        }
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Installing ${toolLabels[tool]}…` },
            () => this.runLogged(installer));
        await this.refreshPath();
        return true;
    }

    private async installerFor(tool: InstallableTool): Promise<Installer | undefined> {
        const [winget, brew] = await Promise.all([
            process.platform === 'win32' ? runQuiet('winget', ['--version']) : undefined,
            process.platform === 'darwin' ? runQuiet('brew', ['--version']) : undefined,
        ]);
        return installerFor(tool, process.platform, { winget: winget !== undefined, brew: brew !== undefined });
    }

    private runLogged(installer: Installer): Promise<void> {
        this.output.appendLine(`> ${[installer.command, ...installer.args].join(' ')}`);
        return new Promise((resolve, reject) => {
            const child = spawn(installer.command, installer.args, { windowsHide: true });
            child.stdout.on('data', data => this.output.append(String(data)));
            child.stderr.on('data', data => this.output.append(String(data)));
            child.on('error', reject);
            // The exit code is only logged: winget fails on "already installed", and the re-check decides anyway.
            child.on('close', code => {
                this.output.appendLine(`Exit code ${code}`);
                resolve();
            });
        });
    }

    private async signedInToGitHub(): Promise<boolean> {
        // `gh auth token` reads the local credential store only; `gh auth status` would also call the network.
        return await runQuiet('gh', ['auth', 'token']) !== undefined;
    }

    private async signInToGitHub(): Promise<void> {
        const gh = await this.resolveOnPath('gh');
        const terminal = vscode.window.createTerminal({ name: 'GitHub CLI sign-in', shellPath: gh ?? 'gh', shellArgs: ['auth', 'login'] });
        terminal.show();
        await new Promise<void>(resolve => {
            const timer = setTimeout(done, signInTimeoutMs);
            const subscription = vscode.window.onDidCloseTerminal(closed => {
                if (closed === terminal) {
                    done();
                }
            });
            function done(): void {
                clearTimeout(timer);
                subscription.dispose();
                resolve();
            }
        });
    }

    private resolveOnPath(command: string): Promise<string | undefined> {
        return new Promise(resolve => {
            execFile(process.platform === 'win32' ? 'where.exe' : 'which', [command], { windowsHide: true }, (error, stdout) =>
                resolve(error ? undefined : stdout.split(/\r?\n/)[0]?.trim() || undefined));
        });
    }

    private addAzureDevOpsMcp(organization: string): void {
        const targets = this.mcpTargets();
        if (targets.length === 0) {
            throw new Error('No MCP configuration file location is known in this window.');
        }
        for (const target of targets) {
            const text = fs.existsSync(target.file) ? fs.readFileSync(target.file, 'utf8') : '';
            if (hasAzureDevOpsMcp(text)) {
                continue;
            }
            let updated: string;
            try {
                updated = addAzureDevOpsMcp(text, target.container, organization);
            } catch (error) {
                throw new Error(`${target.file}: ${errorMessage(error)}`);
            }
            fs.mkdirSync(path.dirname(target.file), { recursive: true });
            fs.writeFileSync(target.file, updated, 'utf8');
            this.output.appendLine(`Added the Azure DevOps MCP server for ${organization} to ${target.file}`);
        }
    }

    private mcpTargets(): McpTarget[] {
        const targets: McpTarget[] = [];
        const storage = this.context.globalStorageUri;
        const globalStorage = storage.scheme === 'file' ? path.dirname(storage.fsPath) : undefined;
        if (globalStorage && path.basename(globalStorage) === 'globalStorage') {
            targets.push({ file: path.join(path.dirname(globalStorage), 'mcp.json'), container: 'servers' });
        }
        const copilotHome = path.join(os.homedir(), '.copilot');
        if (fs.existsSync(copilotHome)) {
            targets.push({ file: path.join(copilotHome, 'mcp-config.json'), container: 'mcpServers' });
        }
        return targets;
    }

    private hasAzureDevOpsMcp(): boolean {
        if (vscode.lm.tools.some(tool => tool.name.includes('repo_pull_request'))) {
            return true;
        }
        const files = [
            ...this.mcpTargets().map(target => target.file),
            ...workspaceFolderPaths().map(folder => path.join(folder, '.vscode', 'mcp.json')),
        ];
        if (files.some(file => fs.existsSync(file) && hasAzureDevOpsMcp(fs.readFileSync(file, 'utf8')))) {
            return true;
        }
        // Before mcp.json, VS Code kept MCP servers in the "mcp" setting.
        const legacy = vscode.workspace.getConfiguration().get<unknown>('mcp');
        return !!legacy && hasAzureDevOpsMcp(JSON.stringify(legacy));
    }

    private async findMissing(): Promise<Missing[]> {
        let missing = await this.probe();
        // A tool installed since VS Code started is on the registry PATH but not on this process's PATH yet.
        if (missing.some(item => item.kind === 'tool') && await this.refreshPath()) {
            missing = await this.probe();
        }
        return missing;
    }

    private async probe(): Promise<Missing[]> {
        const [tools, git, typeScript] = await Promise.all([
            checkTools(),
            runQuiet('git', ['--version']),
            vscode.workspace.findFiles('**/tsconfig.json', '**/node_modules/**', 1).then(files => files.length > 0, () => false),
        ]);
        const missing: Missing[] = [];
        const tool = (id: InstallableTool) => missing.push({ kind: 'tool', tool: id, label: toolLabels[id] });
        if (git === undefined) {
            tool('git');
        }
        if (tools.dotnet) {
            tool('dotnet');
        }
        if (tools.node && typeScript) {
            tool('node');
        }
        const remotes = git === undefined ? [] : (await Promise.all(workspaceFolderPaths().map(folder => runQuiet('git', ['-C', folder, 'remote', '-v']))))
            .flatMap(output => output ? parseRemoteUrls(output) : []);
        const organization = remotes.map(azureDevOpsOrganization).find((org): org is string => !!org);
        if (organization && !this.hasAzureDevOpsMcp()) {
            missing.push({ kind: 'azureDevOpsMcp', organization, label: 'the Azure DevOps MCP server' });
        }
        if (remotes.some(isGitHubRemote)) {
            if (await runQuiet('gh', ['--version']) === undefined) {
                tool('gh');
            } else if (!await this.signedInToGitHub()) {
                missing.push({ kind: 'githubSignIn', label: 'a GitHub CLI sign-in' });
            }
        }
        return missing;
    }

    /** Windows only: merges PATH entries added in the registry since VS Code started; true when any were added. */
    private async refreshPath(): Promise<boolean> {
        if (process.platform !== 'win32') {
            return false;
        }
        const registry = await runQuiet('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-Command',
            '[Environment]::GetEnvironmentVariable(\'Path\',\'Machine\'); [Environment]::GetEnvironmentVariable(\'Path\',\'User\')',
        ]);
        if (!registry) {
            return false;
        }
        const key = (entry: string) => entry.trim().replace(/[\\/]+$/, '').toLowerCase();
        const known = new Set((process.env.PATH ?? '').split(';').map(key));
        const added: string[] = [];
        for (const entry of registry.split(/[\r\n;]+/).map(e => e.trim()).filter(Boolean)) {
            if (!known.has(key(entry))) {
                known.add(key(entry));
                added.push(entry);
            }
        }
        if (added.length === 0) {
            return false;
        }
        process.env.PATH = [process.env.PATH, ...added].filter(Boolean).join(';');
        this.addedToPath.push(...added);
        this.context.environmentVariableCollection.append('PATH', `;${this.addedToPath.join(';')}`);
        this.output.appendLine(`Added to PATH: ${added.join(';')}`);
        return true;
    }
}

function workspaceFolderPaths(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
}

function joinLabels(items: Missing[]): string {
    const labels = items.map(item => item.label);
    return labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
