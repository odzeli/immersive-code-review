/*
 * Decision rationale: Checking the tools the review needs
 *
 * What: Finds out whether a .NET 10+ runtime (for cluster-changes) and Node.js 18+ (for the TypeScript
 * analyzer) are installed, and turns a missing tool into a message that says what to install.
 *
 * Why: The utility ships inside the extension, but its runtimes do not; a missing runtime otherwise shows
 * up as an obscure process error in the middle of a review.
 *
 * Decision: Parse `dotnet --list-runtimes` and `node --version` instead of trusting PATH lookups, because an
 * older dotnet or node on PATH fails in the same obscure way as a missing one.
 *
 * Consequences:
 *   - Only the default PATH is checked; a node passed to the utility with --node is not seen.
 *   - The messages point to "Immersive Review: Check Requirements", which installs the missing runtime.
 */

import { execFile } from 'child_process';

export const requiredDotnetMajor = 10;
export const requiredNodeMajor = 18;

export interface ToolCheck {
    dotnet?: string;
    node?: string;
}

/** Highest Microsoft.NETCore.App major version in `dotnet --list-runtimes` output. */
export function dotnetRuntimeMajor(listRuntimes: string): number | undefined {
    const majors = [...listRuntimes.matchAll(/^Microsoft\.NETCore\.App (\d+)\./gm)].map(m => Number(m[1]));
    return majors.length > 0 ? Math.max(...majors) : undefined;
}

export function nodeMajor(version: string): number | undefined {
    const match = /^v?(\d+)\./.exec(version.trim());
    return match ? Number(match[1]) : undefined;
}

/** Returns one message per missing or too old tool. */
export async function checkTools(run: (command: string, args: string[]) => Promise<string | undefined> = runQuiet): Promise<ToolCheck> {
    const [runtimes, node] = await Promise.all([run('dotnet', ['--list-runtimes']), run('node', ['--version'])]);
    const result: ToolCheck = {};
    const dotnet = runtimes === undefined ? undefined : dotnetRuntimeMajor(runtimes);
    if (dotnet === undefined || dotnet < requiredDotnetMajor) {
        result.dotnet = dotnet === undefined
            ? `.NET is not installed or "dotnet" is not on PATH. cluster-changes needs the .NET ${requiredDotnetMajor} runtime or newer: https://dotnet.microsoft.com/download`
            : `cluster-changes needs the .NET ${requiredDotnetMajor} runtime or newer; the newest installed is .NET ${dotnet}: https://dotnet.microsoft.com/download`;
    }
    const nodeVersion = node === undefined ? undefined : nodeMajor(node);
    if (nodeVersion === undefined || nodeVersion < requiredNodeMajor) {
        result.node = nodeVersion === undefined
            ? `Node.js is not installed or "node" is not on PATH. The TypeScript analyzer needs Node.js ${requiredNodeMajor} or newer: https://nodejs.org`
            : `The TypeScript analyzer needs Node.js ${requiredNodeMajor} or newer; found ${node!.trim()}: https://nodejs.org`;
    }
    for (const key of ['dotnet', 'node'] as const) {
        if (result[key]) {
            result[key] += ` "Immersive Review: Check Requirements" installs it.`;
        }
    }
    return result;
}

/** stdout of a command, or undefined when it cannot start or exits with an error. */
export function runQuiet(command: string, args: string[]): Promise<string | undefined> {
    return new Promise(resolve => {
        execFile(command, args, { windowsHide: true, timeout: 15000 }, (error, stdout) => resolve(error ? undefined : stdout));
    });
}
