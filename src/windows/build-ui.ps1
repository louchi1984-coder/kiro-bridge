param(
    [string]$Root = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
    [string]$OutputDirectory = ""
)

$ErrorActionPreference = "Stop"
$Root = [System.IO.Path]::GetFullPath($Root)
if (!$OutputDirectory) { $OutputDirectory = Join-Path $Root "work\windows-build\ui" }
$OutputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
$Source = Join-Path $Root "src\windows\ui\Program.cs"
if (!(Test-Path -LiteralPath $Source -PathType Leaf)) { throw "UI source is missing: $Source" }

# The built-in .NET Framework compiler needs no SDK, NuGet restore, or download.
$Framework = [System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
$Compiler = Join-Path $Framework "csc.exe"
if (!(Test-Path -LiteralPath $Compiler -PathType Leaf)) { throw "Windows PowerShell with .NET Framework 4.x is required." }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$Output = Join-Path $OutputDirectory "Kiro Bridge.exe"
$CompilerArgs = @(
    "/nologo", "/target:winexe", "/platform:anycpu", "/optimize+", "/utf8output", "/codepage:65001", "/langversion:5",
    "/out:$Output", "/reference:System.dll", "/reference:System.Core.dll",
    "/reference:System.Drawing.dll", "/reference:System.Windows.Forms.dll",
    "/reference:System.Web.Extensions.dll", $Source
)
$Icon = Join-Path $Root "assets\kiro-bridge-v1.ico"
if (Test-Path -LiteralPath $Icon -PathType Leaf) { $CompilerArgs = @("/win32icon:$Icon") + $CompilerArgs }
& $Compiler @CompilerArgs
if ($LASTEXITCODE -ne 0) { throw "Windows UI compilation failed ($LASTEXITCODE)." }
Write-Output $Output
