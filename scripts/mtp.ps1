# Phone (MTP) access for phone-dedupe.ts. MTP devices have no drive letter, so this goes through the Windows Shell.
# Every stdout line is one JSON object.
param(
  [Parameter(Mandatory)][ValidateSet("list", "pull", "remove")][string]$Action,
  [string]$Folder = "Music",
  [string]$Device = "",
  [string]$ListFile = "",
  [string]$Dest = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject Shell.Application
# 4 no progress UI, 16 yes-to-all, 512 no mkdir confirm, 1024 no error UI
$SILENT = 4 + 16 + 512 + 1024

function Emit($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4)) }
function Fail($msg) { Emit @{ type = "error"; message = $msg }; exit 1 }
function FileName($item) { $n = $item.ExtendedProperty("System.FileName"); if ($n) { $n } else { $item.Name } }

$phones = @($shell.Namespace(17).Items() | Where-Object { $_.Type -eq "Mobile Phone" -or $_.Type -eq "Portable Device" })
if ($Device) { $phones = @($phones | Where-Object { $_.Name.Trim() -eq $Device.Trim() }) }
if (-not $phones.Count) { Fail "No phone found. Connect it by USB and choose 'File transfer' on the phone." }

$root = $null
foreach ($p in $phones) {
  foreach ($storage in @($p.GetFolder.Items())) {
    $m = $storage.GetFolder.Items() | Where-Object { $_.Name -eq $Folder } | Select-Object -First 1
    if ($m) { $root = $m; $phoneName = $p.Name.Trim(); $storageName = $storage.Name; break }
  }
  if ($root) { break }
}
if (-not $root) { Fail "Folder '$Folder' not found on the phone. Is it unlocked and in 'File transfer' mode?" }

function Resolve-Item([string]$rel) {
  $cur = $root
  foreach ($part in $rel.Split("/")) {
    $cur = $cur.GetFolder.Items() | Where-Object { (FileName $_) -eq $part } | Select-Object -First 1
    if (-not $cur) { return $null }
  }
  $cur
}

# PowerShell 5.1's ConvertFrom-Json emits a JSON array as one object; enumerate it so callers get the items.
function Read-List { $data = Get-Content -Raw -Encoding UTF8 $ListFile | ConvertFrom-Json; foreach ($d in $data) { $d } }

# The copy engine may preallocate the full size up front, so "done" also requires an exclusive open.
function Test-CopyDone([string]$path, [long]$size) {
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  if ((Get-Item -LiteralPath $path).Length -ne $size) { return $false }
  try { $fs = [IO.File]::Open($path, "Open", "Read", "None"); $fs.Close(); return $true } catch { return $false }
}

switch ($Action) {
  "list" {
    Emit @{ type = "device"; phone = $phoneName; storage = $storageName; folder = $Folder }
    $files = New-Object System.Collections.ArrayList
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($root, ""))
    while ($stack.Count) {
      $entry = $stack.Pop(); $dir = $entry[0]; $prefix = $entry[1]
      foreach ($it in @($dir.GetFolder.Items())) {
        $name = FileName $it
        if ($name.StartsWith(".")) { continue }
        $rel = if ($prefix) { "$prefix/$name" } else { $name }
        if ($it.IsFolder) { $stack.Push(@($it, $rel)); continue }
        $mod = $it.ExtendedProperty("System.DateModified")
        [void]$files.Add(@{ rel = $rel; size = [long]$it.ExtendedProperty("System.Size"); modified = if ($mod) { ([datetime]$mod).ToString("o") } else { "" } })
      }
    }
    Emit @{ type = "files"; files = $files.ToArray() }
  }

  "pull" {
    $wanted = @(Read-List)
    $maxInFlight = 6
    $queue = New-Object System.Collections.Queue
    foreach ($w in $wanted) { $queue.Enqueue($w) }
    $inFlight = New-Object System.Collections.ArrayList
    while ($queue.Count -or $inFlight.Count) {
      while ($queue.Count -and $inFlight.Count -lt $maxInFlight) {
        $w = $queue.Dequeue()
        $item = Resolve-Item $w.rel
        if (-not $item) { Emit @{ type = "pull-error"; rel = $w.rel; message = "not found on phone" }; continue }
        $target = Join-Path $Dest ($w.rel -replace "/", "\")
        $targetDir = Split-Path -Parent $target
        New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
        $shell.Namespace($targetDir).CopyHere($item, $SILENT)
        $timeoutSec = 60 + [math]::Ceiling($w.size / 1MB)
        [void]$inFlight.Add(@{ rel = $w.rel; path = $target; size = [long]$w.size; deadline = (Get-Date).AddSeconds($timeoutSec) })
      }
      Start-Sleep -Milliseconds 150
      foreach ($f in @($inFlight)) {
        if (Test-CopyDone $f.path $f.size) {
          Emit @{ type = "pulled"; rel = $f.rel; path = $f.path }
          $inFlight.Remove($f)
        } elseif ((Get-Date) -gt $f.deadline) {
          Emit @{ type = "pull-error"; rel = $f.rel; message = "copy timed out" }
          $inFlight.Remove($f)
        }
      }
    }
    Emit @{ type = "done" }
  }

  "remove" {
    # MTP has no silent delete verb; moving a file off the phone removes it without a dialog.
    $targets = @(Read-List)
    $trash = Join-Path $Dest "trash"
    New-Item -ItemType Directory -Force -Path $trash | Out-Null
    $trashNs = $shell.Namespace($trash)
    foreach ($t in $targets) {
      $item = Resolve-Item $t.rel
      if (-not $item) { Emit @{ type = "remove-error"; rel = $t.rel; message = "not found on phone" }; continue }
      $size = [long]$item.ExtendedProperty("System.Size")
      if ($size -ne [long]$t.size) { Emit @{ type = "remove-error"; rel = $t.rel; message = "file changed since the scan (size $size, expected $($t.size)); skipped" }; continue }
      $slash = $t.rel.LastIndexOf("/")
      $parent = if ($slash -ge 0) { (Resolve-Item $t.rel.Substring(0, $slash)).GetFolder } else { $root.GetFolder }
      $name = FileName $item
      $trashNs.MoveHere($item, $SILENT)
      $deadline = (Get-Date).AddSeconds(60 + [math]::Ceiling($size / 1MB))
      do {
        Start-Sleep -Milliseconds 200
        $still = $parent.Items() | Where-Object { (FileName $_) -eq $name } | Select-Object -First 1
      } while ($still -and (Get-Date) -lt $deadline)
      if ($still) { Emit @{ type = "remove-error"; rel = $t.rel; message = "phone did not remove the file in time" } }
      else { Emit @{ type = "removed"; rel = $t.rel } }
    }
    Remove-Item -Recurse -Force -LiteralPath $trash -ErrorAction SilentlyContinue
    Emit @{ type = "done" }
  }
}
