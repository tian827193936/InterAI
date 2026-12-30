param([switch]$Personal, [switch]$Offline)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Push-Location (Split-Path -Parent $PSScriptRoot)

function Assert-ToolSuccess([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed ($LASTEXITCODE)" }
}

function Get-InterAILibrary([string]$Artifact, [string]$Digest) {
    $file = Join-Path 'android/.cache/libs' (Split-Path -Leaf $Artifact)
    if (-not (Test-Path -LiteralPath $file)) {
        if ($Offline) { throw "Missing dependency $file" }
        & curl.exe --proto '=https' -fsSL --max-time 90 "https://repo.maven.apache.org/maven2/com/squareup/$Artifact" -o $file
        Assert-ToolSuccess 'Maven download'
    }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Digest) { throw "Unexpected digest for $file" }
}

try {
    $sdk = $env:ANDROID_HOME
    if (-not $sdk) { $sdk = $env:ANDROID_SDK_ROOT }
    if (-not $sdk -or -not $env:JAVA_HOME) { throw 'Set ANDROID_HOME and JAVA_HOME (JDK 17) first.' }
    $tools = Join-Path $sdk 'build-tools/34.0.0'
    $gradle = $env:INTERAI_GRADLE
    if (-not $gradle) { $gradle = (Get-Command gradle.bat).Source }
    New-Item -ItemType Directory -Force -Path 'release','android/.cache/libs' | Out-Null
    Get-InterAILibrary 'okhttp3/okhttp/3.14.9/okhttp-3.14.9.jar' '2570FAB55515CBF881D7A4CEEF49FC515490BC027057E666776A2832465AECA0'
    Get-InterAILibrary 'okio/okio/1.17.5/okio-1.17.5.jar' '19A7FF48D86D3CF4497F7F250FBF295F430C13A528DD5B7B203F821802B886AD'
    & npm.cmd run build
    Assert-ToolSuccess 'Vue build'
    $configArgs = @()
    if ($Personal) { $configArgs += '--personal' }
    & node.exe scripts/phone-config.mjs @configArgs
    Assert-ToolSuccess 'Endpoint validation'
    $gradleArgs = @('-p','android',':app:assembleRelease','--console=plain')
    if ($Offline) { $gradleArgs += '--offline' }
    & $gradle @gradleArgs
    Assert-ToolSuccess 'Android build'

    # Keep the upgrade key outside the repository. DPAPI binds its password to this Windows user.
    $dir = Join-Path $env:LOCALAPPDATA 'InterAI/signing'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $key = Join-Path $dir 'mobile.p12'
    $vault = Join-Path $dir 'mobile.dpapi'
    if (-not (Test-Path -LiteralPath $vault)) {
        if (Test-Path -LiteralPath $key) { throw 'Signing password is missing. Restore the original credentials.' }
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $secret = ConvertTo-SecureString -AsPlainText -Force -String ([Convert]::ToBase64String($bytes))
        ConvertFrom-SecureString -SecureString $secret | Set-Content -LiteralPath $vault -Encoding Ascii
    }
    $password = ConvertTo-SecureString -String (Get-Content -LiteralPath $vault -Raw).Trim()
    $env:INTERAI_APK_PASS = [Net.NetworkCredential]::new('', $password).Password
    if (-not (Test-Path -LiteralPath $key)) {
        & (Join-Path $env:JAVA_HOME 'bin/keytool.exe') -genkeypair -alias interai -keyalg RSA -keysize 3072 -validity 10950 -storetype PKCS12 -keystore $key -storepass:env INTERAI_APK_PASS -dname 'CN=InterAI Mobile'
        Assert-ToolSuccess 'Create signing identity'
    }
    $build = 'android/app/build/outputs/apk/release'
    $meta = Get-Content -LiteralPath "$build/output-metadata.json" -Raw | ConvertFrom-Json
    $apk = 'release/InterAI-' + $meta.elements[0].versionName + '.apk'
    $signer = Join-Path $tools 'apksigner.bat'
    & $signer sign --ks $key --ks-key-alias interai --ks-pass env:INTERAI_APK_PASS --v4-signing-enabled false --out $apk (Join-Path $build $meta.elements[0].outputFile)
    Assert-ToolSuccess 'Sign APK'
    & $signer verify --verbose $apk
    Assert-ToolSuccess 'Verify APK'
    Get-Item -LiteralPath $apk | Select-Object FullName, Length
} finally {
    $env:INTERAI_APK_PASS = $null
    Pop-Location
}
