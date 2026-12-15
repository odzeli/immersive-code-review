<#
.SYNOPSIS
  Publishes cluster-changes into the skill of the Immersive Code Review extension and, with -Package, builds the VSIX.
.DESCRIPTION
  The extension ships the immersive-code-review skill (src/vscode-extension/skills/immersive-code-review/SKILL.md)
  together with the utility as framework-dependent binaries in the skill's tool/ folder, so the agent runs
  `dotnet <skill>/tool/cluster-changes/ClusterChanges.dll` without a clone of this repository.
  tool/cluster-changes/ holds the .NET binaries, tool/ts-analyzer/ the Node.js bundle; tool/ itself holds the docs the
  skill points to (README.md, docs/how-it-works.md) and the licenses. tool/ is build output and is not committed.
  -Package also installs the extension's npm packages, runs its tests and packages
  src/vscode-extension/dist/immersive-code-review.vsix.
#>
param(
    [switch]$Package,
    [string]$Configuration = 'Release'
)

$ErrorActionPreference = 'Stop'
$extensionDir = Join-Path $PSScriptRoot 'src/vscode-extension'
$toolDir = Join-Path $extensionDir 'skills/immersive-code-review/tool'

$binDir = Join-Path $toolDir 'cluster-changes'

if (Test-Path $toolDir) { Remove-Item $toolDir -Recurse -Force }

dotnet publish (Join-Path $PSScriptRoot 'src/ClusterChanges/ClusterChanges.csproj') `
    -c $Configuration -o $binDir -p:UseAppHost=false -p:DebugType=none -p:SatelliteResourceLanguages=en --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

# The utility finds the bundle in ../ts-analyzer/ when it is not next to the binaries.
$publishedBundleDir = Join-Path $binDir 'ts-analyzer'
if (-not (Test-Path (Join-Path $publishedBundleDir 'ts-analyzer.js'))) { throw 'ts-analyzer.js is missing from the publish output' }
Move-Item $publishedBundleDir (Join-Path $toolDir 'ts-analyzer')

# SKILL.md points the agent at these docs for the CLI options and the JSON format.
foreach ($f in 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md') { Copy-Item (Join-Path $PSScriptRoot $f) $toolDir }
New-Item -ItemType Directory -Force (Join-Path $toolDir 'docs') | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'docs/how-it-works.md') (Join-Path $toolDir 'docs')

$sizeMb = [math]::Round(((Get-ChildItem $toolDir -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "Utility published: $toolDir ($sizeMb MB)"

if ($Package) {
    Push-Location $extensionDir
    try {
        foreach ($step in @('ci', 'test', 'run package')) {
            Invoke-Expression "npm $step"
            if ($LASTEXITCODE -ne 0) { throw "npm $step failed with exit code $LASTEXITCODE" }
        }
    } finally {
        Pop-Location
    }
    Write-Host "Extension packaged: $(Join-Path $extensionDir 'dist/immersive-code-review.vsix')"
}