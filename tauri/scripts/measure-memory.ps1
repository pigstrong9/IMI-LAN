param(
  [Parameter(Mandatory=$true)][string]$ExePath,
  [Parameter(Mandatory=$true)][string]$Label,
  [int]$WaitSec = 22
)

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

$related = @()
foreach ($m in $mains) {
  $related += $m
  $related += Get-Descendants $all $m.ProcessId
}

$newProcs = $all | Where-Object {
  (-not $before.ContainsKey($_.ProcessId)) -and
  ($_.Name -match 'msedgewebview2|electron|IMI-LAN|imi-lan')
}
foreach ($np in $newProcs) {
  $already = $false
  foreach ($r in $related) { if ($r.ProcessId -eq $np.ProcessId) { $already = $true; break } }
  if (-not $already) { $related += $np }
}

$related = $related | Sort-Object ProcessId -Unique

$totalWS = 0.0
$totalPB = 0.0
$rows = @()
foreach ($p in $related) {
  $ws = [math]::Round($p.WorkingSetSize / 1MB, 1)
  $pb = [math]::Round($p.PageFileUsage / 1MB, 1)
  $totalWS += $ws
  $totalPB += $pb
  $path = ''
  if ($p.ExecutablePath) { $path = $p.ExecutablePath }
  if ($path.Length -gt 60) { $path = $path.Substring(0,60) }
  $rows += [pscustomobject]@{ Name=$p.Name; PID=$p.ProcessId; WS_MB=$ws; Private_MB=$pb; Path=$path }
}

Write-Output "===== $Label ====="
$rows | Sort-Object Private_MB -Descending | Format-Table -AutoSize | Out-String | Write-Output
Write-Output ("TOTAL processes : {0}" -f $related.Count)
Write-Output ("TOTAL WorkingSet: {0:N1} MB" -f $totalWS)
Write-Output ("TOTAL Private   : {0:N1} MB" -f $totalPB)

$toKill = @($related | ForEach-Object { $_.ProcessId })
foreach ($id in ($toKill | Sort-Object -Descending)) {
  Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
}
Write-Output "KILLED pids: $($toKill -join ',')"
