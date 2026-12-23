param([Parameter(Mandatory)][string]$Page)

# До появления отдельного руководства устанавливаем единственную строку экспорта.
if ($Page -cnotmatch '\A([^\s<>]+(?: [^\s<>]+)*)\r?\n\z') {
  throw 'Проверьте публичный фрагмент README.md.'
}
$Matches[1]
