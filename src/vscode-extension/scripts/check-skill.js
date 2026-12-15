// Checks that the skill folder holds the published utility before `npm run package` puts it into the VSIX.
// SKILL.md is committed; its tool/ folder is build output of ./build.ps1 at the repository root.
const fs = require('fs');
const path = require('path');

const skill = path.resolve(__dirname, '../skills/immersive-code-review');

for (const required of ['SKILL.md', 'tool/cluster-changes/ClusterChanges.dll', 'tool/ts-analyzer/ts-analyzer.js', 'tool/README.md']) {
    if (!fs.existsSync(path.join(skill, required))) {
        console.error(`Missing ${path.join(skill, required)}. Run ./build.ps1 at the repository root first to publish the utility.`);
        process.exit(1);
    }
}

const files = fs.readdirSync(skill, { recursive: true }).filter(f => fs.statSync(path.join(skill, f)).isFile()).length;
console.log(`Skill ready in ${skill} (${files} files).`);