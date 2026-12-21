param([Parameter(Mandatory)][string]$Page)

# Страница загрузок и сборка нужны только читателю исходников.
$parts = ($Page -replace '\r\n', "`n") -csplit '(?m)^<!-- (downloads-start|downloads-end|guide-end) -->$'
if ($parts.Count -ne 7 -or ($parts[1,3,5] -join ',') -cne 'downloads-start,downloads-end,guide-end') {
  throw 'Проверьте границы разделов README.md.'
}
foreach ($section in $parts[0,2,4,6]) {
  if (!$section.Trim() -or $section.Contains('<!--')) { throw 'Пустой раздел или лишняя метка в README.md.' }
}
$parts[0].Trim() + "`n`n" + $parts[4].Trim()
