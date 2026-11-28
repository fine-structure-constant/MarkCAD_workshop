# MarkCAD 检验台

把源图 PDF、可旋转 STEP 预览、标记文件、验证证据与 AI 体会放在同一案例里。SQLite 持久化案例元信息、附件及其 SHA-256。浏览器与服务端之间传输已在清单中选定的附件。

## Windows 本机启动

在 PowerShell 执行以下命令。需要 Node.js 24，无 npm 运行依赖。

```powershell
Set-Location 'D:\desktop\modeling\MarkCAD-展示'
node import.mjs '../MarkCAD-实测'
.\start-local.ps1
```

打开 [本机检验台](http://127.0.0.1:4173)。脚本询问两个不同的口令。查阅口令用于登录、预览和下载，上传口令还可录入案例。口令不落盘。默认数据库位于 `data/cases.sqlite`，导入器跳过已有 ID。服务地址默认仅绑定本机回环，端口可通过 `MARKCAD_PORT` 修改。

## 上传案例

1. 按 [实测档案说明](../MarkCAD-实测/README.md) 准备含 `case.json` 的案例目录。
2. 需要互动 STEP 预览时，通过 FreeCAD 随附的 Python 生成网格。下面的 STEP、输出网格路径替换为清单中的实际路径。

   ```powershell
   & 'D:\FreeCAD 1.0\bin\python.exe' .\tools\step-mesh.py 'D:\case\part.step' 'D:\case\step-preview.mesh.json'
   ```

3. 用上传口令登录目标站点，选「上传工程」，选择案例目录并确认「录入数据库」。文件名、必需角色、格式和预览网格对应 STEP 的 SHA-256 会在提交时校验。入库完成后打开该案例，其他查阅者刷新即可看到。

上传到本机站点写入本机库，上传到服务器站点写入服务器库。同一 ID 的第二次上传会返回冲突，已有记录可继续查看。首次同步已有本机数据时，可通过服务器网站逐案上传，或停机复制 SQLite 数据库取得完整初始快照。

## 公司服务器和 GitHub Actions

仓库根目录用 `MarkCAD-展示`。业务文件留在同级私有实测目录或服务器 SQLite 库。工作流只打包列出的运行代码。业务附件、服务器环境文件和数据库通过站点或独立受控方式交付。

1. Linux 服务器安装 Node.js 24（模板使用 `/usr/bin/node`）、Caddy、curl 和 openssh-server。创建服务账号 `markcad` 与独立 SSH 发布账号，例如 `markcad-deploy`。发布账号拥有 `/opt/markcad-review` 和其下 `releases` 的写权限。站点服务账号对发布包有读权限。
2. 管理员安装 [systemd 配置](deploy/markcad-review.service) 到 `/etc/systemd/system/`，并安装 [发布脚本](deploy/markcad-deploy) 到 `/usr/local/bin/markcad-deploy`，所有者为 root 且可执行。授权发布账号免密执行 `/usr/bin/systemctl restart markcad-review.service`。然后执行 `systemctl daemon-reload` 与 `systemctl enable markcad-review.service`。首次 Action 发布会启动服务。
3. 创建仅 root 可读的 `/etc/markcad-review.env`，设置 `MARKCAD_VIEW_PASSWORD`、`MARKCAD_UPLOAD_PASSWORD` 和 `MARKCAD_PUBLIC_ORIGIN=https://你的实际域名`。用 [Caddy 示例](deploy/Caddyfile.example) 配置域名与 HTTPS 反代。服务端口为回环上的 4173。Caddy 示例将请求来源 IP 改写为当前连接地址。
4. 配置 GitHub Actions 仓库变量 `DEPLOY_HOST`、`DEPLOY_USER`，配置仓库 Secrets `DEPLOY_SSH_KEY` 与 `DEPLOY_KNOWN_HOSTS`。先独立核验服务器 SSH host key。只有公司允许的 Runner 需能访问服务器 SSH。仅内网可达时，把部署 job 指向公司 Runner。最后设置 `DEPLOY_ENABLED=true`。工作流会在合并到 `main` 后先运行测试，再发布，也支持从 Actions 手动运行。工作流切换代码目录后重启并探测，失败时回切已有版本。 [GitHub Actions Secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)
5. SQLite 保存于 `/var/lib/markcad-review/cases.sqlite`。预留业务文件、上传临时内存与备份空间。停服务后备份整个状态目录可同时涵盖 WAL。会话存在进程内，代码发布重启后重新登录。

## 验证

```powershell
npm test
node import.mjs '../MarkCAD-实测' --check
```

第一条覆盖鉴权、上传权限、重复 ID、失败回滚、直接下载、PDF Range 与 SQLite 重开。第二条逐案例核查实际文件和 STEP 预览来源。服务内置登录尝试限制，每次登录最长八小时。部署模板针对单服务进程和共享口令协作场景。
