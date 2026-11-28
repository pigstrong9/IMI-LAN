param(
  [string]$RootExe = 'imi-lan',
  [int]$Iterations = 6,
  [int]$IntervalSec = 20
)
# Sample memory of the WebView2 child processes (browser + typed children)
# of the app root process, every IntervalSec. ASCII-only.
for ($i = 0; $i -lt $Iterations; $i++) {
  $stamp = Get-Date -Format 'HH:mm:ss'
  $root = Get-Process -Name $RootExe -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $root) { Write-Output "$stamp root not found"; Start-Sleep -Seconds $IntervalSec; continue }
  $procs = Get-CimInstance Win32_Process
  $gpMap = @{}
  foreach ($gp in Get-Process) { $gpMap[[int]$gp.Id] = $gp }
  $browsers = $procs | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $_.ParentProcessId -eq $root.Id }
  foreach ($b in $browsers) {
    $gb = $gpMap[[int]$b.ProcessId]
    if ($gb) { Write-Output ("{0} pid={1} type=browser ws={2}MB priv={3}MB" -f $stamp, $b.ProcessId, [math]::Round($gb.WorkingSet64/1MB), [math]::Round($gb.PrivateMemorySize64/1MB)) }
    $kids = $procs | Where-Object { $_.ParentProcessId -eq $b.ProcessId }
    foreach ($k in $kids) {
      $g = $gpMap[[int]$k.ProcessId]
      if (-not $g) { continue }
      $tag = 'child'
      if ($k.CommandLine -match '--type=([a-z-]+)') { $tag = $Matches[1] }
      Write-Output ("{0} pid={1} type={2} ws={3}MB priv={4}MB" -f $stamp, $k.ProcessId, $tag, [math]::Round($g.WorkingSet64/1MB), [math]::Round($g.PrivateMemorySize64/1MB))
    }
  }
  if ($i -lt $Iterations - 1) { Start-Sleep -Seconds $IntervalSec }
}
