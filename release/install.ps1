# Install or upgrade the AI Space Server edition on Windows from an unpacked release archive
# (docs/release.md):
#
#   tar -xzf ai-space-<version>-windows-x64.tar.gz
#   powershell -ExecutionPolicy Bypass -File ai-space-<version>-windows-x64\install.ps1
#
# The Windows counterpart of release/install.sh and deploy/install.sh together. The program goes
# to $env:AI_SPACE_PREFIX (default %LOCALAPPDATA%\ai-space) as releases\<version>, with the
# junction `current` pointing at the one that runs; the workspace (SPACE_HOME, default
# %USERPROFILE%\.ai-space) with apps, databases and .env is never touched. Then the workspace is
# initialized, the `space` command is put on the user's Path, the background service (a Task
# Scheduler task started at logon) is written to run from `current`, and the health check is
# waited for. If that fails, `current` goes back to the previous release (or the earlier build of
# this version comes back) and its service is installed again. The last three releases stay for a
# manual rollback. It needs no elevation.
#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
# Windows PowerShell started from PowerShell 7 inherits PSModulePath with 7's modules first, and
# then finds none of its own (Get-FileHash, ConvertFrom-Json): give it back the one it ships with.
if ($PSVersionTable.PSEdition -ne 'Core') {
  $env:PSModulePath = @("$env:USERPROFILE\Documents\WindowsPowerShell\Modules", "$env:ProgramFiles\WindowsPowerShell\Modules", "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules") -join ';'
}

function Fail([string]$Message) {
  [Console]::Error.WriteLine("ai-space install: $Message")
  exit 1
}

$Src = $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $Src 'RELEASE.json'))) { Fail 'run this from an unpacked ai-space release (RELEASE.json missing)' }
$Release = Get-Content -LiteralPath (Join-Path $Src 'RELEASE.json') -Raw | ConvertFrom-Json
if ($Release.os -ne 'windows') { Fail "this archive is for $($Release.os); on Windows use the windows archive" }
$Version = [string]$Release.version
$Commit = [string]$Release.commit

$Prefix = if ($env:AI_SPACE_PREFIX) { $env:AI_SPACE_PREFIX } else { Join-Path $env:LOCALAPPDATA 'ai-space' }
$Releases = Join-Path $Prefix 'releases'
$Current = Join-Path $Prefix 'current'
$Dest = Join-Path $Releases $Version
New-Item -ItemType Directory -Force -Path $Releases | Out-Null

# One installer at a time in a program directory: AI Space Desktop and `space upgrade` (or the
# one-command install) run this same script and may meet. A lock left by a process that is gone is
# taken over.
$Lock = Join-Path $Prefix 'install.lock'
function Enter-InstallLock {
  try { New-Item -ItemType Directory -Path $Lock -ErrorAction Stop | Out-Null; return }
  catch {
    $holder = Get-Content -LiteralPath (Join-Path $Lock 'pid') -ErrorAction SilentlyContinue | Select-Object -First 1
    # A process that started after the lock was written has only been given the holder's number again.
    $running = if ($holder) { Get-Process -Id ([int]$holder) -ErrorAction SilentlyContinue }
    if ($running -and -not ($running.StartTime -gt (Get-Item -LiteralPath (Join-Path $Lock 'pid')).LastWriteTime)) { Fail "another ai-space installer (pid $holder) is installing into $Prefix; nothing was changed, try again when it is done" }
    Remove-Item -LiteralPath $Lock -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $Lock -ErrorAction Stop | Out-Null
  }
}
Enter-InstallLock
Set-Content -LiteralPath (Join-Path $Lock 'pid') -Value $PID

# A junction needs no privilege, and removing one never follows it into the release.
function Get-CurrentRelease {
  if (-not (Test-Path -LiteralPath $Current)) { return $null }
  $target = (Get-Item -LiteralPath $Current -Force).Target
  if ($target -is [array]) { $target = $target[0] }
  if (-not $target) { return $null }
  return Split-Path -Leaf $target
}

function Set-CurrentRelease([string]$Name) {
  if (Test-Path -LiteralPath $Current) {
    if (-not (Get-Item -LiteralPath $Current -Force).Target) { Fail "$Current is a real directory, not the link this installer makes; move it away first" }
    [System.IO.Directory]::Delete($Current)
  }
  New-Item -ItemType Junction -Path $Current -Target (Join-Path $Releases $Name) | Out-Null
}

function Invoke-Space([string]$Root, [string[]]$Arguments) {
  $bun = Join-Path $Root 'runtime\bun.exe'
  Push-Location -LiteralPath $Root
  try { & $bun (Join-Path $Root 'src\index.ts') @Arguments } finally { Pop-Location }
}

function Get-SpacePort([string]$Workspace) {
  if ($env:SPACE_PORT) { return $env:SPACE_PORT }
  $envFile = Join-Path $Workspace '.env'
  if (Test-Path -LiteralPath $envFile) {
    $line = Get-Content -LiteralPath $envFile | Where-Object { $_ -match '^SPACE_PORT=' } | Select-Object -First 1
    if ($line) { return ($line -replace '^SPACE_PORT=', '' -replace '\s#.*$', '').Trim(" `t`"'") }
  }
  return '8700'
}

# The address the Server is bound to, as this machine reaches it: every address (0.0.0.0, ::) answers on
# loopback, one alone only there (`reachHost`, src/space/port.ts).
function Get-SpaceHost([string]$Workspace) {
  $address = $env:SPACE_HOST
  $envFile = Join-Path $Workspace '.env'
  if (-not $address -and (Test-Path -LiteralPath $envFile)) {
    $line = Get-Content -LiteralPath $envFile | Where-Object { $_ -match '^SPACE_HOST=' } | Select-Object -First 1
    if ($line) { $address = ($line -replace '^SPACE_HOST=', '' -replace '\s#.*$', '').Trim(" `t`"'") }
  }
  if (-not $address -or @('0.0.0.0', '::', '[::]') -contains $address) { return '127.0.0.1' }
  if ($address.Contains(':') -and -not $address.StartsWith('[')) { return "[$address]" }
  return $address
}

# `space` as PowerShell runs it. Through space.cmd its words pass cmd.exe, which ends them at a line break
# and takes a bare &, |, <, > or %NAME% for its own; PowerShell runs a space.ps1 before a space.cmd, and hands
# the words on itself. Only where scripts may run: elsewhere PowerShell would refuse this file and not
# look at space.cmd any more. This process runs with -ExecutionPolicy Bypass, so its own scope does not count.
function Install-PowerShellCommand([string]$Bin) {
  $file = Join-Path $Bin 'space.ps1'
  $policy = $null
  try { $policy = Get-ExecutionPolicy -List | Where-Object { "$($_.Scope)" -ne 'Process' -and "$($_.ExecutionPolicy)" -ne 'Undefined' } | Select-Object -First 1 } catch {}
  if (-not $policy -or @('RemoteSigned', 'Unrestricted', 'Bypass') -notcontains "$($policy.ExecutionPolicy)") {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    return
  }
  $script = @'
# Written by the ai-space installer; it runs current. PowerShell takes this file before space.cmd.
$bun = "$PSScriptRoot\..\current\runtime\bun.exe"
$index = "$PSScriptRoot\..\current\src\index.ts"
# a,b is a list to PowerShell; a program gets it as it was typed.
$words = @(foreach ($word in $args) { if ($word -is [array]) { $word -join ',' } else { "$word" } })
# No word goes on as an empty one, as space.cmd does it.
if ($words.Count -eq 0) { $words = @('') }
$v = $PSVersionTable.PSVersion
if ($v.Major -gt 7 -or ($v.Major -eq 7 -and $v.Minor -ge 3)) {
  $PSNativeCommandArgumentPassing = 'Standard'
} else {
  # Before 7.3 PowerShell drops an empty word, leaves a " as it is, and (Windows PowerShell) the \ that ends a quoted word.
  $words = @(foreach ($word in $words) {
    if ($word -eq '') { '""'; continue }
    $word = $word -replace '(\\*)"', '$1$1\"'
    if ($v.Major -lt 6 -and $word -match '\s') { $word = $word -replace '(\\+)\z', '$1$1' }
    $word
  })
}
if ($MyInvocation.ExpectingInput) { $input | & $bun $index @words } else { & $bun $index @words }
exit $LASTEXITCODE
'@
  [System.IO.File]::WriteAllText($file, $script, (New-Object System.Text.ASCIIEncoding))
}

# The `space` command: a small file beside the program that runs whatever `current` points at.
function Install-Command {
  $bin = Join-Path $Prefix 'bin'
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  # `space` alone hands on an empty word, as bin/space does: without any word src/index.ts starts the Server.
  $run = '"%~dp0..\current\runtime\bun.exe" "%~dp0..\current\src\index.ts"'
  # During `space upgrade` this file is written over while cmd.exe runs it, and cmd reads the next line at the
  # byte where it stopped in the old one: 161, the end of the file up to 0.6.x. So the line after the command
  # begins at byte 161 here, and has to in every later version (release.test.ts counts): the words of the `rem`
  # line are chosen for their length. Read elsewhere, cmd would run the rest of some line as a command.
  $shim = @(
    '@echo off'
    'rem Written by the ai-space installer; it runs current.'
    'if [%1]==[] goto alone'
    "$run %*"
    'exit /b %errorlevel%'
    ':alone'
    "$run `"`""
    ''
  ) -join "`r`n"
  [System.IO.File]::WriteAllText((Join-Path $bin 'space.cmd'), $shim, (New-Object System.Text.ASCIIEncoding))
  Install-PowerShellCommand $bin
  if ($env:AI_SPACE_NO_PATH) { return }
  # The user's own Path, read and written in the registry as it stands (its kind, its %VAR%
  # references), and only when the directory is missing; src/space/services/server.ts takes it off the same way.
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  $raw = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  $kind = if ($raw) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
  $parts = @($raw.Split(';'))
  if ($parts -notcontains $bin) {
    $key.SetValue('Path', ((@($parts | Where-Object { $_ }) + $bin) -join ';'), $kind)
    # A registry write alone tells no running program; setting and clearing a variable does.
    [Environment]::SetEnvironmentVariable('AI_SPACE_PATH_CHANGED', '1', 'User')
    [Environment]::SetEnvironmentVariable('AI_SPACE_PATH_CHANGED', $null, 'User')
    Write-Output "the space command is $bin\space.cmd; it is on your Path in terminals opened from now on"
  }
}

# Brings `current` up: workspace, command, background service, health check. True when it answers.
# What the steps print goes to the host, so the function returns only its answer.
function Start-Current {
  $root = $Current
  $workspace = (Invoke-Space $root @('service', 'workspace') | Select-Object -Last 1)
  if ($LASTEXITCODE -ne 0 -or -not $workspace) { return $false }
  Invoke-Space $root @('init') | Out-Host
  if ($LASTEXITCODE -ne 0) { return $false }
  $at = "$(Get-SpaceHost $workspace):$(Get-SpacePort $workspace)"
  Install-Command | Out-Host
  # For tests and CI only: everything but the background service, whose task name is fixed per user.
  if ($env:AI_SPACE_SKIP_SERVICE) {
    Write-Host "ai-space core: installed without its background service (AI_SPACE_SKIP_SERVICE is set; workspace $workspace)"
    return $true
  }
  Invoke-Space $root @('service', 'install', '--root', $root, '--bun', (Join-Path $root 'runtime\bun.exe')) | Out-Host
  if ($LASTEXITCODE -ne 0) { return $false }
  foreach ($i in 1..15) {
    Start-Sleep -Seconds 2
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "http://$at/healthz"
      if ($r.StatusCode -eq 200) {
        Write-Host "ai-space core: installed, answering on $at (workspace $workspace)"
        return $true
      }
    } catch { }
  }
  Invoke-Space $root @('service', 'status') | Out-Host
  [Console]::Error.WriteLine("ai-space is not answering on $at; its log is named above")
  return $false
}

# Stops the background service, which holds the files of the release it runs open. `$Root` is the
# release whose program is asked to do it.
function Stop-SpaceService([string]$Root) {
  if (-not $env:AI_SPACE_SKIP_SERVICE) { Invoke-Space $Root @('service', 'stop') | Out-Null }
}

# Renames a release's directory. A process that has just ended may hold its files a moment longer.
function Rename-Release([string]$Path, [string]$Name) {
  foreach ($try in 1..5) {
    try { Rename-Item -LiteralPath $Path -NewName $Name; return }
    catch { if ($try -eq 5) { throw } }
    Start-Sleep -Seconds 1
  }
}

# Puts the build that was moved aside back as releases\<version>, in place of the one that failed.
function Restore-Replaced {
  [Console]::Error.WriteLine("putting the earlier build of $Version back")
  if (Test-Path -LiteralPath $Dest) { Rename-Release $Dest "$Version.new" }
  Rename-Release $Replaced $Version
  Remove-Item -LiteralPath "$Dest.new" -Recurse -Force -ErrorAction SilentlyContinue
}

try {
$Prev = Get-CurrentRelease
$Replaced = $null

# Copy the release into place unless this very build is already there. Another build of the same
# version (the one that may be running) is moved aside, not deleted: it comes back if this one fails.
$destCommit = $null
if (Test-Path -LiteralPath (Join-Path $Dest 'RELEASE.json')) { $destCommit = (Get-Content -LiteralPath (Join-Path $Dest 'RELEASE.json') -Raw | ConvertFrom-Json).commit }
if (($Src.TrimEnd('\') -ne $Dest.TrimEnd('\')) -and ($destCommit -ne $Commit)) {
  foreach ($left in @("$Dest.new", "$Dest.old")) { if (Test-Path -LiteralPath $left) { Remove-Item -LiteralPath $left -Recurse -Force } }
  Copy-Item -LiteralPath $Src -Destination "$Dest.new" -Recurse
  try {
    if (Test-Path -LiteralPath $Dest) {
      if ($Prev -eq $Version) { Stop-SpaceService $Current }
      Rename-Release $Dest "$Version.old"
      $Replaced = "$Dest.old"
    }
    Rename-Release "$Dest.new" $Version
  } catch {
    # The earlier build runs again, whether it was moved already or not.
    if ($Replaced) { Restore-Replaced }
    if ($Prev -eq $Version) { Start-Current | Out-Null }
    throw
  }
}

Set-CurrentRelease $Version
Write-Output "ai-space $Version ($Commit) in $Dest"

if (Start-Current) {
  if ($Replaced) { Remove-Item -LiteralPath $Replaced -Recurse -Force -ErrorAction SilentlyContinue }
  # Keep the three newest releases, and always the one that runs and the one before it.
  $keep = @(Get-ChildItem -LiteralPath $Releases -Directory | Sort-Object LastWriteTime -Descending | Select-Object -First 3 | ForEach-Object { $_.Name }) + $Version
  if ($Prev) { $keep += $Prev }
  Get-ChildItem -LiteralPath $Releases -Directory | Where-Object { $keep -notcontains $_.Name -and $_.Name -notlike '*.new' -and $_.Name -notlike '*.old' } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
  # Who installed this program directory, when the caller says (`desktop` from AI Space Desktop's
  # first install, `script` from the one-command install); an upgrade that says nothing keeps it.
  if ($env:AI_SPACE_INSTALLED_BY) { Set-Content -LiteralPath (Join-Path $Prefix 'installed-by') -Value $env:AI_SPACE_INSTALLED_BY }
  exit 0
}

[Console]::Error.WriteLine("ai-space $Version did not come up")
if ($Replaced) {
  Stop-SpaceService $Replaced
  Restore-Replaced
  if ($Prev -eq $Version) {
    Start-Current | Out-Null
    [Console]::Error.WriteLine("the earlier build of $Version runs again; the workspace data was not touched")
    exit 1
  }
}
if ($Prev -and ($Prev -ne $Version) -and (Test-Path -LiteralPath (Join-Path $Releases $Prev))) {
  [Console]::Error.WriteLine("rolling back to $Prev")
  Set-CurrentRelease $Prev
  Start-Current | Out-Null
  [Console]::Error.WriteLine("rolled back to $Prev; the program changed back, the workspace data was not touched. If $Version migrated a database, see docs/release.md#rollback")
}
exit 1
} finally {
  # `exit` inside the try runs this too.
  Remove-Item -LiteralPath $Lock -Recurse -Force -ErrorAction SilentlyContinue
}
