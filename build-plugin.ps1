<#
.SYNOPSIS
  Builds the immersive-code-review Copilot plugin: publishes cluster-changes into the skill's tool/ folder.
.DESCRIPTION
  The plugin ships the utility as framework-dependent binaries next to SKILL.md, so the skill runs
  `dotnet <skill>/tool/ClusterChanges.dll` without a clone of this repository.
  -Install registers this repository as the local marketplace `immersive-code-review` and installs the plugin.
  A local marketplace plugin is loaded live from plugin/, so later rebuilds need no reinstall.
#>
param(
    [switch]$Install,
    [string]$Configuration = 'Release'
)

$ErrorActionPreference = 'Stop'
$pluginDir = Join-Path $PSScriptRoot 'plugin'
$toolDir = Join-Path $pluginDir 'skills/immersive-code-review/tool'

if (Test-Path $toolDir) { Remove-Item $toolDir -Recurse -Force }

dotnet publish (Join-Path $PSScriptRoot 'src/ClusterChanges/ClusterChanges.csproj') `
    -c $Configuration -o $toolDir -p:UseAppHost=false -p:DebugType=none -p:SatelliteResourceLanguages=en --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

if (-not (Test-Path (Join-Path $toolDir 'ts-analyzer/ts-analyzer.js'))) { throw 'ts-analyzer.js is missing from the publish output' }

# SKILL.md points the agent at these docs for the CLI options and the JSON format.
foreach ($f in 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md') { Copy-Item (Join-Path $PSScriptRoot $f) $toolDir }
New-Item -ItemType Directory -Force (Join-Path $toolDir 'docs') | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'docs/how-it-works.md') (Join-Path $toolDir 'docs')

$sizeMb = [math]::Round(((Get-ChildItem $toolDir -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "Plugin built: $pluginDir (tool: $sizeMb MB)"

if ($Install) {
    # This Copilot CLI accepts no local path in `plugin install`; a local marketplace is the supported route.
    if ((copilot plugin marketplace list | Out-String) -notmatch '(?m)^\s*\S\s+immersive-code-review\b') {
        copilot plugin marketplace add $PSScriptRoot
        if ($LASTEXITCODE -ne 0) { throw "copilot plugin marketplace add failed with exit code $LASTEXITCODE" }
    }
    if ((copilot plugin list | Out-String) -notmatch 'immersive-code-review@immersive-code-review') {
        copilot plugin install immersive-code-review@immersive-code-review
        if ($LASTEXITCODE -ne 0) { throw "copilot plugin install failed with exit code $LASTEXITCODE" }
    }
    copilot plugin list
}
