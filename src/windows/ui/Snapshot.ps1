param(
    [string]$Root = (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))),
    [string]$AssemblyPath = "",
    [string]$OutputPath = "",
    [switch]$SampleAccounts,
    [switch]$ManyAccounts,
    [switch]$ScrollToBottom,
    [ValidateSet("none", "success", "partial", "error")][string]$ImportFeedback = "none",
    [int]$Width = 700,
    [int]$Height = 640
)

# Development-only layout verification. Never show a window or run a message loop.
# BridgeForm's backend requests are attached to Shown/Activated or user actions;
# constructing it and drawing it off-screen does not run those handlers.
$ErrorActionPreference = "Stop"
if ([System.Threading.Thread]::CurrentThread.ApartmentState -ne [System.Threading.ApartmentState]::STA) {
    throw "Run this script with Windows PowerShell -STA."
}
$Root = [System.IO.Path]::GetFullPath($Root)
if (!$AssemblyPath) { $AssemblyPath = Join-Path $Root "work\windows-build\ui\Kiro Bridge.exe" }
if (!$OutputPath) { $OutputPath = Join-Path $Root "work\windows-build\ui\empty-accounts.png" }
$AssemblyPath = [System.IO.Path]::GetFullPath($AssemblyPath)
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
if (!(Test-Path -LiteralPath $AssemblyPath -PathType Leaf)) { throw "Compile the Windows UI first: $AssemblyPath" }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Web.Extensions
[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

$Serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$Empty = '{"accounts":[],"currentAccount":null,"perAccountAuth":true,"accountOperation":null,"accountBusy":false}'
$Examples = @'
{
  "accounts": [
    {"id":"example-current","email":"current@example.test","provider":"Google","loginState":"ready"},
    {"id":"example-exhausted","email":"used-up@example.test","provider":"BuilderId","loginState":"ready"},
    {"id":"example-login","email":"login-again@example.test","provider":"Google","loginState":"login_required","loginError":"开发验收示例：需重新导入"},
    {"id":"example-other","email":"very-long-account-name.for-layout@example.test","provider":"BuilderId","loginState":"ready"}
  ],
  "currentAccount":{"id":"example-current"},
  "perAccountAuth":true,
  "accountOperation":null,
  "accountBusy":false,
  "usageByAccount":{
    "example-current":{"summary":"KIRO PRO\n积分：已用 25 · 套餐额度 1,000"},
    "example-exhausted":{"summary":"KIRO STUDENT\n积分：已用 1,000 · 套餐额度 1,000"}
  }
}
'@
$Fixture = $Serializer.DeserializeObject($(if ($SampleAccounts -or $ManyAccounts) { $Examples } else { $Empty }))
if ($ManyAccounts) {
    $ExtraAccounts = $Serializer.DeserializeObject(@'
[
 {"id":"example-error","email":"refresh-error@example.test","provider":"Google","loginState":"ready"},
 {"id":"example-eighty","email":"eighty-percent@example.test","provider":"Google","loginState":"ready"},
 {"id":"example-eight","email":"another-account@example.test","provider":"BuilderId","loginState":"ready"},
 {"id":"example-nine","email":"last-account@example.test","provider":"Google","loginState":"ready"}
]
'@)
    $Fixture["accounts"] = @($Fixture["accounts"]) + @($ExtraAccounts)
    $Fixture["usageByAccount"]["example-error"] = $Serializer.DeserializeObject('{"summary":"KIRO PRO\n积分：已用 360.5 · 套餐额度 1,000\n本次刷新失败：示例网络暂不可用"}')
    $Fixture["usageByAccount"]["example-eighty"] = $Serializer.DeserializeObject('{"summary":"KIRO PRO\n积分：已用 840 · 套餐额度 1,000"}')
}
$Assembly = [System.Reflection.Assembly]::LoadFile($AssemblyPath)
$FormType = $Assembly.GetType("KiroBridge.Windows.BridgeForm", $true)
$Constructor = $FormType.GetConstructor([Type[]]@([string]))
if (!$Constructor) { throw "The compiled UI has no expected BridgeForm constructor." }
$Bindings = [System.Reflection.BindingFlags]::Instance -bor [System.Reflection.BindingFlags]::NonPublic
$Form = $null
$Bitmap = $null
$WholeBitmap = $null
try {
    $Form = $Constructor.Invoke([object[]]@($Root))
    $Form.ClientSize = New-Object System.Drawing.Size -ArgumentList ([Math]::Max(640, $Width)), ([Math]::Max(480, $Height))
    $Receive = $FormType.GetMethod("ReceiveAccounts", $Bindings)
    if (!$Receive) { throw "The compiled UI has no expected account presentation method." }
    $Receive.Invoke($Form, [object[]]@($Fixture)) | Out-Null
    if ($ImportFeedback -ne "none") {
        $ImportText = switch ($ImportFeedback) {
            "success" { "导入完成：成功 2，未导入 0。`n已导入 first@example.test。`n已导入 second@example.test。" }
            "partial" {
                $Lines = @("导入完成：成功 1，未导入 12。", "已导入 first@example.test。")
                for ($Index = 1; $Index -le 12; $Index++) { $Lines += "未导入 account-$Index@example.test：开发验收示例，账号凭据无法验证。" }
                $Lines -join "`n"
            }
            "error" { "导入失败。`n无法读取账号 JSON：开发验收示例，请检查文件内容后重试。" }
        }
        $FormType.GetField("importNotice", $Bindings).SetValue($Form, $ImportText)
        $FormType.GetField("importFailed", $Bindings).SetValue($Form, ($ImportFeedback -ne "success"))
        $FormType.GetMethod("RenderAccounts", $Bindings).Invoke($Form, @()) | Out-Null
    }

    $Status = $FormType.GetField("status", $Bindings).GetValue($Form)
    $Notice = $FormType.GetField("notice", $Bindings).GetValue($Form)
    $Status.Text = $(if ($SampleAccounts -or $ManyAccounts) { "已接入 Claude" } else { "服务未运行" })
    $Notice.Text = $(if ($SampleAccounts -or $ManyAccounts) { "示例账号布局 · 不读取真实账号或查询额度" } else { "空账号布局 · 不读取真实账号或查询额度" })
    $Runtime = $Serializer.DeserializeObject($(if ($SampleAccounts -or $ManyAccounts) { '{"bridge":"ready","desktop":"bridge","kiroVersion":"2.34.2"}' } else { '{"bridge":"stopped","desktop":"official","kiroVersion":"2.34.2"}' }))
    $FormType.GetField("runtime", $Bindings).SetValue($Form, $Runtime)
    $Primary = $FormType.GetField("primary", $Bindings).GetValue($Form)
    $Primary.Text = $FormType.GetMethod("PrimaryText", $Bindings).Invoke($Form, @())
    $FormType.GetField("version", $Bindings).GetValue($Form).Text = "Kiro CLI 2.34.2"
    $Dot = $FormType.GetField("statusDot", $Bindings).GetValue($Form)
    $DotColor = $(if ($SampleAccounts -or $ManyAccounts) { [System.Drawing.Color]::FromArgb(31, 87, 69) } else { [System.Drawing.Color]::FromArgb(240, 149, 24) })
    $Dot.GetType().GetField("FillColor").SetValue($Dot, $DotColor)

    # Hidden parents normally stop CreateControl() from creating child handles.
    # Force the control tree's handles without showing/activating its window.
    $ForceCreate = [System.Windows.Forms.Control].GetMethods($Bindings) | Where-Object {
        $_.Name -eq "CreateControl" -and $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType -eq [bool]
    } | Select-Object -First 1
    function Initialize-OffscreenControl([System.Windows.Forms.Control]$Control) {
        if ($ForceCreate) { $ForceCreate.Invoke($Control, [object[]]@($true)) | Out-Null }
        $null = $Control.Handle
        $Control.PerformLayout()
        foreach ($Child in $Control.Controls) { Initialize-OffscreenControl $Child }
        $Control.PerformLayout()
    }
    Initialize-OffscreenControl $Form
    $ScrollList = $FormType.GetField("list", $Bindings).GetValue($Form)
    if ($ScrollToBottom) {
        $ScrollList.PerformLayout()
        $ScrollHeight = [Math]::Max(0, $ScrollList.DisplayRectangle.Height - $ScrollList.ClientSize.Height)
        $ScrollList.AutoScrollPosition = New-Object System.Drawing.Point -ArgumentList 0, $ScrollHeight
        $ScrollList.PerformLayout()
    }
    $WholeBitmap = New-Object System.Drawing.Bitmap -ArgumentList $Form.Width, $Form.Height
    $Bounds = New-Object System.Drawing.Rectangle -ArgumentList 0, 0, $Form.Width, $Form.Height
    $Form.DrawToBitmap($WholeBitmap, $Bounds)
    $Origin = $Form.PointToScreen([System.Drawing.Point]::Empty)
    $ClientBounds = New-Object System.Drawing.Rectangle -ArgumentList ($Origin.X - $Form.Left), ($Origin.Y - $Form.Top), $Form.ClientSize.Width, $Form.ClientSize.Height
    $Bitmap = $WholeBitmap.Clone($ClientBounds, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $Background = $Bitmap.GetPixel(0, 0).ToArgb()
    $HasContent = $false
    for ($Y = 0; $Y -lt $Bitmap.Height -and !$HasContent; $Y += 8) {
        for ($X = 0; $X -lt $Bitmap.Width; $X += 8) {
            if ($Bitmap.GetPixel($X, $Y).ToArgb() -ne $Background) { $HasContent = $true; break }
        }
    }
    if (!$HasContent) { throw "The rendered bitmap is uniform. This is not a valid UI snapshot." }
    New-Item -ItemType Directory -Path (Split-Path -Parent $OutputPath) -Force | Out-Null
    $Bitmap.Save($OutputPath, [System.Drawing.Imaging.ImageFormat]::Png)

    $Texts = New-Object 'System.Collections.Generic.List[object]'
    function Read-ControlText([System.Windows.Forms.Control]$Control, $Items) {
        if (![string]::IsNullOrWhiteSpace($Control.Text)) {
            $TextInfo = [ordered]@{
                type = $Control.GetType().Name
                text = $Control.Text
                enabled = $Control.Enabled
                x = $Control.Left
                y = $Control.Top
                width = $Control.Width
                height = $Control.Height
            }
            if ($Control -is [System.Windows.Forms.TextBox]) {
                $TextInfo["readOnly"] = $Control.ReadOnly
                $TextInfo["multiline"] = $Control.Multiline
                $TextInfo["scrollBars"] = $Control.ScrollBars.ToString()
                $TextInfo["accessibleName"] = $Control.AccessibleName
                $TextInfo["foreground"] = $Control.ForeColor.ToArgb()
            }
            $Items.Add([pscustomobject]$TextInfo)
        }
        foreach ($Child in $Control.Controls) { Read-ControlText $Child $Items }
    }
    Read-ControlText $Form $Texts
    $Result = [ordered]@{
        fixture = $(if ($ManyAccounts) { "eight-example-accounts" } elseif ($SampleAccounts) { "four-example-accounts" } else { "empty-accounts" })
        importFeedback = $ImportFeedback
        rendering = "WinForms.DrawToBitmap; no Show or Application.Run"
        backendStarted = $false
        productionDataRead = $false
        image = $OutputPath
        width = $Bitmap.Width
        height = $Bitmap.Height
        scrollToBottom = [bool]$ScrollToBottom
        scrollTop = [Math]::Abs($ScrollList.AutoScrollPosition.Y)
        scrollContentHeight = $ScrollList.DisplayRectangle.Height
        scrollViewportHeight = $ScrollList.ClientSize.Height
        texts = $Texts.ToArray()
    }
    if (!$SampleAccounts -and !$ManyAccounts -and !($Texts | Where-Object { $_.text -eq "添加一个 Kiro 账号" })) {
        throw "The empty-account message was not found in the rendered control tree."
    }
    $JsonPath = [System.IO.Path]::ChangeExtension($OutputPath, ".json")
    [System.IO.File]::WriteAllText($JsonPath, ($Result | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
    [pscustomobject]@{ image = $OutputPath; metadata = $JsonPath; width = $Bitmap.Width; height = $Bitmap.Height } | ConvertTo-Json -Compress
}
finally {
    if ($Bitmap) { $Bitmap.Dispose() }
    if ($WholeBitmap) { $WholeBitmap.Dispose() }
    if ($Form) { $Form.Dispose() }
}
