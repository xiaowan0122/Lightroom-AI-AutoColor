param([switch]$Offline,[string]$Cache)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$inputDir=Join-Path $root 'packaging/dependencies'
$runtime=Join-Path $root '.runtime/npm-cache/_npx/e0b4fda643fc6422'
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
foreach($file in 'package.json','package-lock.json'){
 Copy-Item -LiteralPath (Join-Path $inputDir $file) -Destination $runtime
}
$argsForNpm=@('ci','--prefix',$runtime,'--ignore-scripts','--no-audit','--no-fund','--cache')
if(!$Cache){$Cache=Join-Path $root '.runtime/npm-cache'}
$argsForNpm+= $Cache
if($Offline){$argsForNpm+='--offline'}
& npm.cmd @argsForNpm
if($LASTEXITCODE -ne 0){throw "npm ci 失败 ($LASTEXITCODE)"}
