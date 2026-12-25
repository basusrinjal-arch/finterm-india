# Rebuilds data/market.json: upcoming results dates (Earnings tab), the latest FII/DII
# cash-market flows (Macro tab), the trading holidays (the clock) and the dividends, splits and
# bonus issues coming up in the next 90 days (Portfolio tab), as published by NSE.
#   powershell -ExecutionPolicy Bypass -File tools\update-market-data.ps1
# Sources (no login):
#   nseindia.com/api/event-calendar      board meetings companies have notified to NSE
#   nseindia.com/api/fiidiiTradeReact    FII/FPI and DII cash trades, latest session
#   nseindia.com/api/corporates-corporateActions  ex-dates of dividends, splits, bonuses
#   nseindia.com/api/holiday-master      trading holidays, cash market (CM)
#   nsearchives ind_nifty50list.csv      which of those companies are in the NIFTY 50
# Nothing is written unless all of them load and look right, so a failed run keeps the old file.
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\market.json'
. (Join-Path $PSScriptRoot 'nse.ps1')

# ---------- NIFTY 50 members ----------
$csv = Get-Nse 'https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv'
$nifty = @{}
foreach ($r in ($csv | ConvertFrom-Csv)) { if ($r.Symbol) { $nifty[$r.Symbol.Trim().ToUpper()] = $true } }
if ($nifty.Count -lt 45) { throw "NIFTY 50 list has only $($nifty.Count) symbols." }

# ---------- results dates ----------
# The quarter comes from the notice's own wording: the first quarter-end date it mentions.
$ends = @{ mar = '03-31'; jun = '06-30'; sep = '09-30'; dec = '12-31' }
function Get-QuarterEnd($text) {
  $t = [string]$text
  if ($t -match '(?i)\b(mar|jun|sep|dec)[a-z]*\.?\s*(?:30|31)(?:st|th)?\s*,?\s*(20\d\d)') { return "$($Matches[2])-$($ends[$Matches[1].ToLower()])" }
  if ($t -match '(?i)\b(?:30|31)(?:st|th)?\s+(mar|jun|sep|dec)[a-z]*\.?\s*,?\s*(20\d\d)') { return "$($Matches[2])-$($ends[$Matches[1].ToLower()])" }
  ''
}
$rows = @{}
foreach ($e in (Get-NseJson 'event-calendar?index=equities')) {
  if ($e.purpose -notmatch 'Financial Results') { continue }
  $sym = ([string]$e.symbol).Trim().ToUpper()
  if ($sym -notmatch '^[A-Z0-9&\-_]{1,20}$') { continue }
  $date = ConvertTo-IsoDate $e.date
  $name = (([string]$e.company) -replace '\s+', ' ' -replace '(?i)\s+(Limited|Ltd\.?)$', '').Trim()
  $end = Get-QuarterEnd $e.bm_desc
  $key = "$date|$sym"
  # one meeting can approve two quarters: keep the later
  if ($rows.ContainsKey($key) -and $rows[$key][3] -ge $end) { continue }
  $rows[$key] = @($date, $sym, $name, $end, [int]$nifty.ContainsKey($sym))
}
if (-not $rows.Count) { throw 'NSE returned no results dates.' }
$results = @($rows.Keys | Sort-Object | ForEach-Object { , $rows[$_] })

# ---------- FII / DII ----------
$flow = @{}
foreach ($f in (Get-NseJson 'fiidiiTradeReact')) {
  $k = if ($f.category -match 'FII') { 'fii' } elseif ($f.category -match 'DII') { 'dii' } else { continue }
  $flow[$k] = @{ date = ConvertTo-IsoDate $f.date; v = @(foreach ($x in $f.buyValue, $f.sellValue, $f.netValue) { [double]::Parse(([string]$x).Replace(',', ''), $inv) }) }
}
if (-not $flow.fii -or -not $flow.dii -or $flow.fii.date -ne $flow.dii.date) { throw 'FII/DII figures are missing or from different days.' }
foreach ($k in 'fii', 'dii') {
  $v = $flow[$k].v
  if ([math]::Abs($v[0] - $v[1] - $v[2]) -gt 0.05) { throw "$k buy, sell and net do not add up." }
}

# ---------- trading holidays ----------
# NSE gives one calendar year at a time, so any later year already in the file is kept.
$hol = @{}
if (Test-Path $out) {
  $old = (Get-Content $out -Raw -Encoding UTF8 | ConvertFrom-Json).holidays
  if ($old) { foreach ($p in $old.PSObject.Properties) { if ($p.Name.Substring(0, 4) -ge (Get-Date).ToString('yyyy')) { $hol[$p.Name] = [string]$p.Value } } }
}
$cm = @((Get-NseJson 'holiday-master?type=trading').CM)
if ($cm.Count -lt 8) { throw "NSE returned only $($cm.Count) trading holidays." }
$years = @{}
$new = foreach ($h in $cm) { $d = ConvertTo-IsoDate $h.tradingDate; $years[$d.Substring(0, 4)] = $true; , @($d, (([string]$h.description) -replace '\*', '' -replace '\s+', ' ').Trim()) }
foreach ($d in @($hol.Keys)) { if ($years[$d.Substring(0, 4)]) { $hol.Remove($d) } }   # NSE's current list wins
foreach ($n in $new) { $hol[$n[0]] = $n[1] }

# ---------- upcoming dividends, splits and bonus issues ----------
$ist = [DateTime]::UtcNow.AddHours(5.5).Date
$acts = Get-NseJson ('corporates-corporateActions?index=equities&from_date={0}&to_date={1}' -f $ist.ToString('dd-MM-yyyy'), $ist.AddDays(90).ToString('dd-MM-yyyy')) 30
$actions = @(foreach ($a in ($acts | Where-Object { $_.series -in 'EQ', 'BE', 'BZ', 'IV', 'RR' -and $_.exDate -match '^\d' })) {
  $sym = ([string]$a.symbol).Trim().ToUpper()
  if ($sym -match '^[A-Z0-9&\-_]{1,20}$') { , @((ConvertTo-IsoDate $a.exDate), $sym, ((([string]$a.subject) -replace '\s+', ' ').Trim())) }
})
$actions = @($actions | Sort-Object { $_[0] }, { $_[1] })

# ---------- write (one company per line, so changes are easy to read in git) ----------
$json = "{`n" + (@(
  ('"updated":"' + (Get-Date).ToString('yyyy-MM-dd') + '"')
  '"source":"NSE event calendar, trading holidays and FII/DII trading activity (nseindia.com)"'
  '"note":"results: [board meeting date, symbol, company, quarter end, in NIFTY 50]. flows: [buy, sell, net] in Rs crore, cash market. actions: [ex-date, symbol, notice]."'
  ('"flows":{"date":"' + $flow.fii.date + '","fii":' + (ConvertTo-JsonRow $flow.fii.v) + ',"dii":' + (ConvertTo-JsonRow $flow.dii.v) + '}')
  ('"holidays":{' + "`n" + (($hol.Keys | Sort-Object | ForEach-Object { (ConvertTo-JsonValue $_) + ':' + (ConvertTo-JsonValue $hol[$_]) }) -join ",`n") + "`n}")
  ('"actions":[' + "`n" + (($actions | ForEach-Object { ConvertTo-JsonRow $_ }) -join ",`n") + "`n]")
  ('"results":[' + "`n" + (($results | ForEach-Object { ConvertTo-JsonRow $_ }) -join ",`n") + "`n]")
) -join ",`n") + "`n}`n"
[IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
Write-Host ("Wrote {0}: {1} results dates ({2} in the NIFTY 50), FII/DII flows for {3}, {4} holidays, {5} dividends and other actions" -f $out, $results.Count, @($results | Where-Object { $_[4] }).Count, $flow.fii.date, $hol.Count, $actions.Count)
