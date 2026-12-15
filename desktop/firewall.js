const { execFileSync } = require('child_process');

// Windows 防火墙规则的唯一来源：应用自检、安装器（--check-firewall）、
// 提权修复（--fix-firewall）、手动兜底 bat 都使用这两个名字。
const RULE_NAMES = Object.freeze({
  engine: 'IMI-LAN-engine',
  app: 'IMI-LAN-app',
});

// 旧版手动兜底 bat 写的规则名。修复时一并清掉，避免留下重复规则。
const LEGACY_RULE_NAMES = Object.freeze(['IMI LAN go2rtc camera']);

const CHECK_MARKER = 'IMI_FW:';

// PowerShell 单引号字符串：内部的单引号需要写两次。
function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function ruleObject(rule) {
  return `[pscustomobject]@{ Name = ${psQuote(rule.name)}; Program = ${psQuote(rule.program)} }`;
}

// 只读自检。不能再用 `netsh advfirewall firewall show rule program=...`：
// show 只支持 name/profile/type/verbose，program/action/enable 是 add/delete
// 的参数，传进去会直接报错，导致规则永远被判定为缺失。
//
// PowerShell 返回结构化对象，既不解析本地化文本，也不受 netsh 在中文路径
// 上的 GBK/UTF-8 编码影响。输出只含 ASCII，避免 5.1 重定向时的代码页问题。
function buildCheckScript(rules) {
  const expected = rules.map(ruleObject).join(',\n    ');
  const programs = rules.map(rule => psQuote(rule.program)).join(', ');
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$expected = @(
    ${expected}
)
$programs = @(${programs})
$issues = New-Object System.Collections.Generic.List[string]
try {
  foreach ($e in $expected) {
    $named = @(Get-NetFirewallRule -DisplayName $e.Name -ErrorAction SilentlyContinue)
    if ($named.Count -eq 0) {
      $issues.Add('missing:' + $e.Name)
      continue
    }
    foreach ($r in $named) {
      if (([string]$r.Enabled) -ne 'True') { $issues.Add('disabled:' + $e.Name); continue }
      if (([string]$r.Direction) -ne 'Inbound') { $issues.Add('direction:' + $e.Name); continue }
      if (([string]$r.Action) -ne 'Allow') { $issues.Add('action:' + $e.Name); continue }
      # Profile 可能显示为 Any，也可能展开成 Domain/Private/Public 三项；
      # 两者都表示覆盖所有网络类型。
      $profile = [string]$r.Profile
      $profileAll = ($profile -eq 'Any') -or (($profile -match 'Domain') -and ($profile -match 'Private') -and ($profile -match 'Public'))
      if (-not $profileAll) { $issues.Add('profile:' + $e.Name); continue }
      $remote = @($r | Get-NetFirewallAddressFilter -ErrorAction Stop | ForEach-Object { $_.RemoteAddress })
      $lan = @($remote | Where-Object { ([string]$_).Trim() -match '^LocalSubnet[46]?$' })
      $lanOnly = ($remote.Count -gt 0) -and (-not ($remote -contains 'Any')) -and ($lan.Count -eq $remote.Count)
      if (-not $lanOnly) { $issues.Add('remote:' + $e.Name); continue }
      $app = $r | Get-NetFirewallApplicationFilter -ErrorAction Stop
      $program = ([string]$app.Program).Trim([char]34)
      if (-not [string]::Equals($program, [string]$e.Program, [System.StringComparison]::OrdinalIgnoreCase)) {
        $issues.Add('program:' + $e.Name)
        continue
      }
    }
  }
  # 系统安全警报写入的阻止规则常常不叫 IMI-LAN-engine，而是程序名/路径。
  # 阻止规则优先于允许规则，必须按程序路径单独检查。
  $filters = @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object {
    $programs -contains ([string]$_.Program).Trim([char]34)
  })
  $blocked = @($filters | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object {
    [string]$_.Direction -eq 'Inbound' -and [string]$_.Action -eq 'Block' -and [string]$_.Enabled -eq 'True'
  })
  if ($blocked.Count -gt 0) { $issues.Add('blocked') }
} catch {
  $issues.Add('error')
}
$result = [pscustomobject]@{ ready = ($issues.Count -eq 0); issues = @($issues) }
Write-Output ('${CHECK_MARKER}' + ($result | ConvertTo-Json -Compress))
`;
}

// 提权后执行：先按规则名删（清掉换过安装目录的旧规则和旧 bat 规则），
// 再按程序路径删「阻止」类入站规则（清掉系统安全警报生成的阻止规则）——只删 Block，
// 不删同程序其它 Allow 规则，避免误删用户自建的端口级放行规则；最后重写。
// 只 add 不 delete 时，阻止规则会压过允许规则，用户点过「取消」就会一直阻断。
function buildFixScript(rules, legacyNames = LEGACY_RULE_NAMES) {
  const names = [...rules.map(rule => rule.name), ...legacyNames];
  const nameList = names.map(psQuote).join(', ');
  const programList = rules.map(rule => psQuote(rule.program)).join(', ');
  const adds = rules.map(rule => [
    'New-NetFirewallRule',
    `-DisplayName ${psQuote(rule.name)}`,
    '-Direction Inbound',
    '-Action Allow',
    '-Enabled True',
    '-Profile Any',
    '-RemoteAddress LocalSubnet',
    '-Protocol Any',
    `-Program ${psQuote(rule.program)}`,
    '| Out-Null',
  ].join(' ')).join('\n');
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$names = @(${nameList})
$programs = @(${programList})
$all = @(Get-NetFirewallRule -ErrorAction SilentlyContinue)
$all | Where-Object { $names -contains $_.DisplayName } | Remove-NetFirewallRule -ErrorAction SilentlyContinue
$filters = @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object {
  $programs -contains ([string]$_.Program).Trim([char]34)
})
$filters | Get-NetFirewallRule -ErrorAction SilentlyContinue |
  Where-Object { [string]$_.Direction -eq 'Inbound' -and [string]$_.Action -eq 'Block' } |
  Remove-NetFirewallRule -ErrorAction SilentlyContinue
${adds}
`;
}

function runPowerShell(script, timeout) {
  return execFileSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-Command', script,
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 1024 * 1024,
  });
}

function parseCheckOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  // 从后往前找标记行，容忍 PowerShell 在 JSON 之前输出的警告。
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith(CHECK_MARKER)) continue;
    try {
      const parsed = JSON.parse(line.slice(CHECK_MARKER.length));
      return {
        ready: parsed.ready === true,
        issues: Array.isArray(parsed.issues) ? parsed.issues.map(String) : [],
      };
    } catch {
      return { ready: false, issues: ['bad-output'] };
    }
  }
  return { ready: false, issues: ['no-output'] };
}

function createFirewall({
  rules,
  legacyNames = LEGACY_RULE_NAMES,
  run = runPowerShell,
  platform = process.platform,
} = {}) {
  const check = () => {
    if (platform !== 'win32') return { ready: true, issues: [] };
    try {
      return parseCheckOutput(run(buildCheckScript(rules), 12000));
    } catch (e) {
      return { ready: false, issues: ['exec:' + (e && e.code ? String(e.code) : 'error')] };
    }
  };

  const ready = () => check().ready;

  const fix = () => {
    if (platform !== 'win32') return true;
    try {
      run(buildFixScript(rules, legacyNames), 30000);
    } catch {
      return false;
    }
    // 以规则实际状态为准：用户取消 UAC 或安全软件拦截时，脚本可能“成功”
    // 退出但规则并没有写进去。
    return ready();
  };

  return { check, ready, fix, rules };
}

module.exports = {
  CHECK_MARKER,
  LEGACY_RULE_NAMES,
  RULE_NAMES,
  buildCheckScript,
  buildFixScript,
  createFirewall,
  parseCheckOutput,
  psQuote,
  runPowerShell,
};
