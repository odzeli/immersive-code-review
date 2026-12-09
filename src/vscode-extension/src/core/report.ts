/*
 * Decision rationale: Presented steps from the cluster-changes report
 *
 * What: Types of the cluster-changes JSON the extension reads, the conversion of the agent's plan
 * (presented steps, each merging utility steps) into steps with their files and hunks, and the step a file
 * belongs to when the tree follows the active diff.
 *
 * Why: The skill merges small utility steps into one presented step and reorders steps by meaning, so the
 * tree and the diffs must follow the agent's plan, not the raw utility order.
 *
 * Decision: The plan is optional; without it every utility step is presented one to one. Utility steps
 * that the plan forgot are appended at the end, so no changed hunk disappears from the view.
 *
 * Consequences:
 *   - Only the fields the extension needs are typed; the JSON format is owned by src/ClusterChanges/Output/Report.cs.
 */

export interface ReportRange {
    start: number;
    count: number;
}

export interface ReportHunk {
    id: string;
    file: string;
    oldFile?: string;
    language: string;
    oldRange: ReportRange;
    newRange: ReportRange;
    containerKind: string;
    container?: string;
    enclosingMethod?: string;
    triviaOnly?: boolean;
}

export interface ReportStep {
    id: number;
    trivial: boolean;
    kind: string;
    hunks: ReportHunk[];
    layers?: { layer: number; units: { files: string[]; hunks: string[] }[] }[];
}

export interface Report {
    repo: string;
    base: string;
    head: string;
    baseCommit: string;
    headCommit: string;
    steps: ReportStep[];
    excluded: { file: string; pattern: string; hunks: number }[];
    unclustered: { file: string; oldFile?: string | null; change: string; reason: string }[];
}

export interface PlanItem {
    title: string;
    utilitySteps: number[];
}

export interface StepHunk {
    id: string;
    oldRange: ReportRange;
    newRange: ReportRange;
}

export interface StepFile {
    path: string;
    oldPath?: string;
    hunks: StepHunk[];
}

export interface PresentedStep {
    number: number;
    title: string;
    utilitySteps: number[];
    files: StepFile[];
}

export function buildPresentedSteps(report: Report, plan?: PlanItem[]): PresentedStep[] {
    const byId = new Map(report.steps.map(s => [s.id, s]));
    const used = new Set<number>();
    const items: PlanItem[] = [];

    for (const item of plan ?? []) {
        const ids = item.utilitySteps.filter(id => byId.has(id) && !used.has(id));
        ids.forEach(id => used.add(id));
        if (ids.length > 0) {
            items.push({ title: item.title, utilitySteps: ids });
        }
    }
    for (const step of report.steps) {
        if (!used.has(step.id)) {
            items.push({ title: defaultTitle(step), utilitySteps: [step.id] });
        }
    }

    return items.map((item, index) => ({
        number: index + 1,
        title: item.title,
        utilitySteps: item.utilitySteps,
        files: collectFiles(item.utilitySteps.map(id => byId.get(id)!)),
    }));
}

/** The step a file is shown under when its diff becomes active: the current step if it has the file, else the first step that has it. */
export function stepOfFile(steps: PresentedStep[], currentStep: number | undefined, filePath: string): PresentedStep | undefined {
    const withFile = steps.filter(s => s.files.some(f => f.path === filePath));
    return withFile.find(s => s.number === currentStep) ?? withFile[0];
}

function collectFiles(steps: ReportStep[]): StepFile[] {
    const order = fileOrder(steps);
    const files = new Map<string, StepFile>();
    for (const step of steps) {
        for (const hunk of step.hunks) {
            let file = files.get(hunk.file);
            if (!file) {
                file = { path: hunk.file, oldPath: hunk.oldFile, hunks: [] };
                files.set(hunk.file, file);
            }
            file.hunks.push({ id: hunk.id, oldRange: hunk.oldRange, newRange: hunk.newRange });
        }
    }
    for (const file of files.values()) {
        file.hunks.sort((a, b) => a.newRange.start - b.newRange.start || a.oldRange.start - b.oldRange.start);
    }
    return [...files.values()].sort((a, b) => (order.get(a.path) ?? 1e9) - (order.get(b.path) ?? 1e9));
}

// Definers before users: the order of files in the utility's layers, then the order of first appearance.
function fileOrder(steps: ReportStep[]): Map<string, number> {
    const order = new Map<string, number>();
    for (const step of steps) {
        for (const layer of step.layers ?? []) {
            for (const unit of layer.units) {
                for (const file of unit.files) {
                    if (!order.has(file)) {
                        order.set(file, order.size);
                    }
                }
            }
        }
    }
    for (const step of steps) {
        for (const hunk of step.hunks) {
            if (!order.has(hunk.file)) {
                order.set(hunk.file, order.size);
            }
        }
    }
    return order;
}

function defaultTitle(step: ReportStep): string {
    const files = [...new Set(step.hunks.map(h => h.file.split('/').pop()))];
    const shown = files.slice(0, 2).join(', ');
    return files.length > 2 ? `${shown} +${files.length - 2}` : shown;
}
