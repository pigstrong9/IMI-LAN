param(
  [int]$Iterations = 4,
  [int]$IntervalSec = 15
)
# Sample memory of all IMI-LAN.exe (Electron) processes, tagged by
# Chromium --type from the command line. ASCII-only.
for ($i = 0; $i -lt $Iterations; $i++) {
  $stamp = Get-Date -Format 'HH:mm:ss'
  $procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'IMI-LAN.exe' }
  $gpMap = @{}
  foreach ($gp in Get-Process) { $gpMap[[int]$gp.Id] = $gp }
  foreach ($p in $procs) {
    $g = $gpMap[[int]$p.ProcessId]
    if (-not $g) { continue }
    $tag = 'main'
    if ($p.CommandLine -match '--type=([a-z-]+)') { $tag = $Matches[1] }
    Write-Output ("{0} pid={1} type={2} ws={3}MB priv={4}MB" -f $stamp, $p.ProcessId, $tag, [math]::Round($g.WorkingSet64/1MB), [math]::Round($g.PrivateMemorySize64/1MB))
  }
  if ($i -lt $Iterations - 1) { Start-Sleep -Seconds $IntervalSec }
}
