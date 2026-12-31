[CmdletBinding()]
param([string]$BuildDirectory, [switch]$RequireSigned)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Assert-InterAIPublisher([string]$Path, [string]$Expected) {
    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    if ($sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or
        ($Expected -and $sig.SignerCertificate.Thumbprint -ne $Expected)) {
        throw "Missing or invalid publisher signature or timestamp: $Path"
    }
    return $sig.SignerCertificate.Thumbprint
}
Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    $version = (Get-Content -Raw -LiteralPath 'package.json' -Encoding UTF8 | ConvertFrom-Json).version
    $file = Get-Item -LiteralPath "release\InterAI-$version-Setup.exe"
    $publisher = $null
    if ($RequireSigned -or (Get-AuthenticodeSignature -LiteralPath $file.FullName).Status -ne 'NotSigned') {
        $publisher = Assert-InterAIPublisher $file.FullName ''
    }
    if (!(Get-Content -LiteralPath ($file.FullName + '.sha256')).StartsWith(
        (Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant() + '  ')) { throw 'Setup digest differs' }
    if (!$BuildDirectory) {
        $BuildDirectory = Get-ChildItem -LiteralPath '.scratch' -Directory -Filter 'win-build-*' |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName $file.Name) } |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    $work = (Resolve-Path -LiteralPath $BuildDirectory).Path
    $test = New-Item -ItemType Directory -Path (Join-Path $work ('check-' + [Guid]::NewGuid().ToString('N').Substring(0,8)))
    $msi = Join-Path $test.FullName 'InterAI.msi'
    $exe = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($file.FullName))
    $stream = $exe.GetManifestResourceStream('InterAI.msi')
    $output = [IO.File]::Create($msi)
    try { $stream.CopyTo($output) } finally { $stream.Dispose(); $output.Dispose() }
    if ((Get-FileHash -LiteralPath $msi).Hash -ne (Get-FileHash -LiteralPath "$work\InterAI.msi").Hash) {
        throw 'Embedded MSI differs from the build. Select the matching -BuildDirectory.'
    }
    if ($publisher) { $null = Assert-InterAIPublisher $msi $publisher }

    # Inspect the MSI and its cabinet without registering a product, creating
    # shortcuts or writing any sign-in settings on the test computer.
    $dump = Join-Path $test.FullName 'files'
    $xml = Join-Path $test.FullName 'package.wxs'
    & '.\.scratch\win-tools-3141\bin\dark.exe' -nologo -x $dump -o $xml $msi
    if ($LASTEXITCODE) { throw 'MSI extraction failed' }
    [xml]$package = Get-Content -LiteralPath $xml -Raw -Encoding UTF8
    $ns = New-Object Xml.XmlNamespaceManager($package.NameTable)
    $ns.AddNamespace('w', 'http://schemas.microsoft.com/wix/2006/wi')
    if (!$package.SelectSingleNode("//w:Feature[@Id='LoginStart' and @Level='2']/w:ComponentRef[@Id='LoginShortcut']", $ns) -or
        !$package.SelectSingleNode("//w:Property[@Id='INSTALLLEVEL' and @Value='1']", $ns)) {
        throw 'Sign-in startup must be optional and disabled by default'
    }
    $files = $package.SelectNodes("//w:Directory[@Id='INSTALLDIR']//w:File", $ns)
    if ($files.Count -ne @(Get-ChildItem -LiteralPath "$work\app" -Recurse -File).Count) { throw 'File count differs' }
    $runtime = (New-Item -ItemType Directory -Path (Join-Path $test.FullName 'InterAI test')).FullName
    foreach ($entry in $files) {
        $path = $entry.GetAttribute('Name')
        $dir = $entry.ParentNode.ParentNode
        while ($dir.GetAttribute('Id') -ne 'INSTALLDIR') {
            $path = [IO.Path]::Combine($dir.GetAttribute('Name'), $path)
            $dir = $dir.ParentNode
        }
        $target = [IO.Path]::GetFullPath([IO.Path]::Combine($runtime, $path))
        $id = $entry.GetAttribute('Id')
        if (!$target.StartsWith($runtime + '\') -or $id -notmatch '^(DesktopExe|F[0-9a-f]{32})$') {
            throw 'Invalid package path'
        }
        $source = "$dump\File\$id"
        if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath "$work\app\$path").Hash) {
            throw "File mismatch: $path"
        }
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        [IO.File]::Copy($source, $target)
    }
    if ($publisher) { $null = Assert-InterAIPublisher "$runtime\InterAI.exe" $publisher }
    Write-Host "Verified $($files.Count) embedded files. Login startup is opt-in."

    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (!(Test-Path -LiteralPath $csc)) {
        $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
    }
    $harness = Join-Path $runtime 'DesktopTests.exe'
    $references = '/r:System.dll,System.Core.dll,System.Web.Extensions.dll,System.Windows.Forms.dll,System.Drawing.dll,Microsoft.CSharp.dll'
    & $csc /nologo /langversion:5 /codepage:65001 /target:exe /main:DesktopTests /win32icon:windows/InterAI.ico $references "/out:$harness" "/r:$runtime\InterAI.exe" 'windows\tests\DesktopTests.cs'
    if ($LASTEXITCODE) { throw 'Test compilation failed' }
    Set-Location -LiteralPath $test.FullName
    & $harness preview
    if ($LASTEXITCODE) { throw 'Preview failed' }
    Write-Host "Preview directory: $($test.FullName)"
    & $harness
    if ($LASTEXITCODE) { throw 'Tray lifecycle test failed' }
} finally {
    Pop-Location
}
