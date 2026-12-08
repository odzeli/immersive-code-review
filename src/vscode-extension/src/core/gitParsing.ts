/*
 * Decision rationale: Changed files and line mapping from git output
 *
 * What: Parses `git diff --name-status -z` into the list of changed files, parses `git diff -U0` hunks,
 * and moves a line number of an old head version to the matching line of a new head version.
 *
 * Why: The "All changes" list needs every changed file (also tests, binaries and files outside the steps),
 * and local threads must stay on their code when the author pushes and the review restarts on a new head.
 *
 * Decision: Plain parsing of git's porcelain-like output instead of the VS Code Git extension API, so the
 * logic is testable without VS Code and works on any commit pair, not only on the checked-out branch.
 *
 * Consequences:
 *   - A line inside a rewritten hunk has no exact counterpart; it maps to the start of the new hunk and is flagged as moved.
 */

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'typeChanged';

export interface ChangedFile {
    path: string;
    oldPath?: string;
    status: ChangeStatus;
}

const statusMap: Record<string, ChangeStatus> = {
    A: 'added',
    M: 'modified',
    D: 'deleted',
    R: 'renamed',
    C: 'copied',
    T: 'typeChanged',
};

/** Parses the output of `git diff --name-status -M -z <base> <head>`. */
export function parseNameStatus(output: string): ChangedFile[] {
    const tokens = output.split('\0').filter(t => t.length > 0);
    const files: ChangedFile[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const code = tokens[i];
        const status = statusMap[code[0]];
        if (!status) {
            continue;
        }
        if (status === 'renamed' || status === 'copied') {
            files.push({ status, oldPath: tokens[i + 1], path: tokens[i + 2] });
            i += 2;
        } else {
            files.push({ status, path: tokens[i + 1] });
            i += 1;
        }
    }
    return files;
}

/** Paths with uncommitted changes from `git status --porcelain=v1 -z` (renames report their new path). */
export function parsePorcelainPaths(output: string): string[] {
    const tokens = output.split('\0').filter(t => t.length > 0);
    const paths: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        const status = entry.slice(0, 2);
        paths.push(entry.slice(3));
        if (status.includes('R') || status.includes('C')) {
            i += 1; // the original path follows a rename or copy
        }
    }
    return paths;
}

export interface DiffHunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
}

/** Parses the `@@ -a,b +c,d @@` headers of `git diff -U0` output for one file. */
export function parseZeroContextHunks(diff: string): DiffHunk[] {
    const hunks: DiffHunk[] = [];
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
    let match: RegExpExecArray | null;
    while ((match = header.exec(diff)) !== null) {
        hunks.push({
            oldStart: Number(match[1]),
            oldCount: match[2] === undefined ? 1 : Number(match[2]),
            newStart: Number(match[3]),
            newCount: match[4] === undefined ? 1 : Number(match[4]),
        });
    }
    return hunks;
}

export interface MappedLine {
    line: number;
    /** The line itself was rewritten or deleted; `line` is the nearest place in the new version. */
    moved: boolean;
}

/** Maps a 1-based line of the old version to the new version through `-U0` hunks of old→new. */
export function mapLine(line: number, hunks: DiffHunk[]): MappedLine {
    let shift = 0;
    for (const hunk of hunks) {
        // git semantics: count 0 means "after line start", so the hunk occupies no old lines.
        const oldFirst = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
        const oldLast = hunk.oldStart + hunk.oldCount - 1;
        if (line < oldFirst) {
            break;
        }
        if (hunk.oldCount > 0 && line <= oldLast) {
            const newLine = hunk.newCount === 0 ? hunk.newStart + 1 : hunk.newStart;
            return { line: Math.max(1, newLine), moved: true };
        }
        shift += hunk.newCount - hunk.oldCount;
    }
    return { line: Math.max(1, line + shift), moved: false };
}
