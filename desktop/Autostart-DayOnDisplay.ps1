[CmdletBinding(SupportsShouldProcess)]
param(
  [ValidateSet('Plan','Status','Enable','Disable','Remove','Inspect','Transfer')][string]$Action = 'Plan',
  [string]$InstallRoot,
  [string]$Report,
  [ValidatePattern('^[0-9A-F]{64}$')][string]$ExpectedTask,
  [ValidateSet('Enable','Disable')][string]$Startup,
  [string]$RegisteredRoot,
  [switch]$OnlyOwned
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$taskName = "Day on Display ($sid)"
if ($Action -eq 'Inspect' -and $RegisteredRoot) {
  # Предварительная подсказка. Окончательная проверка владельца и описи остаётся под блокировкой.
  if ($RegisteredRoot -notmatch '^[a-zA-Z]:\\') { throw 'Ожидался локальный путь.' }
  $installed = Get-Content -LiteralPath (Join-Path $RegisteredRoot 'install.json') -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($installed.sid -ne $sid -or $installed.root -ine $RegisteredRoot -or
      $installed.architecture -cnotin 'x64','x86','arm64') { throw 'Не подтверждена архитектура установки.' }
  [IO.File]::WriteAllText($Report, $installed.architecture, [Text.Encoding]::UTF8)
  return
}
$directory = $PSScriptRoot
if (!$PSBoundParameters.ContainsKey('InstallRoot') -and (Split-Path -Leaf $PSScriptRoot) -ieq 'app' -and
    (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'install.json'))) {
  throw 'Для установленной копии укажите -InstallRoot.'
}
if ($PSBoundParameters.ContainsKey('InstallRoot')) {
  $directory = Split-Path -Parent $PSScriptRoot
  if (!$InstallRoot -or $InstallRoot -ine $directory -or (Join-Path $directory 'app') -ine $PSScriptRoot) {
    throw 'Неверный корень установки.'
  }
  $record = Get-Content -LiteralPath (Join-Path $directory 'install.json') -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($record.schema -ne 1 -or $record.launcherProtocol -ne 2 -or $record.inventorySchema -ne 1 -or
      !$record.id -or $record.sid -ne $sid -or $record.root -ine $directory) {
    throw 'Не подтверждён владелец установки.'
  }
}
$exe = Join-Path $directory 'DayOnDisplay.exe'
$arguments = '--app --packaged'
[xml]$definition = @'
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Day on Display</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId /></LogonTrigger></Triggers>
  <Principals><Principal id="Owner"><UserId /><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Owner"><Exec><Command /><Arguments /><WorkingDirectory /></Exec></Actions>
</Task>
'@
$definition.Task.Triggers.LogonTrigger.SelectSingleNode("*[local-name()='UserId']").InnerText = $sid
$definition.Task.Principals.Principal.SelectSingleNode("*[local-name()='UserId']").InnerText = $sid
$cef = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'DayOnDisplay.CEF.exe') -PathType Leaf
if ($InstallRoot -or $cef) {
  # Приоритет 4 задаёт обычный класс процесса, ввода-вывода и памяти.
  $priority = $definition.CreateElement('Priority', $definition.Task.NamespaceURI)
  $priority.InnerText = '4'
  [void]$definition.Task.Settings.AppendChild($priority)
}
$exec = $definition.Task.Actions.Exec
$exec.SelectSingleNode("*[local-name()='Command']").InnerText = $exe
$exec.SelectSingleNode("*[local-name()='Arguments']").InnerText = $arguments
$exec.SelectSingleNode("*[local-name()='WorkingDirectory']").InnerText = $directory
if ($Action -in 'Plan','Enable','Transfer') {
  $required = @($exe)
  if ($InstallRoot) {
    foreach ($file in 'DayOnDisplay.exe','DayOnDisplay.CEF.exe','DayOnDisplay.CEF.dll') { $required += Join-Path $PSScriptRoot $file }
  }
  foreach ($path in $required) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Нет компонента Day on Display — $path" }
  }
}
if ($Action -eq 'Plan') {
  $definition.OuterXml
  return
}

function Resolve-TaskSid([string]$Account) {
  if (!$Account -or $Account -like 'S-1-*') { return $Account }
  # Планировщик может вернуть имя учётной записи вместо её SID.
  try { return ([Security.Principal.NTAccount]$Account).Translate([Security.Principal.SecurityIdentifier]).Value }
  catch { return $null }
}

$rootTasks = Get-ScheduledTask -TaskPath '\'
$existing = $rootTasks | Where-Object TaskName -eq $taskName
$legacyNames = 'DoD Notes', 'DoD Media', 'Still Notes', 'Still Media'
$old = $rootTasks | Where-Object { $_.TaskName -in $legacyNames -and $_.State -ne 'Disabled' }
if ($existing) {
  $actions = @($existing.Actions)
  $triggers = @($existing.Triggers)
  $principal = $existing.Principal
  $owner = Resolve-TaskSid $principal.UserId
  $valid = -not (@($existing).Count -ne 1 -or $actions.Count -ne 1 -or
      $actions[0].CimClass.CimClassName -ne 'MSFT_TaskExecAction' -or
      $actions[0].Arguments -cne $arguments -or $owner -ne $sid -or
      $principal.LogonType -notin 'Interactive','InteractiveToken' -or $principal.RunLevel -notin 'Limited','LeastPrivilege' -or
      $triggers.Count -ne 1 -or $triggers[0].CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger' -or
      !$triggers[0].Enabled -or (Resolve-TaskSid $triggers[0].UserId) -ne $sid -or $triggers[0].Repetition.Interval -or
      $triggers[0].EndBoundary -or $triggers[0].StartBoundary -or $triggers[0].Delay -notin $null,'','PT0S' -or
      (($InstallRoot -or $cef -or $Action -eq 'Inspect') -and $existing.Settings.Priority -ne 4))
  $owned = $valid -and $actions[0].Execute -ieq $exe -and $actions[0].WorkingDirectory -ieq $directory
}

function Get-StartupConflict {
  if ($old) { return 'Blocked', ($old.TaskName -join ', ') }
  $other = $rootTasks | Where-Object {
    $_.TaskName -ne $taskName -and $_.Settings.Enabled -ne $false -and
    $_.Triggers.CimClass.CimClassName -contains 'MSFT_TaskLogonTrigger' -and
    $_.Actions.Execute -match '\\DayOnDisplay\.exe"?$' -and (Resolve-TaskSid $_.Principal.UserId) -eq $sid
  }
  if ($other) { return 'Blocked', ($other.TaskName -join ', ') }
  if (!$existing) { return 'Free' }
  if (!$valid -or $actions[0].WorkingDirectory -notmatch '^[a-zA-Z]:\\' -or
      $actions[0].Execute -ine (Join-Path $actions[0].WorkingDirectory 'DayOnDisplay.exe')) {
    return 'Blocked', $taskName
  }
  $previous = $actions[0].Execute
  $hostPath = Join-Path $actions[0].WorkingDirectory 'app\DayOnDisplay.exe'
  $running = Get-Process -Name DayOnDisplay -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -in $previous,$hostPath }
  if ($running -or $existing.State -in 'Running','Queued') { return 'Running', $previous }
  $snapshot = Export-ScheduledTask -TaskPath '\' -TaskName $taskName
  $hash = [Security.Cryptography.SHA256]::Create()
  try {
    $fingerprint = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($snapshot))).Replace('-', '')
  } finally { $hash.Dispose() }
  return 'Existing', $previous, $fingerprint
}

if ($Action -eq 'Inspect') {
  [IO.File]::WriteAllLines($Report, [string[]]@(Get-StartupConflict), [Text.Encoding]::UTF8)
  return
}

if ($Action -eq 'Transfer') {
  # Имя задачи не даёт права на замену. Сверяем её настройки с показанными пользователю.
  if (!$InstallRoot -or !$Startup -or !$ExpectedTask) { throw 'Нет подтверждения замены.' }
  $current = @(Get-StartupConflict)
  if ($current[0] -ne 'Existing' -or $current[2] -cne $ExpectedTask) { throw 'Автозапуск изменился.' }
  if ($PSCmdlet.ShouldProcess($taskName, 'Изменить автозапуск после подтверждения в мастере')) {
    if ($Startup -eq 'Disable') {
      Disable-ScheduledTask -TaskPath '\' -TaskName $taskName | Out-Null
    } else {
      # Обновляем существующую запись одним вызовом. Не удаляем её перед регистрацией.
      $replacement = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $directory
      $settings = $existing.Settings
      $settings.Enabled = $true
      Set-ScheduledTask -TaskPath '\' -TaskName $taskName -Action $replacement -Settings $settings | Out-Null
    }
  }
  return
}

if ($existing -and !$owned) {
  if ($OnlyOwned -and $Action -eq 'Remove' -and $InstallRoot) { return }
  if ($Action -eq 'Status') {
    'Foreign'
    return
  }
  throw 'Задача принадлежит другой копии или её параметры изменены. Проверьте регистрацию перед -Action Remove.'
}

if ($Action -eq 'Status') {
  if ($existing -and $existing.State -ne 'Disabled' -and $existing.Settings.Enabled -ne $false) { 'Enabled' } else { 'Disabled' }
} elseif ($Action -eq 'Enable') {
  if ($existing -and $existing.State -ne 'Disabled' -and $existing.Settings.Enabled -ne $false) { return }
  if ($old) {
    throw ('Сначала отключите и остановите прежние задачи автозапуска: ' + ($old.TaskName -join ', ') + '.')
  }
  if ($PSCmdlet.ShouldProcess($taskName, 'Включить запуск при входе Windows')) {
    if ($existing) {
      Enable-ScheduledTask -TaskPath '\' -TaskName $taskName | Out-Null
    } else {
      Register-ScheduledTask -TaskPath '\' -TaskName $taskName -Xml $definition.OuterXml | Out-Null
    }
  }
} elseif ($Action -in 'Disable','Remove' -and $existing -and $PSCmdlet.ShouldProcess($taskName, $Action)) {
  if ($Action -eq 'Disable') {
    if ($existing.State -eq 'Disabled' -or $existing.Settings.Enabled -eq $false) { return }
    Disable-ScheduledTask -TaskPath '\' -TaskName $taskName | Out-Null
  } else {
    Unregister-ScheduledTask -TaskPath '\' -TaskName $taskName -Confirm:$false
  }
}
