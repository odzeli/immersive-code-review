/*
 * Decision rationale: CLI entry of the TypeScript analyzer
 *
 * What: Reads an AnalysisRequest JSON (file path argument, or stdin) and writes the AnalysisResult JSON to stdout.
 *
 * Why: The .NET tool runs this bundle as a child process; the VS Code extension can import analyze() directly.
 *
 * Decision: A file argument avoids pipe-size limits on Windows for large requests; stdin stays supported.
 *
 * Consequences:
 *   - Errors go to stderr with a non-zero exit code; the .NET bridge turns them into diagnostics.
 */
import * as fs from 'fs';
import { analyze, AnalysisRequest } from './analyzer';

function main(): void {
  const input = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : fs.readFileSync(0, 'utf8');
  const request = JSON.parse(input) as AnalysisRequest;
  const result = analyze(request);
  process.stdout.write(JSON.stringify(result));
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
}
