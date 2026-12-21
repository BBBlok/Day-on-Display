param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$base = (Resolve-Path -LiteralPath $Directory).Path
$tool = Join-Path $PSScriptRoot '../../work/installer-00a/compiler'
$iscc = Join-Path $tool 'ISCC.exe'
if (!(Test-Path -LiteralPath $iscc) -or
    (Get-FileHash $iscc).Hash -ne 'E0F9F1DC32032650C6629F6DEE41EB6D20BA140E4E3C07C25D8A24F9BA781644' -or
    (Get-FileHash "$tool/ISCmplr.dll").Hash -ne '7BF5943088E20AB95863A640D99C0234CF98E57850AF82CDB465589F994D87DE') {
  throw 'Требуется проверенный Inno Setup 7.1.1. См. desktop/installer/get-inno.ps1.'
}
$compilerVersion = & $iscc --version
if ($LASTEXITCODE -ne 0 -or "$compilerVersion" -cne '7.1.1') { throw 'Неверная версия ISCC.' }
$path = Join-Path $base 'payload.json'
$m = Get-Content -LiteralPath $path -Encoding UTF8 -Raw | ConvertFrom-Json
# У Inno 7.1.1 текст FileVersion ограничен 20 символами. Не даём молча обрезать номер.
if ($m.version -isnot [string] -or !$m.version -or $m.version.Length -gt 20) {
  throw 'Версия Setup должна содержать от 1 до 20 символов.'
}
$allowed = @{x64='x64os'; x86='x86os'; arm64='arm64'}[$m.architecture]
$launcher = Get-Item -LiteralPath "$base/DayOnDisplay.exe"
Copy-Item -LiteralPath $launcher.FullName -Destination "$base/Uninstall.exe" -Force
# Оба входа создаются из одного бинарника, но учитываются как отдельные файлы.
$entryFiles = foreach ($name in 'DayOnDisplay.exe','Uninstall.exe') {
  $file=Get-Item -LiteralPath (Join-Path $base $name)
  [ordered]@{path=$name;size=$file.Length;sha256=(Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant()}
}
$m | Add-Member -NotePropertyName entries -NotePropertyValue @($entryFiles) -Force
$id = Select-String -LiteralPath "$PSScriptRoot/windows.iss" -Pattern '^#define ProductID "([^"]+)"$'
if (@($id).Count -ne 1) { throw 'Не найден единый ProductID.' }
$m | Add-Member -NotePropertyMembers @{
  appId = $id.Matches[0].Groups[1].Value
  installSchema = 1
  dataSchema = 1
  launcherProtocol = 2
  stageProtocol = 1
  compiler = $compilerVersion
} -Force
[IO.File]::WriteAllText($path, ($m | ConvertTo-Json -Depth 8))
$size = [long]$m.payloadBytes + (Get-Item -LiteralPath $path).Length + 2 * $launcher.Length
$flags = @('/Qp', "/DInput=$base", "/DTarget=$($m.architecture)", "/DAllowed=$allowed",
  "/DVersion=$($m.version)", "/DWords=$($m.windowsVersion)", "/DBytes=$size", "/DKB=$([math]::Ceiling($size/1024))",
  "/DExpectedFiles=$($m.files.Count + 2)",
  "/DManifestHash=$((Get-FileHash -LiteralPath $path).Hash)", "/DEntryHash=$((Get-FileHash -LiteralPath $launcher.FullName).Hash)")
# Код отмены перечисляет только файлы данной сборки. Не обходить папку пользователя рекурсивно.
$undo = foreach ($item in $m.files) {
  if ($item.path -cnotmatch '^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)?([.][a-zA-Z0-9_-]+)*[.][a-zA-Z0-9_-]+$' -or
      $item.sha256 -notmatch '^[0-9a-f]{64}$') { throw "Неверная запись $($item.path)" }
  "UndoFile('$($item.path.Replace('/','\'))', '$($item.sha256)');"
}
$include = Join-Path $base ('undo-' + [guid]::NewGuid().ToString('N') + '.iss')
try {
  [IO.File]::WriteAllLines($include, [string[]]$undo)
  & $iscc @flags "/DUndoList=$include" "$PSScriptRoot/windows.iss"
  if ($LASTEXITCODE -ne 0) { throw "ISCC завершился с ошибкой $LASTEXITCODE" }
} finally {
  if (Test-Path -LiteralPath $include) { Remove-Item -LiteralPath $include }
}
