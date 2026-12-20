# Rebuilds data/funds.json, the list the Portfolio tab searches when you add a mutual fund.
# Source: AMFI's daily NAV file, as republished by mfapi.in (/mf/latest).
# Keeps every scheme that published a NAV within 30 days of the newest NAV date,
# so closed and matured schemes drop out.
#   Usage: powershell -ExecutionPolicy Bypass -File tools\update-fund-list.ps1
$ErrorActionPreference = 'Stop'
$out = Join-Path $PSScriptRoot '..\data\funds.json'
# WebClient with UTF-8: Invoke-WebRequest in Windows PowerShell 5.1 would decode the
# JSON as Latin-1 (the response names no charset) and garble characters such as curly apostrophes.
$wc = New-Object Net.WebClient; $wc.Encoding = [Text.Encoding]::UTF8
$all = $wc.DownloadString('https://api.mfapi.in/mf/latest') | ConvertFrom-Json
$inv = [Globalization.CultureInfo]::InvariantCulture
function Get-NavDate($s) { $d = [datetime]::MinValue; if ([datetime]::TryParseExact([string]$s, 'dd-MM-yyyy', $inv, 'None', [ref]$d)) { $d } else { $null } }
# AMFI's categories come in several styles ("Equity Scheme - Flexi Cap Fund",
# "Income/Debt Oriented Schemes - Liquid", "Other  ETFs"); shorten them to one label.
function Get-ShortCategory($s) {
  $c = ([string]$s -replace '\s+', ' ').Trim()
  if ($c -match '(?i)fund of funds.*overseas') { return 'FoF Overseas' }
  if ($c -match '(?i)fund of funds.*domestic') { return 'FoF Domestic' }
  $c = $c -replace '(?i)^.*?\bSchemes?\b[^-]*-\s*', '' -replace '(?i)^Exchange Traded (Funds )?\(ETFs\)\s*-\s*', '' -replace '(?i)^Other\s+', '' -replace '/\s+', '/'
  $c = $c -replace '[\u2018\u2019]', "'" -replace "(?i)^Children's\b.*$", "Children's"
  $c = $c -replace '(?i)\bFunds?\b', '' -replace '\s+-\s*$', '' -replace '\s+', ' '
  $c.Trim(' ', '-')
}
$dated = foreach ($f in $all) { $d = Get-NavDate $f.date; if ($d -and $f.schemeCode -and $f.schemeName) { [pscustomobject]@{ f = $f; d = $d } } }
$newest = ($dated | Measure-Object -Property d -Maximum).Maximum
$cutoff = $newest.AddDays(-30)
$seen = @{}
$rows = foreach ($x in ($dated | Where-Object { $_.d -ge $cutoff } | Sort-Object { $_.f.schemeName })) {
  $code = [int]$x.f.schemeCode
  if ($seen.ContainsKey($code)) { continue }
  $seen[$code] = 1
  $cat = Get-ShortCategory $x.f.schemeCategory
  ,@($code, (([string]$x.f.schemeName) -replace '\s+', ' ').Trim(), $cat)
}
$doc = [ordered]@{ updated = $newest.ToString('yyyy-MM-dd'); source = 'AMFI NAV file via mfapi.in'; funds = @($rows) }
$json = $doc | ConvertTo-Json -Compress -Depth 4
[IO.File]::WriteAllText([IO.Path]::GetFullPath($out), $json, (New-Object Text.UTF8Encoding($false)))
"Wrote $($rows.Count) funds (NAVs up to $($doc.updated)) to data\funds.json, $([Math]::Round($json.Length / 1KB)) KB"
