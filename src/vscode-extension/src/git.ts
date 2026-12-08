/*
 * Decision rationale: Running git
 *
 * What: Runs git in a repository and returns stdout.
 *
 * Why: The extension needs file versions at arbitrary commits and diffs between commits, which the VS Code Git
 * extension API does not expose for commits that are not checked out.
 *
 * Decision: execFile with an argument array (no shell, no quoting issues) and a large output buffer.
 *
 * Consequences:
 *   - git must be on PATH, the same requirement the skill already has.
 */

import { execFile } from 'child_process';

export function runGit(cwd: string, args: string[], allowFailure = false): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                if (allowFailure) {
                    resolve('');
                    return;
                }
                reject(new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`));
                return;
            }
            resolve(stdout);
        });
    });
}
