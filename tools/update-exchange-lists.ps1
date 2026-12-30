# Rebuilds data/exchange.json: the ETFs and government securities listed on NSE, for the
# Portfolio tab's ETF and G-Sec pickers.
#   powershell -ExecutionPolicy Bypass -File tools\update-exchange-lists.ps1
# Sources (NSE's public archives, no login):
#   ETFs: content/equities/eq_etfseclist.csv (symbol, fund house, underlying index); their closes from
#   the bhavcopies below, and the fair value of one unit (NAV) from AMFI's daily list (amfiindia.com)
#   G-Secs, state loans (SDLs), T-bills and Sovereign Gold Bonds: the daily cash-market
#   bhavcopy. The last 10 trading days are read, so a security that did not trade on one
#   day is still listed, with its latest close. Yahoo has no prices for these, so the app
#   values them at that close, shown with its date.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'data\exchange.json'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('nse-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
$ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
function Get-NseFile($url, $path) {
  $wc = New-Object Net.WebClient
  $wc.Headers.Add('User-Agent', $ua)
  $wc.DownloadFile($url, $path)
}

# ---------- bhavcopies: last 10 trading days ----------
# starts from today in India, whose file is out by 17:00 IST (on a morning run it isn't there yet and is skipped)
$bhav = @(); $day = [DateTime]::UtcNow.AddHours(5.5).Date.AddDays(1); $tries = 0
while ($bhav.Count -lt 10 -and $tries -lt 25) {
  $day = $day.AddDays(-1); $tries++
  if ($day.DayOfWeek -eq 'Saturday' -or $day.DayOfWeek -eq 'Sunday') { continue }
  $stamp = $day.ToString('yyyyMMdd'); $zip = Join-Path $tmp "$stamp.zip"
  try { Get-NseFile "https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_${stamp}_F_0000.csv.zip" $zip } catch { continue }
  $dir = Join-Path $tmp $stamp
  Expand-Archive -Path $zip -DestinationPath $dir -Force
  $bhav += , @{ date = $day.ToString('yyyy-MM-dd'); rows = (Import-Csv (Get-ChildItem $dir -Filter *.csv | Select-Object -First 1).FullName) }
}
if (-not $bhav.Count) { throw 'Could not download any NSE bhavcopy.' }
Write-Host ("Bhavcopies read: " + (($bhav | ForEach-Object { $_.date }) -join ', '))

# Traded value (Rs) per symbol over those days, to rank busy securities first.
$value = @{}
foreach ($b in $bhav) { foreach ($r in $b.rows) { $value[$r.TckrSymb] = [double]$value[$r.TckrSymb] + [double]$r.TtlTrfVal } }

# ---------- ETFs ----------
$houses = [ordered]@{
  '^MIRAE' = 'Mirae Asset'; '^MOTILAL' = 'Motilal Oswal'; '^ICICIPR' = 'ICICI Prudential'; '^GROWW' = 'Groww'; '^DSP' = 'DSP'
  '^HDFC' = 'HDFC'; '^EDEL' = 'Edelweiss'; '^KOTAK' = 'Kotak'; '^(BIRLA|ABSL)' = 'Aditya Birla SL'; '^SBI' = 'SBI'; '^UTI' = 'UTI'
  '^ZERODHA' = 'Zerodha'; '^AXIS' = 'Axis'; '^(NIP|RELCAP|CPSEETF)' = 'Nippon India'; '^AONE' = 'Angel One'; '^LIC' = 'LIC MF'
  '^TATA' = 'Tata'; '^BFAM' = 'Bajaj Finserv'; '^360ONE' = '360 ONE'; '^BANDHAN' = 'Bandhan'; '^BARODABNP' = 'Baroda BNP Paribas'
  '^SHRIRAM' = 'Shriram'; '^(INVESCO|RELIGARE)' = 'Invesco'; '^QUANT_' = 'Quant'; '^QUANTUM' = 'Quantum'; '^UNION' = 'Union'
  '^CHOICE' = 'Choice'; '^HSBC' = 'HSBC'; '^JIOBLACKROCK' = 'Jio BlackRock'
}
function Get-House($securityName) {
  foreach ($k in $houses.Keys) { if ($securityName -match "(?i)$k") { return $houses[$k] } }
  ''
}
function Get-EtfCategory($kind, $key) {
  switch -regex ("$kind|$key") {
    '(?i)^DEBT\|Overnight' { return 'Liquid ETF' }
    '(?i)^DEBT\|GSEC' { return 'Gilt ETF' }
    '(?i)^DEBT' { return 'Bond ETF' }
    '(?i)\|GOLD' { return 'Gold ETF' }
    '(?i)\|SILVER' { return 'Silver ETF' }
    '(?i)^GLOBAL' { return 'International ETF' }
    '(?i)^Hybrid' { return 'Hybrid ETF' }
    default { return 'Equity ETF' }
  }
}
# the newest close of each symbol, with the close before it
$last = @{}
foreach ($b in $bhav) { foreach ($r in $b.rows) { if ($r.SctySrs -in 'EQ', 'BE' -and -not $last.ContainsKey($r.TckrSymb) -and [double]$r.ClsPric -gt 0) { $last[$r.TckrSymb] = @([double]$r.ClsPric, $b.date, [double]$r.PrvsClsgPric) } } }
# AMFI's NAVs, by ISIN. They come out later than the closes, so each is kept with the close of its own
# day: the gap between price and NAV only means something for one and the same day.
$onDay = @{}
foreach ($b in $bhav) { foreach ($r in $b.rows) { if ($r.SctySrs -in 'EQ', 'BE') { $onDay["$($r.TckrSymb)|$($b.date)"] = [double]$r.ClsPric } } }
$navs = @{}
try {
  Get-NseFile 'https://www.amfiindia.com/spages/NAVAll.txt' (Join-Path $tmp 'nav.txt')
  foreach ($line in [IO.File]::ReadLines((Join-Path $tmp 'nav.txt'))) {
    $f = $line.Split(';'); if ($f.Count -lt 6) { continue }
    $d = [datetime]::MinValue; $v = 0.0
    if ([datetime]::TryParseExact($f[-1].Trim(), 'dd-MMM-yyyy', [Globalization.CultureInfo]::InvariantCulture, 'None', [ref]$d) -and [double]::TryParse($f[-2], 'Float', [Globalization.CultureInfo]::InvariantCulture, [ref]$v) -and $v -gt 0) {
      foreach ($i in 1, 2) { if ($f[$i] -match '^INF') { $navs[$f[$i].Trim()] = @($v, $d.ToString('yyyy-MM-dd')) } }
    }
  }
} catch { Write-Warning "ETF NAVs not loaded: $($_.Exception.Message)" }
$withNav = 0
$etfs = @()
Get-NseFile 'https://nsearchives.nseindia.com/content/equities/eq_etfseclist.csv' (Join-Path $tmp 'etf.csv')
foreach ($r in (Import-Csv (Join-Path $tmp 'etf.csv'))) {
  $sym = ([string]$r.Symbol).Trim().ToUpper()
  if ($sym -notmatch '^[A-Z0-9&\-_]{1,20}$') { continue }
  $house = Get-House $r.SecurityName
  $under = (([string]$r.'Underlying Asset') -replace '\s+', ' ').Trim()
  $under = ($under -replace '(?i)\s*(Total Return Index|TRI Index|TRI|Index)$', '').Trim()
  $under = ($under -replace '(?i)\s*\bExchange Traded Fund\b', ' ETF' -replace '\s*\([^)]*\)\s*$', '' -replace '\s+', ' ').Trim()
  $key = (([string]$r.'Underlying Key') -replace '(?i)^GSECS/GILT$', 'G-Sec' -replace '\s+', ' ').Trim()
  if ($key -cmatch '^[A-Z ]+$') { $key = (Get-Culture).TextInfo.ToTitleCase($key.ToLower()) }   # GOLD -> Gold
  $cat = Get-EtfCategory $r.'ETF Underlying' $r.'Underlying Key'
  # Some underlyings are long legal text, or only say "Government Securities" for a liquid ETF.
  if ($cat -eq 'Liquid ETF' -and ($under.Length -gt 45 -or $under -notmatch '(?i)liquid|1D|overnight|rate')) { $under = 'Liquid' }
  elseif (-not $under -or $under.Length -gt 45 -or $under -match '^(?i)(Commodity|Government Securities|GSECS/GILT)$') { $under = $key }
  if ($under -match '(?i)\bETF\b|\bBeES\b') { $name = $under } else { $name = "$under ETF" }
  if ($house -and $name -notmatch [regex]::Escape(($house -split ' ')[0])) { $name = "$house $name" }
  # Bharat Bond ETFs differ only by maturity, which their symbol carries: EBBETF0431 = April 2031.
  if ($sym -match 'BBETF(\d{2})(\d{2})$' -and $name -notmatch '20\d\d') {
    $name += ' ' + (Get-Culture).DateTimeFormat.GetAbbreviatedMonthName([int]$Matches[1]) + ' 20' + $Matches[2]
  }
  $row = @("$sym.NS", $name, $cat, [math]::Round([double]$value[$sym] / 1e7, 2))
  $c = $last[$sym]; $n = $navs[([string]$r.ISINNumber).Trim()]
  if ($c) { $row += $c[0], $c[1], $c[2]; if ($n -and $onDay["$sym|$($n[1])"] -gt 0) { $row += $n[0], $n[1], $onDay["$sym|$($n[1])"]; $withNav++ } }
  $etfs += , $row
}

# ---------- government securities ----------
$states = @{ AP = 'Andhra Pradesh'; AR = 'Arunachal Pradesh'; AS = 'Assam'; BR = 'Bihar'; CG = 'Chhattisgarh'; CH = 'Chhattisgarh'; GA = 'Goa'
  GJ = 'Gujarat'; HR = 'Haryana'; HP = 'Himachal Pradesh'; JK = 'Jammu and Kashmir'; JH = 'Jharkhand'; KA = 'Karnataka'; KL = 'Kerala'
  MP = 'Madhya Pradesh'; MH = 'Maharashtra'; MN = 'Manipur'; ML = 'Meghalaya'; MZ = 'Mizoram'; NL = 'Nagaland'; OD = 'Odisha'; OR = 'Odisha'
  PB = 'Punjab'; PY = 'Puducherry'; RJ = 'Rajasthan'; SK = 'Sikkim'; TN = 'Tamil Nadu'; TS = 'Telangana'; TG = 'Telangana'; TR = 'Tripura'
  UP = 'Uttar Pradesh'; UK = 'Uttarakhand'; WB = 'West Bengal'; DL = 'Delhi' }
$months = 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
function Format-Coupon($c) { '{0:0.00}%' -f [double]$c }
function Get-GovName($series, $raw) {
  $n = (([string]$raw) -replace '\s+', ' ').Trim()
  switch ($series) {
    'GS' { if ($n -match '(\d+(?:\.\d+)?)%\s*(\d{4})') { return @("$(Format-Coupon $Matches[1]) GOI $($Matches[2])", 'G-Sec') } }
    'SG' {
      if ($n -match '^SDL\s+([A-Z]{2})\s+(\d+(?:\.\d+)?)%\s*(\d{4})') {
        $st = $states[$Matches[1]]; if (-not $st) { $st = $Matches[1] }
        return @("$(Format-Coupon $Matches[2]) $st SDL $($Matches[3])", 'State loan (SDL)')
      }
    }
    'TB' {
      if ($n -match 'TBILL\s+(\d+)D-(\d{2})/(\d{2})/(\d{2})') {
        return @("$($Matches[1])-day T-Bill, matures $([int]$Matches[2]) $($months[[int]$Matches[3] - 1]) 20$($Matches[4])", 'T-Bill')
      }
    }
    'GB' {
      if ($n -match '(\d+(?:\.\d+)?)%\s*GOLDBONDS\s*(\d{4})\s*SR-?\s*([IVX]+)') { return @("SGB $(Format-Coupon $Matches[1]) $($Matches[2]) Series $($Matches[3])", 'Gold bond (SGB)') }
      if ($n -match '(\d+(?:\.\d+)?)%\s*GOLDBONDS\s*(\d{4})') { return @("SGB $(Format-Coupon $Matches[1]) $($Matches[2])", 'Gold bond (SGB)') }
    }
  }
  @($n, $(if ($series -eq 'GB') { 'Gold bond (SGB)' } elseif ($series -eq 'SG') { 'State loan (SDL)' } elseif ($series -eq 'TB') { 'T-Bill' } else { 'G-Sec' }))
}
$gov = @{}
foreach ($b in ($bhav | Sort-Object { $_.date })) {   # oldest first, so later days overwrite with newer closes
  foreach ($r in $b.rows) {
    if ($r.SctySrs -notin 'GS', 'SG', 'TB', 'GB') { continue }
    $sym = ([string]$r.TckrSymb).Trim().ToUpper(); $close = [double]$r.ClsPric
    if ($sym -notmatch '^[A-Z0-9&\-_]{1,20}$' -or $close -le 0) { continue }
    $nm = Get-GovName $r.SctySrs $r.FinInstrmNm
    $gov[$sym] = @("$sym.NS", $nm[0], $nm[1], [math]::Round([double]$value[$sym] / 1e7, 2), $close, $b.date)
  }
}
# A bond nobody traded in those days keeps its last close for 90 days, so a holding doesn't lose
# its value; the app shows the close's date.
$kept = 0
if (Test-Path $out) {
  $cut = (Get-Date).AddDays(-90).ToString('yyyy-MM-dd')
  foreach ($r in ([IO.File]::ReadAllText($out) | ConvertFrom-Json).govt) {
    $sym = ([string]$r[0]) -replace '\.NS$', ''
    if (-not $gov.ContainsKey($sym) -and [string]$r[5] -ge $cut) { $gov[$sym] = @([string]$r[0], [string]$r[1], [string]$r[2], 0, [double]$r[4], [string]$r[5]); $kept++ }
  }
}
Write-Host "Kept from the last list, not traded since: $kept"

# Maturity dates, from NSE's list of debt securities (it has no gold bonds). Without the file the
# bonds are still listed, just without a maturity date.
$inv = [Globalization.CultureInfo]::InvariantCulture
$matures = 0
try {
  Get-NseFile 'https://nsearchives.nseindia.com/content/equities/DEBT.csv' (Join-Path $tmp 'debt.csv')
  foreach ($line in [IO.File]::ReadLines((Join-Path $tmp 'debt.csv'))) {
    $f = $line.Split(',')
    if ($f.Count -lt 10 -or $f[2].Trim() -notin 'GS', 'SG', 'TB') { continue }
    $sym = $f[0].Trim().ToUpper(); $d = [datetime]::MinValue
    if ($gov.ContainsKey($sym) -and [datetime]::TryParseExact($f[9].Trim(), 'dd-MMM-yyyy', $inv, 'None', [ref]$d)) {
      $gov[$sym] = $gov[$sym] + $d.ToString('yyyy-MM-dd'); $matures++
    }
  }
} catch { Write-Warning "Maturity dates not loaded: $($_.Exception.Message)" }
Write-Host "Maturity dates found: $matures"

# A T-bill past its maturity date is gone.
$today = (Get-Date).Date
$govRows = $gov.Values | Where-Object {
  if ($_.Count -gt 6 -and [string]$_[6] -lt $today.ToString('yyyy-MM-dd')) { return $false }
  if ($_[2] -ne 'T-Bill' -or $_[1] -notmatch 'matures (\d+) (\w+) (\d{4})') { return $true }
  [datetime]::ParseExact("$($Matches[1]) $($Matches[2]) $($Matches[3])", 'd MMM yyyy', [Globalization.CultureInfo]::InvariantCulture) -ge $today
}

$etfs = @($etfs | Sort-Object { $_[1] })
$govRows = @($govRows | Sort-Object { $_[2] }, { $_[1] })
# Rows are written by hand: PowerShell 5.1's ConvertTo-Json turns sorted nested arrays into
# {"value":[...],"Count":n} objects.
function ConvertTo-JsonValue($v) {
  if ($v -is [string]) { return (ConvertTo-Json $v -Compress) }
  ([double]$v).ToString('R', [Globalization.CultureInfo]::InvariantCulture)
}
function ConvertTo-JsonRows($rows) {
  '[' + (($rows | ForEach-Object { '[' + (($_ | ForEach-Object { ConvertTo-JsonValue $_ }) -join ',') + ']' }) -join ',') + ']'
}
$head = [ordered]@{
  updated = $today.ToString('yyyy-MM-dd')
  source  = 'NSE ETF list and cash-market bhavcopies (nsearchives.nseindia.com)'
  days    = @($bhav | ForEach-Object { $_.date })
  note    = 'etfs: [symbol, name, category, traded value Rs cr over those days, NSE close, its date, the close before, then where AMFI has it the NAV, its date and the close on that date]. govt: the first four, then NSE close and its date, and the maturity date where NSE gives one.'
}
$json = ($head | ConvertTo-Json -Compress).TrimEnd('}') + ',"etfs":' + (ConvertTo-JsonRows $etfs) + ',"govt":' + (ConvertTo-JsonRows $govRows) + '}'
[IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
Remove-Item -Recurse -Force $tmp
Write-Host ("Wrote {0}: {1} ETFs, {4} with a NAV, {2} government securities, {3:N0} KB" -f $out, $etfs.Count, $govRows.Count, ((Get-Item $out).Length / 1KB), $withNav)
$govRows | Group-Object { $_[2] } | ForEach-Object { Write-Host ("  {0}: {1}" -f $_.Name, $_.Count) }
