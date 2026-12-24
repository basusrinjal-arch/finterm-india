# Rebuilds data/market.json: upcoming results dates (Earnings tab) and the latest FII/DII
# cash-market flows (Macro tab), both as published by NSE.
#   powershell -ExecutionPolicy Bypass -File tools\update-market-data.ps1
# Sources (no login):
#   nseindia.com/api/event-calendar      board meetings companies have notified to NSE
#   nseindia.com/api/fiidiiTradeReact    FII/FPI and DII cash trades, latest session
#   nsearchives ind_nifty50list.csv      which of those companies are in the NIFTY 50
# Nothing is written unless all three load and look right, so a failed run keeps the old file.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\market.json'
$ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
$inv = [Globalization.CultureInfo]::InvariantCulture
$session = $null
# NSE sometimes leaves a request hanging, and its API only answers a session that has already
# opened a page. So: short timeouts, and up to four tries, each with a fresh session.
function Get-Nse($url, [switch]$api) {
  for ($try = 1; ; $try++) {
    try {
      $opt = @{ Uri = $url; UserAgent = $ua; UseBasicParsing = $true; TimeoutSec = 10 }
      if ($api) {
        if (-not $script:session) {
          $s = New-Object Microsoft.PowerShell.Commands.WebRequestSession
          Invoke-WebRequest 'https://www.nseindia.com/companies-listing/corporate-filings-event-calendar' -UserAgent $ua -WebSession $s -UseBasicParsing -TimeoutSec 10 | Out-Null
          $script:session = $s
        }
        $opt.WebSession = $script:session
        $opt.Headers = @{ Accept = 'application/json'; Referer = 'https://www.nseindia.com/' }
      }
      return (Invoke-WebRequest @opt).Content
    } catch {
      $script:session = $null
      if ($try -ge 4) { throw "$url failed $try times: $($_.Exception.Message)" }
      Write-Host "Try $try failed ($($_.Exception.Message)); retrying."
      Start-Sleep -Seconds (2 * $try)
    }
  }
}
function Get-NseJson($path) {
  # -InputObject, and no pipeline: PowerShell 5.1 passes a JSON array on as one object
  , (ConvertFrom-Json -InputObject (Get-Nse "https://www.nseindia.com/api/$path" -api))
}
function ConvertTo-IsoDate($s) { [datetime]::ParseExact(([string]$s).Trim(), 'dd-MMM-yyyy', $inv).ToString('yyyy-MM-dd') }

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

# ---------- write (one company per line, so changes are easy to read in git) ----------
function ConvertTo-JsonValue($v) { if ($v -is [string]) { ConvertTo-Json $v -Compress } else { ([double]$v).ToString('R', $inv) } }
function ConvertTo-JsonRow($r) { '[' + (($r | ForEach-Object { ConvertTo-JsonValue $_ }) -join ',') + ']' }
$json = "{`n" + (@(
  ('"updated":"' + (Get-Date).ToString('yyyy-MM-dd') + '"')
  '"source":"NSE event calendar and FII/DII trading activity (nseindia.com)"'
  '"note":"results: [board meeting date, symbol, company, quarter end, in NIFTY 50]. flows: [buy, sell, net] in Rs crore, cash market."'
  ('"flows":{"date":"' + $flow.fii.date + '","fii":' + (ConvertTo-JsonRow $flow.fii.v) + ',"dii":' + (ConvertTo-JsonRow $flow.dii.v) + '}')
  ('"results":[' + "`n" + (($results | ForEach-Object { ConvertTo-JsonRow $_ }) -join ",`n") + "`n]")
) -join ",`n") + "`n}`n"
[IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
Write-Host ("Wrote {0}: {1} results dates ({2} in the NIFTY 50), FII/DII flows for {3}" -f $out, $results.Count, @($results | Where-Object { $_[4] }).Count, $flow.fii.date)
