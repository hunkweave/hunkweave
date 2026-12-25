<#
.SYNOPSIS
  Install or upgrade hunkweave on Windows x86_64 from GitHub Releases.
.EXAMPLE
  irm https://raw.githubusercontent.com/hunkweave/hunkweave/main/scripts/install.ps1 | iex
#>
param(
  [string]$Version = $env:HUNKWEAVE_VERSION,
  [switch]$Prerelease = ($env:HUNKWEAVE_PRERELEASE -eq "1"),
  [string]$InstallDir = $(if ($env:HUNKWEAVE_INSTALL_DIR) { $env:HUNKWEAVE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "hunkweave\bin" })
)

$ErrorActionPreference = "Stop"
$Repo = "hunkweave/hunkweave"
$Target = "x86_64-pc-windows-msvc"

function Resolve-ReleaseTag {
  if ($Version) {
    $clean = $Version.Trim()
    if (-not $clean.StartsWith("v")) { $clean = "v$clean" }
    if ($clean -notmatch '^v[A-Za-z0-9._-]+$' -or $clean.Contains("..")) {
      throw "Invalid release version: $Version"
    }
    return $clean
  }

  $headers = @{
    "Accept"     = "application/vnd.github+json"
    "User-Agent" = "hunkweave-installer"
  }

  if (-not $Prerelease) {
    try {
      $latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
      if ($latest.tag_name) { return $latest.tag_name.Trim() }
    } catch {
      Write-Host "No stable GitHub release found yet; falling back to latest prerelease." -ForegroundColor Yellow
    }
  }

  $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=20" -Headers $headers
  $match = $releases | Where-Object { -not $_.draft -and $_.tag_name } | Select-Object -First 1
  if (-not $match) {
    throw "Could not resolve any published release from https://github.com/$Repo/releases"
  }
  return $match.tag_name.Trim()
}

$Tag = Resolve-ReleaseTag
$Asset = "hunkweave-$Tag-$Target.zip"
$BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hunkweave-install-" + [System.Guid]::NewGuid().ToString("N"))

try {
  New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null
  $ArchivePath = Join-Path $TmpDir $Asset
  $ShaPath = "$ArchivePath.sha256"

  Write-Host "Installing hunkweave $Tag ($Target)..."
  Invoke-WebRequest -Uri "$BaseUrl/$Asset" -OutFile $ArchivePath
  Invoke-WebRequest -Uri "$BaseUrl/$Asset.sha256" -OutFile $ShaPath

  $ExpectedSha = ((Get-Content -Raw $ShaPath).Trim() -split '\s+')[0].ToLowerInvariant()
  $ActualSha = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ExpectedSha -ne $ActualSha) {
    throw "SHA-256 verification failed for ${Asset}: expected $ExpectedSha, got $ActualSha"
  }

  $ExtractDir = Join-Path $TmpDir "extract"
  Expand-Archive -Path $ArchivePath -DestinationPath $ExtractDir -Force
  $Exe = Get-ChildItem -Path $ExtractDir -Filter "hunkweave.exe" -Recurse | Select-Object -First 1
  if (-not $Exe) {
    throw "Expected hunkweave.exe missing inside $Asset"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $DestExe = Join-Path $InstallDir "hunkweave.exe"
  Copy-Item -Path $Exe.FullName -Destination $DestExe -Force

  $VerOut = & $DestExe --version
  Write-Host "Installed $VerOut to $DestExe"

  $PathEntries = ($env:Path -split ';') | ForEach-Object { $_.Trim().TrimEnd('\') }
  if ($PathEntries -notcontains $InstallDir.TrimEnd('\')) {
    Write-Host "Add $InstallDir to your PATH:" -ForegroundColor Yellow
    Write-Host "  [Environment]::SetEnvironmentVariable(`"Path`", `"$InstallDir;`" + [Environment]::GetEnvironmentVariable(`"Path`", `"User`"), `"User`")"
  }
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
