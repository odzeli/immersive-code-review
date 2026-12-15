/*
 * Decision rationale: Review files and their validation
 *
 * What: Reads and writes the three files of a review folder (`review.json`, `cluster-changes.json`,
 * `comments.json`), validating each against its JSON Schema in `schemas/` and against the rules a schema
 * cannot express (unique ids, line order, pr threads carry their remote link).
 *
 * Why: The files are the source of truth. The agent may write them directly, without the extension's tools
 * (Agents window, CLI), so a broken or foreign file must be rejected with a message the agent can act on,
 * instead of being half-read or overwritten.
 *
 * Decision: Ajv with the same schema files that `contributes.jsonValidation` shows in the editor, so the
 * editor and the loader agree. The version is checked before the schema, so an unknown version gets its own
 * message instead of a list of schema errors.
 *
 * Consequences:
 *   - cluster-changes.json is owned by the utility; its schema checks only the fields the extension reads.
 */

import Ajv, { ErrorObject, ValidateFunction } from 'ajv';
import clusterChangesSchema from '../../schemas/cluster-changes.schema.json';
import commentsSchema from '../../schemas/comments.schema.json';
import reviewSchema from '../../schemas/review.schema.json';
import { parsePullRequestUrl } from './prUrl';
import { PlanItem, Report } from './report';
import { ReviewThread } from './threads';

export const reviewFileName = 'review.json';
export const clusterChangesFileName = 'cluster-changes.json';
export const commentsFileName = 'comments.json';
export const supportedVersion = 1;

export interface ReviewFile {
    version: 1;
    repo: string;
    prUrl?: string;
    createdAt?: string;
    plan: PlanItem[];
    currentStep?: number;
}

export interface CommentsFile {
    version: 1;
    threads: ReviewThread[];
}

export class ReviewFileError extends Error {}

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = {
    review: ajv.compile(reviewSchema),
    comments: ajv.compile(commentsSchema),
    clusterChanges: ajv.compile(clusterChangesSchema),
};

export function parseReviewFile(text: string, fileName = reviewFileName): ReviewFile {
    const value = parseJson(text, fileName);
    checkVersion(value, fileName);
    validate(validators.review, value, fileName);
    const file = value as ReviewFile;
    if (file.prUrl !== undefined) {
        try {
            parsePullRequestUrl(file.prUrl);
        } catch (error) {
            throw new ReviewFileError(`${fileName}: prUrl is not an Azure DevOps or GitHub pull request URL: ${file.prUrl}`);
        }
    }
    return file;
}

export function parseCommentsFile(text: string, fileName = commentsFileName): CommentsFile {
    const value = parseJson(text, fileName);
    checkVersion(value, fileName);
    validate(validators.comments, value, fileName);
    const file = value as CommentsFile;
    checkThreads(file.threads, fileName);
    return file;
}

export function parseClusterChangesFile(text: string, fileName = clusterChangesFileName): Report {
    const value = parseJson(text, fileName) as Partial<Report>;
    validate(validators.clusterChanges, value, fileName);
    return {
        repo: value.repo ?? '',
        base: value.base ?? value.baseCommit!,
        head: value.head ?? value.headCommit!,
        baseCommit: value.baseCommit!,
        headCommit: value.headCommit!,
        steps: value.steps!,
        excluded: value.excluded ?? [],
        unclustered: value.unclustered ?? [],
    };
}

export function serializeFile(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

function parseJson(text: string, fileName: string): unknown {
    try {
        return JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        throw new ReviewFileError(`${fileName} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function checkVersion(value: unknown, fileName: string): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ReviewFileError(`${fileName} must contain a JSON object.`);
    }
    const version = (value as { version?: unknown }).version;
    if (version !== supportedVersion) {
        throw new ReviewFileError(`${fileName} has version ${JSON.stringify(version)}, but this extension reads version ${supportedVersion} only. Write the file in version ${supportedVersion} or update the extension.`);
    }
}

function validate(validator: ValidateFunction, value: unknown, fileName: string): void {
    if (!validator(value)) {
        throw new ReviewFileError(`${fileName} does not match its schema: ${formatErrors(validator.errors ?? [])}`);
    }
}

function formatErrors(errors: ErrorObject[]): string {
    const shown = errors.slice(0, 5).map(e => {
        const where = e.instancePath || '/';
        const extra = e.keyword === 'additionalProperties' ? ` (${(e.params as { additionalProperty: string }).additionalProperty})`
            : e.keyword === 'enum' ? ` (${(e.params as { allowedValues: unknown[] }).allowedValues.join(', ')})`
                : '';
        return `${where} ${e.message}${extra}`;
    });
    const more = errors.length > shown.length ? `; and ${errors.length - shown.length} more` : '';
    return `${shown.join('; ')}${more}.`;
}

function checkThreads(threads: ReviewThread[], fileName: string): void {
    const threadIds = new Set<string>();
    const messageIds = new Set<string>();
    for (const thread of threads) {
        if (threadIds.has(thread.id)) {
            throw new ReviewFileError(`${fileName}: thread id ${thread.id} is used twice.`);
        }
        threadIds.add(thread.id);
        if (thread.endLine < thread.startLine) {
            throw new ReviewFileError(`${fileName}: thread ${thread.id} ends (line ${thread.endLine}) before it starts (line ${thread.startLine}).`);
        }
        if (thread.kind === 'pr' && !thread.remote) {
            throw new ReviewFileError(`${fileName}: thread ${thread.id} is a pr thread without "remote"; only the extension creates pr threads. Use kind "prDraft" with a "publish" request instead.`);
        }
        for (const message of thread.messages) {
            if (messageIds.has(message.id)) {
                throw new ReviewFileError(`${fileName}: message id ${message.id} is used twice.`);
            }
            messageIds.add(message.id);
        }
    }
}
