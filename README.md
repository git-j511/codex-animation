# Codex 开机动画

两段用代码绘制的 7.5 秒片头。原版让蓝紫色光丝聚成终端图标，跃迁版让光标穿过星尘，收成一个亮点，再随低频冲击展开。

![跃迁版动态预览，光标穿过蓝紫色隧道后点亮云形标志](preview.webp)

[下载成片](https://github.com/git-j511/codex-animation/releases) · [跃迁版源码](src/warp.cjs) · [原版源码](src/boot.cjs) · [MIT 许可](LICENSE)

| 版本 | 画面 | 声音 | 渲染命令 |
| --- | --- | --- | --- |
| Warp · 跃迁 | 星尘隧道、瞬间停顿、粒子冲击波 | 48 kHz 双声道机械与气流音效 | `python render.py warp` |
| Boot · 原版 | 光丝汇合、玻璃质感标志、渐亮进度条 | 静音 | `python render.py boot` |

两版均输出 1920 × 1080、60 fps 的 H.264 MP4 和内嵌视频的单文件 HTML。页面可离线打开。播放动画不会修改系统启动项，也不会启动 Codex。

## 本地渲染

安装 Node.js、npm 和 Python。开发环境使用 Node.js 26 与 Python 3.14，依赖版本见 [package.json](package.json) 和 [requirements.txt](requirements.txt)。

```sh
git clone https://github.com/git-j511/codex-animation.git
cd codex-animation
npm install
python -m venv .venv
```

在 Windows PowerShell 中运行 `.\.venv\Scripts\Activate.ps1`，在 macOS 或 Linux 中运行 `source .venv/bin/activate`。如果系统只有 `python3`，创建虚拟环境时请使用 `python3 -m venv .venv`。

```sh
python -m pip install -r requirements.txt
python render.py all
python verify.py
```

生成的文件在 `dist/` 下。只需要跃迁版时，可直接运行 `python render.py`。用 `--jobs 2` 降低并行度，或用 `--out my-build` 指定输出目录。重新渲染会替换输出目录中的同名文件。

## 播放

双击生成的 HTML，移动鼠标可显示控制按钮。浏览器默认静音，按 **M** 后按 **R** 可以从头听到跃迁版的音效。

| 快捷键 | 操作 |
| --- | --- |
| 空格 | 播放或暂停 |
| F 或双击画面 | 切换全屏 |
| R | 从头播放 |
| L | 循环播放 |
| M | 跃迁版音效开关 |

## 修改画面和音效

- [两版渲染器](src) 都导出 `render(t)`。传入秒数，得到一帧 RGB24 像素。渲染器会复用缓冲区，保留多帧时请调用 `.slice()`。
- 调整 [warp.cjs](src/warp.cjs) 中的 `tunnel`、`shatter` 和 `lens` 可改变穿越速度、粒子环及点亮时刻。`motion` 控制标志的位置和缩放。
- [fx.py](src/fx.py) 通过固定随机种子、带通噪声和瞬态脉冲生成音效。点亮音效从第 2.79 秒开始。修改节奏时可一并调整这个时间点。
- [frames.cjs](src/frames.cjs) 负责并行绘制，[render.py](render.py) 负责视频编码、音效封装及生成可离线播放的 HTML。

## 许可与署名

项目代码和程序化音效采用 [MIT 许可证](LICENSE)。本项目为非官方创作，与 OpenAI 无隶属或合作关系。Codex 名称与标志用于识别展示对象，项目许可不授予相关商标权。各依赖沿用各自的许可证。
