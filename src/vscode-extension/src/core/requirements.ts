/*
 * Decision rationale: What a review needs, and how to install it
 *
 * What: Pure helpers for the requirements check: which pull request hosts the workspace's git remotes point to,
 * whether an MCP configuration already has an Azure DevOps server, the edit that adds one, and the installer
 * command for a missing tool on this platform.
 *
 * Why: The extension installs missing pieces only after the user agrees, so it must know exactly what is missing
 * and what it would run; keeping that free of the VS Code API makes it testable.
 *
 * Decision:
 *   - Azure DevOps is served by the remote Azure DevOps MCP server (https://mcp.dev.azure.com/<org>): it needs no
 *     Node.js and no local process, and the skill only reads pull requests, so the entry is limited to the
 *     read-only "repos" toolset. Any existing server pointing at mcp.dev.azure.com or @azure-devops/mcp counts as
 *     present, so a user's own setup is never duplicated.
 *   - MCP files are edited with jsonc-parser, so comments and formatting in the user's mcp.json survive.
 *   - Tools install with winget on Windows and Homebrew on macOS; without them (Linux, no package manager) the
 *     download page opens instead of guessing a distribution's package manager.
 *
 * Consequences:
 *   - The remote MCP server needs an Azure DevOps organization backed by Microsoft Entra ID; on-premises Azure
 *     DevOps Server remotes are not recognized.
 *   - Homebrew's "dotnet" formula is the SDK, which includes the runtime (more than needed, assumed acceptable).
 */

import { applyEdits, modify, parse, ParseError } from 'jsonc-parser';

export type InstallableTool = 'dotnet' | 'git' | 'node' | 'gh';

export interface Installer {
    command: string;
    args: string[];
}

export const downloadPages: Record<InstallableTool, string> = {
    dotnet: 'https://dotnet.microsoft.com/download/dotnet/10.0',
    git: 'https://git-scm.com/downloads',
    node: 'https://nodejs.org/en/download',
    gh: 'https://cli.github.com',
};

const wingetIds: Record<InstallableTool, string> = {
    dotnet: 'Microsoft.DotNet.Runtime.10',
    git: 'Git.Git',
    node: 'OpenJS.NodeJS.LTS',
    gh: 'GitHub.cli',
};

const brewFormulas: Record<InstallableTool, string> = {
    dotnet: 'dotnet',
    git: 'git',
    node: 'node',
    gh: 'gh',
};

export function installerFor(tool: InstallableTool, platform: string, available: { winget: boolean; brew: boolean }): Installer | undefined {
    if (platform === 'win32' && available.winget) {
        return {
            command: 'winget',
            args: ['install', '--id', wingetIds[tool], '--exact', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'],
        };
    }
    if (platform === 'darwin' && available.brew) {
        return { command: 'brew', args: ['install', brewFormulas[tool]] };
    }
    return undefined;
}

/** Fetch and push URLs from `git remote -v` output. */
export function parseRemoteUrls(remoteVerbose: string): string[] {
    const urls = remoteVerbose.split(/\r?\n/).map(line => line.split(/\s+/)[1]).filter((url): url is string => !!url);
    return [...new Set(urls)];
}

/** The Azure DevOps Services organization of a git remote, for dev.azure.com and *.visualstudio.com remotes. */
export function azureDevOpsOrganization(remote: string): string | undefined {
    const patterns = [
        /^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\//i,
        /^(?:ssh:\/\/)?[^@]+@ssh\.dev\.azure\.com[:/]v3\/([^/]+)\//i,
        /^https?:\/\/(?:[^@/]+@)?([^./]+)\.visualstudio\.com\//i,
        /^(?:ssh:\/\/)?[^@]+@vs-ssh\.visualstudio\.com[:/]v3\/([^/]+)\//i,
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(remote.trim());
        if (match) {
            return decodeURIComponent(match[1]);
        }
    }
    return undefined;
}

export function isGitHubRemote(remote: string): boolean {
    return /^(?:https?:\/\/(?:[^@/]+@)?|(?:ssh:\/\/)?git@)(?:www\.)?github\.com[:/]/i.test(remote.trim());
}

/** Whether an MCP configuration (VS Code `servers` or Copilot CLI `mcpServers`, JSON with comments) has an Azure DevOps server. */
export function hasAzureDevOpsMcp(configText: string): boolean {
    const config = parse(configText, [], { allowTrailingComma: true }) as Record<string, unknown> | undefined;
    if (!config || typeof config !== 'object') {
        return false;
    }
    return ['servers', 'mcpServers'].some(key => {
        const servers = config[key];
        return !!servers && typeof servers === 'object' && Object.values(servers).some(isAzureDevOpsServer);
    });
}

function isAzureDevOpsServer(server: unknown): boolean {
    if (!server || typeof server !== 'object') {
        return false;
    }
    const { url, command, args } = server as { url?: unknown; command?: unknown; args?: unknown };
    const commandLine = [command, ...(Array.isArray(args) ? args : [])].filter(part => typeof part === 'string').join(' ');
    return (typeof url === 'string' && /\/\/mcp\.dev\.azure\.com(\/|$)/i.test(url)) || /@azure-devops\/mcp\b/i.test(commandLine);
}

export const azureDevOpsMcpName = 'ado-remote-mcp';

/**
 * Adds the remote Azure DevOps MCP server for an organization to an MCP configuration and returns the new text.
 * `servers` is VS Code's mcp.json, `mcpServers` is the Copilot CLI's mcp-config.json. Throws on invalid JSON.
 */
export function addAzureDevOpsMcp(configText: string, container: 'servers' | 'mcpServers', organization: string): string {
    const text = configText.trim() ? configText : '{}\n';
    const errors: ParseError[] = [];
    const config = parse(text, errors, { allowTrailingComma: true }) as Record<string, Record<string, unknown> | undefined> | undefined;
    if (errors.length > 0 || !config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('The file is not a valid JSON object.');
    }
    const existing = config[container] ?? {};
    let name = azureDevOpsMcpName;
    for (let i = 2; name in existing; i++) {
        name = `${azureDevOpsMcpName}-${i}`;
    }
    const entry = {
        type: 'http',
        url: `https://mcp.dev.azure.com/${encodeURIComponent(organization)}`,
        headers: { 'X-MCP-Toolsets': 'repos', 'X-MCP-Readonly': 'true' },
        ...(container === 'mcpServers' ? { tools: ['*'] } : {}),
    };
    const indent = /\n(\t| +)"/.exec(text)?.[1] ?? '  ';
    const edits = modify(text, [container, name], entry, {
        formattingOptions: { insertSpaces: indent !== '\t', tabSize: indent === '\t' ? 1 : indent.length, eol: text.includes('\r\n') ? '\r\n' : '\n' },
    });
    return applyEdits(text, edits);
}
