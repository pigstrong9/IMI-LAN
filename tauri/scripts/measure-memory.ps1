param(
  [Parameter(Mandatory=$true)][string]$ExePath,
  [Parameter(Mandatory=$true)][string]$Label,
  [int]$WaitSec = 22
)

# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 decodes BOM-less
# .ps1 as ANSI/GBK, and an odd-length Chinese comment can swallow the
# trailing newline and corrupt the following statement.

$before = @{}
Get-CimInstance Win32_Process | ForEach-Object { $before[$_.ProcessId] = $true }

Start-Process -FilePath $ExePath
Start-Sleep -Seconds $WaitSec

$all = Get-CimInstance Win32_Process
$exeName = Split-Path $ExePath -Leaf

$mains = $all | Where-Object {
  (-not $before.ContainsKey($_.ProcessId)) -and
  (($_.Name -eq $exeName) -or ($_.ExecutablePath -eq $ExePath))
}
if ($mains.Count -eq 0) {
  $mains = $all | Where-Object { $_.ExecutablePath -eq $ExePath }
}
if ($mains.Count -eq 0) {
  Write-Output "$Label : NO_MAIN_PROCESS"
  exit 1
}

function Get-Descendants($allProcs, $parentId) {
  $result = @()
  foreach ($c in ($allProcs | Where-Object { $_.ParentProcessId -eq $parentId })) {
    $result += $c
    $result += Get-Descendants $allProcs $c.ProcessId
  }
  return $result
}

# count only the process tree rooted at the app; other WebView2 apps may be
# running on this machine, so no name-based fallback
$related = @()
foreach ($m in $mains) {
  $related += $m
  $related += Get-Descendants $all $m.ProcessId
}
$related = $related | Sort-Object ProcessId -Unique

# private bytes via Get-Process: CIM PageFileUsage returns 0 on this box;
# CIM PID is UInt32, Get-Process Id is Int32 -> cast needed for hashtable key
$gpMap = @{}
foreach ($gp in Get-Process) { $gpMap[[int]$gp.Id] = $gp }

$totalWS = 0.0
$totalPB = 0.0
$totalCPU = 0.0
$rows = @()
foreach ($p in $related) {
  $gpp = $gpMap[[int]$p.ProcessId]
  if ($gpp) {
    $ws = [math]::Round($gpp.WorkingSet64 / 1MB, 1)
    $pb = [math]::Round($gpp.PrivateMemorySize64 / 1MB, 1)
    $cpu = [math]::Round($gpp.TotalProcessorTime.TotalSeconds, 1)
  } else {
    $ws = [math]::Round($p.WorkingSetSize / 1MB, 1)
    $pb = 0.0
    $cpu = 0.0
  }
  $totalWS += $ws
  $totalPB += $pb
  $totalCPU += $cpu
  $path = ''
  if ($p.ExecutablePath) { $path = $p.ExecutablePath }
  if ($path.Length -gt 60) { $path = $path.Substring(0,60) }
  $rows += [pscustomobject]@{ Name=$p.Name; PID=$p.ProcessId; WS_MB=$ws; Private_MB=$pb; CPU_s=$cpu; Path=$path }
}

Write-Output "===== $Label ====="
$rows | Sort-Object Private_MB -Descending | Format-Table -AutoSize | Out-String | Write-Output
Write-Output ("TOTAL processes : {0}" -f $related.Count)
Write-Output ("TOTAL WorkingSet: {0:N1} MB" -f $totalWS)
Write-Output ("TOTAL Private   : {0:N1} MB" -f $totalPB)
Write-Output ("TOTAL CPU time  : {0:N1} s" -f $totalCPU)

$toKill = @($related | ForEach-Object { $_.ProcessId })
foreach ($id in ($toKill | Sort-Object -Descending)) {
  Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
}
Write-Output "KILLED pids: $($toKill -join ',')"
