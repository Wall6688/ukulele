# 弦谱工作室

本地运行的尤克里里转谱和练习应用。导入 MP3 后自动分离人声与伴奏、分析节拍与和弦，将现有音符映射到尤克里里音域，生成三种可编辑谱式。

## 尤克里里示范音色

「示范」和示范 MP3 下载共用 [sfizz 1.2.3](https://github.com/sfztools/sfizz/releases/tag/1.2.3) 自带的 sfizz_render（BSD-2-Clause）及 [FreePats Ukulele](https://github.com/freepats/ukulele1)（CC0，许可随采样保存在 vendor/ukulele）。首次访问从对应谱式已有的 MIDI 渲染 44.1 kHz、192 kbps MP3，改谱更新 MIDI 后重新生成。原始录音保持独立。

Docker Linux/amd64 和 Windows x64 已随附离线渲染器。其他平台可设置环境变量 `XIANPU_SFIZZ_RENDER` 指向原生可执行文件。Linux 版用 sfizz 1.2.3 官方源码包编译，命令如下。

```sh
cmake -S sfizz-1.2.3 -B build -DSFIZZ_JACK=OFF -DSFIZZ_SHARED=OFF -DENABLE_LTO=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build build --target sfizz_render -j 4
install -m 755 build/library/bin/sfizz_render vendor/sfizz/sfizz_render
```

## Docker 部署

公网宝塔站点的检查、发布、回滚和密码轮换参见 [服务器部署](docs/服务器部署.md)。

已在 Linux/amd64 容器中验证。在装有 Docker 和 Docker Compose 的主机上，从项目目录执行：

```sh
docker compose --env-file docker.env up -d --build
docker compose --env-file docker.env logs -f xianpu
```

首次构建会下载 CPU 版依赖。容器首次启动会下载并校验约 570 MB 的 Demucs 和 Whisper 模型，日志出现 `弦谱工作室 http://0.0.0.0:8765` 后即可访问 `http://127.0.0.1:8765`。可用 `docker compose --env-file docker.env ps` 查看健康状态。

如果部署环境通过可信镜像仓库提供 Python 基础镜像，可在 `docker.env` 中设置 `XIANPU_BASE_IMAGE`，指向该仓库的 `python:3.11-slim-bookworm`。

如果本机的 Windows 版已经占用 8765，可以在 `docker.env` 中将 `XIANPU_HOST_PORT` 改为其他空闲端口，例如 18766，再访问 `http://127.0.0.1:18766`。部署到 NAS 等局域网主机时，将 `XIANPU_BIND` 改为 `0.0.0.0`，再通过主机的局域网 IP 和映射端口访问。当前应用无登录验证，适合在可信局域网内使用。

`xianpu-data` 卷保存导入的歌曲、曲谱、导出和练习记录。`xianpu-models` 卷保存模型，可在后续启动时直接复用。升级时在同一目录重复执行 `up -d --build`，Compose 会复用这两个卷。常规停机使用 `docker compose --env-file docker.env down`。备份曲库时应备份 `xianpu-data` 卷。

如果要迁入已有 Windows 曲库，先停止两个实例，再将 `%LOCALAPPDATA%\XianPuStudio\data` 下的内容备份并复制到容器数据卷的根目录。容器内运行用户的 UID 和 GID 为 10001，迁入的目录和文件需要对该用户可读写。

## Windows 本机启动

Windows PowerShell 在此目录执行：

```powershell
.\setup.ps1
.\start.ps1
```

第一次安装需要网络下载模型和依赖。之后可离线运行，默认访问 `http://127.0.0.1:8765`。

用户自己的歌曲、转谱结果与练习记录保存在 `%LOCALAPPDATA%\XianPuStudio\data`，运行环境和模型保存在同一目录的其他子目录。可设置 `XIANPU_RUNTIME` 更改位置。自动转谱以 CPU 运行，较长歌曲需要等待几分钟。关闭浏览器不会中断本地服务。

## 第一版功能

- MP3 导入、转谱任务队列、进度和失败重试。
- 弹唱和弦谱、入门旋律四线谱、进阶指弹四线谱，带小节时间轴。
- 原曲和示范切换、进度定位、调速、当前小节循环、同步高亮、自动定位。
- 编辑和弦和音符品位，更新谱面及对应导出。
- 弹唱谱将短句并排，和弦标在对应歌词上方。播放时高亮歌词和和弦，本曲指法图直接展开。无逐字时间戳的歌词按句内时间估算换弦位置。
- 前奏、间奏和尾奏使用已有四线谱的对应小节，弹唱处标出下扫提示。右手提示供跟弹使用。支持定位、循环、歌词校对、导入逐行或逐字 LRC 和导出弹唱 PDF。
- PDF、GP5、MIDI 和示范 MP3 导出，和弦字典、收藏与练习记录。

和弦、音高、节拍和歌词由本地模型估计，需要试听校对。歌词不清晰的录音可导入已有 LRC。和弦显示移调只改变和弦名称和指法图，原曲和示范仍保持原调。第一版按 4/4 和标准高 G 调弦处理，支持导入时指定目标 BPM。

## 在线版本查询

校对歌词时按歌名、歌手实时查询 LRCLIB 版本目录。查询失败时点击「重试」重新请求。目录只给录音信息，点选一个版本后再读取它的歌词正文，按时间轴与当前歌词对照、逐行采纳。对照窗口顶部可切换已查到的其他录音版本，没读过的版本在切换时自动读取并缓存。只有纯文本正文的版本也能对照：按文本对齐并沿用当前歌词的时间，缺行的位置可直接改词校正，新增行需手动填写时间。已导入的歌曲也可使用自己的 LRC 文件对照时间轴。

## 技术来源

- Demucs htdemucs、Spotify Basic Pitch ONNX、librosa 音频分析。
- OpenUkulele 的指法求解、可弹奏性校验和 GP5/PDF 导出模块，MIT 许可保留于 `vendor/OpenUkulele-LICENSE`。
- Python 本地 HTTP 服务与原生 HTML/CSS/JavaScript 自适应界面。

模型与依赖的许可分别遵循其原始项目。项目适合本地音乐练习及研究。公开分发曲谱和商业化部署时，需要按用途核对音频、模型与内容的授权。

参见 [有谱么产品调研](docs/有谱么产品调研.md)。
