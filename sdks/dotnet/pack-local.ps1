# Builds the .NET packages into a local package source, for apps developed on this
# machine before the packages are published (README "Versioning and publishing").
#
#   .\sdks\dotnet\pack-local.ps1                 # -> %USERPROFILE%\.nuget\amiracle-local
#   .\sdks\dotnet\pack-local.ps1 -Feed D:\feed   # another folder
#
# Then, once per app, register the folder as a package source (in the app's folder):
#
#   dotnet nuget add source "$env:USERPROFILE\.nuget\amiracle-local" -n amiracle-local
#   dotnet add package AMiracle.Monitoring.AspNetCore --version 0.1.0
#
# The source is machine-local: a CI build of that app cannot see it. Commit a
# nuget.config pointing at it only if every build of the app happens on this machine.
param([string]$Feed = (Join-Path $env:USERPROFILE '.nuget\amiracle-local'))

$ErrorActionPreference = 'Continue'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
New-Item -ItemType Directory -Force $Feed | Out-Null

foreach ($project in 'AMiracle.Monitoring.AspNetCore', 'AMiracle.Monitoring.Serilog') {
    dotnet pack (Join-Path $repo "sdks\dotnet\$project\$project.csproj") -c Release -o $Feed --nologo -v quiet
    if ($LASTEXITCODE -ne 0) { Write-Output "pack failed: $project"; exit 1 }
}

# A rebuilt package with an unchanged version is otherwise served from the global
# package cache, so an app would keep using the old build.
foreach ($id in 'amiracle.monitoring.aspnetcore', 'amiracle.monitoring.serilog') {
    Remove-Item -Recurse -Force (Join-Path $env:USERPROFILE ".nuget\packages\$id") -ErrorAction SilentlyContinue
}

Get-ChildItem $Feed -Filter 'AMiracle.Monitoring.*.nupkg' | ForEach-Object { "  $($_.Name)" }
Write-Output "Local package source: $Feed"
