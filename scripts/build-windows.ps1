[CmdletBinding()]
param(
    [switch]$Offline,
    [ValidatePattern('^[0-9A-Fa-f]{40}$')][string]$SigningThumbprint,
    [ValidateSet('CurrentUser','LocalMachine')][string]$SigningStore = 'CurrentUser',
    [uri]$TimestampUrl
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Assert-InterAIBuildStep([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit code $LASTEXITCODE)" }
}

function Set-InterAIPublisherSignature([string]$Path) {
    if (!$SigningThumbprint) { return }
    $storeArgs = @('/s', 'My')
    if ($SigningStore -eq 'LocalMachine') { $storeArgs += '/sm' }
    # /sha1 identifies the installed certificate. File and timestamp digests use SHA-256.
    & $signTool sign @storeArgs /sha1 $SigningThumbprint /fd SHA256 /tr $TimestampUrl.AbsoluteUri /td SHA256 $Path
    Assert-InterAIBuildStep 'Authenticode signing'
    & $signTool verify /pa /all /tw $Path
    Assert-InterAIBuildStep 'Authenticode verification'
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.Thumbprint -ne $SigningThumbprint) {
        throw "Unexpected publisher or missing trusted timestamp on $Path"
    }
}

function Get-InterAIWiX([string]$Cache, [string]$Work) {
    $tools = Join-Path $Cache 'bin'
    $archive = Join-Path $Cache 'wix314-binaries.zip'
    $digest = '6AC824E1642D6F7277D0ED7EA09411A508F6116BA6FAE0AA5F2C7DAA2FF43D31'
    $url = 'https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip'
    if ((Test-Path -LiteralPath "$tools\candle.exe" -PathType Leaf) -and
        (Test-Path -LiteralPath "$tools\light.exe" -PathType Leaf)) { return $tools }

    if (!(Test-Path -LiteralPath $archive -PathType Leaf) -or
        (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $digest) {
        if ($Offline) { throw "Missing or invalid WiX 3.14.1 offline cache: $archive" }
        $download = Join-Path $Work 'wix314-binaries.zip'
        & curl.exe --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 180 -o $download $url
        Assert-InterAIBuildStep 'WiX 3.14.1 download'
        if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $digest) {
            throw 'WiX 3.14.1 archive SHA-256 mismatch'
        }
        New-Item -ItemType Directory -Force -Path $Cache | Out-Null
        Copy-Item -LiteralPath $download -Destination $archive -Force
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $tools -Force
    return $tools
}

Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    $root = (Get-Location).Path
    if ($SigningThumbprint) {
        if ($Offline) { throw 'Timestamping requires an online build. Omit -Offline for signed builds.' }
        if (!$TimestampUrl -or !$TimestampUrl.IsAbsoluteUri -or $TimestampUrl.Scheme -notin 'http','https') {
            throw 'Specify the RFC 3161 timestamp URL provided by the certificate issuer.'
        }
        $cert = Get-ChildItem -Path "Cert:\$SigningStore\My" -CodeSigningCert | Where-Object {
            $_.Thumbprint -eq $SigningThumbprint -and $_.HasPrivateKey -and
            $_.NotBefore -le (Get-Date) -and $_.NotAfter -gt (Get-Date)
        }
        if (!$cert) { throw 'No matching valid Windows code-signing certificate with a private key.' }
        $signTool = Get-Command signtool.exe -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1 -ExpandProperty Source
        if (!$signTool) {
            $kits = [Environment]::GetFolderPath('ProgramFilesX86')
            $signTool = Get-ChildItem -Path "$kits\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
                Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
        }
        if (!$signTool) { throw 'Install the Windows SDK signing tools.' }
    } elseif ($TimestampUrl -or $PSBoundParameters.ContainsKey('SigningStore')) {
        throw 'Specify -SigningThumbprint to select the publisher certificate.'
    } else {
        Write-Warning 'Unsigned development build. Windows Smart App Control may block the executable.'
    }
    $version = (Get-Content -LiteralPath 'package.json' -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($version -notmatch '^(\d{1,3})\.(\d{1,3})\.(\d{1,5})$' -or
        [int]$Matches[1] -gt 255 -or [int]$Matches[2] -gt 255 -or [int]$Matches[3] -gt 65535) {
        throw "Invalid Windows Installer version: $version"
    }
    $product = [Guid]::NewGuid().ToString('D').ToUpperInvariant()
    $framework = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release
    if ($framework.Release -lt 528040) { throw 'Install .NET Framework 4.8 or later.' }
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (!(Test-Path -LiteralPath $csc -PathType Leaf)) {
        $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
    }
    if (!(Test-Path -LiteralPath $csc -PathType Leaf)) { throw 'Cannot find the .NET Framework C# compiler.' }
    & node.exe -e "if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Node.js 24+ required')"
    Assert-InterAIBuildStep 'Node.js version check'
    if (!(Test-Path -LiteralPath 'node_modules\.bin\vite.cmd' -PathType Leaf)) {
        throw 'Run npm.cmd ci first to install the project dependencies.'
    }
    $icon = Join-Path $root 'windows\InterAI.ico'
    $sources = @(Get-ChildItem -LiteralPath 'windows' -Filter '*.cs' -File | Sort-Object Name | Select-Object -ExpandProperty FullName)
    if (!$sources.Count -or !(Test-Path -LiteralPath $icon -PathType Leaf)) { throw 'Windows desktop sources or icon missing.' }

    # Keep each build separate. Only the finished setup EXE and its digest go into release.
    $work = Join-Path $root ('.scratch\win-build-' + $product.Substring(0, 12))
    New-Item -ItemType Directory -Path $work | Out-Null
    Write-Host "Build directory: $work"
    $wix = Get-InterAIWiX -Cache (Join-Path $root '.scratch\win-tools-3141') -Work $work
    $app = Join-Path $work 'app'
    & npm.cmd run build
    Assert-InterAIBuildStep 'Web build'
    $stageArgs = @($app)
    if ($Offline) { $stageArgs += '--offline' }
    & node.exe scripts/stage-windows.mjs @stageArgs
    Assert-InterAIBuildStep 'Windows runtime staging'

    $metadata = Join-Path $work 'Build.cs'
    @"
namespace InterAI.Desktop {
    internal static class Build {
        public const string Version = "$version";
        public const string Product = "{$product}";
    }
}
"@ | Set-Content -LiteralPath $metadata -Encoding UTF8
    $sources += $metadata
    $flags = @('/nologo', '/target:winexe', '/langversion:5', '/codepage:65001', '/optimize+',
        "/win32icon:$icon", '/reference:System.dll,System.Core.dll,System.Web.Extensions.dll,System.Windows.Forms.dll,System.Drawing.dll,Microsoft.CSharp.dll')
    & $csc @flags "/out:$app\InterAI.exe" @sources
    Assert-InterAIBuildStep 'Desktop compilation'
    Set-InterAIPublisherSignature "$app\InterAI.exe"

    $msi = Join-Path $work 'InterAI.msi'
    & node.exe scripts/windows-files.mjs $app "$work\Files.wxs"
    Assert-InterAIBuildStep 'WiX payload manifest'
    & "$wix\candle.exe" -nologo "-dProduct=$product" "-dVersion=$version" "-dIcon=$icon" -out "$work\Package.wixobj" "$root\windows\Package.wxs"
    Assert-InterAIBuildStep 'WiX package compilation'
    & "$wix\candle.exe" -nologo -out "$work\Files.wixobj" "$work\Files.wxs"
    Assert-InterAIBuildStep 'WiX payload compilation'
    # This package is per-user only (ICE91) and deliberately upgrades same-version builds (ICE61).
    & "$wix\light.exe" -nologo -spdb -sice:ICE91 -sice:ICE61 -out $msi "$work\Package.wixobj" "$work\Files.wixobj"
    Assert-InterAIBuildStep 'WiX MSI linking'
    Set-InterAIPublisherSignature $msi

    $name = "InterAI-$version-Setup.exe"
    $setup = Join-Path $work $name
    & $csc @flags '/define:SETUP' "/resource:$msi,InterAI.msi" "/out:$setup" @sources
    Assert-InterAIBuildStep 'Setup compilation'
    Set-InterAIPublisherSignature $setup
    New-Item -ItemType Directory -Path 'release' -Force | Out-Null
    $output = Join-Path $root "release\$name"
    Copy-Item -LiteralPath $setup -Destination $output -Force
    $hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $name" | Set-Content -LiteralPath "$output.sha256" -Encoding Ascii
    Get-Item -LiteralPath $output, "$output.sha256" | Select-Object FullName, Length
} finally {
    Pop-Location
}
