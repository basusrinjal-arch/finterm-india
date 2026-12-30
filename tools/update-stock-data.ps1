# Rebuilds data/stocks.json: name, close, P/E, market cap, dividend yield and industry of every company listed
# on NSE's main board, for search and the Analyse, Compare and Screener tabs.
#   powershell -ExecutionPolicy Bypass -File tools\update-stock-data.ps1
# Sources (NSE, no login), all for the latest trading day that has been published:
#   archives/equities/bhavcopy/pr/PRddmmyy.zip     closes, market cap
#   content/equities/peDetail/PE_ddmmyy.csv        P/E (NSE's "symbol P/E", last four quarters).
#                                                  Out at 09:25 IST, so it uses the close of the day
#                                                  before; it is restated here for the day's own close
#   content/equities/EQUITY_L.csv                  company names
#   content/indices/ind_close_all_ddmmyyyy.csv     index closes, P/E and dividend yield (out at 23:20 IST)
#   content/indices/ind_nifty50list.csv            NIFTY 50 members and their industries
#   content/indices/ind_niftytotalmarket_list.csv  industries of about 750 larger companies
#   nseindia.com/api/corporates-corporateActions   dividends, splits and bonus issues, 1 year
#   content/CM_52_wk_High_low_ddmmyyyy.csv         52-week high and low, restated by NSE for splits,
#                                                  bonuses and rights. It stops at the day before, so
#                                                  the day's own high and low are added here
#   nseindia.com/api/allIndices                    52-week high and low of the indices
#   bseindia.com Index_Bhavcopy/INDEXSummary_ddmmyyyy.csv  SENSEX close and range, from BSE
# Dividend yield = dividends that went ex in the last 12 months / the close. Dividends paid
# before a split or bonus issue are restated per today's share. Blank for trusts (REITs and
# InvITs), which pay interest and capital too.
# The previous close is restated on the day of a split or bonus issue, or a 2:1 bonus would read as
# a 67% fall. It is blank on days with nothing fair to compare with: a company's first day of
# trading, and the ex-date of a demerger or rights issue.
# Splits and bonus issues are written too, from five years back to two weeks ahead, because Yahoo leaves
# some of its older prices on the old scale and shows a fall that never happened (repairSplits in lib.js).
# Each run reads the last year; older ones are carried over from the file being replaced. To read
# all five years again, after losing the file: tools\update-stock-data.ps1 -SplitYears 5
# Demergers of the last year are written as well: [first day without the business, NSE's opening price
# that day, its close before]. NSE finds that opening price in a special session, so the two say how
# much of the old price went to the other company (adjustDemergers in lib.js). Older ones are carried over.
# Nothing is written unless everything loads and looks right, so a failed run keeps the old file.
# The exception is the 52-week range: without it the rest is still written, and the range is blank.
param([int]$SplitYears = 1)
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\stocks.json'
. (Join-Path $PSScriptRoot 'nse.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$arch = 'https://nsearchives.nseindia.com'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('nse-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
function ConvertTo-Num($s) { $v = 0.0; if ([double]::TryParse(([string]$s).Trim(), 'Float', $inv, [ref]$v)) { $v } }

function Add-Entry($table, $sym, $ex, $v) {
  if (-not $table.ContainsKey($sym)) { $table[$sym] = New-Object Collections.ArrayList }
  [void]$table[$sym].Add(@{ ex = $ex; v = $v })
}

# How many shares one becomes: 5 for a split from Rs 10 to Rs 2, 3 for a 2:1 bonus, 1 if neither.
function Get-SplitRatio($t) {
  $f = 1.0
  if ($t -match '(?i)split' -and $t -match '(?i)from\s+R[se]\.?\s*([\d.]+).*?to\s+R[se]\.?\s*([\d.]+)') { $f *= [double]::Parse($Matches[1], $inv) / [double]::Parse($Matches[2], $inv) }
  if ($t -match '(?i)\bbonus\s+(\d+)\s*:\s*(\d+)') { $f *= ([double]$Matches[1] + [double]$Matches[2]) / [double]$Matches[2] }
  $f
}

try {
  # ---------- the latest day that has every file ----------
  $day = $null
  for ($i = 0; $i -lt 12 -and -not $day; $i++) {
    $d = [DateTime]::UtcNow.AddHours(5.5).Date.AddDays(-$i)
    if ($d.DayOfWeek -in 'Saturday', 'Sunday') { continue }
    $dmy = $d.ToString('ddMMyy'); $dmY4 = $d.ToString('ddMMyyyy')
    try {
      Get-Nse "$arch/archives/equities/bhavcopy/pr/PR$dmy.zip" -outFile "$tmp\pr.zip" -timeout 30
      Get-Nse "$arch/content/equities/peDetail/PE_$dmy.csv" -outFile "$tmp\pe.csv" -timeout 30
      Get-Nse "$arch/content/indices/ind_close_all_$dmY4.csv" -outFile "$tmp\idx.csv" -timeout 30
      $day = $d
    } catch { if ("$_" -notmatch '\(404\)') { throw } }
  }
  if (-not $day) { throw 'No NSE daily files in the last 12 days.' }
  $date = $day.ToString('yyyy-MM-dd'); $dmY4 = $day.ToString('ddMMyyyy')
  # only the two files needed, by exact name
  $zip = [IO.Compression.ZipFile]::OpenRead("$tmp\pr.zip")
  try {
    foreach ($n in "pd$dmY4.csv", "mcap$dmY4.csv") {
      $e = $zip.Entries | Where-Object { $_.FullName -eq $n }
      if (-not $e) { throw "$n is missing from the NSE zip." }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($e, "$tmp\$n")
    }
  } finally { $zip.Dispose() }

  # ---------- dividends, splits and bonus issues ----------
  $from = $day.AddYears(-1).AddDays(1)
  $acts = Get-NseJson ('corporates-corporateActions?index=equities&from_date={0}&to_date={1}' -f $from.ToString('dd-MM-yyyy'), $day.AddDays(14).ToString('dd-MM-yyyy')) 40
  if ($acts.Count -lt 500) { throw "NSE returned only $($acts.Count) corporate actions for a year." }
  $divs = @{}; $factors = @{}; $unread = @{}; $noPrev = @{}; $splits = @{}; $parted = @{}
  foreach ($a in $acts) {
    if ($a.series -notin 'EQ', 'BE', 'BZ' -or -not $a.exDate -or $a.exDate -eq '-') { continue }
    $s = $a.symbol; $ex = [datetime]::ParseExact($a.exDate, 'dd-MMM-yyyy', $inv); $t = [string]$a.subject
    if ($ex -lt $from) { continue }
    $f = Get-SplitRatio $t
    if ($f -ne 1) { Add-Entry $splits $s $ex $f }
    if ($ex -gt $day) { continue }
    if ($f -ne 1) { Add-Entry $factors $s $ex $f }
    if ($t -match '(?i)de.?merger|spin.?off') { $parted["$s|$($ex.ToString('yyyy-MM-dd'))"] = $f }
    if ($ex -eq $day -and $t -match '(?i)de.?merger|spin.?off|scheme of|rights|consolidation|reduction') { $noPrev[$s] = $t }
    if ($t -match '(?i)dividend') {
      # every "Rs 5.50" in the notice: one row can hold a final and a special dividend
      $m = [regex]::Matches(($t -replace '(?i)\bbonus.*$', '' -replace '(?i)face value split.*$', ''), '(?i)R[se]\.?\s*(\d+(?:\.\d+)?|\.\d+)(\s+\d+)?')
      $sum = 0.0; $ok = $m.Count -gt 0
      foreach ($x in $m) { if ($x.Groups[2].Success) { $ok = $false } else { $sum += [double]::Parse($x.Groups[1].Value, $inv) } }
      if ($ok) { Add-Entry $divs $s $ex $sum } else { $unread[$s] = $t }
    }
  }

  $old = $null; if (Test-Path -LiteralPath $out) { $old = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($out)) }
  # splits and bonus issues older than a year: from the file being replaced, or from NSE if asked
  if ($SplitYears -gt 1) {
    for ($n = 1; $n -lt $SplitYears; $n++) {
      $older = Get-NseJson ('corporates-corporateActions?index=equities&from_date={0}&to_date={1}' -f $from.AddYears(-$n).ToString('dd-MM-yyyy'), $from.AddYears(1 - $n).AddDays(-1).ToString('dd-MM-yyyy')) 40
      if ($older.Count -lt 500) { throw "NSE returned only $($older.Count) corporate actions for the year from $($from.AddYears(-$n).ToString('dd-MM-yyyy'))." }
      foreach ($a in $older) {
        if ($a.series -notin 'EQ', 'BE', 'BZ' -or -not $a.exDate -or $a.exDate -eq '-') { continue }
        $f = Get-SplitRatio ([string]$a.subject)
        if ($f -ne 1) { Add-Entry $splits $a.symbol ([datetime]::ParseExact($a.exDate, 'dd-MMM-yyyy', $inv)) $f }
      }
    }
  } elseif ($old) {
    $had = $old.splits
    if ($had) { foreach ($p in $had.PSObject.Properties) { foreach ($x in $p.Value) {
      $ex = [datetime]::ParseExact($x[0], 'yyyy-MM-dd', $inv)
      if ($ex -lt $from -and $ex -ge $day.AddYears(-6)) { Add-Entry $splits $p.Name $ex ([double]$x[1]) }
    } } }
  }

  # ---------- demergers ----------
  # Only days not in the file yet are looked up, so a missed night is caught up later. A failed
  # lookup is tried again on the next run.
  $demergers = @{}
  if ($old -and $old.demergers) { foreach ($p in $old.demergers.PSObject.Properties) { foreach ($x in $p.Value) { $demergers["$($p.Name)|$($x[0])"] = @($x[0], [double]$x[1], [double]$x[2]) } } }
  foreach ($k in @($parted.Keys | Where-Object { -not $demergers.ContainsKey($_) } | Sort-Object)) {
    $s, $ex = $k -split '\|'
    try {
      $csv = (Get-Nse "$arch/products/content/sec_bhavdata_full_$([datetime]::ParseExact($ex, 'yyyy-MM-dd', $inv).ToString('ddMMyyyy')).csv" -timeout 30) -replace ', +', ','
      $r = $csv | ConvertFrom-Csv | Where-Object { $_.SYMBOL -eq $s -and $_.SERIES -in 'EQ', 'BE', 'BZ' } | Select-Object -First 1
      $o = ConvertTo-Num $r.OPEN_PRICE; $c = ConvertTo-Num $r.PREV_CLOSE
      if (-not ($o -gt 0 -and $c -gt 0)) { throw 'no opening price or previous close' }
      $demergers[$k] = @($ex, $o, [math]::Round($c / $parted[$k], 2))
      Write-Host "  new demerger: $s on $ex, from Rs $c to an opening price of Rs $o"
    } catch { Write-Host "  demerger of $s on $ex not read this time: $_" }
  }

  # ---------- names ----------
  $names = @{}; $dated = 0
  foreach ($r in ((Get-Nse "$arch/content/equities/EQUITY_L.csv" -timeout 30) | ConvertFrom-Csv)) {
    $n = (([string]$r.'NAME OF COMPANY') -replace '\s+', ' ' -replace '(?i)[\s,.]+(Limited|Ltd)\.?\s*$', '').Trim()
    # some are all in capitals: long words are eased, short ones may be initials
    if ($n -ceq $n.ToUpper()) { $n = [regex]::Replace($n, '[A-Z]{5,}', { param($m) $m.Value.Substring(0, 1) + $m.Value.Substring(1).ToLower() }) }
    if ($r.SYMBOL -and $n) { $names[$r.SYMBOL.Trim()] = $n }
    # on the first day NSE gives the issue price as the previous close
    $listed = ([string]($r.PSObject.Properties | Where-Object { $_.Name.Trim() -eq 'DATE OF LISTING' }).Value).Trim()
    if ($listed) { $dated++ }
    if ($listed -eq $day.ToString('dd-MMM-yyyy', $inv)) { $noPrev[$r.SYMBOL.Trim()] = 'first day of trading' }
  }
  if ($names.Count -lt 1500 -or $dated -lt 1500) { throw "NSE's company list has only $($names.Count) names and $dated listing dates." }

  # ---------- industries ----------
  $ind = @{}
  foreach ($r in ((Get-Nse "$arch/content/indices/ind_niftytotalmarket_list.csv" -timeout 30) | ConvertFrom-Csv)) { if ($r.Symbol -and $r.Industry) { $ind[$r.Symbol.Trim()] = $r.Industry.Trim() } }
  if ($ind.Count -lt 600) { throw "NSE's industry list has only $($ind.Count) companies." }

  # ---------- 52-week range ----------
  $range = @{}
  try {
    # the file opens with two lines of text
    $csv = (Get-Nse "$arch/content/CM_52_wk_High_low_$dmY4.csv" -timeout 30) -replace '(?s)^.*?(?="SYMBOL")', ''
    foreach ($r in ($csv | ConvertFrom-Csv)) {
      $hi = ConvertTo-Num $r.Adjusted_52_Week_High; $lo = ConvertTo-Num $r.Adjusted_52_Week_Low
      if ($r.SERIES -in 'EQ', 'BE', 'BZ' -and $lo -gt 0 -and $hi -ge $lo) { $range[$r.SYMBOL.Trim()] = @($hi, $lo, [datetime]::ParseExact($r.'52_Week_High_Date'.Trim(), 'dd-MMM-yyyy', $inv), [datetime]::ParseExact($r.'52_Week_Low_DT'.Trim(), 'dd-MMM-yyyy', $inv)) }
    }
    if ($range.Count -lt 1500) { throw "NSE's 52-week file has only $($range.Count) companies." }
  } catch { $range = @{}; Write-Host "No 52-week ranges this time: $_" }
  $idxRange = @{}
  try { foreach ($r in (Get-NseJson 'allIndices' 20).data) { $idxRange[$r.index] = $r } } catch { Write-Host "No 52-week ranges for the indices this time: $_" }

  # ---------- prices, market cap, P/E ----------
  $pe = @{}; foreach ($r in (Import-Csv "$tmp\pe.csv")) { $pe[$r.SYMBOL.Trim()] = ConvertTo-Num $r.'SYMBOL P/E' }
  $px = @{}; foreach ($r in (Import-Csv "$tmp\pd$dmY4.csv")) { if ($r.SERIES.Trim() -in 'EQ', 'BE', 'BZ') { $px[$r.SYMBOL.Trim()] = $r } }
  $cap = Import-Csv "$tmp\mcap$dmY4.csv" -Header date, sym, series, name, cat, last, face, issue, close, mcap | Select-Object -Skip 1
  $stocks = @{}; $missed = ''
  foreach ($r in $cap) {
    $s = $r.sym.Trim(); $p = $px[$s]
    # ETFs are in this file with units instead of shares; they have no P/E row and are left out
    if ($r.series.Trim() -notin 'EQ', 'BE', 'BZ' -or -not $p -or $s -notmatch '^[A-Z0-9&\-_]{1,20}$' -or $r.name -match '(?i)\bETF\b') { continue }
    $close = ConvertTo-Num $p.CLOSE_PRICE; $m = ConvertTo-Num $r.mcap
    if (-not ($close -gt 0) -or -not ($m -gt 0)) { continue }
    $dps = 0.0
    foreach ($v in $divs[$s]) {
      $k = 1.0; foreach ($f in $factors[$s]) { if ($f.ex -gt $v.ex) { $k *= $f.v } }
      $dps += $v.v / $k
    }
    $cr = $m / 1e7; $prev = ConvertTo-Num $p.PREV_CL_PR
    foreach ($f in $factors[$s]) { if ($f.ex -eq $day) { $prev = [math]::Round($prev / $f.v, 2) } }
    $stocks[$s] = @($close, $(if ($noPrev.ContainsKey($s) -or -not ($prev -gt 0)) { $null } else { $prev }), [math]::Round($cr, $(if ($cr -lt 100) { 2 } else { 0 })), $(if ($pe[$s] -gt 0 -and $prev -gt 0) { [math]::Round($pe[$s] * $close / $prev, 2) } else { $null }),
      $(if ($unread.ContainsKey($s)) { $null } else { [math]::Round($dps / $close * 100, 2) }), $(if ($names[$s]) { $names[$s] } else { $r.name.Trim() }))
    $y = $range[$s]
    if ($ind[$s] -or $y) { $stocks[$s] += $ind[$s] }
    # NSE sometimes misses a split here: a high from before it that equals the price as traded then
    if ($y) { foreach ($f in $factors[$s]) {
      if ($y[2] -lt $f.ex -and [math]::Abs($y[0] / (ConvertTo-Num $p.HI_52_WK) - 1) -lt 0.005) { $y[0] = [math]::Round($y[0] / $f.v, 2); $missed += "$s " }
      if ($y[3] -lt $f.ex -and [math]::Abs($y[1] / (ConvertTo-Num $p.LO_52_WK) - 1) -lt 0.005) { $y[1] = [math]::Round($y[1] / $f.v, 2) }
    } }
    # and after shares are merged it can multiply twice: a high that is a whole number of times the traded one
    if ($y) { $k = $y[0] / (ConvertTo-Num $p.HI_52_WK); if ($k -gt 1.9 -and [math]::Abs($k / [math]::Round($k) - 1) -lt 0.001) { $y = $null; $missed += "$s (left blank) " } }
    if ($y) { $stocks[$s] += [math]::Max($y[0], [math]::Max($close, (ConvertTo-Num $p.HIGH_PRICE))), [math]::Min($y[1], [math]::Min($close, $(if ((ConvertTo-Num $p.LOW_PRICE) -gt 0) { ConvertTo-Num $p.LOW_PRICE } else { $close }))) }
  }
  if ($stocks.Count -lt 1500) { throw "Only $($stocks.Count) companies read." }

  # ---------- NIFTY 50 and index figures ----------
  $n50 = @(foreach ($r in ((Get-Nse "$arch/content/indices/ind_nifty50list.csv") | ConvertFrom-Csv)) {
    if ($r.Symbol) { , @($r.Symbol.Trim(), ($r.'Company Name' -replace '(?i)\s+(Limited|Ltd\.?)$', '').Trim(), $r.Industry.Trim()) }
  })
  $missing = @($n50 | Where-Object { -not $stocks[$_[0]] } | ForEach-Object { $_[0] })
  if ($n50.Count -lt 45 -or $missing.Count -gt 2) { throw "NIFTY 50: $($n50.Count) members, no figures for: $($missing -join ', ')" }
  $idx = @{}; $want = @{
    'Nifty 50' = '^NSEI'; 'Nifty Bank' = '^NSEBANK'; 'Nifty IT' = '^CNXIT'
    # for the heatmap; a run goes on without these
    'Nifty Auto' = '^CNXAUTO'; 'Nifty FMCG' = '^CNXFMCG'; 'Nifty Pharma' = '^CNXPHARMA'; 'Nifty Metal' = '^CNXMETAL'; 'Nifty Realty' = '^CNXREALTY'
    'Nifty Energy' = '^CNXENERGY'; 'Nifty Midcap 50' = '^NSEMDCP50'; 'Nifty Smallcap 100' = '^CNXSC'
  }
  foreach ($r in (Import-Csv "$tmp\idx.csv")) { $w = $want[$r.'Index Name'.Trim()]; if ($w) {
    $c = ConvertTo-Num $r.'Closing Index Value'
    $idx[$w] = @((ConvertTo-Num $r.'P/E'), (ConvertTo-Num $r.'Div Yield'), $c, [math]::Round($c - (ConvertTo-Num $r.'Points Change'), 2))
    # this one is a live figure, so it is used only if it belongs to the same close
    $y = $idxRange[$r.'Index Name'.Trim().ToUpper()]
    if ($y -and [math]::Abs([double]$y.last - $c) -lt 0.01 -and $y.yearLow -gt 0) { $idx[$w] += [double]$y.yearHigh, [double]$y.yearLow }
    elseif ($old -and $old.date -eq $date -and @($old.index.$w).Count -gt 5) { $idx[$w] += @($old.index.$w)[4, 5] } # run again after the market has moved on
  } }
  if (@('^NSEI', '^NSEBANK', '^CNXIT' | Where-Object { -not ($idx[$_] -and $idx[$_][0] -gt 0) }).Count -or @($idx.Values | Where-Object { -not ($_[2] -gt 0) }).Count) { throw 'Index closes or P/E figures are missing.' }

  # SENSEX is BSE's. If its file isn't there the last one is kept, with its own date.
  try {
    Get-Nse "https://www.bseindia.com/bsedata/Index_Bhavcopy/INDEXSummary_$dmY4.csv" -outFile "$tmp\bse.csv" -timeout 20
    $r = Import-Csv "$tmp\bse.csv" | Where-Object { $_.IndexID -eq 'SENSEX' } | Select-Object -First 1
    $c = ConvertTo-Num $r.ClosePrice; $p = ConvertTo-Num $r.PreviousClose
    if (-not ($c -gt 0 -and $p -gt 0)) { throw 'no SENSEX row' }
    $idx['^BSESN'] = @($null, $null, $c, $p, (ConvertTo-Num $r.'52weeksHigh'), (ConvertTo-Num $r.'52weeksLow'), $date)
  } catch { Write-Host "  no SENSEX close this time: $_"; if ($old -and $old.index.'^BSESN') { $idx['^BSESN'] = @($old.index.'^BSESN') } }

  # ---------- write (one company per line, so changes are easy to read in git) ----------
  $json = "{`n" + (@(
    ('"updated":"' + (Get-Date).ToString('yyyy-MM-dd') + '"')
    ('"date":"' + $date + '"')
    '"source":"NSE daily reports, index list and corporate actions (nseindia.com); SENSEX from BSE (bseindia.com)"'
    '"note":"stocks: [close, previous close, market cap Rs crore, P/E, dividend yield %, company, industry if NSE gives one, 52-week high, 52-week low]; null = none. The previous close is restated for a split or bonus. nifty50: [symbol, company, industry]. index: [P/E, dividend yield %, close, previous close, 52-week high, 52-week low], and for SENSEX (from BSE) its date. splits: [first day at the new price, shares one became], bonus issues included. demergers: [first day without the business, opening price, close before]."'
    ('"index":{' + (($idx.Keys | Sort-Object | ForEach-Object { (ConvertTo-JsonValue $_) + ':' + (ConvertTo-JsonRow $idx[$_]) }) -join ',') + '}')
    ('"nifty50":[' + "`n" + (($n50 | ForEach-Object { ConvertTo-JsonRow $_ }) -join ",`n") + "`n]")
    ('"splits":{' + "`n" + (($splits.Keys | Where-Object { $stocks[$_] } | Sort-Object | ForEach-Object {
      # a split and a bonus on one day are one step
      $rows = $splits[$_] | Group-Object { $_.ex.ToString('yyyy-MM-dd') } | Sort-Object Name | ForEach-Object { $k = 1.0; foreach ($x in $_.Group) { $k *= $x.v }; ConvertTo-JsonRow @($_.Name, [math]::Round($k, 6)) }
      (ConvertTo-JsonValue $_) + ':[' + (@($rows) -join ',') + ']'
    }) -join ",`n") + "`n}")
    ('"demergers":{' + "`n" + (($demergers.Keys | ForEach-Object { ($_ -split '\|')[0] } | Sort-Object -Unique | ForEach-Object {
      $s = $_
      (ConvertTo-JsonValue $s) + ':[' + ((@($demergers.Keys | Where-Object { $_.StartsWith("$s|") } | Sort-Object) | ForEach-Object { ConvertTo-JsonRow $demergers[$_] }) -join ',') + ']'
    }) -join ",`n") + "`n}")
    ('"stocks":{' + "`n" + (($stocks.Keys | Sort-Object | ForEach-Object { (ConvertTo-JsonValue $_) + ':' + (ConvertTo-JsonRow $stocks[$_]) }) -join ",`n") + "`n}")
  ) -join ",`n") + "`n}`n"
  [IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
  Write-Host ("Wrote {0}: {1} companies at the {2} close, {3} NIFTY 50 members, {4} with an unreadable dividend notice" -f $out, $stocks.Count, $date, $n50.Count, $unread.Count)
  Write-Host "  splits and bonus issues of $($splits.Count) companies; 52-week high restated for: $missed"
  foreach ($k in $unread.Keys) { Write-Host "  no yield for ${k}: $($unread[$k])" }
  foreach ($k in $noPrev.Keys) { Write-Host "  no day change for ${k}: $($noPrev[$k])" }
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force }
