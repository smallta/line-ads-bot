# validate-meta-token.ps1
# 驗 line-ads-bot 新發的 Meta Access Token 能不能用。
# 用法：
#   1. 去 Business Manager → 商業帳戶設定 → 使用者 → 系統使用者 → 產生 Token
#      勾 ads_read + ads_management + 綁的廣告帳號（例：act_4000297516716904）
#   2. 複製 Token，跑：
#      powershell -NoProfile -File .\scripts\validate-meta-token.ps1
#   3. 貼 Token 進去（會隱藏輸入）
#   4. 看 SUMMARY 4 關全綠再去 Render dashboard 貼
#
# 不會把 Token 存檔、不會寄出去，只打 Meta Graph API read-only。

[CmdletBinding()]
param(
  [string]$Token,
  [string[]]$AdAccountIds = @('act_4000297516716904'),
  [string]$ApiVersion = 'v20.0'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([string]::IsNullOrWhiteSpace($Token)) {
  $secure = Read-Host -Prompt 'Paste new Meta Access Token (input hidden)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $Token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

if ($Token.Length -lt 50) { throw 'Token looks too short, aborting.' }

$base = "https://graph.facebook.com/$ApiVersion"
$results = [ordered]@{}

function Invoke-Graph {
  param([string]$Path, [hashtable]$Query = @{})
  $qs = ($Query.GetEnumerator() | ForEach-Object { "$($_.Key)=$([Uri]::EscapeDataString($_.Value))" }) -join '&'
  $url = "$base$Path" + ($(if ($qs) { "?$qs" } else { '' }))
  Invoke-RestMethod -Uri $url -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 20
}

Write-Host "`n[1/4] GET /me ..." -ForegroundColor Cyan
try {
  $me = Invoke-Graph -Path '/me' -Query @{ fields = 'id,name' }
  $results['me'] = @{ ok = $true; id = $me.id; name = $me.name }
  Write-Host "  OK  id=$($me.id)  name=$($me.name)" -ForegroundColor Green
} catch {
  $results['me'] = @{ ok = $false; err = $_.Exception.Message }
  Write-Host "  FAIL  $($_.Exception.Message)" -ForegroundColor Red
}

Write-Host "`n[2/4] GET /me/permissions (expect ads_read + ads_management granted) ..." -ForegroundColor Cyan
try {
  $perms = Invoke-Graph -Path '/me/permissions'
  $granted = @($perms.data | Where-Object { $_.status -eq 'granted' } | ForEach-Object { $_.permission })
  $need = @('ads_read', 'ads_management')
  $missing = @($need | Where-Object { $granted -notcontains $_ })
  $results['permissions'] = @{ ok = ($missing.Count -eq 0); granted = $granted; missing = $missing }
  if ($missing.Count -eq 0) {
    Write-Host "  OK  both ads_read + ads_management granted" -ForegroundColor Green
  } else {
    Write-Host "  FAIL  missing: $($missing -join ', ')" -ForegroundColor Red
  }
} catch {
  $results['permissions'] = @{ ok = $false; err = $_.Exception.Message }
  Write-Host "  FAIL  $($_.Exception.Message)" -ForegroundColor Red
}

Write-Host "`n[3/4] GET /me/adaccounts (what this token can see) ..." -ForegroundColor Cyan
try {
  $accts = Invoke-Graph -Path '/me/adaccounts' -Query @{ fields = 'account_id,name'; limit = '50' }
  $acctList = @($accts.data | ForEach-Object { "$($_.account_id) ($($_.name))" })
  $results['adaccounts'] = @{ ok = $true; count = $acctList.Count; list = $acctList }
  Write-Host "  OK  $($acctList.Count) ad accounts visible" -ForegroundColor Green
  $acctList | Select-Object -First 10 | ForEach-Object { Write-Host "    - $_" -ForegroundColor Gray }
  if ($acctList.Count -gt 10) { Write-Host "    ... ($($acctList.Count - 10) more)" -ForegroundColor Gray }
} catch {
  $results['adaccounts'] = @{ ok = $false; err = $_.Exception.Message }
  Write-Host "  FAIL  $($_.Exception.Message)" -ForegroundColor Red
}

Write-Host "`n[4/4] GET insights for each target account ..." -ForegroundColor Cyan
$insightsOk = $true
$results['insights'] = @{}
foreach ($acct in $AdAccountIds) {
  $actId = if ($acct.StartsWith('act_')) { $acct } else { "act_$acct" }
  Write-Host "  - $actId ..." -NoNewline
  try {
    $ins = Invoke-Graph -Path "/$actId/insights" -Query @{
      fields       = 'spend,impressions'
      date_preset  = 'yesterday'
      level        = 'account'
    }
    $spend = ($ins.data | Select-Object -First 1).spend
    $results['insights'][$actId] = @{ ok = $true; yesterday_spend = $spend }
    Write-Host "  OK  yesterday spend=$spend" -ForegroundColor Green
  } catch {
    $insightsOk = $false
    $msg = $_.Exception.Message
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
      try { $msg = ($_.ErrorDetails.Message | ConvertFrom-Json).error.message } catch {}
    }
    $results['insights'][$actId] = @{ ok = $false; err = $msg }
    Write-Host "  FAIL  $msg" -ForegroundColor Red
  }
}

Write-Host "`n========== SUMMARY ==========" -ForegroundColor Yellow
$allOk = $results['me'].ok -and $results['permissions'].ok -and $results['adaccounts'].ok -and $insightsOk
if ($allOk) {
  Write-Host "ALL GREEN - safe to paste into Render META_ACCESS_TOKEN" -ForegroundColor Green
  Write-Host "`nNext steps:" -ForegroundColor Cyan
  Write-Host "  1. Render dashboard -> line-ads-bot -> Environment"
  Write-Host "  2. Edit META_ACCESS_TOKEN -> paste new token -> Save"
  Write-Host "  3. Wait ~30s auto redeploy"
  Write-Host "  4. Verify:  curl 'https://line-ads-bot-xrz5.onrender.com/cron/push-brief?force=true'"
  Write-Host "  5. LINE should receive the morning brief within 30s"
} else {
  Write-Host "NOT READY - fix failures above before updating Render" -ForegroundColor Red
  Write-Host "Common issues:" -ForegroundColor Yellow
  Write-Host "  - permissions missing: regenerate token with ads_read + ads_management checked"
  Write-Host "  - adaccount not visible: at Business Settings -> System User -> Add Assets -> Ad Accounts"
  Write-Host "  - insights fail per account: that account did not grant this System User access"
}
Write-Host ""
