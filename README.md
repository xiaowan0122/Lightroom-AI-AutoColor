# Lightroom AI 调色助手

Lightroom Classic 的 Windows 调色助手。支持按自然语言生成单张调色方案、查看真实 Lightroom 预览和直方图、对比调色前后，并通过显影快照恢复。

## 下载和使用

在仓库的 Releases 页面打开 `v1.0.1`，下载 Windows x64 便携 ZIP 和 `SHA256SUMS.txt`。完整解压后启动 `Lightroom-AI-AutoColor.exe`。参阅[中文使用说明](packaging/使用说明.md)和[连接工作区指南](docs/连接与构建.md)。

本版本预览保持照片比例，可拖动预览框调整高度。放大后可以平移，「适应窗口」可回到完整画面。详见[更新日志](CHANGELOG.md)。

## 开发

使用 Windows PowerShell 和 Node.js 24。安装锁定的开发依赖后运行回归测试。

```powershell
.\scripts\bootstrap.ps1
node --test 'tests/*.test.mjs'
```

- `src/` 应用源码及 Lightroom 调色执行器
- `gui/` 浏览器界面
- `tests/` 自动化回归测试
- `diagnostics/` 独立的 Lightroom 只读身份服务
- `packaging/` Windows 启动器源码、依赖锁和插件兼容补丁
- `.github/` 测试工作流与 Issue 模板

批量写入、参考图写入、XMP 应用和自动蒙版仍有验收限制。详见[软件功能与已知问题](packaging/软件功能与已知问题.md)。

