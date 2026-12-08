// Copies the immersive-code-review skill (SKILL.md and its tool/ with cluster-changes and ts-analyzer) from
// plugin/skills/ into the extension, so the VSIX ships the one source of the skill. Run by `npm run package`.
const fs = require('fs');
const path = require('path');

const source = path.resolve(__dirname, '../../../plugin/skills/immersive-code-review');
const target = path.resolve(__dirname, '../skills/immersive-code-review');

for (const required of ['SKILL.md', 'tool/cluster-changes/ClusterChanges.dll', 'tool/ts-analyzer/ts-analyzer.js']) {
    if (!fs.existsSync(path.join(source, required))) {
        console.error(`Missing ${path.join(source, required)}. Run ./build-plugin.ps1 first to publish the utility into plugin/.`);
        process.exit(1);
    }
}

fs.rmSync(path.dirname(target), { recursive: true, force: true });
fs.cpSync(source, target, { recursive: true });
const files = fs.readdirSync(target, { recursive: true }).filter(f => fs.statSync(path.join(target, f)).isFile()).length;
console.log(`Copied the skill into ${target} (${files} files).`);
