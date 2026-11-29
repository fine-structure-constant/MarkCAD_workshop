# MarkCAD 检验台

把源图 PDF、可旋转 STEP 预览、标记文件、验证证据与 AI 体会放在同一案例里。SQLite 持久化案例元信息、附件及其 SHA-256。浏览器与服务端之间传输已在清单中选定的附件。

## Windows 本机启动

在 Windows PowerShell 5.1 或 PowerShell 7 执行以下命令。需要 Node.js 24，无 npm 运行依赖。

```powershell
Set-Location 'D:\MyProgram\MarkCAD_workshop'
node import.mjs 'D:\desktop\modeling\MarkCAD-实测'
.\start-local.ps1
```

打开 [本机检验台](http://127.0.0.1:4173)。脚本询问两个不同的口令。两种口令都可查看、下载和添加批注，上传口令还可录入案例和修改项目状态。本机启动脚本的口令不落盘。默认数据库位于 `data/cases.sqlite`，导入器跳过已有 ID。服务地址默认仅绑定本机回环，端口可通过 `MARKCAD_PORT` 修改。

## 检验和批注

- 项目可以标记为待办、在列或归档。左栏默认显示未归档项目。要查看已归档项目，选择「归档」或「全部项目」。已有案例默认待办。
- 预览下方的人工批注按项目保存，显示正文和北京时间。点击「刷新批注」可以读取合作者的最新记录。
- 点击 PDF 或 STEP 画面打开同页放大视图。STEP 中拖动旋转、滚轮缩放，选择 X、Y 或 Z 剖切并拖动滑块移动切面。反向可切换保留的一侧。下载按钮提供原 STEP。

## 上传案例

1. 按 `D:\desktop\modeling\MarkCAD-实测\README.md` 的说明 准备含 `case.json` 的案例目录。
2. 需要互动 STEP 预览时，通过 FreeCAD 随附的 Python 生成网格。下面的 STEP、输出网格路径替换为清单中的实际路径。

   ```powershell
   & 'D:\FreeCAD 1.0\bin\python.exe' .\tools\step-mesh.py 'D:\case\part.step' 'D:\case\step-preview.mesh.json'
   ```

3. 用上传口令登录目标站点，选「上传工程」，选择案例目录并确认「录入数据库」。文件名、必需角色、格式和预览网格对应 STEP 的 SHA-256 会在提交时校验。入库完成后打开该案例，其他查阅者刷新即可看到。

上传到本机站点写入本机库，上传到服务器站点写入服务器库。同一 ID 的第二次上传会返回冲突，已有记录可继续查看。首次同步已有本机数据时，可通过服务器网站逐案上传，或停机复制 SQLite 数据库取得完整初始快照。

## 校内服务器和 GitHub Actions

GitHub Actions 在 `main` 发布经过测试的应用 Release。Rocky Linux 以 `rocky` 用户运行 systemd 定时更新，并通过现有 Cloudflare Tunnel 访问 `127.0.0.1:6919`。应用安装在 `/home/rocky/data/service/MarkCAD_workshop`，站点资料和 SQLite 保存在该目录的 `state/`。

首次安装、权限、私有仓库和回滚见 [Rocky Linux 自动部署](deploy/README.md)。

## 验证

```powershell
npm test
node import.mjs 'D:\desktop\modeling\MarkCAD-实测' --check
```

第一条覆盖鉴权、上传权限、重复 ID、失败回滚、直接下载、PDF Range 与 SQLite 重开。第二条逐案例核查实际文件和 STEP 预览来源。服务内置登录尝试限制，每次登录最长八小时。部署模板针对单服务进程和共享口令协作场景。
