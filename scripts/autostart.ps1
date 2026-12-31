[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Enable','Disable','Status','Start')]
    [string]$Action = 'Status',
    [string[]]$Projects = @()
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$startup = [Environment]::GetFolderPath('Startup')
if (-not $startup) { throw 'Windows Startup folder is unavailable.' }
$path = Join-Path $startup 'InterAI.lnk'
$label = 'InterAI - start desktop service at sign-in'
$shell = New-Object -ComObject WScript.Shell
$exists = Test-Path -LiteralPath $path -PathType Leaf
$link = $shell.CreateShortcut($path)
if ($exists -and $link.Description -ne $label) {
    throw 'Another shortcut already uses InterAI.lnk. Check your Windows Startup folder.'
}
if ($Action -eq 'Status') {
    if ($exists) { Write-Output "Enabled at sign-in: $($link.WorkingDirectory)" }
    else { Write-Output 'Disabled at sign-in' }
    return
}
if ($Action -eq 'Disable') {
    if ($exists) {
        if (-not $PSCmdlet.ShouldProcess($path, 'Remove InterAI startup shortcut')) { return }
        Remove-Item -LiteralPath $path
    }
    Write-Output 'Disabled at sign-in. To stop the current service, run npm.cmd stop.'
    return
}

$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((& $node --version) -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt 24) { throw 'Node 24+ required.' }
Push-Location -LiteralPath $root
try {
    & $node --input-type=module -e "import {windowsCodex} from './src/codex-cli.ts'; if (!windowsCodex(process.env)) process.exit(1)"
    if ($LASTEXITCODE) { throw 'Codex CLI (codex.exe or codex.cmd) was not found.' }
} finally { Pop-Location }
foreach ($file in 'dist/index.html','node_modules/ws/package.json','scripts/supervisor.ts','scripts/start-hidden.vbs') {
    if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
        throw 'Run npm.cmd ci and npm.cmd run build first.'
    }
}

$folders = foreach ($project in $Projects) {
    $dir = Get-Item -LiteralPath $project
    if (-not $dir.PSIsContainer -or $dir.PSProvider.Name -ne 'FileSystem' -or -not $dir.Parent) {
        throw 'Each project must be an existing folder, not a drive root.'
    }
    $dir.FullName.TrimEnd('\')
}
function Join-InterAIArguments([string[]]$Values) {
    return (($Values | ForEach-Object {
        if ($_ -match '["%\r\n]') { throw 'Unsupported character in startup path.' }
        '"' + $_ + '"'
    }) -join ' ')
}
if ($Action -eq 'Start') {
    $arguments = Join-InterAIArguments (@('scripts\supervisor.ts') + @($folders))
    if (-not $PSCmdlet.ShouldProcess($root, 'Start InterAI in background')) { return }
    Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $root -WindowStyle Hidden
    Write-Output 'Startup requested. See %LOCALAPPDATA%\InterAI\startup.log for service events.'
    return
}

$launcher = Join-Path $PSScriptRoot 'start-hidden.vbs'
if (-not (Test-Path -LiteralPath (Join-Path $env:WINDIR 'System32\vbscript.dll'))) {
    throw 'Windows Script Host with VBScript is required for the login shortcut.'
}
$link.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$link.WorkingDirectory = $root
$link.Arguments = Join-InterAIArguments (@($launcher,$node) + @($folders))
$link.Description = $label
if (-not $PSCmdlet.ShouldProcess($path, 'Save InterAI startup shortcut')) { return }
$link.Save()
Write-Output 'Enabled at sign-in. To start now, use -Action Start.'
