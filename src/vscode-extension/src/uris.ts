import * as path from 'path';
import * as vscode from 'vscode';

export const baseScheme = 'immersive-review';
export const emptyRef = 'empty';

/** A read-only file version at a commit, served by BaseContentProvider. */
export function commitUri(repoRoot: string, relativePath: string, ref: string): vscode.Uri {
    return vscode.Uri.from({
        scheme: baseScheme,
        path: `/${relativePath}`,
        query: new URLSearchParams({ ref, repo: repoRoot }).toString(),
    });
}

export function parseCommitUri(uri: vscode.Uri): { repoRoot: string; relativePath: string; ref: string } | undefined {
    if (uri.scheme !== baseScheme) {
        return undefined;
    }
    const query = new URLSearchParams(uri.query);
    const ref = query.get('ref');
    const repoRoot = query.get('repo');
    if (!ref || repoRoot === null) {
        return undefined;
    }
    return { repoRoot, relativePath: uri.path.replace(/^\/+/, ''), ref };
}

export function workingFileUri(repoRoot: string, relativePath: string): vscode.Uri {
    return vscode.Uri.file(path.join(repoRoot, ...relativePath.split('/')));
}
