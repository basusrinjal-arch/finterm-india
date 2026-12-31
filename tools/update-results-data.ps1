# Rebuilds data/results.json: sales, profit, shareholders' money and debt of each company's last full
# year, its sales and profit three years before, and its number of shares then and now, for the Analyse tab.
#   powershell -ExecutionPolicy Bypass -File tools\update-results-data.ps1        filings of the last two weeks
#   powershell -ExecutionPolicy Bypass -File tools\update-results-data.ps1 -All   every company whose newest filing isn't here yet
# (about 10 minutes from nothing; delete data/results.json first to read everything again)
# Sources (NSE, no login): the results each company files with NSE as XBRL, a form with fixed names.
#   nseindia.com/api/integrated-filing-results      filings since 2025, with the address of each form
#   nseindia.com/api/corporates-financial-results   the same for earlier years
# Group (consolidated) figures are used where a company files them. A form is left out if its profit
# doesn't agree with its own earnings per share: some are filed in the wrong unit.
# Nothing is written unless the lists load, so a failed run keeps the old file.
param([switch]$All)
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\results.json'
. (Join-Path $PSScriptRoot 'nse.ps1')
Add-Type -AssemblyName System.Net.Http
$http = New-Object Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(40)
[void]$http.DefaultRequestHeaders.TryAddWithoutValidation('User-Agent', $ua)
$find = New-Object Text.RegularExpressions.Regex '<[\w-]+:(\w+)\s[^>]*?contextRef="(FourD|OneI)"[^>]*>\s*(-?\d[\d.]*)\s*</', 'Compiled'

# Filings [symbol, basis C or S, filing number, address, year end] -> the figures of each, six at a time.
function Read-Forms($list, [switch]$old) {
  $got = @{}
  for ($i = 0; $i -lt $list.Count; $i += 6) {
    $part = @($list[$i..([math]::Min($i + 5, $list.Count - 1))])
    $jobs = @($part | ForEach-Object { $http.GetStringAsync(($_.url -replace 'nseindia\.in/', 'nseindia.com/')) })
    try { [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]$jobs) } catch { }
    for ($j = 0; $j -lt $part.Count; $j++) {
      $t = $null
      if ($jobs[$j].Status -eq 'RanToCompletion') { $t = $jobs[$j].Result } else { try { $t = Get-Nse ($part[$j].url -replace 'nseindia\.in/', 'nseindia.com/') -timeout 30 } catch { Write-Host "  $($part[$j].sym): $_" } }
      if ($t) { $f = Read-Form $t $part[$j] -old:$old; if ($f) { $got["$($part[$j].sym)|$($part[$j].seq)"] = $f } }
    }
    if ($i % 300 -eq 0 -and $list.Count -gt 300) { Write-Host "  $i of $($list.Count)" }
  }
  $got
}

function Read-Form($t, $x, [switch]$old) {
  # FourD is the year to date: a full year only in a year-end filing. Older forms carry a wrong start date
  # there, but were listed as annual ones.
  if (-not $old) {
    $c = [regex]::Match($t, '(?s)<[\w-]*:?context id="FourD".*?startDate>([\d-]+)<.*?endDate>([\d-]+)<')
    if (-not $c.Success -or ([datetime]$c.Groups[2].Value - [datetime]$c.Groups[1].Value).TotalDays -lt 350) { return }
  }
  $y = @{}; $e = @{}
  foreach ($m in $find.Matches($t)) {
    $h = if ($m.Groups[2].Value -eq 'FourD') { $y } else { $e }
    if (-not $h.ContainsKey($m.Groups[1].Value)) { $h[$m.Groups[1].Value] = [double]::Parse($m.Groups[3].Value, $inv) }
  }
  function First-Of($h, $names) { foreach ($n in $names) { if ($h.ContainsKey($n) -and $h[$n] -ne 0) { return $h[$n] } } }
  $kind = if ($x.url -match '_NBFC_') { 'lender' } elseif ($x.url -match 'BANKING') { 'bank' } elseif ($x.url -match '_(LI|GI)_') { 'insurer' } else { 'company' }
  $names = $(if ($x.basis -eq 'C') { 'ProfitOrLossAttributableToOwnersOfParent', 'ProfitLossAfterTaxesMinorityInterestAndShareOfProfitLossOfAssociates', 'ProfitLossForPeriod', 'ProfitLossForThePeriod', 'ProfitLossAfterTaxAndExtraordinaryItems', 'ProfitLossAfterTax' }
    else { 'ProfitLossForPeriod', 'ProfitLossForThePeriod', 'ProfitLossAfterTaxAndExtraordinaryItems', 'ProfitLossAfterTax' })
  $profit = First-Of $y $names
  if ($null -eq $profit) { return }
  $eps = First-Of $y @('BasicEarningsLossPerShareFromContinuingAndDiscontinuedOperations', 'BasicEarningsPerShareAfterExtraordinaryItems', 'BasicEarningsLossPerShareFromContinuingOperations', 'BasicAndDilutedEPSAfterExtraordinaryItemsNetOfTaxExpenseForThePeriodNotToBeAnnualized')
  $paid = First-Of $y @('PaidUpValueOfEquityShareCapital'); $face = First-Of $y @('FaceValueOfEquityShareCapital')
  if ($eps -and $paid -gt 0 -and $face -gt 0) {
    # a few groups put the wrong number under "owners": then the first profit that agrees is the one
    $k = $profit / ($paid / $face) / $eps
    if ($k -lt 0.6 -or $k -gt 1.7) {
      foreach ($n in $names) { if ($y[$n]) { $j = $y[$n] / ($paid / $face) / $eps; if ($j -gt 0.8 -and $j -lt 1.25) { $profit = $y[$n]; $k = $j; break } } }
    }
    if ($k -lt 0.3 -or $k -gt 3) { $script:odd += "$($x.sym)$(if ($old) { ' (before)' }), "; return }
  }
  # the shares it had at the year end, so profit can be compared share for share
  $shares = if ($paid -gt 0 -and $face -gt 0) { $paid / $face }
  $sales = First-Of $y $(if ($kind -in 'bank', 'insurer') { , 'Income' } else { 'RevenueFromOperations', 'Income' })
  $own = First-Of $e @('EquityAttributableToOwnersOfParent', 'Equity')
  if ($null -eq $own) { $cap = First-Of $e @('EquityShareCapital', 'ShareCapital', 'Capital'); $res = First-Of $e @('OtherEquity', 'ReservesAndSurplus'); if ($cap) { $own = $cap + $res } }
  $debt = $null; $margin = $null
  if ($kind -eq 'company') {
    if ($e.ContainsKey('BorrowingsNoncurrent') -or $e.ContainsKey('BorrowingsCurrent')) { $debt = $e['BorrowingsNoncurrent'] + $e['BorrowingsCurrent'] }
    elseif ($e.ContainsKey('LongTermBorrowings') -or $e.ContainsKey('ShortTermBorrowings')) { $debt = $e['LongTermBorrowings'] + $e['ShortTermBorrowings'] }
    $pbt = First-Of $y @('ProfitBeforeExceptionalItemsAndTax', 'ProfitBeforeTax')
    # what is left of sales before interest, depreciation, tax and other income
    if ($sales -gt 0 -and $null -ne $pbt) { $margin = ($pbt + $y['FinanceCosts'] + $y['DepreciationDepletionAndAmortisationExpense'] + $y['DepreciationAndAmortisationExpense'] - $y['OtherIncome']) / $sales * 100 }
    if ([math]::Abs($margin) -gt 200) { $margin = $null }
  }
  @{ kind = $kind; sales = $sales; profit = $profit; own = $own; debt = $debt; margin = $margin; shares = $shares }
}
function Get-Filings($q) {
  # in one page: NSE's order changes between pages, so some companies would be on none of them
  $r = Get-NseJson "integrated-filing-results?index=equities&$q&type=Integrated%20Filing-%20Financials&page=1&size=20000" 90
  # (its totalCount is for every period when a quarter has no year end in it, so it proves nothing)
  @($r.data) | Where-Object { $_.symbol -and $_.xbrl -match '\.xml$' -and $_.qe_Date } | ForEach-Object {
    @{ sym = $_.symbol.Trim(); basis = $(if ($_.consolidated -eq 'Consolidated') { 'C' } else { 'S' }); seq = [long]$_.seq_Id; url = $_.xbrl; end = [datetime]::ParseExact($_.qe_Date, 'dd-MMM-yyyy', $inv).ToString('yyyy-MM-dd') }
  }
}
# The best filings of each company first: group figures, then the newest.
function Get-Best($rows) { $h = @{}; foreach ($g in ($rows | Group-Object { $_.sym })) { $h[$g.Name] = @($g.Group | Sort-Object @{ e = { $_.basis } }, @{ e = { $_.seq }; Descending = $true }) }; $h }
function Get-Shares($v) { if ($null -ne $v) { [math]::Round($v / 1e7, 4) } }
function Get-Cr($v) { if ($null -ne $v) { $c = $v / 1e7; [math]::Round($c, $(if ([math]::Abs($c) -lt 100) { 2 } else { 0 })) } }

$script:odd = ''
$had = @{}; $short = @{}
if (Test-Path -LiteralPath $out) { foreach ($p in (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($out))).results.PSObject.Properties) {
  $r = @($p.Value)
  if ($r.Count -lt 13) { $short[$p.Name] = 1; $r += @($null) * (13 - $r.Count) }   # from before share counts were kept
  $had[$p.Name] = $r
} }
$today = [DateTime]::UtcNow.AddHours(5.5).Date
$new = @{}
# not read again: filings already here, share counts included
function Select-New($best) { foreach ($s in @($best.Keys)) { $o = $had[$s]; if ($o -and -not $short[$s] -and ($best[$s] | Where-Object { $_.seq -eq [long]$o[10] -and $_.basis -eq $best[$s][0].basis })) { $best.Remove($s) } }; $best }

function Add-Year($best) {
  # up to three tries each: a corrected filing sometimes has the profit but no balance sheet
  for ($n = 0; $n -lt 3; $n++) {
    $list = @($best.Keys | Where-Object { $best[$_].Count -gt $n -and -not ($new[$_] -and $null -ne $new[$_].f.own) } | Sort-Object | ForEach-Object { $best[$_][$n] })
    if (-not $list.Count) { break }
    Write-Host "Reading $($list.Count) filings"
    $got = Read-Forms $list
    foreach ($x in $list) { $f = $got["$($x.sym)|$($x.seq)"]; if ($f -and (-not $new[$x.sym] -or $null -ne $f.own)) { $new[$x.sym] = @{ x = $x; f = $f } } }
  }
}
if ($All) {
  # the last March, then the other year ends for companies that have none there
  $mar = Get-Date -Year $today.Year -Month 3 -Day 31; if ($today -lt $mar.AddDays(75)) { $mar = $mar.AddYears(-1) }
  $rows = @(Get-Filings "period_ended=$($mar.ToString('dd-MMM-yyyy', $inv))")
  if ($rows.Count -lt 3000) { throw "NSE lists only $($rows.Count) filings for $($mar.ToString('MMM yyyy'))." }
  Add-Year (Select-New (Get-Best $rows))
  foreach ($end in $mar.AddMonths(6), $mar.AddMonths(3), $mar.AddMonths(-3), $mar.AddMonths(-6)) {
    $end = $end.AddDays(1 - $end.Day).AddMonths(1).AddDays(-1); if ($end -gt $today) { continue }
    Add-Year (Get-Best @(Get-Filings "period_ended=$($end.ToString('dd-MMM-yyyy', $inv))" | Where-Object { -not $new[$_.sym] -and -not $had[$_.sym] }))
  }
} else {
  if (-not $had.Count) { throw 'data/results.json is missing. Run this once with -All.' }
  $rows = @(Get-Filings ('from_date={0}&to_date={1}' -f $today.AddDays(-14).ToString('dd-MM-yyyy'), $today.ToString('dd-MM-yyyy')) | Where-Object {
    $o = $had[$_.sym]; $m = $_.end.Substring(5, 2)
    # year ends only, and nothing older than, or already taken for, what is held
    if ($o) { $m -eq $o[0].Substring(5, 2) -and $_.end -ge $o[0] -and -not ($_.end -eq $o[0] -and ([long]$o[10] -ge $_.seq -or ($o[1] -eq 'C' -and $_.basis -eq 'S'))) } else { $m -eq '03' }
  })
  # an old year filed late isn't news
  $rows = @($rows | Where-Object { [datetime]$_.end -gt $today.AddMonths(-15) } | Group-Object { $_.sym } | ForEach-Object { $e = ($_.Group | ForEach-Object { $_.end } | Sort-Object)[-1]; $_.Group | Where-Object { $_.end -eq $e } })
  if ($rows.Count) { Add-Year (Get-Best $rows) }
}

# ---------- three years before ----------
$before = @{}
$need = @($new.Values | ForEach-Object { $_.x })
if ($All) { $need += @($had.Keys | Where-Object { -not $new[$_] -and $null -eq $had[$_][8] } | ForEach-Object { @{ sym = $_; basis = $had[$_][1]; end = $had[$_][0] } }) }
foreach ($g in ($need | Group-Object { $_.end })) {
  $end = ([datetime]$g.Name).AddDays(1).AddYears(-3).AddDays(-1); $want = @{}; foreach ($n in $g.Group) { $want["$($n.sym)|$($n.basis)"] = 1 }
  $old = @()
  try {
    foreach ($q in 0, 3) {   # most file within three months, some later
      $old += @(Get-NseJson ('corporates-financial-results?index=equities&period=Annual&from_date={0}&to_date={1}' -f $end.AddMonths($q).AddDays(1).ToString('dd-MM-yyyy'), $end.AddMonths($q + 3).ToString('dd-MM-yyyy')) 60 |
        ForEach-Object { $_ } | Where-Object { $_.cumulative -eq 'Cumulative' -and $_.xbrl -match '\.xml$' -and $_.toDate -eq $end.ToString('dd-MMM-yyyy', $inv) } |
        ForEach-Object { @{ sym = $_.symbol.Trim(); basis = $(if ($_.consolidated -eq 'Consolidated') { 'C' } else { 'S' }); seq = [long]$_.seqNumber; url = $_.xbrl; end = $end.ToString('yyyy-MM-dd') } })
    }
    if ($end.Year -ge 2025) { $old += @(Get-Filings "period_ended=$($end.ToString('dd-MMM-yyyy', $inv))") }
  } catch { Write-Host "  no figures for $($end.ToString('MMM yyyy')) this time: $_" }
  $list = @($old | Where-Object { $want["$($_.sym)|$($_.basis)"] } | Group-Object { $_.sym } | ForEach-Object { $_.Group | Sort-Object { $_.seq } -Descending | Select-Object -First 1 })
  if ($list.Count) { Write-Host "Reading $($list.Count) filings for $($end.ToString('MMM yyyy'))"; $r = Read-Forms $list -old; foreach ($x in $list) { $f = $r["$($x.sym)|$($x.seq)"]; if ($f) { $before[$x.sym] = $f } } }
}

if (-not $new.Count -and -not $before.Count) { Write-Host 'No new annual results.'; return }
$rows = $had
foreach ($s in $before.Keys) { if (-not $new[$s]) { $rows[$s][8] = Get-Cr $before[$s].sales; $rows[$s][9] = Get-Cr $before[$s].profit; $rows[$s][12] = Get-Shares $before[$s].shares } }
foreach ($s in $new.Keys) {
  $x = $new[$s].x; $f = $new[$s].f; $b = $before[$s]
  $rows[$s] = @($x.end, $x.basis, $f.kind, (Get-Cr $f.sales), (Get-Cr $f.profit), (Get-Cr $f.own), (Get-Cr $f.debt), $(if ($null -ne $f.margin) { [math]::Round($f.margin, 1) }), (Get-Cr $b.sales), (Get-Cr $b.profit), $x.seq, (Get-Shares $f.shares), (Get-Shares $b.shares))
}
if ($rows.Count -lt 1500) { throw "Only $($rows.Count) companies read." }
$json = "{`n" + '"updated":"' + $today.ToString('yyyy-MM-dd') + '",' + "`n" +
  '"source":"Annual results filed with NSE (nseindia.com)",' + "`n" +
  '"note":"[year end, C group or S company alone, kind, sales, profit for shareholders, shareholders'' money, borrowings (companies only), operating margin %, sales and profit three years before, NSE filing number, crore shares at the year end, and three years before as they were then (before later splits and bonuses)]; Rs crore, null = none.",' + "`n" +
  '"results":{' + "`n" + (($rows.Keys | Sort-Object | ForEach-Object { (ConvertTo-JsonValue $_) + ':' + (ConvertTo-JsonRow $rows[$_]) }) -join ",`n") + "`n}`n}`n"
[IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
Write-Host "Wrote ${out}: $($rows.Count) companies, $($new.Count) new"
Write-Host "  left out, profit and earnings per share don't agree: $odd"
