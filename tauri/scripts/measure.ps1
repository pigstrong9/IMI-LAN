param(
  [Parameter(Mandatory=$true)][string]$ExePath,
  [Parameter(Mandatory=$true)][string]$Label,
  [int]$WaitSec = 25
)

$before = @{}
Get-CimInstance Win32_Process | ForEach-Object { $before[$_.ProcessId] = $true }

Start-Process -FilePath $ExePath
Start-Sleep -Seconds $WaitSec

$all = Get-CimInstance Win32_Process
# all processes not present before = spawned by this app
$new = @()
foreach ($p in $all) {
  if (-not $before.ContainsKey($p.ProcessId)) { $new += $p }
}

$totalWS = 0.0
$totalPB = 0.0
$rows = @()
foreach ($p in $new) {
  # query PERFMON Private Bytes via Win32_PerfFormattedData_PerfProc_Process
  $perf = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter "IDProcess=$($p.ProcessId)" -ErrorAction SilentlyContinue
  $pbMB = 0.0
  if ($perf) { $pbMB = [math]::Round($perf.PrivateBytes / 1MB, 1) }
  $wsMB = [math]::Round($p.WorkingSetSize / 1MB, 1)
  $totalWS += $wsMB
  $totalPB += $pbMB
  $rows += [pscustomobject]@{ Name=$p.Name; PID=$p.ProcessId; WS_MB=$wsMB; Private_MB=$pbMB }
}

Write-Output "===== $Label ====="
$rows | Sort-Object Private_MB -Descending | Format-Table -AutoSize | Out-String | Write-Output
Write-Output ("New processes: {0}" -f $new.Count)
Write-Output ("TOTAL WS     : {0:N1} MB" -f $totalWS)
Write-Output ("TOTAL Private: {0:N1} MB" -f $totalPB)

foreach ($p in $new) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
Write-Output "KILLED: $($new.ProcessId -join ',')"
