/*
 * Decision rationale: Links to changed files open the review diff
 *
 * What: When a changed file of the active review opens in a new plain editor tab (a file:line link in the
 * agent's chat answer, Quick Open, go to definition), the tab is replaced by the review diff at the same line,
 * and the owner is told which file was redirected (the first one of a review also opens the Immersive Code Review view).
 *
 * Why: The agent can only write ordinary file links in chat; command links in agent answers are not executed.
 * Intercepting the opened tab keeps the agent unaware of the extension while the user always lands in the diff.
 *
 * Decision: React to newly opened tabs only (tabGroups.onDidChangeTabs → opened), never to switching between
 * existing tabs, so a file the user deliberately opened stays. "Open File Without Diff" opens a file once
 * without redirect. The rejected alternative, a custom editor for changed files, would replace the text
 * editor everywhere and break normal editing.
 *
 * Consequences:
 *   - The plain tab is visible for a moment before the diff replaces it.
 *   - The line comes from the editor selection right after opening; a link that sets the selection later lands at the top.
 */

import * as vscode from 'vscode';
import { DiffOpener } from './diffs';
import { ReviewManager } from './review';

export class LinkRedirect implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly bypass = new Set<string>();
    private readonly inFlight = new Set<string>();

    constructor(
        private readonly reviews: ReviewManager,
        private readonly diffs: DiffOpener,
        private readonly onRedirected: (path: string) => unknown = () => undefined,
    ) {
        this.disposables.push(vscode.window.tabGroups.onDidChangeTabs(e => {
            for (const tab of e.opened) {
                void this.onOpened(tab);
            }
        }));
    }

    dispose(): void {
        this.disposables.forEach(d => d.dispose());
    }

    /** Opens a file once as a plain editor, without redirecting it to the diff. */
    async openWithoutDiff(uri: vscode.Uri): Promise<void> {
        this.bypass.add(uri.toString());
        try {
            await vscode.window.showTextDocument(uri, { preview: false });
        } finally {
            setTimeout(() => this.bypass.delete(uri.toString()), 1000);
        }
    }

    private async onOpened(tab: vscode.Tab): Promise<void> {
        if (!(tab.input instanceof vscode.TabInputText) || !vscode.workspace.getConfiguration('immersiveReview').get<boolean>('openLinksInDiff', true)) {
            return;
        }
        const uri = tab.input.uri;
        const key = uri.toString();
        if (uri.scheme !== 'file' || this.bypass.has(key) || this.inFlight.has(key)) {
            return;
        }
        const location = this.reviews.locate(uri);
        if (!location) {
            return;
        }
        this.inFlight.add(key);
        try {
            const line = await this.selectedLine(uri);
            const viewColumn = tab.group.viewColumn;
            await this.diffs.openFile({ path: location.path, line }, { preview: tab.isPreview, viewColumn });
            // Only the tab that triggered the redirect; tabs of the same file the user opened elsewhere stay.
            const stale = tab.group.tabs.find(t => t.input instanceof vscode.TabInputText && t.input.uri.toString() === key && !t.isDirty);
            if (stale) {
                await vscode.window.tabGroups.close(stale, true);
            }
            await this.onRedirected(location.path);
        } finally {
            this.inFlight.delete(key);
        }
    }

    private async selectedLine(uri: vscode.Uri): Promise<number | undefined> {
        const find = () => vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
        let editor = find();
        if (!editor) {
            await new Promise(resolve => setTimeout(resolve, 50));
            editor = find();
        }
        // Let a link's selection land before reading it.
        await new Promise(resolve => setTimeout(resolve, 30));
        editor = find() ?? editor;
        return editor ? editor.selection.active.line + 1 : undefined;
    }
}
