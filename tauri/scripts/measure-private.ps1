param(
  [Parameter(Mandatory=$true)][string]$ExePath,
  [Parameter(Mandatory=$true)][string]$Label,
  [int]$WaitSec = 25
)

$before = @{}
Get-Process | ForEach-Object { $before[$_.Id] = $true }

Start-Process -FilePath $ExePath
Start-Sleep -Seconds $WaitSec

$all = Get-Process | Where-Object {
  $_.ProcessName -match 'msedgewebview2|electron|IMI-LAN|imi-lan'
}
$new = $all | Where-Object { -not $before.ContainsKey($_.Id) }

$related = @()
foreach ($p in $new) {
  # 用 ParentProcessId 通过 WMI 补
  $related += $p
}

$totalWS = 0.0
$totalPrivate = 0.0
$rows = @()
foreach ($p in $related) {
  # WorkingSet64 和 PrivateMemorySize64 是 .NET Process 的准确指标
  $ws = [math]::Round($p.WorkingSet64 / 1MB, 1)
  $pb = [math]::Round($p.PrivateMemorySize64 / 1MB, 1)
  $totalWS += $ws
  $totalPrivate += $pb
  $rows += [pscustomobject]@{ Name=$p.ProcessName; PID=$p.Id; WS_MB=$ws; Private_MB=$pb }
}

Write-Output "===== $Label (PrivateMemorySize64) ====="
$rows | Sort-Object Private_MB -Descending | Format-Table -AutoSize | Out-String | Write-Output
Write-Output ("Processes: {0}" -f $related.Count)
Write-Output ("TOTAL WS     : {0:N1} MB" -f $totalWS)
Write-Output ("TOTAL Private: {0:N1} MB" -f $totalPrivate)

foreach ($p in $related) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
Write-Output "KILLED: $($related.Id -join ',')"
