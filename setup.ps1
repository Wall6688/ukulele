$ErrorActionPreference = 'Stop'
$Runtime = if ($env:XIANPU_RUNTIME) { $env:XIANPU_RUNTIME } else { Join-Path $env:LOCALAPPDATA 'XianPuStudio' }
$env:UV_NO_PROGRESS = '1'
New-Item -ItemType Directory -Path $Runtime,(Join-Path $Runtime 'models'),(Join-Path $Runtime 'data') -Force | Out-Null
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    throw '需要 uv 包管理器，请先安装 uv（https://docs.astral.sh/uv/）。'
}

$AnalysisEnv = Join-Path $Runtime 'analysis-env'
$AnalysisPython = Join-Path $AnalysisEnv 'Scripts/python.exe'
if (-not (Test-Path -LiteralPath $AnalysisPython)) {
    uv venv --python 3.11 $AnalysisEnv
    if ($LASTEXITCODE -ne 0) { throw '无法创建音频分析环境。' }
}
uv pip install --python $AnalysisPython 'numpy==1.26.4' 'onnxruntime==1.20.1' 'setuptools<81' 'librosa==0.11.0' 'soundfile==0.14.0' 'resampy==0.4.2' 'mir-eval==0.8.2' 'pretty-midi==0.2.11.post0' 'mido==1.3.3' 'PyGuitarPro==0.11' 'matplotlib==3.11.2' 'imageio-ffmpeg==0.8.2'
if ($LASTEXITCODE -ne 0) { throw '音频分析依赖安装失败。' }
# Basic Pitch uses the validated ONNX backend here. Its default TensorFlow dependency is unnecessary.
uv pip install --python $AnalysisPython --no-deps 'basic-pitch==0.4.0'
if ($LASTEXITCODE -ne 0) { throw 'Basic Pitch 安装失败。' }
uv pip install --python $AnalysisPython 'faster-whisper==1.2.1' 'ctranslate2==4.4.0' 'opencc-python-reimplemented==0.1.7'
if ($LASTEXITCODE -ne 0) { throw '歌词识别依赖安装失败。' }

$SeparationEnv = Join-Path $Runtime 'separation-env'
$SeparationPython = Join-Path $SeparationEnv 'Scripts/python.exe'
if (-not (Test-Path -LiteralPath $SeparationPython)) {
    uv venv --python 3.11 $SeparationEnv
    if ($LASTEXITCODE -ne 0) { throw '无法创建人声分离环境。' }
}
uv pip install --python $SeparationPython --index 'https://download.pytorch.org/whl/cpu' 'torch==2.5.1+cpu'
if ($LASTEXITCODE -ne 0) { throw 'PyTorch CPU 运行时安装失败。' }
uv pip install --python $SeparationPython 'demucs==4.1.0' 'soundfile==0.14.0'
if ($LASTEXITCODE -ne 0) { throw 'Demucs 安装失败。' }

$Model = Join-Path $Runtime 'models/955717e8-8726e21a.th'
$Expected = '8726E21A993978C7BA086D3872E7608D7D5BFCA646CA4ACA459FFDA844FAA8B4'
if (-not (Test-Path -LiteralPath $Model)) {
    Write-Host '正在下载 Demucs htdemucs 模型（约 80 MB）…'
    $Download = "$Model.download"
    curl.exe --fail --location --retry 2 --output $Download 'https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th'
    if ($LASTEXITCODE -ne 0) { throw '模型下载失败。' }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Download).Hash -ne $Expected) { throw '模型文件校验失败。' }
    Move-Item -LiteralPath $Download -Destination $Model
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Model).Hash -ne $Expected) { throw '已安装的模型文件校验失败。' }

$LyricsModel = Join-Path $Runtime 'models/whisper-small'
New-Item -ItemType Directory -Path $LyricsModel -Force | Out-Null
$WhisperFiles = @{
    'config.json' = 'B55496AC7940A7AE47D2C01EAB40EDFD8701FEEC1229D9CCE3B40014383FB828'
    'model.bin' = '3E305921506D8872816023E4C273E75D2419FB89B24DA97B4FE7BCE14170D671'
    'tokenizer.json' = 'FB7B63191E9BB045082C79FD742A3106A12C99513AB30DF4A0D47FA6CB6FD0AB'
    'vocabulary.txt' = '34CE3FE1C5041027B3F8D42912270993F986DBC4BB34CF27F951E34A1E453913'
}
$WhisperVersion = '536b0662742c02347bc0e980a01041f333bce120'
foreach ($Name in $WhisperFiles.Keys) {
    $Target = Join-Path $LyricsModel $Name
    if ((Test-Path -LiteralPath $Target) -and (Get-FileHash -Algorithm SHA256 -LiteralPath $Target).Hash -eq $WhisperFiles[$Name]) { continue }
    Write-Host "正在下载歌词识别模型文件 $Name…"
    $Download = "$Target.download"
    foreach ($HostUrl in @('https://huggingface.co','https://hf-mirror.com')) {
        curl.exe --fail --location --connect-timeout 10 --output $Download "$HostUrl/Systran/faster-whisper-small/resolve/$WhisperVersion/$Name`?download=true"
        if ($LASTEXITCODE -eq 0 -and (Get-FileHash -Algorithm SHA256 -LiteralPath $Download).Hash -eq $WhisperFiles[$Name]) {
            Move-Item -LiteralPath $Download -Destination $Target -Force
            break
        }
    }
    if (-not (Test-Path -LiteralPath $Target) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $Target).Hash -ne $WhisperFiles[$Name]) {
        throw "歌词模型文件下载或校验失败：$Name"
    }
}

Write-Host '安装完成。运行 start.ps1 打开弦谱工作室。'
