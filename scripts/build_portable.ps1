param([string]$Output)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
if(!$Output){$Output=Join-Path $root 'release/V1.0.1'}
$Output=[IO.Path]::GetFullPath($Output)
$releaseRoot=[IO.Path]::GetFullPath((Join-Path $root 'release'))
if(!$Output.StartsWith($releaseRoot+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw '输出必须在项目 release 目录下'}
$target=Join-Path $Output 'Lightroom-AI-AutoColor-Portable'
if(Test-Path -LiteralPath $target){throw '便携目录已存在，请使用新的发布目录'}
$node=(Get-Command node.exe -ErrorAction Stop).Source
if((Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid'){throw '现有 Node 签名校验失败'}
$csc=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if(!(Test-Path -LiteralPath $csc)){throw '找不到系统 C# 编译器'}
$build=Join-Path $root ('build/stage10-'+(Get-Date -Format yyyyMMdd-HHmmssfff))
$stage=Join-Path $build 'Lightroom-AI-AutoColor-Portable'
$app=Join-Path $stage 'app'
$dist=Join-Path $app '.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules'
foreach($p in @($app,$dist,(Join-Path $stage 'runtime'),(Join-Path $app 'scripts'),(Join-Path $app 'config'),$Output)){
 New-Item -ItemType Directory -Path $p -Force | Out-Null
}
foreach($dir in @('src','gui','schemas')){
 Copy-Item -LiteralPath (Join-Path $root $dir) -Destination $app -Recurse
}
foreach($file in @('portable-entry.mjs','batch_workflow.mjs')){
 Copy-Item -LiteralPath (Join-Path $root ('scripts/'+$file)) -Destination (Join-Path $app 'scripts')
}
Get-ChildItem -LiteralPath (Join-Path $root 'config') -File -Filter '*.json' | Copy-Item -Destination (Join-Path $app 'config')
$source=Join-Path $root '.runtime/npm-cache/_npx/e0b4fda643fc6422/node_modules'
foreach($name in @('@modelcontextprotocol','ajv','fast-deep-equal','fast-uri','jpeg-js','json-schema-traverse','require-from-string','zod')){
 Copy-Item -LiteralPath (Join-Path $source $name) -Destination $dist -Recurse
}
$vendor=Join-Path $dist '@mskalski/lightroom-mcp'
New-Item -ItemType Directory -Path $vendor -Force | Out-Null
foreach($file in @('dist','package.json','LICENSE','README.md')){
 Copy-Item -LiteralPath (Join-Path $source ('@mskalski/lightroom-mcp/'+$file)) -Destination $vendor -Recurse
}
Copy-Item -LiteralPath $node -Destination (Join-Path $stage 'runtime/node.exe')
$nodeLicense=Join-Path (Split-Path $node) 'LICENSE'
if(!(Test-Path -LiteralPath $nodeLicense)){
 $nodeLicense=Join-Path $root 'packaging/Node-v24.16.0-LICENSE.txt'
 if((& $node --version) -ne 'v24.16.0' -or (Get-FileHash -LiteralPath $nodeLicense).Hash -ne '4573185D56580DA2B890BA34A85A409257640F1C5632EADE4300137266194D18'){throw 'Node 许可证与版本不匹配'}
}
Copy-Item -LiteralPath $nodeLicense -Destination (Join-Path $stage 'runtime/Node-LICENSE.txt')
$manifest=Get-Content -LiteralPath (Join-Path $root 'config/release-plugin-integrity.json') -Raw | ConvertFrom-Json
$plugin=Join-Path $env:APPDATA 'Adobe/Lightroom/Modules/LightroomMCP.lrplugin'
foreach($entry in $manifest.files.PSObject.Properties){
 if($entry.Value -notmatch '^[0-9A-Fa-f]{64}$' -or (Get-FileHash -LiteralPath (Join-Path $plugin $entry.Name)).Hash -ne $entry.Value){throw '本机插件与已验收修复版本不匹配'}
}

$utf=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
$icon=Join-Path $build 'light-color.ico'
$img=[Drawing.Bitmap]::new(64,64)
$g=[Drawing.Graphics]::FromImage($img)
$g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias
$bg=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(255,18,89,74))
$g.FillEllipse($bg,1,1,62,62)
$beam=[Drawing.Pen]::new([Drawing.Color]::FromArgb(255,211,249,233),3)
$g.DrawEllipse($beam,13,13,38,38)
$g.DrawLine($beam,32,19,32,45)
$g.DrawLine($beam,19,32,45,32)
$warm=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(255,246,191,107))
$g.FillEllipse($warm,27,27,10,10)
$png=[IO.MemoryStream]::new()
$img.Save($png,[Drawing.Imaging.ImageFormat]::Png)
$out=[IO.BinaryWriter]::new([IO.File]::Create($icon))
try{
 $out.Write([UInt16]0);$out.Write([UInt16]1);$out.Write([UInt16]1)
 foreach($byte in @(64,64,0,0)){$out.Write([byte]$byte)}
 $out.Write([UInt16]1);$out.Write([UInt16]32);$out.Write([UInt32]$png.Length);$out.Write([UInt32]22)
 $out.Write($png.ToArray())
}finally{$out.Dispose();$png.Dispose();$warm.Dispose();$beam.Dispose();$bg.Dispose();$g.Dispose();$img.Dispose()}
$exe=Join-Path $stage 'Lightroom-AI-AutoColor.exe'
& $csc '/nologo' '/codepage:65001' '/target:winexe' '/platform:x64' '/optimize+' "/win32icon:$icon" "/out:$exe" '/reference:System.Windows.Forms.dll' '/reference:System.Drawing.dll' (Join-Path $root 'packaging/Launcher.cs')
if($LASTEXITCODE -ne 0){throw 'Windows EXE 编译失败'}
Get-ChildItem -LiteralPath (Join-Path $root 'packaging') -Filter '*.md' -File | Copy-Item -Destination $stage
$archive=Join-Path $Output 'Lightroom-AI-AutoColor-V1.0.1-Portable-x64.zip'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stage,$archive,[IO.Compression.CompressionLevel]::Optimal,$true)
Move-Item -LiteralPath $stage -Destination $target
$lines=@(Get-ChildItem -LiteralPath $target -Recurse -File|Sort-Object FullName|ForEach-Object{
 (Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant()+'  '+$_.FullName.Substring($Output.Length+1).Replace('\','/')
})
$lines+=(Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()+'  '+(Split-Path $archive -Leaf)
[IO.File]::WriteAllLines((Join-Path $Output 'SHA256SUMS.txt'),[string[]]$lines,$utf)
Write-Output $target
Write-Output $archive

